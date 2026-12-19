// @ts-check
/**
 * @file Workspace registry store: revisioned per-project envelopes on disk or
 * in memory.
 * @version 1.0.0
 *
 * @description
 * One JSON envelope per project, written atomically under a project file lock
 * with a fresh read inside the critical section. The store owns the envelope
 * version, projectId, revision, updatedAt, sorted unique records, secret
 * scrubbing and the `rea_state_max_bytes` cap. Corrupt, invalid or mismatched
 * files are quarantined and reported with a warning instead of being
 * overwritten. The in-memory store mirrors the same contract with per-project
 * promise tails and deep copies in and out.
 */
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { ConfigurationError } from '../../core/errors.mjs';
import { EVENTS, emitEvent } from '../../core/events.mjs';
import { LIMITS } from '../../core/limit-config.mjs';
import { quarantineFile, readStoredJson, writeJsonAtomic } from '../../support/fs-store.mjs';
import { withFileLock } from '../../support/file-lock.mjs';
import { scrubSecretsDeep } from '../../support/redact.mjs';
import { storeFileNameFor } from '../../support/store-id.mjs';
import { isPlainObject } from '../../support/validation.mjs';

/** Version of the persisted workspace registry envelope. */
export const WORKSPACE_REGISTRY_STORE_VERSION = 1;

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
 * @property {number} updatedAt - Epoch-ms from `now()`.
 * @property {WorkspaceRecord[]} records - Sorted by `workspaceId`, unique.
 */

/**
 * Envelope-like input accepted by `save` and returned by an updater:
 * `version`/`revision`/`updatedAt` are store-owned and overwritten, a supplied
 * `projectId` must match the requested project.
 * @typedef {Object} WorkspaceRegistryEnvelopeInput
 * @property {number} [version]
 * @property {string} [projectId]
 * @property {number} [revision]
 * @property {number} [updatedAt]
 * @property {WorkspaceRecord[]} records
 */

/**
 * @typedef {(current: WorkspaceRegistryEnvelope|null) => unknown} WorkspaceUpdater
 */

/**
 * @typedef {Object} WorkspaceRegistryStore
 * @property {(projectId: string) => Promise<WorkspaceRegistryEnvelope|null>} load
 * @property {(arg0: { projectId?: string, data?: unknown }) => Promise<{ file?: string, payload: WorkspaceRegistryEnvelope }>} save
 * @property {(arg0: { projectId?: string, updater?: WorkspaceUpdater }) => Promise<WorkspaceRegistryEnvelope|null>} update
 * @property {() => Promise<string[]>} list
 */

/** Exact top-level keys of a persisted WorkspaceRegistryEnvelope. */
const ENVELOPE_KEYS = new Set(['version', 'projectId', 'revision', 'updatedAt', 'records']);
/** Exact keys of a WorkspaceRecord. */
const RECORD_KEYS = new Set([
    'workspaceId', 'projectId', 'repoRoot', 'strategy', 'key', 'path', 'workItemId',
    'identifier', 'ownerId', 'ownerSessionId', 'leadId', 'branch', 'baseRef', 'status',
    'createdAt', 'updatedAt'
]);
/** Allowed workspace strategies. */
const STRATEGIES = new Set(['directory', 'git-worktree']);
/** Allowed record statuses. */
const STATUSES = new Set(['pending', 'ready', 'failed']);
/** Warning code emitted when a persisted file cannot be trusted. */
const CORRUPT_WARNING_CODE = 'WORKSPACE_REGISTRY_STORE_CORRUPT';

/**
 * @param {{ message: string, option?: string }} arg0 -
 * @returns {never}
 */
function fail({ message, option = 'workspace' }) {
    throw new ConfigurationError({
        message: `WorkspaceRegistryStore: ${message}`,
        options: { option }
    });
}

/**
 * @param {{ projectId: unknown }} arg0 -
 * @returns {string}
 */
function validateProjectId({ projectId }) {
    if (typeof projectId !== 'string' || projectId.trim() === '') {
        fail({ message: 'projectId must be a non-empty string.', option: 'projectId' });
    }
    try {
        storeFileNameFor({ id: projectId, kind: 'workspace' });
    } catch {
        fail({ message: 'projectId is not a valid store id.', option: 'projectId' });
    }
    return projectId;
}

/**
 * @param {{ now: unknown }} arg0 -
 * @returns {void}
 */
function validateNow({ now }) {
    if (typeof now !== 'function') {
        fail({ message: 'now must be a function.', option: 'now' });
    }
}

/**
 * @param {{ eventEmitter: unknown }} arg0 -
 * @returns {void}
 */
function validateEventEmitter({ eventEmitter }) {
    if (eventEmitter === null) return;
    if (typeof eventEmitter !== 'object'
        || typeof (/** @type {{ emit?: unknown }} */ (eventEmitter)).emit !== 'function') {
        fail({ message: 'eventEmitter must be null or emit-capable.', option: 'eventEmitter' });
    }
}

/**
 * @param {{ dir: unknown }} arg0 -
 * @returns {void}
 */
function validateDir({ dir }) {
    if (typeof dir !== 'string' || dir.trim() === '') {
        fail({ message: 'dir must be a non-empty string.', option: 'dir' });
    }
}

/**
 * @param {{ value: unknown, label: string }} arg0 -
 * @returns {string}
 */
function requireNonEmptyString({ value, label }) {
    if (typeof value !== 'string' || value.trim() === '') {
        fail({ message: `${label} must be a non-empty string.` });
    }
    return value;
}

/**
 * @param {{ value: unknown, label: string, nonEmpty?: boolean }} arg0 -
 * @returns {string|null}
 */
function optionalString({ value, label, nonEmpty = false }) {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string') fail({ message: `${label} must be a string or null.` });
    if (nonEmpty && value.trim() === '') fail({ message: `${label} must be a non-empty string or null.` });
    return value;
}

/**
 * @param {{ value: unknown, label: string }} arg0 -
 * @returns {number}
 */
function requireFiniteNumber({ value, label }) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        fail({ message: `${label} must be a finite epoch-ms number.` });
    }
    return value;
}

/**
 * Validate, normalize and clone one record.
 * @param {{ value: unknown, projectId: string }} arg0 -
 * @returns {WorkspaceRecord}
 */
function normalizeWorkspaceRecord({ value, projectId }) {
    if (!isPlainObject(value)) fail({ message: 'record must be a plain object.' });
    const raw = /** @type {Record<string, unknown>} */ (value);
    for (const key of Object.keys(raw)) {
        if (!RECORD_KEYS.has(key)) fail({ message: `unknown record key '${key}'.` });
    }
    const workspaceId = requireNonEmptyString({ value: raw.workspaceId, label: 'workspaceId' });
    const recordProjectId = requireNonEmptyString({ value: raw.projectId, label: 'projectId' });
    if (recordProjectId !== projectId) {
        fail({ message: 'record projectId does not match the requested projectId.' });
    }
    const key = requireNonEmptyString({ value: raw.key, label: 'key' });
    if (workspaceId !== key) fail({ message: 'workspaceId must equal key.' });
    const repoRoot = optionalString({ value: raw.repoRoot, label: 'repoRoot', nonEmpty: true });
    const strategy = raw.strategy;
    if (typeof strategy !== 'string' || !STRATEGIES.has(strategy)) {
        fail({ message: "strategy must be 'directory' or 'git-worktree'." });
    }
    const path = requireNonEmptyString({ value: raw.path, label: 'path' });
    const workItemId = raw.workItemId;
    if (typeof workItemId === 'string') {
        if (workItemId.trim() === '') {
            fail({ message: 'workItemId must be a non-empty string or finite number.' });
        }
    } else if (typeof workItemId !== 'number' || !Number.isFinite(workItemId)) {
        fail({ message: 'workItemId must be a non-empty string or finite number.' });
    }
    const identifier = optionalString({ value: raw.identifier, label: 'identifier' });
    const ownerId = requireNonEmptyString({ value: raw.ownerId, label: 'ownerId' });
    const ownerSessionId = optionalString({ value: raw.ownerSessionId, label: 'ownerSessionId', nonEmpty: true });
    const leadId = optionalString({ value: raw.leadId, label: 'leadId', nonEmpty: true });
    const branch = optionalString({ value: raw.branch, label: 'branch', nonEmpty: true });
    const baseRef = requireNonEmptyString({ value: raw.baseRef, label: 'baseRef' });
    const status = raw.status;
    if (typeof status !== 'string' || !STATUSES.has(status)) {
        fail({ message: "status must be 'pending', 'ready', or 'failed'." });
    }
    const createdAt = requireFiniteNumber({ value: raw.createdAt, label: 'createdAt' });
    const updatedAt = requireFiniteNumber({ value: raw.updatedAt, label: 'updatedAt' });
    return {
        workspaceId,
        projectId: recordProjectId,
        repoRoot,
        strategy: /** @type {'directory'|'git-worktree'} */ (strategy),
        key,
        path,
        workItemId,
        identifier,
        ownerId,
        ownerSessionId,
        leadId,
        branch,
        baseRef,
        status: /** @type {'pending'|'ready'|'failed'} */ (status),
        createdAt,
        updatedAt
    };
}

/**
 * Validate, clone, sort by `workspaceId` and enforce unique `workspaceId`.
 * @param {{ value: unknown, projectId: string }} arg0 -
 * @returns {WorkspaceRecord[]}
 */
function normalizeRecords({ value, projectId }) {
    if (!Array.isArray(value)) fail({ message: 'records must be an array.' });
    const records = value.map((entry) => normalizeWorkspaceRecord({ value: entry, projectId }));
    records.sort((left, right) => (left.workspaceId < right.workspaceId
        ? -1
        : left.workspaceId > right.workspaceId ? 1 : 0));
    /** @type {Set<string>} */
    const seen = new Set();
    for (const record of records) {
        if (seen.has(record.workspaceId)) {
            fail({ message: `records contain duplicate workspaceId '${record.workspaceId}'.` });
        }
        seen.add(record.workspaceId);
    }
    return records;
}

/**
 * Validate an envelope-like input and return its normalized records.
 * @param {{ value: unknown, projectId: string, rejectMismatchedProjectId?: boolean }} arg0 -
 * @returns {WorkspaceRecord[]}
 */
function parseEnvelopeInput({ value, projectId, rejectMismatchedProjectId = true }) {
    if (!isPlainObject(value)) fail({ message: 'envelope must be a plain object.' });
    const raw = /** @type {Record<string, unknown>} */ (value);
    for (const key of Object.keys(raw)) {
        if (!ENVELOPE_KEYS.has(key)) fail({ message: `unknown envelope key '${key}'.` });
    }
    if (rejectMismatchedProjectId && raw.projectId !== undefined && raw.projectId !== projectId) {
        fail({ message: 'envelope projectId does not match the requested projectId.', option: 'projectId' });
    }
    if (!Array.isArray(raw.records)) fail({ message: 'envelope records must be an array.' });
    return normalizeRecords({ value: raw.records, projectId });
}

/**
 * Validate a stored envelope against the requested project and file name.
 * @param {{ value: unknown, projectId: string, fileName: string }} arg0 -
 * @returns {{ ok: true, envelope: WorkspaceRegistryEnvelope } | { ok: false, reason: string }}
 */
function validateStoredEnvelope({ value, projectId, fileName }) {
    if (!isPlainObject(value)) return { ok: false, reason: 'invalid workspace registry payload' };
    const raw = /** @type {Record<string, unknown>} */ (value);
    for (const key of Object.keys(raw)) {
        if (!ENVELOPE_KEYS.has(key)) return { ok: false, reason: 'invalid workspace registry payload' };
    }
    if (raw.version !== WORKSPACE_REGISTRY_STORE_VERSION) {
        return { ok: false, reason: 'invalid workspace registry payload' };
    }
    if (typeof raw.projectId !== 'string' || raw.projectId.trim() === '') {
        return { ok: false, reason: 'invalid workspace registry payload' };
    }
    if (raw.projectId !== projectId) return { ok: false, reason: 'projectId mismatch' };
    let expectedFileName = '';
    try {
        expectedFileName = storeFileNameFor({ id: projectId, kind: 'workspace' });
    } catch {
        return { ok: false, reason: 'invalid workspace registry payload' };
    }
    if (expectedFileName !== fileName) return { ok: false, reason: 'projectId mismatch' };
    if (typeof raw.revision !== 'number' || !Number.isInteger(raw.revision) || raw.revision < 1) {
        return { ok: false, reason: 'invalid workspace registry payload' };
    }
    if (typeof raw.updatedAt !== 'number' || !Number.isFinite(raw.updatedAt)) {
        return { ok: false, reason: 'invalid workspace registry payload' };
    }
    let records;
    try {
        records = normalizeRecords({ value: raw.records, projectId });
    } catch {
        return { ok: false, reason: 'invalid workspace registry payload' };
    }
    return {
        ok: true,
        envelope: {
            version: WORKSPACE_REGISTRY_STORE_VERSION,
            projectId,
            revision: raw.revision,
            updatedAt: raw.updatedAt,
            records
        }
    };
}

/**
 * @template T
 * @param {{ value: T }} arg0 -
 * @returns {T}
 */
function cloneValue({ value }) {
    return structuredClone(value);
}

/**
 * Scrub secrets when enabled, then enforce the pretty JSON byte cap.
 * @param {{ payload: WorkspaceRegistryEnvelope, scrubSecrets: boolean, maxBytes: number }} arg0 -
 * @returns {WorkspaceRegistryEnvelope}
 */
function preparePayload({ payload, scrubSecrets, maxBytes }) {
    const prepared = scrubSecrets
        ? /** @type {WorkspaceRegistryEnvelope} */ (scrubSecretsDeep({ value: payload, includeInstances: false }))
        : payload;
    const bytes = Buffer.byteLength(JSON.stringify(prepared, null, 2), 'utf8');
    if (bytes > maxBytes) {
        fail({
            message: `workspace registry payload for project "${payload.projectId}" exceeds rea_state_max_bytes (${maxBytes} bytes).`,
            option: 'rea_state_max_bytes'
        });
    }
    return prepared;
}

/**
 * File-backed workspace registry store: one atomic JSON envelope per project.
 */
export class LocalFileWorkspaceRegistryStore {
    /** @type {string} */
    #dir;
    /** @type {import('node:events').EventEmitter|null} */
    #eventEmitter;
    /** @type {boolean} */
    #scrubSecrets;
    /** @type {() => number} */
    #now;

    /**
     * @param {{
     *   dir?: string,
     *   eventEmitter?: import('node:events').EventEmitter|null,
     *   scrubSecrets?: boolean,
     *   now?: () => number
     * }} [arg0]
     */
    constructor({ dir = 'workspaces', eventEmitter = null, scrubSecrets = true, now = Date.now } = {}) {
        validateDir({ dir });
        validateEventEmitter({ eventEmitter });
        validateNow({ now });
        this.#dir = dir;
        this.#eventEmitter = eventEmitter;
        this.#scrubSecrets = scrubSecrets !== false;
        this.#now = now;
    }

    /**
     * @param {{ projectId: string }} arg0 -
     * @returns {{ filePath: string, fileName: string }}
     */
    #pathFor({ projectId }) {
        const fileName = storeFileNameFor({ id: projectId, kind: 'workspace' });
        return { filePath: join(this.#dir, fileName), fileName };
    }

    /**
     * @param {{ projectId: string|null, reason: string, path: string }} arg0 -
     * @returns {void}
     */
    #warnCorrupt({ projectId, reason, path }) {
        emitEvent({
            emitter: this.#eventEmitter,
            name: EVENTS.CLIENT.WARNING,
            payload: { code: CORRUPT_WARNING_CODE, projectId, reason, path }
        });
    }

    /**
     * @param {{ payload: WorkspaceRegistryEnvelope }} arg0 -
     * @returns {WorkspaceRegistryEnvelope}
     */
    #prepare({ payload }) {
        return preparePayload({
            payload,
            scrubSecrets: this.#scrubSecrets,
            maxBytes: LIMITS.rea_state_max_bytes
        });
    }

    /**
     * @param {{ projectId: string, filePath: string, fileName: string }} arg0 -
     * @returns {Promise<WorkspaceRegistryEnvelope|null>}
     */
    async #read({ projectId, filePath, fileName }) {
        const read = await readStoredJson({ filePath, version: WORKSPACE_REGISTRY_STORE_VERSION });
        if (read.status === 'missing') return null;
        if (read.status === 'ok') {
            const checked = validateStoredEnvelope({ value: read.value, projectId, fileName });
            if (checked.ok) return cloneValue({ value: checked.envelope });
            const safeReason = checked.reason === '' ? 'invalid workspace registry payload' : checked.reason;
            const quarantinePath = await quarantineFile({ filePath, reason: safeReason });
            this.#warnCorrupt({ projectId, reason: safeReason, path: quarantinePath });
            return null;
        }
        const safeReason = read.reason ?? read.kind ?? 'corrupt';
        const quarantinePath = await quarantineFile({ filePath, reason: safeReason });
        this.#warnCorrupt({ projectId, reason: safeReason, path: quarantinePath });
        return null;
    }

    /**
     * Replace a project's records; the store owns revision and updatedAt.
     * @param {{ projectId?: string, data?: unknown }} [arg0]
     * @returns {Promise<{ file: string, payload: WorkspaceRegistryEnvelope }>}
     */
    async save({ projectId, data } = {}) {
        const id = validateProjectId({ projectId });
        const records = parseEnvelopeInput({ value: data, projectId: id });
        const { filePath, fileName } = this.#pathFor({ projectId: id });
        return withFileLock({
            path: filePath,
            option: 'projectId',
            fn: async () => {
                const existing = await this.#read({ projectId: id, filePath, fileName });
                const payload = {
                    version: WORKSPACE_REGISTRY_STORE_VERSION,
                    projectId: id,
                    revision: (existing?.revision ?? 0) + 1,
                    updatedAt: this.#now(),
                    records
                };
                const prepared = this.#prepare({ payload });
                await writeJsonAtomic({ filePath, data: prepared });
                return { file: filePath, payload: cloneValue({ value: prepared }) };
            }
        });
    }

    /**
     * Serialized read-modify-write: `updater` receives a cloned envelope or
     * null and returns null for no write or an envelope-like object.
     * @param {{ projectId?: string, updater?: WorkspaceUpdater }} [arg0]
     * @returns {Promise<WorkspaceRegistryEnvelope|null>}
     */
    async update({ projectId, updater } = {}) {
        const id = validateProjectId({ projectId });
        if (typeof updater !== 'function') {
            fail({ message: 'update requires an updater function.', option: 'updater' });
        }
        const { filePath, fileName } = this.#pathFor({ projectId: id });
        return withFileLock({
            path: filePath,
            option: 'projectId',
            fn: async () => {
                const current = await this.#read({ projectId: id, filePath, fileName });
                /** @type {WorkspaceRegistryEnvelope|null} */
                const input = current === null ? null : cloneValue({ value: current });
                const result = await updater(input);
                if (result === null) return current === null ? null : cloneValue({ value: current });
                const records = parseEnvelopeInput({ value: result, projectId: id, rejectMismatchedProjectId: false });
                const payload = {
                    version: WORKSPACE_REGISTRY_STORE_VERSION,
                    projectId: id,
                    revision: (current?.revision ?? 0) + 1,
                    updatedAt: this.#now(),
                    records
                };
                const prepared = this.#prepare({ payload });
                await writeJsonAtomic({ filePath, data: prepared });
                return cloneValue({ value: prepared });
            }
        });
    }

    /**
     * @param {string} projectId -
     * @returns {Promise<WorkspaceRegistryEnvelope|null>}
     */
    async load(projectId) {
        const id = validateProjectId({ projectId });
        const { filePath, fileName } = this.#pathFor({ projectId: id });
        return this.#read({ projectId: id, filePath, fileName });
    }

    /**
     * Sorted unique project ids of valid files; corrupt files are quarantined
     * and skipped, non-`.json`/lock/tmp/corrupt files are ignored.
     * @returns {Promise<string[]>}
     */
    async list() {
        /** @type {Array<import('node:fs').Dirent>} */
        let entries;
        try {
            entries = await readdir(this.#dir, { withFileTypes: true });
        } catch (error) {
            if (/** @type {{ code?: string }} */ (error)?.code === 'ENOENT') return [];
            throw error;
        }
        /** @type {Set<string>} */
        const projectIds = new Set();
        for (const entry of entries) {
            if (!entry.isFile()) continue;
            if (entry.name.includes('.corrupt-') || entry.name.endsWith('.lock') || entry.name.endsWith('.tmp')) continue;
            if (!entry.name.endsWith('.json')) continue;
            const filePath = join(this.#dir, entry.name);
            const read = await readStoredJson({ filePath, version: WORKSPACE_REGISTRY_STORE_VERSION });
            if (read.status === 'missing') continue;
            if (read.status === 'ok') {
                const raw = read.value;
                const candidateProjectId = isPlainObject(raw)
                    && typeof raw.projectId === 'string'
                    && raw.projectId.trim() !== ''
                    ? raw.projectId
                    : null;
                if (candidateProjectId !== null) {
                    const checked = validateStoredEnvelope({
                        value: raw,
                        projectId: candidateProjectId,
                        fileName: entry.name
                    });
                    if (checked.ok) {
                        projectIds.add(checked.envelope.projectId);
                        continue;
                    }
                    const safeReason = checked.reason === '' ? 'invalid workspace registry payload' : checked.reason;
                    const quarantinePath = await quarantineFile({ filePath, reason: safeReason });
                    this.#warnCorrupt({ projectId: candidateProjectId, reason: safeReason, path: quarantinePath });
                    continue;
                }
                const safeReason = 'invalid workspace registry payload';
                const quarantinePath = await quarantineFile({ filePath, reason: safeReason });
                this.#warnCorrupt({ projectId: null, reason: safeReason, path: quarantinePath });
                continue;
            }
            const safeReason = read.reason ?? read.kind ?? 'corrupt';
            const data = isPlainObject(read.data) ? /** @type {Record<string, unknown>} */ (read.data) : null;
            const candidateProjectId = data !== null
                && typeof data.projectId === 'string'
                && data.projectId.trim() !== ''
                ? data.projectId
                : null;
            const quarantinePath = await quarantineFile({ filePath, reason: safeReason });
            this.#warnCorrupt({ projectId: candidateProjectId, reason: safeReason, path: quarantinePath });
        }
        return [...projectIds].sort();
    }
}

/**
 * Process-local workspace registry store with the same contract: per-project
 * serialized writes, deep copies in and out, sorted records and project list.
 */
export class InMemoryWorkspaceRegistryStore {
    /** @type {Map<string, WorkspaceRegistryEnvelope>} */
    #envelopes = new Map();
    /** @type {boolean} */
    #scrubSecrets;
    /** @type {() => number} */
    #now;
    /** @type {Map<string, Promise<void>>} */
    #tails = new Map();

    /**
     * @param {{ scrubSecrets?: boolean, now?: () => number }} [arg0]
     */
    constructor({ scrubSecrets = false, now = Date.now } = {}) {
        validateNow({ now });
        this.#scrubSecrets = scrubSecrets === true;
        this.#now = now;
    }

    /**
     * @template T
     * @param {{ projectId: string, run: () => T|Promise<T> }} arg0 -
     * @returns {Promise<T>}
     */
    async #enqueue({ projectId, run }) {
        const previous = this.#tails.get(projectId) ?? Promise.resolve();
        const task = previous.catch(() => undefined).then(run);
        const tail = task.then(() => undefined, () => undefined);
        this.#tails.set(projectId, tail);
        try {
            return await task;
        } finally {
            if (this.#tails.get(projectId) === tail) this.#tails.delete(projectId);
        }
    }

    /**
     * @param {{ payload: WorkspaceRegistryEnvelope }} arg0 -
     * @returns {WorkspaceRegistryEnvelope}
     */
    #persist({ payload }) {
        const prepared = preparePayload({
            payload,
            scrubSecrets: this.#scrubSecrets,
            maxBytes: LIMITS.rea_state_max_bytes
        });
        const stored = cloneValue({ value: prepared });
        this.#envelopes.set(stored.projectId, stored);
        return cloneValue({ value: stored });
    }

    /**
     * @param {{ projectId?: string, data?: unknown }} [arg0]
     * @returns {Promise<{ payload: WorkspaceRegistryEnvelope }>}
     */
    async save({ projectId, data } = {}) {
        const id = validateProjectId({ projectId });
        const records = parseEnvelopeInput({ value: data, projectId: id });
        return this.#enqueue({
            projectId: id,
            run: () => {
                const existing = this.#envelopes.get(id) ?? null;
                const payload = {
                    version: WORKSPACE_REGISTRY_STORE_VERSION,
                    projectId: id,
                    revision: (existing?.revision ?? 0) + 1,
                    updatedAt: this.#now(),
                    records
                };
                return { payload: this.#persist({ payload }) };
            }
        });
    }

    /**
     * @param {{ projectId?: string, updater?: WorkspaceUpdater }} [arg0]
     * @returns {Promise<WorkspaceRegistryEnvelope|null>}
     */
    async update({ projectId, updater } = {}) {
        const id = validateProjectId({ projectId });
        if (typeof updater !== 'function') {
            fail({ message: 'update requires an updater function.', option: 'updater' });
        }
        return this.#enqueue({
            projectId: id,
            run: async () => {
                const current = this.#envelopes.get(id) ?? null;
                /** @type {WorkspaceRegistryEnvelope|null} */
                const input = current === null ? null : cloneValue({ value: current });
                const result = await updater(input);
                if (result === null) return current === null ? null : cloneValue({ value: current });
                const records = parseEnvelopeInput({ value: result, projectId: id, rejectMismatchedProjectId: false });
                const payload = {
                    version: WORKSPACE_REGISTRY_STORE_VERSION,
                    projectId: id,
                    revision: (current?.revision ?? 0) + 1,
                    updatedAt: this.#now(),
                    records
                };
                return this.#persist({ payload });
            }
        });
    }

    /**
     * @param {string} projectId -
     * @returns {Promise<WorkspaceRegistryEnvelope|null>}
     */
    async load(projectId) {
        const id = validateProjectId({ projectId });
        const stored = this.#envelopes.get(id) ?? null;
        return stored === null ? null : cloneValue({ value: stored });
    }

    /** @returns {Promise<string[]>} */
    async list() {
        return [...this.#envelopes.keys()].sort();
    }
}
