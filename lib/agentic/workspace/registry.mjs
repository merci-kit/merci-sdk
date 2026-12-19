// @ts-check
/**
 * @file Durable workspace registry layer over `WorkspaceManager` (Phase 4).
 * @version 1.0.0
 *
 * @description
 * Adds a project-keyed durable record store, cross-process key claims and
 * session binding around the existing workspace manager without changing the
 * manager's files, markers or path guards. Records are written through an
 * injectable store under its own file lock; active-run ownership uses the
 * injectable claim store (`claimStore.acquire`/`release`). Discovery is
 * registry-only: `refresh` never adopts unregistered directories or
 * worktrees.
 */
import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, resolve } from 'node:path';

import { ConfigurationError, WorkspaceError } from '../../core/errors.mjs';
import { EVENTS } from '../../core/events.mjs';
import { withFileLock } from '../../support/file-lock.mjs';
import { storeFileNameFor } from '../../support/store-id.mjs';
import { createMemoryClaimStore } from '../scheduler/claims.mjs';
import { listWorktrees } from './git.mjs';
import { emitWorkspaceEvent } from './hooks.mjs';
import { normalizeIdentifier } from './identity.mjs';
import { workspaceKeyFor } from './keys.mjs';
import { isInsideRoot, lstatOrNull, realpathAllowingMissing, realpathOrNull } from './paths.mjs';
import { resolveProjectIdentity } from './project-id.mjs';
import {
    LocalFileWorkspaceRegistryStore,
    WORKSPACE_REGISTRY_STORE_VERSION
} from './registry-store.mjs';

/**
 * @typedef {Object} WorkspaceRecord
 * @property {string} workspaceId - Equals `key`.
 * @property {string} projectId
 * @property {string|null} repoRoot
 * @property {'directory'|'git-worktree'} strategy
 * @property {string} key
 * @property {string} path
 * @property {string|number} workItemId
 * @property {string|null} identifier
 * @property {string} ownerId
 * @property {string|null} ownerSessionId
 * @property {string|null} leadId
 * @property {string|null} branch
 * @property {string} baseRef
 * @property {'pending'|'ready'|'failed'} status
 * @property {number} createdAt - Epoch-ms.
 * @property {number} updatedAt - Epoch-ms.
 */

/**
 * @typedef {Object} WorkspaceRegistryEnvelope
 * @property {number} version
 * @property {string} projectId
 * @property {number} revision
 * @property {number} updatedAt - Epoch-ms.
 * @property {WorkspaceRecord[]} records
 */

/**
 * @typedef {Object} WorkspaceRegistryStore
 * @property {(projectId: string) => Promise<WorkspaceRegistryEnvelope|null>} load
 * @property {(arg0: { projectId: string, data: unknown }) => Promise<{ file?: string, payload: WorkspaceRegistryEnvelope }>} save
 * @property {(arg0: { projectId: string, updater: (current: WorkspaceRegistryEnvelope|null) => unknown }) => Promise<WorkspaceRegistryEnvelope|null>} update
 * @property {() => Promise<string[]>} list
 */

/**
 * @typedef {Object} WorkspaceIdentity
 * @property {string} projectId
 * @property {string|null} repoRoot
 * @property {string} canonicalSource
 */

/**
 * @typedef {Object} WorkspaceHandleLike
 * @property {string|number} workItemId
 * @property {string|null} [identifier]
 * @property {string} key
 * @property {string} root
 * @property {string} path
 * @property {string} strategy
 * @property {string|null} [branch]
 * @property {string|null} [repoRoot]
 * @property {boolean} [createdNow]
 * @property {string|null} [createdAt]
 */

/**
 * @typedef {Object} WorkspaceManagerLike
 * @property {string} root
 * @property {string} strategy
 * @property {string|null|undefined} [repoRoot]
 * @property {string} [baseRef]
 * @property {(arg0: { workItemId: string|number, identifier?: string|null, ownerId?: string|number|null, branch?: string|null, baseRef?: string|null, signal?: AbortSignal|null }) => Promise<WorkspaceHandleLike>} ensure
 * @property {(arg0: { workspace: WorkspaceHandleLike, signal?: AbortSignal|null }) => Promise<unknown>} beforeRun
 * @property {(arg0: { workspace: WorkspaceHandleLike, outcome?: string, signal?: AbortSignal|null }) => Promise<unknown>} afterRun
 * @property {(arg0: { workspace: WorkspaceHandleLike, force?: boolean }) => Promise<{ removed: boolean, reason?: string }>} remove
 * @property {(arg0: { workItemId: string|number }) => string} pathFor
 * @property {(arg0: { workItemId: string|number, identifier?: string|null }) => WorkspaceHandleLike} handleFor
 * @property {() => Promise<unknown>} prune
 * @property {() => Promise<unknown>} getCommonDir
 * @property {(arg0: { workspace: WorkspaceHandleLike, requireExists?: boolean }) => Promise<void>} assertWorkspaceIdentity
 * @property {(arg0: { workspace: WorkspaceHandleLike }) => Promise<void>} assertWorkspaceHandle
 */

/**
 * @typedef {Object} WorkspaceSessionService
 * @property {(arg0: { sessionId: string, patch: { workspaceId: string|null } }) => Promise<unknown>} update
 */

/**
 * @typedef {Object} WorkspaceClaimStore
 * @property {(arg0: { workItemId: string, owner: string, now?: number }) => Promise<boolean>} acquire
 * @property {(arg0: { workItemId: string, owner: string }) => Promise<boolean>} release
 * @property {(arg0: { workItemId: string }) => Promise<boolean>} isClaimed
 * @property {() => Promise<string[]>} list
 */

/**
 * @typedef {Object} WorkspaceRegistryOptions
 * @property {WorkspaceManagerLike|Record<string, unknown>} [manager]
 * @property {WorkspaceRegistryStore|Record<string, unknown>|null} [store]
 * @property {string|null} [registryDir]
 * @property {((arg0: { strategy: string, root: string, repoRoot: string|null, manager: WorkspaceManagerLike, signal: AbortSignal|null }) => Promise<WorkspaceIdentity>|WorkspaceIdentity)|null} [projectIdentity]
 * @property {WorkspaceSessionService|null} [sessionService]
 * @property {WorkspaceClaimStore|null} [claimStore]
 * @property {import('./hooks.mjs').WorkspaceEmitter|null} [eventEmitter]
 * @property {() => number} [now]
 */

/**
 * @typedef {Object} InvalidRecordEvent
 * @property {unknown} workItemId
 * @property {string|null} identifier
 * @property {unknown} key
 * @property {unknown} path
 */

/**
 * @typedef {Object} ReconcileOutcome
 * @property {WorkspaceRecord[]} records
 * @property {number} removed
 * @property {number} kept
 * @property {number} failed
 * @property {InvalidRecordEvent[]} invalidEvents
 * @property {boolean} changed
 */

/** @type {Array<keyof WorkspaceManagerLike>} */
const MANAGER_METHODS = [
    'ensure',
    'beforeRun',
    'afterRun',
    'remove',
    'pathFor',
    'handleFor',
    'prune',
    'getCommonDir',
    'assertWorkspaceIdentity',
    'assertWorkspaceHandle'
];

/**
 * @param {{ message: string, option: string }} arg0 -
 * @returns {never}
 */
function failOption({ message, option }) {
    throw new ConfigurationError({ message, options: { option } });
}

/**
 * @param {{ manager: unknown }} arg0 -
 * @returns {WorkspaceManagerLike}
 */
function validateManager({ manager }) {
    const fail = () => failOption({
        message: 'WorkspaceRegistry: manager must expose root, strategy, repoRoot and the workspace lifecycle methods.',
        option: 'manager'
    });
    if (typeof manager !== 'object' || manager === null || Array.isArray(manager)) return fail();
    const candidate = /** @type {Record<string, unknown>} */ (manager);
    if (typeof candidate.root !== 'string' || candidate.root.trim() === '') return fail();
    if (candidate.strategy !== 'directory' && candidate.strategy !== 'git-worktree') return fail();
    if (!(candidate.repoRoot === null || candidate.repoRoot === undefined || typeof candidate.repoRoot === 'string')) return fail();
    for (const method of MANAGER_METHODS) {
        if (typeof candidate[method] !== 'function') return fail();
    }
    return /** @type {WorkspaceManagerLike} */ (manager);
}

/**
 * @param {{ store: unknown }} arg0 -
 * @returns {WorkspaceRegistryStore}
 */
function validateStore({ store }) {
    const fail = () => failOption({
        message: 'WorkspaceRegistry: store must expose load, save, update and list methods.',
        option: 'store'
    });
    if (typeof store !== 'object' || store === null || Array.isArray(store)) return fail();
    const candidate = /** @type {Record<string, unknown>} */ (store);
    for (const method of ['load', 'save', 'update', 'list']) {
        if (typeof candidate[method] !== 'function') return fail();
    }
    return /** @type {WorkspaceRegistryStore} */ (store);
}

/**
 * @param {{ sessionService: unknown }} arg0 -
 * @returns {WorkspaceSessionService|null}
 */
function validateSessionService({ sessionService }) {
    if (sessionService === null) return null;
    if (typeof sessionService !== 'object' || sessionService === null || Array.isArray(sessionService)
        || typeof (/** @type {{ update?: unknown }} */ (sessionService)).update !== 'function') {
        failOption({
            message: 'WorkspaceRegistry: sessionService must be null or expose update().',
            option: 'sessionService'
        });
    }
    return /** @type {WorkspaceSessionService} */ (sessionService);
}

/**
 * @param {{ claimStore: unknown }} arg0 -
 * @returns {WorkspaceClaimStore}
 */
function validateClaimStore({ claimStore }) {
    const fail = () => failOption({
        message: 'WorkspaceRegistry: claimStore must expose acquire, release, isClaimed and list methods.',
        option: 'claimStore'
    });
    if (typeof claimStore !== 'object' || claimStore === null || Array.isArray(claimStore)) return fail();
    const candidate = /** @type {Record<string, unknown>} */ (claimStore);
    for (const method of ['acquire', 'release', 'isClaimed', 'list']) {
        if (typeof candidate[method] !== 'function') return fail();
    }
    return /** @type {WorkspaceClaimStore} */ (claimStore);
}

/**
 * @param {{ eventEmitter: unknown }} arg0 -
 * @returns {void}
 */
function validateEventEmitter({ eventEmitter }) {
    if (eventEmitter === null) return;
    if ((typeof eventEmitter !== 'object' && typeof eventEmitter !== 'function')
        || eventEmitter === null
        || typeof (/** @type {{ emit?: unknown }} */ (eventEmitter)).emit !== 'function') {
        failOption({
            message: 'WorkspaceRegistry: eventEmitter must be null or emit-capable.',
            option: 'eventEmitter'
        });
    }
}

/**
 * @param {{ value: unknown, name: string }} arg0 -
 * @returns {string}
 */
function requireNonEmptyString({ value, name }) {
    if (typeof value !== 'string' || value.trim() === '') {
        failOption({ message: `${name} must be a non-empty string.`, option: name });
    }
    return value.trim();
}

/**
 * @param {{ value: unknown, name: string }} arg0 -
 * @returns {string|null}
 */
function optionalNonEmptyString({ value, name }) {
    if (value === null || value === undefined) return null;
    if (typeof value !== 'string' || value.trim() === '') {
        failOption({ message: `${name} must be a non-empty string or null.`, option: name });
    }
    return value.trim();
}

/**
 * @param {{ value: unknown }} arg0 -
 * @returns {string|null}
 */
function normalizeLeadId({ value }) {
    if (value === null || value === undefined) return null;
    if (typeof value !== 'string') {
        failOption({ message: 'leadId must be a non-empty string or null.', option: 'leadId' });
    }
    const trimmed = value.trim();
    return trimmed === '' ? null : trimmed;
}

/**
 * @param {{ value: unknown }} arg0 -
 * @returns {'pending'|'ready'|'failed'|null}
 */
function optionalStatus({ value }) {
    if (value === null || value === undefined) return null;
    if (value !== 'pending' && value !== 'ready' && value !== 'failed') {
        failOption({ message: "status must be 'pending', 'ready', 'failed' or null.", option: 'status' });
    }
    return value;
}

/**
 * @param {{ workspace: unknown }} arg0 -
 * @returns {WorkspaceHandleLike}
 */
function requireWorkspaceObject({ workspace }) {
    if (typeof workspace !== 'object' || workspace === null || Array.isArray(workspace)) {
        failOption({ message: 'workspace must be an object handle.', option: 'workspace' });
    }
    return /** @type {WorkspaceHandleLike} */ (workspace);
}

/**
 * @param {{ workspace: WorkspaceHandleLike }} arg0 -
 * @returns {string}
 */
function workspaceKeyOf({ workspace }) {
    if (typeof workspace.key !== 'string' || workspace.key.trim() === '') {
        failOption({ message: 'workspace must carry a non-empty string key.', option: 'workspace' });
    }
    return workspace.key;
}

/**
 * @param {{ value: unknown }} arg0 -
 * @returns {number|null}
 */
function parseTimestamp({ value }) {
    if (typeof value !== 'string') return null;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
}

/**
 * @param {{ values: Array<string> }} arg0 -
 * @returns {Array<string>}
 */
function sortStrings({ values }) {
    return [...values].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

/**
 * @param {{ records: Array<WorkspaceRecord> }} arg0 -
 * @returns {Array<WorkspaceRecord>}
 */
function sortByWorkspaceId({ records }) {
    return [...records].sort((left, right) => {
        if (left.workspaceId === right.workspaceId) return 0;
        return left.workspaceId < right.workspaceId ? -1 : 1;
    });
}

/**
 * @param {{ records: Array<WorkspaceRecord> }} arg0 -
 * @returns {Array<WorkspaceRecord>}
 */
function sortResultRecords({ records }) {
    return [...records].sort((left, right) => {
        if (left.projectId !== right.projectId) return left.projectId < right.projectId ? -1 : 1;
        if (left.workspaceId === right.workspaceId) return 0;
        return left.workspaceId < right.workspaceId ? -1 : 1;
    });
}

/**
 * @param {{ current: WorkspaceRegistryEnvelope|null, projectId: string, records: Array<WorkspaceRecord> }} arg0 -
 * @returns {WorkspaceRegistryEnvelope}
 */
function buildEnvelope({ current, projectId, records }) {
    return {
        version: WORKSPACE_REGISTRY_STORE_VERSION,
        projectId,
        revision: current?.revision ?? 0,
        updatedAt: current?.updatedAt ?? 0,
        records
    };
}

/**
 * Project a validated handle into a registry record (P4-3).
 * @param {{
 *   workspace: WorkspaceHandleLike,
 *   workItemId: string|number,
 *   projectId: string,
 *   manager: WorkspaceManagerLike,
 *   baseRef: string,
 *   ownerId: string,
 *   ownerSessionId: string|null,
 *   leadId: string|null,
 *   status: 'pending'|'ready'|'failed',
 *   existing: WorkspaceRecord|null,
 *   timestamp: number
 * }} arg0 -
 * @returns {WorkspaceRecord}
 */
function recordFromHandle({
    workspace,
    workItemId,
    projectId,
    manager,
    baseRef,
    ownerId,
    ownerSessionId,
    leadId,
    status,
    existing,
    timestamp
}) {
    const createdAt = parseTimestamp({ value: workspace.createdAt }) ?? existing?.createdAt ?? timestamp;
    return {
        workspaceId: workspace.key,
        projectId,
        repoRoot: workspace.repoRoot ?? manager.repoRoot ?? null,
        strategy: /** @type {'directory'|'git-worktree'} */ (workspace.strategy ?? manager.strategy),
        key: workspace.key,
        path: workspace.path,
        workItemId: workspace.workItemId ?? workItemId,
        identifier: workspace.identifier ?? null,
        ownerId,
        ownerSessionId: existing === null ? ownerSessionId : existing.ownerSessionId,
        leadId: existing === null ? leadId : existing.leadId,
        branch: workspace.branch ?? null,
        baseRef,
        status,
        createdAt,
        updatedAt: timestamp
    };
}

/**
 * @param {{ workspace: WorkspaceHandleLike, fallbackWorkItemId?: string|number }} arg0 -
 * @returns {string|number}
 */
function handleWorkItemId({ workspace, fallbackWorkItemId }) {
    return workspace.workItemId ?? fallbackWorkItemId ?? workspace.key;
}

/**
 * @param {{ record: WorkspaceRecord }} arg0 -
 * @returns {Record<string, unknown>}
 */
function registeredPayload({ record }) {
    return {
        projectId: record.projectId,
        workspaceId: record.workspaceId,
        key: record.key,
        path: record.path,
        workItemId: record.workItemId,
        ...(record.identifier === null ? {} : { identifier: record.identifier }),
        strategy: record.strategy,
        status: record.status
    };
}

/**
 * @param {{ record: WorkspaceRecord, sessionId: string }} arg0 -
 * @returns {Record<string, unknown>}
 */
function boundPayload({ record, sessionId }) {
    return {
        projectId: record.projectId,
        workspaceId: record.workspaceId,
        key: record.key,
        path: record.path,
        sessionId,
        ownerId: record.ownerId,
        leadId: record.leadId
    };
}

/**
 * @param {{ record: WorkspaceRecord, sessionId: string }} arg0 -
 * @returns {Record<string, unknown>}
 */
function unboundPayload({ record, sessionId }) {
    return {
        projectId: record.projectId,
        workspaceId: record.workspaceId,
        key: record.key,
        path: record.path,
        sessionId
    };
}

/** @returns {ReconcileOutcome} */
function emptyOutcome() {
    return { records: [], removed: 0, kept: 0, failed: 0, invalidEvents: [], changed: false };
}

/**
 * @param {{ value: WorkspaceRecord|null }} arg0 -
 * @returns {WorkspaceRecord}
 */
function requireStoredRecord({ value }) {
    if (value === null) {
        throw new ConfigurationError({
            message: 'WorkspaceRegistry: the store did not return the written record.',
            options: { option: 'store' }
        });
    }
    return value;
}

/**
 * Durable workspace registry: records, cross-process claims, session binding
 * and registry-only reconciliation over a `WorkspaceManager`.
 */
export class WorkspaceRegistry {
    /** @type {WorkspaceManagerLike} */
    manager;
    /** @type {WorkspaceRegistryStore} */
    store;
    /** @type {string|null} */
    registryDir;
    /** @type {((arg0: { strategy: string, root: string, repoRoot: string|null, manager: WorkspaceManagerLike, signal: AbortSignal|null }) => Promise<WorkspaceIdentity>|WorkspaceIdentity)} */
    projectIdentity;
    /** @type {WorkspaceSessionService|null} */
    sessionService;
    /** @type {WorkspaceClaimStore} */
    claimStore;
    /** @type {import('./hooks.mjs').WorkspaceEmitter|null} */
    eventEmitter;
    /** @type {() => number} */
    now;
    /** @type {Map<string, { token: string, claimKey: string }>} */
    #claimMap = new Map();
    /** @type {Map<string, Promise<void>>} */
    #removeLocks = new Map();
    /** @type {WeakMap<WorkspaceManagerLike, Map<string, Promise<WorkspaceIdentity>>>} */
    #identityCache = new WeakMap();

    /**
     * @param {WorkspaceRegistryOptions} [options] -
     */
    constructor({
        manager,
        store = null,
        registryDir = null,
        projectIdentity = null,
        sessionService = null,
        claimStore = null,
        eventEmitter = null,
        now = Date.now
    } = {}) {
        const validatedManager = validateManager({ manager });
        if (registryDir !== null && (typeof registryDir !== 'string' || registryDir.trim() === '')) {
            failOption({
                message: 'WorkspaceRegistry: registryDir must be a non-empty string or null.',
                option: 'registryDir'
            });
        }
        validateEventEmitter({ eventEmitter });
        if (typeof now !== 'function') {
            failOption({ message: 'WorkspaceRegistry: now must be a function.', option: 'now' });
        }
        const resolvedRegistryDir = registryDir === null ? null : resolve(registryDir);
        const resolvedStore = store === null
            ? new LocalFileWorkspaceRegistryStore({
                dir: resolvedRegistryDir !== null ? join(resolvedRegistryDir, 'workspaces') : 'workspaces',
                eventEmitter: /** @type {import('node:events').EventEmitter|null} */ (eventEmitter),
                now
            })
            : validateStore({ store });
        const identityResolver = projectIdentity === null ? resolveProjectIdentity : projectIdentity;
        if (typeof identityResolver !== 'function') {
            failOption({ message: 'WorkspaceRegistry: projectIdentity must be a function or null.', option: 'projectIdentity' });
        }
        const validatedSessionService = validateSessionService({ sessionService });
        const resolvedClaimStore = claimStore === null
            ? createMemoryClaimStore()
            : validateClaimStore({ claimStore });

        this.manager = validatedManager;
        this.store = resolvedStore;
        this.registryDir = resolvedRegistryDir;
        this.projectIdentity = identityResolver;
        this.sessionService = validatedSessionService;
        this.claimStore = resolvedClaimStore;
        this.eventEmitter = eventEmitter;
        this.now = now;
    }

    /** @returns {string} */
    get root() {
        return this.manager.root;
    }

    /** @returns {'directory'|'git-worktree'} */
    get strategy() {
        return /** @type {'directory'|'git-worktree'} */ (this.manager.strategy);
    }

    /** @returns {string|null} */
    get repoRoot() {
        return this.manager.repoRoot ?? null;
    }

    /**
     * @param {{ workItemId: string|number }} arg0 -
     * @returns {string}
     */
    pathFor({ workItemId } = { workItemId: '' }) {
        return this.manager.pathFor({ workItemId });
    }

    /**
     * @param {{ workItemId: string|number, identifier?: string|null }} arg0 -
     * @returns {WorkspaceHandleLike}
     */
    handleFor({ workItemId, identifier = null } = { workItemId: '' }) {
        return this.manager.handleFor({ workItemId, identifier });
    }

    /** @returns {Promise<unknown>} */
    prune() {
        return this.manager.prune();
    }

    /** @returns {Promise<unknown>} */
    getCommonDir() {
        return this.manager.getCommonDir();
    }

    /**
     * @param {{ workspace: WorkspaceHandleLike, requireExists?: boolean }} arg0 -
     * @returns {Promise<void>}
     */
    assertWorkspaceIdentity({ workspace, requireExists = false } = { workspace: /** @type {never} */ (null) }) {
        return this.manager.assertWorkspaceIdentity({ workspace, requireExists });
    }

    /**
     * @param {{ workspace: WorkspaceHandleLike }} arg0 -
     * @returns {Promise<void>}
     */
    assertWorkspaceHandle({ workspace } = { workspace: /** @type {never} */ (null) }) {
        return this.manager.assertWorkspaceHandle({ workspace });
    }

    /**
     * Create or reuse a workspace and upsert its registry record.
     * @param {{ workItemId: string|number, identifier?: string|null, ownerId?: string|number|null, branch?: string|null, baseRef?: string|null, signal?: AbortSignal|null }} [arg0] -
     * @returns {Promise<WorkspaceHandleLike>}
     */
    async ensure({
        workItemId,
        identifier = null,
        ownerId = null,
        branch = undefined,
        baseRef = null,
        signal = null
    } = { workItemId: '' }) {
        const key = workspaceKeyFor({ workItemId });
        const normalizedIdentifier = normalizeIdentifier({ value: identifier });
        const effectiveOwnerId = String(ownerId ?? workItemId);
        const effectiveBaseRef = baseRef ?? this.manager.baseRef ?? 'HEAD';
        const identity = await this.#resolveIdentity({ signal });
        const projectId = identity.projectId;
        /** @type {WorkspaceHandleLike} */
        let handle;
        try {
            handle = await this.manager.ensure({
                workItemId,
                identifier: normalizedIdentifier,
                ownerId: effectiveOwnerId,
                branch,
                baseRef,
                signal
            });
        } catch (error) {
            await this.#recordFailedEnsure({
                projectId,
                key,
                workItemId,
                identifier: normalizedIdentifier,
                ownerId: effectiveOwnerId,
                baseRef: effectiveBaseRef
            });
            throw error;
        }
        await this.#upsertReadyEnsure({
            projectId,
            key,
            handle,
            workItemId,
            ownerId: effectiveOwnerId,
            baseRef: effectiveBaseRef
        });
        return handle;
    }

    /**
     * Acquire the cross-process key claim, then run `manager.beforeRun`.
     * @param {{ workspace: WorkspaceHandleLike, signal?: AbortSignal|null }} [arg0] -
     * @returns {Promise<void>}
     */
    async beforeRun({ workspace, signal = null } = { workspace: /** @type {never} */ (null) }) {
        const handle = requireWorkspaceObject({ workspace });
        await this.manager.assertWorkspaceHandle({ workspace: handle });
        const key = workspaceKeyOf({ workspace: handle });
        const identity = await this.#resolveIdentity({ signal });
        const projectId = identity.projectId;
        const envelope = await this.store.load(projectId);
        const record = envelope?.records.find((entry) => entry.workspaceId === key) ?? null;
        const ownerId = record?.ownerId ?? String(handle.workItemId);
        const ownerSessionId = record?.ownerSessionId ?? null;
        const token = `${ownerSessionId ?? ownerId}:${randomUUID()}`;
        const claimKey = `workspace:${projectId}:${key}`;
        const acquired = await this.claimStore.acquire({
            workItemId: claimKey,
            owner: token,
            now: this.now()
        });
        if (acquired !== true) {
            throw new WorkspaceError({
                message: `Workspace '${key}' is already in use.`,
                options: { reason: 'in_use', path: handle.path, workItemId: handle.workItemId }
            });
        }
        const entry = { token, claimKey };
        this.#claimMap.set(key, entry);
        try {
            await this.manager.beforeRun({ workspace: handle, signal });
        } catch (error) {
            await this.#releaseClaim({ entry });
            this.#claimMap.delete(key);
            throw error;
        }
    }

    /**
     * Run `manager.afterRun` and always release the tracked claim afterwards.
     * @param {{ workspace: WorkspaceHandleLike, outcome?: unknown, signal?: AbortSignal|null }} [arg0] -
     * @returns {Promise<unknown>}
     */
    async afterRun({ workspace, outcome = undefined, signal = null } = { workspace: /** @type {never} */ (null) }) {
        const key = typeof workspace?.key === 'string' ? workspace.key : null;
        const entry = key !== null ? this.#claimMap.get(key) ?? null : null;
        try {
            return await this.manager.afterRun({
                workspace,
                outcome: /** @type {string|undefined} */ (outcome),
                signal
            });
        } finally {
            if (entry !== null && key !== null) {
                await this.#releaseClaim({ entry });
                this.#claimMap.delete(key);
            }
        }
    }

    /**
     * Remove a workspace under a per-key lock and drop its record when the
     * manager reports removal or a missing workspace; a refusal keeps both.
     * @param {{ workspace: WorkspaceHandleLike, force?: boolean }} [arg0] -
     * @returns {Promise<{ removed: boolean, reason?: string }>}
     */
    async remove({ workspace, force = false } = { workspace: /** @type {never} */ (null) }) {
        const handle = requireWorkspaceObject({ workspace });
        await this.manager.assertWorkspaceIdentity({ workspace: handle, requireExists: false });
        const key = workspaceKeyOf({ workspace: handle });
        const identity = await this.#resolveIdentity({ signal: null });
        const projectId = identity.projectId;
        const run = async () => {
            const result = await this.manager.remove({ workspace: handle, force });
            if (result?.removed === true || result?.reason === 'missing') {
                try {
                    await this.#deleteRecord({ projectId, workspaceId: key });
                } finally {
                    const entry = this.#claimMap.get(key);
                    if (entry) {
                        await this.#releaseClaim({ entry });
                        this.#claimMap.delete(key);
                    }
                }
            }
            return result;
        };
        if (this.registryDir !== null) {
            const lockPath = join(this.registryDir, 'locks', storeFileNameFor({ id: key, kind: 'lock' }));
            return withFileLock({ path: lockPath, option: 'workspace', fn: run });
        }
        return this.#serializeRemove({ key, fn: run });
    }

    /**
     * List records across projects (or one project) with AND-combined filters.
     * @param {{ projectId?: string|null, sessionId?: string|null, leadId?: string|null, status?: 'pending'|'ready'|'failed'|null }} [arg0] -
     * @returns {Promise<Array<WorkspaceRecord>>}
     */
    async list({
        projectId = null,
        sessionId = null,
        leadId = null,
        status = null
    } = {}) {
        const pid = optionalNonEmptyString({ value: projectId, name: 'projectId' });
        const sid = optionalNonEmptyString({ value: sessionId, name: 'sessionId' });
        const lid = optionalNonEmptyString({ value: leadId, name: 'leadId' });
        const statusFilter = optionalStatus({ value: status });
        const projectIds = pid !== null ? [pid] : sortStrings({ values: await this.store.list() });
        /** @type {Array<WorkspaceRecord>} */
        const records = [];
        for (const project of projectIds) {
            const envelope = await this.store.load(project);
            if (!envelope) continue;
            for (const record of envelope.records) records.push(structuredClone(record));
        }
        const filtered = records.filter((record) => (
            (pid === null || record.projectId === pid)
            && (sid === null || record.ownerSessionId === sid)
            && (lid === null || record.leadId === lid)
            && (statusFilter === null || record.status === statusFilter)
        ));
        return sortResultRecords({ records: filtered });
    }

    /**
     * Find one record by workspace id, optionally scoped to one project.
     * @param {{ workspaceId: string, projectId?: string|null }} [arg0] -
     * @returns {Promise<WorkspaceRecord|null>}
     */
    async get({ workspaceId, projectId = null } = { workspaceId: '' }) {
        const id = requireNonEmptyString({ value: workspaceId, name: 'workspaceId' });
        const pid = optionalNonEmptyString({ value: projectId, name: 'projectId' });
        const projectIds = pid !== null ? [pid] : sortStrings({ values: await this.store.list() });
        for (const project of projectIds) {
            const envelope = await this.store.load(project);
            if (!envelope) continue;
            const match = envelope.records.find((record) => record.workspaceId === id);
            if (match) return structuredClone(match);
        }
        return null;
    }

    /**
     * Bind a session to a workspace record and update the session's workspaceId.
     * @param {{ workspace: WorkspaceHandleLike, sessionId: string, leadId?: string|null }} [arg0] -
     * @returns {Promise<WorkspaceRecord>}
     */
    async bindSession({ workspace, sessionId, leadId = null } = { workspace: /** @type {never} */ (null), sessionId: '' }) {
        const sid = requireNonEmptyString({ value: sessionId, name: 'sessionId' });
        const lid = normalizeLeadId({ value: leadId });
        const handle = requireWorkspaceObject({ workspace });
        await this.manager.assertWorkspaceIdentity({ workspace: handle, requireExists: false });
        await this.manager.assertWorkspaceHandle({ workspace: handle });
        const key = workspaceKeyOf({ workspace: handle });
        const identity = await this.#resolveIdentity({ signal: null });
        const projectId = identity.projectId;
        if (this.sessionService !== null) {
            await this.sessionService.update({ sessionId: sid, patch: { workspaceId: key } });
        }
        /** @type {WorkspaceRecord|null} */
        let written = null;
        /** @type {WorkspaceRecord|null} */
        let unchanged = null;
        let changed = false;
        await this.store.update({
            projectId,
            updater: (current) => {
                const records = current?.records ?? [];
                const existing = records.find((record) => record.workspaceId === key) ?? null;
                const targetLeadId = lid ?? existing?.leadId ?? null;
                if (existing !== null && existing.ownerSessionId === sid && existing.leadId === targetLeadId) {
                    unchanged = structuredClone(existing);
                    return null;
                }
                const timestamp = this.now();
                const record = existing === null
                    ? recordFromHandle({
                        workspace: handle,
                        workItemId: handleWorkItemId({ workspace: handle }),
                        projectId,
                        manager: this.manager,
                        baseRef: this.manager.baseRef ?? 'HEAD',
                        ownerId: String(handle.workItemId),
                        ownerSessionId: sid,
                        leadId: lid,
                        status: 'ready',
                        existing: null,
                        timestamp
                    })
                    : { ...existing, ownerSessionId: sid, leadId: targetLeadId, updatedAt: timestamp };
                changed = true;
                written = structuredClone(record);
                const nextRecords = existing === null
                    ? sortByWorkspaceId({ records: [...records, record] })
                    : records.map((entry) => (entry.workspaceId === key ? record : entry));
                return buildEnvelope({ current, projectId, records: nextRecords });
            }
        });
        /** @type {WorkspaceRecord} */
        const finalRecord = changed
            ? requireStoredRecord({ value: written })
            : requireStoredRecord({ value: unchanged });
        if (changed) this.#emitBound({ record: finalRecord, sessionId: sid });
        return finalRecord;
    }

    /**
     * Clear every record bound to the session and clear the session's workspaceId.
     * @param {{ sessionId: string }} [arg0] -
     * @returns {Promise<Array<WorkspaceRecord>>}
     */
    async unbindSession({ sessionId } = { sessionId: '' }) {
        const sid = requireNonEmptyString({ value: sessionId, name: 'sessionId' });
        if (this.sessionService !== null) {
            await this.sessionService.update({ sessionId: sid, patch: { workspaceId: null } });
        }
        const projectIds = sortStrings({ values: await this.store.list() });
        /** @type {Array<WorkspaceRecord>} */
        const cleared = [];
        for (const projectId of projectIds) {
            const envelope = await this.store.load(projectId);
            if (!envelope) continue;
            if (!envelope.records.some((record) => record.ownerSessionId === sid)) continue;
            const clearedHere = /** @type {Array<WorkspaceRecord>} */ ([]);
            await this.store.update({
                projectId,
                updater: (current) => {
                    if (!current) return null;
                    let changed = false;
                    /** @type {number|null} */
                    let timestamp = null;
                    const nextRecords = current.records.map((record) => {
                        if (record.ownerSessionId !== sid) return record;
                        changed = true;
                        if (timestamp === null) timestamp = this.now();
                        const updated = { ...record, ownerSessionId: null, leadId: null, updatedAt: timestamp };
                        clearedHere.push(structuredClone(updated));
                        return updated;
                    });
                    if (!changed) return null;
                    return buildEnvelope({ current, projectId, records: nextRecords });
                }
            });
            for (const record of clearedHere) {
                cleared.push(record);
                this.#emitUnbound({ record, sessionId: sid });
            }
        }
        return sortResultRecords({ records: cleared });
    }

    /**
     * Move a session binding from its previous record(s) to the target workspace.
     * @param {{ sessionId: string, workspace: WorkspaceHandleLike, leadId?: string|null }} [arg0] -
     * @returns {Promise<{ from: WorkspaceRecord|null, to: WorkspaceRecord }>}
     */
    async moveSession({ sessionId, workspace, leadId = null } = { sessionId: '', workspace: /** @type {never} */ (null) }) {
        const sid = requireNonEmptyString({ value: sessionId, name: 'sessionId' });
        const lid = normalizeLeadId({ value: leadId });
        const handle = requireWorkspaceObject({ workspace });
        await this.manager.assertWorkspaceIdentity({ workspace: handle, requireExists: false });
        await this.manager.assertWorkspaceHandle({ workspace: handle });
        const targetKey = workspaceKeyOf({ workspace: handle });
        const identity = await this.#resolveIdentity({ signal: null });
        const targetProjectId = identity.projectId;
        const projectIds = sortStrings({ values: await this.store.list() });
        /** @type {Map<string, WorkspaceRegistryEnvelope>} */
        const loaded = new Map();
        for (const projectId of projectIds) {
            const envelope = await this.store.load(projectId);
            if (envelope) loaded.set(projectId, envelope);
        }
        const targetEnvelope = loaded.get(targetProjectId) ?? null;
        const targetExisting = targetEnvelope?.records.find((record) => record.workspaceId === targetKey) ?? null;
        /** @type {Array<{ projectId: string, record: WorkspaceRecord }>} */
        const sources = [];
        for (const projectId of projectIds) {
            const envelope = loaded.get(projectId);
            if (!envelope) continue;
            for (const record of envelope.records) {
                if (record.ownerSessionId !== sid) continue;
                if (projectId === targetProjectId && record.workspaceId === targetKey) continue;
                sources.push({ projectId, record });
            }
        }
        const firstSource = sources[0] ?? null;
        const previousLeadId = lid ?? firstSource?.record.leadId ?? targetExisting?.leadId ?? null;
        const from = firstSource === null ? null : structuredClone(firstSource.record);
        if (this.sessionService !== null) {
            await this.sessionService.update({ sessionId: sid, patch: { workspaceId: targetKey } });
        }
        /** @type {Array<string>} */
        const sourceProjects = [];
        for (const source of sources) {
            if (sourceProjects[sourceProjects.length - 1] !== source.projectId) sourceProjects.push(source.projectId);
        }
        for (const projectId of sourceProjects) {
            const clearedHere = /** @type {Array<WorkspaceRecord>} */ ([]);
            await this.store.update({
                projectId,
                updater: (current) => {
                    if (!current) return null;
                    let changed = false;
                    /** @type {number|null} */
                    let timestamp = null;
                    const nextRecords = current.records.map((record) => {
                        if (record.ownerSessionId !== sid) return record;
                        if (projectId === targetProjectId && record.workspaceId === targetKey) return record;
                        changed = true;
                        if (timestamp === null) timestamp = this.now();
                        const updated = { ...record, ownerSessionId: null, updatedAt: timestamp };
                        clearedHere.push(structuredClone(updated));
                        return updated;
                    });
                    if (!changed) return null;
                    return buildEnvelope({ current, projectId, records: nextRecords });
                }
            });
            for (const record of clearedHere) {
                this.#emitUnbound({ record, sessionId: sid });
            }
        }
        /** @type {WorkspaceRecord|null} */
        let targetWritten = null;
        /** @type {WorkspaceRecord|null} */
        let targetUnchanged = null;
        let targetChanged = false;
        await this.store.update({
            projectId: targetProjectId,
            updater: (current) => {
                const records = current?.records ?? [];
                const existing = records.find((record) => record.workspaceId === targetKey) ?? null;
                if (existing !== null && existing.ownerSessionId === sid && existing.leadId === previousLeadId) {
                    targetUnchanged = structuredClone(existing);
                    return null;
                }
                const timestamp = this.now();
                const record = existing === null
                    ? recordFromHandle({
                        workspace: handle,
                        workItemId: handleWorkItemId({ workspace: handle }),
                        projectId: targetProjectId,
                        manager: this.manager,
                        baseRef: this.manager.baseRef ?? 'HEAD',
                        ownerId: String(handle.workItemId),
                        ownerSessionId: sid,
                        leadId: previousLeadId,
                        status: 'ready',
                        existing: null,
                        timestamp
                    })
                    : { ...existing, ownerSessionId: sid, leadId: previousLeadId, updatedAt: timestamp };
                targetChanged = true;
                targetWritten = structuredClone(record);
                const nextRecords = existing === null
                    ? sortByWorkspaceId({ records: [...records, record] })
                    : records.map((entry) => (entry.workspaceId === targetKey ? record : entry));
                return buildEnvelope({ current, projectId: targetProjectId, records: nextRecords });
            }
        });
        const to = targetChanged
            ? requireStoredRecord({ value: targetWritten })
            : requireStoredRecord({ value: targetUnchanged ?? structuredClone(targetExisting) });
        if (targetChanged) this.#emitBound({ record: to, sessionId: sid });
        return { from, to };
    }

    /**
     * @param {{ sessionId: string }} [arg0] -
     * @returns {Promise<WorkspaceRecord|null>}
     */
    async forSession({ sessionId } = { sessionId: '' }) {
        const sid = requireNonEmptyString({ value: sessionId, name: 'sessionId' });
        const projectIds = sortStrings({ values: await this.store.list() });
        for (const projectId of projectIds) {
            const envelope = await this.store.load(projectId);
            if (!envelope) continue;
            const records = sortResultRecords({ records: envelope.records });
            const match = records.find((record) => record.ownerSessionId === sid);
            if (match) return structuredClone(match);
        }
        return null;
    }

    /**
     * @param {{ workspaceId: string }} [arg0] -
     * @returns {Promise<string|null>}
     */
    async sessionFor({ workspaceId } = { workspaceId: '' }) {
        const id = requireNonEmptyString({ value: workspaceId, name: 'workspaceId' });
        const projectIds = sortStrings({ values: await this.store.list() });
        for (const projectId of projectIds) {
            const envelope = await this.store.load(projectId);
            if (!envelope) continue;
            const records = sortResultRecords({ records: envelope.records });
            for (const record of records) {
                if (record.workspaceId === id && typeof record.ownerSessionId === 'string' && record.ownerSessionId !== '') {
                    return record.ownerSessionId;
                }
            }
        }
        return null;
    }

    /**
     * Ensure a workspace for the session and bind the session to it.
     * @param {{ sessionId: string, workItemId?: string|number, identifier?: string|null, ownerId?: string|number|null, branch?: string|null, baseRef?: string|null, signal?: AbortSignal|null }} [arg0] -
     * @returns {Promise<{ workspace: WorkspaceHandleLike, record: WorkspaceRecord }>}
     */
    async createForSession({
        sessionId,
        workItemId = sessionId,
        identifier = null,
        ownerId = null,
        branch = undefined,
        baseRef = null,
        signal = null
    } = { sessionId: '' }) {
        const sid = requireNonEmptyString({ value: sessionId, name: 'sessionId' });
        const effectiveWorkItemId = workItemId === sessionId ? sid : workItemId;
        const workspace = await this.ensure({
            workItemId: effectiveWorkItemId,
            identifier,
            ownerId,
            branch,
            baseRef,
            signal
        });
        const record = await this.bindSession({ workspace, sessionId: sid });
        return { workspace, record };
    }

    /**
     * Reconcile registry records against the filesystem (and git worktrees).
     * Never adopts unregistered directories or worktrees.
     * @param {{ projectId?: string|null, signal?: AbortSignal|null }} [arg0] -
     * @returns {Promise<Array<{ projectId: string, removed: number, kept: number, failed: number }>>}
     */
    async refresh({ projectId = null, signal = null } = {}) {
        const pid = optionalNonEmptyString({ value: projectId, name: 'projectId' });
        return this.#refreshTargets({ projectId: pid, signal });
    }

    /**
     * Prune git metadata, then reconcile records like `refresh`.
     * @param {{ projectId?: string|null, signal?: AbortSignal|null }} [arg0] -
     * @returns {Promise<{ removed: number, kept: number, failed: number }>}
     */
    async cleanupOrphans({ projectId = null, signal = null } = {}) {
        const pid = optionalNonEmptyString({ value: projectId, name: 'projectId' });
        await this.manager.prune();
        const results = await this.#refreshTargets({ projectId: pid, signal });
        /** @type {{ removed: number, kept: number, failed: number }} */
        const totals = { removed: 0, kept: 0, failed: 0 };
        for (const result of results) {
            totals.removed += result.removed;
            totals.kept += result.kept;
            totals.failed += result.failed;
        }
        return totals;
    }

    /**
     * Release registry-owned claim-map entries, reclaim stale claims for the
     * project prefix and reconcile records via `cleanupOrphans`.
     * @param {{ projectId?: string|null, signal?: AbortSignal|null }} [arg0] -
     * @returns {Promise<{ released: number, reclaimed: number, removed: number, kept: number, failed: number }>}
     */
    async recover({ projectId = null, signal = null } = {}) {
        const requestedProjectId = optionalNonEmptyString({ value: projectId, name: 'projectId' });
        const identity = await this.#resolveIdentity({ signal });
        const claimProjectId = requestedProjectId ?? identity.projectId;
        let released = 0;
        const entries = [...this.#claimMap.entries()];
        for (const [key, entry] of entries) {
            await this.#releaseClaim({ entry });
            if (this.#claimMap.get(key) === entry) this.#claimMap.delete(key);
            released += 1;
        }
        const listed = await this.claimStore.list();
        const prefix = `workspace:${claimProjectId}:`;
        const keys = sortStrings({
            values: listed.filter((key) => typeof key === 'string' && key.startsWith(prefix))
        });
        let reclaimed = 0;
        for (const key of keys) {
            const recoveryOwner = `workspace-recovery:${randomUUID()}`;
            let acquired = false;
            try {
                acquired = await this.claimStore.acquire({
                    workItemId: key,
                    owner: recoveryOwner,
                    now: this.now()
                });
            } catch {
                acquired = false;
            }
            if (acquired === true) {
                reclaimed += 1;
                await this.#releaseClaim({ entry: { token: recoveryOwner, claimKey: key } });
            }
        }
        const totals = await this.cleanupOrphans({ projectId: requestedProjectId, signal });
        return {
            released,
            reclaimed,
            removed: totals.removed,
            kept: totals.kept,
            failed: totals.failed
        };
    }

    /**
     * Resolve project identity once per manager/config; rejected promises are
     * evicted so a failed probe can be retried.
     * @param {{ signal?: AbortSignal|null }} [arg0] -
     * @returns {Promise<WorkspaceIdentity>}
     */
    #resolveIdentity({ signal = null } = {}) {
        const manager = this.manager;
        let cache = this.#identityCache.get(manager);
        if (!cache) {
            cache = new Map();
            this.#identityCache.set(manager, cache);
        }
        const cacheKey = `${manager.strategy}\0${manager.root}\0${manager.repoRoot ?? ''}`;
        const cached = cache.get(cacheKey);
        if (cached !== undefined) return cached;
        const promise = Promise.resolve().then(() => this.projectIdentity({
            strategy: manager.strategy,
            root: manager.root,
            repoRoot: manager.repoRoot ?? null,
            manager,
            signal
        }));
        cache.set(cacheKey, promise);
        promise.catch(() => {
            if (cache.get(cacheKey) === promise) cache.delete(cacheKey);
        });
        return promise;
    }

    /**
     * @param {{ projectId: string, key: string, handle: WorkspaceHandleLike, workItemId: string|number, ownerId: string, baseRef: string }} arg0 -
     * @returns {Promise<void>}
     */
    async #upsertReadyEnsure({ projectId, key, handle, workItemId, ownerId, baseRef }) {
        let inserted = false;
        /** @type {WorkspaceRecord|null} */
        let persisted = null;
        await this.store.update({
            projectId,
            updater: (current) => {
                const records = current?.records ?? [];
                const existing = records.find((record) => record.workspaceId === key) ?? null;
                inserted = existing === null;
                const timestamp = this.now();
                const record = recordFromHandle({
                    workspace: handle,
                    workItemId,
                    projectId,
                    manager: this.manager,
                    baseRef,
                    ownerId,
                    ownerSessionId: null,
                    leadId: null,
                    status: 'ready',
                    existing,
                    timestamp
                });
                persisted = structuredClone(record);
                const nextRecords = existing === null
                    ? sortByWorkspaceId({ records: [...records, record] })
                    : records.map((entry) => (entry.workspaceId === key ? record : entry));
                return buildEnvelope({ current, projectId, records: nextRecords });
            }
        });
        if (inserted && persisted !== null) this.#emitRegistered({ record: persisted });
    }

    /**
     * Best-effort failed record on a thrown `manager.ensure`; any failure here
     * is swallowed so the original manager error is never masked.
     * @param {{ projectId: string, key: string, workItemId: string|number, identifier: string|null, ownerId: string, baseRef: string }} arg0 -
     * @returns {Promise<void>}
     */
    async #recordFailedEnsure({ projectId, key, workItemId, identifier, ownerId, baseRef }) {
        try {
            /** @type {string} */
            let path;
            try {
                path = this.manager.pathFor({ workItemId });
            } catch {
                path = join(this.manager.root, key);
            }
            if (typeof path !== 'string' || path.trim() === '') path = join(this.manager.root, key);
            let inserted = false;
            /** @type {WorkspaceRecord|null} */
            let persisted = null;
            await this.store.update({
                projectId,
                updater: (current) => {
                    const records = current?.records ?? [];
                    const existing = records.find((record) => record.workspaceId === key) ?? null;
                    inserted = existing === null;
                    const timestamp = this.now();
                    /** @type {WorkspaceRecord} */
                    const record = {
                        workspaceId: key,
                        projectId,
                        repoRoot: this.manager.repoRoot ?? null,
                        strategy: /** @type {'directory'|'git-worktree'} */ (this.manager.strategy),
                        key,
                        path,
                        workItemId,
                        identifier,
                        ownerId,
                        ownerSessionId: existing === null ? null : existing.ownerSessionId,
                        leadId: existing === null ? null : existing.leadId,
                        branch: null,
                        baseRef,
                        status: 'failed',
                        createdAt: existing === null ? timestamp : existing.createdAt,
                        updatedAt: timestamp
                    };
                    persisted = structuredClone(record);
                    const nextRecords = existing === null
                        ? sortByWorkspaceId({ records: [...records, record] })
                        : records.map((entry) => (entry.workspaceId === key ? record : entry));
                    return buildEnvelope({ current, projectId, records: nextRecords });
                }
            });
            if (inserted && persisted !== null) this.#emitRegistered({ record: persisted });
        } catch {
            // The caller rethrows the original manager error.
        }
    }

    /**
     * @param {{ projectId: string, workspaceId: string }} arg0 -
     * @returns {Promise<void>}
     */
    async #deleteRecord({ projectId, workspaceId }) {
        await this.store.update({
            projectId,
            updater: (current) => {
                if (!current) return null;
                if (!current.records.some((record) => record.workspaceId === workspaceId)) return null;
                return buildEnvelope({
                    current,
                    projectId,
                    records: current.records.filter((record) => record.workspaceId !== workspaceId)
                });
            }
        });
    }

    /**
     * @template T
     * @param {{ key: string, fn: () => Promise<T> }} arg0 -
     * @returns {Promise<T>}
     */
    async #serializeRemove({ key, fn }) {
        const previous = this.#removeLocks.get(key) ?? Promise.resolve();
        const run = previous.then(() => fn());
        const tail = run.then(() => undefined, () => undefined);
        this.#removeLocks.set(key, tail);
        try {
            return await run;
        } finally {
            if (this.#removeLocks.get(key) === tail) this.#removeLocks.delete(key);
        }
    }

    /**
     * @param {{ entry: { token: string, claimKey: string } }} arg0 -
     * @returns {Promise<void>}
     */
    async #releaseClaim({ entry }) {
        try {
            await this.claimStore.release({ workItemId: entry.claimKey, owner: entry.token });
        } catch {
            // Best-effort release; a claim-store failure must not mask the caller's error.
        }
    }

    /**
     * @param {{ name: string, payload: Record<string, unknown> }} arg0 -
     * @returns {void}
     */
    #emit({ name, payload }) {
        emitWorkspaceEvent({ eventEmitter: this.eventEmitter, name, payload });
    }

    /**
     * @param {{ record: WorkspaceRecord }} arg0 -
     * @returns {void}
     */
    #emitRegistered({ record }) {
        this.#emit({ name: EVENTS.WORKSPACE.REGISTERED, payload: registeredPayload({ record }) });
    }

    /**
     * @param {{ record: WorkspaceRecord, sessionId: string }} arg0 -
     * @returns {void}
     */
    #emitBound({ record, sessionId }) {
        this.#emit({ name: EVENTS.WORKSPACE.BOUND, payload: boundPayload({ record, sessionId }) });
    }

    /**
     * @param {{ record: WorkspaceRecord, sessionId: string }} arg0 -
     * @returns {void}
     */
    #emitUnbound({ record, sessionId }) {
        this.#emit({ name: EVENTS.WORKSPACE.UNBOUND, payload: unboundPayload({ record, sessionId }) });
    }

    /**
     * Reconcile one project's records against path/identity rules and the
     * optional git worktree list. Input order is preserved.
     * @param {{
     *   projectId: string,
     *   records: Array<WorkspaceRecord>,
     *   worktreePaths: Set<string>|null,
     *   stamp: () => number
     * }} arg0 -
     * @returns {Promise<ReconcileOutcome>}
     */
    async #reconcileRecords({ projectId, records, worktreePaths, stamp }) {
        const manager = this.manager;
        /** @type {Array<WorkspaceRecord>} */
        const next = [];
        /** @type {Array<InvalidRecordEvent>} */
        const invalidEvents = [];
        let removed = 0;
        let kept = 0;
        let failed = 0;
        let changed = false;
        for (const record of records) {
            let valid = false;
            try {
                valid = record.projectId === projectId
                    && record.workspaceId === record.key
                    && record.strategy === manager.strategy
                    && typeof record.path === 'string'
                    && record.path !== ''
                    && isAbsolute(record.path)
                    && workspaceKeyFor({ workItemId: record.workItemId }) === record.key;
            } catch {
                valid = false;
            }
            /** @type {string|null} */
            let canonicalPath = null;
            if (valid) {
                const canonicalRoot = await realpathAllowingMissing({ target: manager.root });
                canonicalPath = await realpathAllowingMissing({ target: record.path });
                if (!isInsideRoot({ root: canonicalRoot, path: canonicalPath })) valid = false;
            }
            let present = false;
            if (valid) {
                const stats = await lstatOrNull({ path: record.path });
                present = stats !== null;
                if (stats !== null && (stats.isSymbolicLink() || !stats.isDirectory())) valid = false;
            }
            if (valid && present) {
                const realRoot = await realpathOrNull({ path: manager.root });
                const realPath = await realpathOrNull({ path: record.path });
                if (realRoot === null || realPath === null) {
                    valid = false;
                } else if (!isInsideRoot({ root: realRoot, path: realPath })
                    || !isInsideRoot({ root: realRoot, path: dirname(realPath) })) {
                    valid = false;
                } else {
                    const derivedReal = await realpathOrNull({ path: join(manager.root, record.key) });
                    if (derivedReal === null || derivedReal !== realPath) valid = false;
                }
            }
            if (!valid) {
                failed += 1;
                invalidEvents.push({
                    workItemId: record.workItemId,
                    identifier: record.identifier ?? null,
                    key: record.key,
                    path: record.path
                });
                if (record.status !== 'failed') {
                    next.push({ ...record, status: 'failed', updatedAt: stamp() });
                    changed = true;
                } else {
                    next.push(record);
                }
                continue;
            }
            if (present) {
                kept += 1;
                next.push(record);
                continue;
            }
            let listedByGit = false;
            if (manager.strategy === 'git-worktree' && worktreePaths !== null && canonicalPath !== null) {
                listedByGit = worktreePaths.has(resolve(record.path)) || worktreePaths.has(canonicalPath);
            }
            if (listedByGit) {
                kept += 1;
                next.push(record);
                continue;
            }
            removed += 1;
            changed = true;
        }
        return { records: next, removed, kept, failed, invalidEvents, changed };
    }

    /**
     * @param {{ projectId: string|null, signal: AbortSignal|null }} arg0 -
     * @returns {Promise<Array<{ projectId: string, removed: number, kept: number, failed: number }>>}
     */
    async #refreshTargets({ projectId, signal }) {
        const targets = projectId !== null
            ? [projectId]
            : sortStrings({ values: await this.store.list() });
        const loaded = [];
        for (const target of targets) {
            loaded.push({ projectId: target, envelope: await this.store.load(target) });
        }
        /** @type {Set<string>|null} */
        let worktreePaths = null;
        if (this.manager.strategy === 'git-worktree' && loaded.some((item) => item.envelope !== null)) {
            const listed = await listWorktrees({
                repoRoot: /** @type {string} */ (this.manager.repoRoot),
                signal
            });
            worktreePaths = new Set();
            for (const listedPath of listed) {
                worktreePaths.add(resolve(listedPath));
                worktreePaths.add(await realpathAllowingMissing({ target: listedPath }));
                const real = await realpathOrNull({ path: listedPath });
                if (real !== null) worktreePaths.add(real);
            }
        }
        const results = [];
        for (const item of loaded) {
            if (item.envelope === null) {
                results.push({ projectId: item.projectId, removed: 0, kept: 0, failed: 0 });
                continue;
            }
            /** @type {number|null} */
            let stampValue = null;
            const stamp = () => {
                if (stampValue === null) stampValue = this.now();
                return stampValue;
            };
            const initial = await this.#reconcileRecords({
                projectId: item.projectId,
                records: item.envelope.records,
                worktreePaths,
                stamp
            });
            let outcome = initial;
            if (initial.changed) {
                /** @type {ReconcileOutcome|null} */
                let captured = null;
                await this.store.update({
                    projectId: item.projectId,
                    updater: async (current) => {
                        if (!current) {
                            captured = emptyOutcome();
                            return null;
                        }
                        const nextOutcome = await this.#reconcileRecords({
                            projectId: item.projectId,
                            records: current.records,
                            worktreePaths,
                            stamp
                        });
                        captured = nextOutcome;
                        if (!nextOutcome.changed) return null;
                        return buildEnvelope({
                            current,
                            projectId: item.projectId,
                            records: nextOutcome.records
                        });
                    }
                });
                if (captured !== null) outcome = captured;
            }
            for (const invalid of outcome.invalidEvents) {
                this.#emit({
                    name: EVENTS.WORKSPACE.PATH_REJECTED,
                    payload: {
                        workItemId: invalid.workItemId,
                        ...(invalid.identifier === null ? {} : { identifier: invalid.identifier }),
                        key: invalid.key,
                        path: invalid.path,
                        reason: 'record_identity_invalid'
                    }
                });
            }
            this.#emit({
                name: EVENTS.WORKSPACE.REFRESHED,
                payload: {
                    projectId: item.projectId,
                    removed: outcome.removed,
                    kept: outcome.kept,
                    failed: outcome.failed
                }
            });
            results.push({
                projectId: item.projectId,
                removed: outcome.removed,
                kept: outcome.kept,
                failed: outcome.failed
            });
        }
        return results;
    }
}
