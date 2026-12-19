// @ts-check
/**
 * @file SessionService — durable session identity registry, checkpoints and execution leases.
 * @version 1.0.0
 *
 * @description
 * One index-backed view of sessions, their aliases and lineage, plus delegated
 * checkpoint persistence and a lease/liveness layer over the scheduler's claim
 * store. `indexFile: null` keeps the registry in process memory only.
 *
 * `leaseDir` creates a file-backed claim store configured with `leaseStaleMs`;
 * without `claimStore` or `leaseDir` a process-memory claim store is used, which
 * coordinates only sessions sharing that store in one process.
 */

import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { isDeepStrictEqual } from 'node:util';

import { EVENTS, emitEvent } from '../core/events.mjs';
import { ConfigurationError } from '../core/errors.mjs';
import { LIMITS } from '../core/limit-config.mjs';
import { readStoredJson, writeJsonAtomic, quarantineFile } from '../support/fs-store.mjs';
import { withFileLock } from '../support/file-lock.mjs';
import { scrubSecretsDeep } from '../support/redact.mjs';
import { sdkWarn } from '../support/utils.mjs';
import { isPlainObject } from '../support/validation.mjs';

/**
 * The roles a session record may carry.
 * @type {Readonly<Record<'SESSION'|'LEAD'|'WORKER', 'session'|'lead'|'worker'>>}
 */
export const SESSION_ROLE = Object.freeze({ SESSION: 'session', LEAD: 'lead', WORKER: 'worker' });

/**
 * The lifecycle statuses a session record may carry.
 * @type {Readonly<Record<'IDLE'|'RUNNING'|'INTERRUPTED'|'COMPLETED'|'FAILED'|'ARCHIVED', 'idle'|'running'|'interrupted'|'completed'|'failed'|'archived'>>}
 */
export const SESSION_STATUS = Object.freeze({
    IDLE: 'idle',
    RUNNING: 'running',
    INTERRUPTED: 'interrupted',
    COMPLETED: 'completed',
    FAILED: 'failed',
    ARCHIVED: 'archived'
});

/** @typedef {'session'|'lead'|'worker'} SessionRole */
/** @typedef {'idle'|'running'|'interrupted'|'completed'|'failed'|'archived'} SessionStatus */

/**
 * @typedef {Object} SessionLeaseRecord
 * @property {string} leaseId
 * @property {string} owner
 * @property {string} rootRunId
 * @property {number} acquiredAt
 */

/**
 * @typedef {Object} SessionRecord
 * @property {string} id
 * @property {string} threadId
 * @property {string[]} aliases
 * @property {string|null} parentId
 * @property {string[]} lineage
 * @property {SessionRole} role
 * @property {string|null} leadId
 * @property {string|null} workspaceId
 * @property {SessionStatus} status
 * @property {unknown} outcome
 * @property {number|null} archivedAt
 * @property {number} createdAt
 * @property {number} updatedAt
 * @property {Record<string, unknown>} metadata
 * @property {number|string|null} lastRevision
 * @property {SessionLeaseRecord|null} lease
 */

/**
 * @typedef {Object} SessionLeaseHandle
 * @property {boolean} acquired
 * @property {string} key
 * @property {string} leaseId
 * @property {string} owner
 * @property {string} rootRunId
 * @property {() => boolean} isLost
 * @property {() => Promise<boolean>} check
 * @property {() => Promise<void>} release
 */

/**
 * @typedef {Object} IndexState
 * @property {Record<string, SessionRecord>} sessions
 * @property {Map<string, string>} aliases
 * @property {Record<string, string>} pendingRemovals
 */

/**
 * @typedef {Object} LeaseState
 * @property {string} sessionId
 * @property {string} key
 * @property {string} leaseId
 * @property {string} owner
 * @property {string} token
 * @property {string} rootRunId
 * @property {boolean} lost
 * @property {boolean} released
 * @property {boolean} releaseEmitted
 * @property {boolean} releaseDone
 * @property {ReturnType<typeof setInterval>|null} timer
 * @property {SessionLeaseHandle|null} handle
 */

/**
 * @typedef {Object} RemovalReservationState
 * @property {string} id
 * @property {string} threadId
 * @property {string} tokenId
 * @property {string} claimKey
 * @property {string} claimOwner
 * @property {boolean} stopped
 * @property {ReturnType<typeof setInterval>|null} timer
 */

/**
 * @typedef {Object} RemovalReservationOutcome
 * @property {'missing'|'busy'|'reserved'} status
 * @property {string} id
 * @property {string} threadId
 */

/**
 * @typedef {{ name: string, payload: Record<string, unknown> }} ServiceEvent
 */

/** @type {Set<string>} */
const ROLE_VALUES = new Set(Object.values(SESSION_ROLE));
/** @type {Set<string>} */
const STATUS_VALUES = new Set(Object.values(SESSION_STATUS));
const UPDATE_PATCH_KEYS = new Set(['status', 'outcome', 'role', 'leadId', 'workspaceId', 'metadata', 'archivedAt']);

/**
 * @template T
 * @param {{ value: T }} arg0
 * @returns {T}
 */
function cloneValue({ value }) {
    return /** @type {T} */ (structuredClone(value));
}

/**
 * @param {{ record: SessionRecord }} arg0
 * @returns {SessionRecord}
 */
function cloneRecord({ record }) {
    return cloneValue({ value: record });
}

/**
 * @param {{ values: string[] }} arg0
 * @returns {string[]}
 */
function dedupeStrings({ values }) {
    /** @type {string[]} */
    const out = [];
    for (const value of values) {
        if (!out.includes(value)) out.push(value);
    }
    return out;
}

/**
 * @param {{ value: unknown, name: string }} arg0
 * @returns {string|null}
 */
function normalizeId({ value, name }) {
    if (value === null || value === undefined) return null;
    if (typeof value !== 'string') {
        throw new ConfigurationError({ message: `${name} must be a string or null.`, options: { option: name } });
    }
    const trimmed = value.trim();
    return trimmed === '' ? null : trimmed;
}

/**
 * @param {{ value: unknown, name: string }} arg0
 * @returns {string|null}
 */
function validateOptionalId({ value, name }) {
    if (value === null || value === undefined) return null;
    if (typeof value !== 'string' || value.trim() === '') {
        throw new ConfigurationError({ message: `${name} must be a non-empty string or null.`, options: { option: name } });
    }
    return value.trim();
}

/**
 * @param {{ role: unknown }} arg0
 * @returns {SessionRole}
 */
function validateRole({ role }) {
    if (typeof role !== 'string' || !ROLE_VALUES.has(role)) {
        throw new ConfigurationError({ message: `Unknown session role '${String(role)}'.`, options: { option: 'role' } });
    }
    return /** @type {SessionRole} */ (role);
}

/**
 * @param {{ status: unknown }} arg0
 * @returns {SessionStatus}
 */
function validateStatus({ status }) {
    if (typeof status !== 'string' || !STATUS_VALUES.has(status)) {
        throw new ConfigurationError({ message: `Unknown session status '${String(status)}'.`, options: { option: 'status' } });
    }
    return /** @type {SessionStatus} */ (status);
}

/**
 * @param {{ value: unknown }} arg0
 * @returns {Record<string, unknown>}
 */
function validateMetadata({ value }) {
    if (value === undefined) return {};
    if (!isPlainObject(value)) {
        throw new ConfigurationError({ message: 'metadata must be a plain object.', options: { option: 'metadata' } });
    }
    return cloneValue({ value: /** @type {Record<string, unknown>} */ (value) });
}

/**
 * @param {{ value: unknown }} arg0
 * @returns {string[]}
 */
function validateAliases({ value }) {
    if (value === undefined) return [];
    if (!Array.isArray(value)) {
        throw new ConfigurationError({ message: 'aliases must be an array of non-empty strings.', options: { option: 'alias' } });
    }
    /** @type {string[]} */
    const out = [];
    for (const alias of value) {
        if (typeof alias !== 'string' || alias.trim() === '') {
            throw new ConfigurationError({ message: 'alias must be a non-empty string.', options: { option: 'alias' } });
        }
        out.push(alias.trim());
    }
    return out;
}

/**
 * @param {{ value: unknown }} arg0
 * @returns {boolean}
 */
function isIndexEnvelope({ value }) {
    if (!isPlainObject(value)) return false;
    const envelope = /** @type {Record<string, unknown>} */ (value);
    if (envelope.version !== 1) return false;
    if (envelope.updatedAt !== undefined && typeof envelope.updatedAt !== 'string') return false;
    return isPlainObject(envelope.sessions);
}

/**
 * Splits a pending-removal marker into its tokens. Legacy single-token markers
 * parse to one token; empty segments are ignored. Legacy arbitrary tokens stay
 * valid alongside structured `rm1.<uuid>.<expiresAtEpochMs>` tokens.
 * @param {{ marker: string|undefined }} arg0
 * @returns {string[]}
 */
function parseRemovalTokens({ marker }) {
    if (typeof marker !== 'string') return [];
    return marker.split(',').filter((token) => token.trim() !== '');
}

/**
 * Parses one removal token. Surrounding whitespace is ignored for
 * classification; `parseRemovalTokens` still returns the raw token. Valid
 * structured tokens carry a safe non-negative integer expiry; legacy arbitrary
 * tokens (outside the `rm1` namespace) parse with `legacy: true` and never
 * expire. Malformed tokens in the `rm1` namespace parse with `tokenId: null,
 * legacy: false` so they neither block leases nor duplicate removes and are
 * silently cleaned by `recover()`.
 * @param {{ token: string }} arg0
 * @returns {{ tokenId: string|null, expiresAt: number|null, legacy: boolean }}
 */
function parseRemovalToken({ token }) {
    const trimmed = token.trim();
    if (!trimmed.startsWith('rm1.') && trimmed !== 'rm1') {
        return { tokenId: null, expiresAt: null, legacy: true };
    }
    const parts = trimmed.split('.');
    if (parts.length !== 3 || parts[0] !== 'rm1' || parts[1] === '' || /\s/.test(parts[1])) {
        return { tokenId: null, expiresAt: null, legacy: false };
    }
    const expiryRaw = parts[2];
    if (!/^\d+$/.test(expiryRaw)) return { tokenId: null, expiresAt: null, legacy: false };
    const expiresAt = Number(expiryRaw);
    if (!Number.isSafeInteger(expiresAt)) return { tokenId: null, expiresAt: null, legacy: false };
    return { tokenId: parts[1], expiresAt, legacy: false };
}

/**
 * @param {{ tokenId: string, expiresAt: number }} arg0
 * @returns {string}
 */
function formatRemovalToken({ tokenId, expiresAt }) {
    return `rm1.${tokenId}.${expiresAt}`;
}

/**
 * Whether any token in a marker still blocks leases: a structured token with
 * an unexpired timestamp or any legacy non-expiring token.
 * @param {{ marker: string|undefined, now: number }} arg0
 * @returns {boolean}
 */
function hasActivePendingRemoval({ marker, now }) {
    for (const token of parseRemovalTokens({ marker })) {
        const parsed = parseRemovalToken({ token });
        if (parsed.legacy) return true;
        if (parsed.tokenId !== null && parsed.expiresAt !== null && parsed.expiresAt > now) return true;
    }
    return false;
}

/**
 * Whether a marker has an unexpired structured token. Used by `remove()` to
 * deny duplicate single-owner reservations; legacy tokens are taken over.
 * @param {{ marker: string|undefined, now: number }} arg0
 * @returns {boolean}
 */
function hasActiveStructuredRemoval({ marker, now }) {
    for (const token of parseRemovalTokens({ marker })) {
        const parsed = parseRemovalToken({ token });
        if (parsed.tokenId !== null && parsed.expiresAt !== null && parsed.expiresAt > now) return true;
    }
    return false;
}

/**
 * Drops one structured token id from a marker in place. Returns true when the
 * marker changed; a legacy or foreign token is left untouched.
 * @param {{ pendingRemovals: Record<string, string>, id: string, tokenId: string }} arg0
 * @returns {boolean}
 */
function dropRemovalToken({ pendingRemovals, id, tokenId }) {
    const marker = pendingRemovals[id];
    if (marker === undefined) return false;
    const tokens = parseRemovalTokens({ marker });
    const remaining = tokens.filter((token) => parseRemovalToken({ token }).tokenId !== tokenId);
    if (remaining.length === tokens.length) return false;
    if (remaining.length === 0) delete pendingRemovals[id];
    else pendingRemovals[id] = remaining.join(',');
    return true;
}

/**
 * Normalizes the optional envelope-level `pendingRemovals` map. Missing means empty;
 * values are non-empty marker strings holding one or more comma-separated tokens
 * (legacy arbitrary tokens or structured `rm1.<uuid>.<expiresAtEpochMs>` tokens).
 * Malformed maps return null so the caller quarantines the index (M-12).
 * @param {{ value: unknown }} arg0
 * @returns {Record<string, string>|null}
 */
function normalizePendingRemovals({ value }) {
    if (value === undefined) return {};
    if (!isPlainObject(value)) return null;
    const raw = /** @type {Record<string, unknown>} */ (value);
    /** @type {Record<string, string>} */
    const out = {};
    for (const [key, token] of Object.entries(raw)) {
        if (key.trim() === '') return null;
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') return null;
        if (typeof token !== 'string' || token.trim() === '') return null;
        out[key] = token;
    }
    return out;
}

/**
 * @param {{ value: unknown }} arg0
 * @returns {SessionRecord|null}
 */
function normalizeLoadedRecord({ value }) {
    if (!isPlainObject(value)) return null;
    const raw = /** @type {Record<string, unknown>} */ (value);
    if (typeof raw.id !== 'string' || raw.id.trim() === '') return null;
    if (typeof raw.threadId !== 'string' || raw.threadId.trim() === '') return null;
    const id = raw.id.trim();
    const threadId = raw.threadId.trim();

    /** @type {string[]} */
    let rawAliases = [];
    if (raw.aliases !== undefined) {
        if (!Array.isArray(raw.aliases)) return null;
        for (const alias of raw.aliases) {
            if (typeof alias !== 'string' || alias.trim() === '') return null;
            rawAliases.push(alias.trim());
        }
    }

    /** @type {string[]} */
    let lineage = [];
    if (raw.lineage !== undefined) {
        if (!Array.isArray(raw.lineage)) return null;
        for (const entry of raw.lineage) {
            if (typeof entry !== 'string') return null;
            lineage.push(entry);
        }
    }

    const role = raw.role === undefined ? SESSION_ROLE.SESSION : raw.role;
    if (typeof role !== 'string' || !ROLE_VALUES.has(role)) return null;
    const status = raw.status === undefined ? SESSION_STATUS.IDLE : raw.status;
    if (typeof status !== 'string' || !STATUS_VALUES.has(status)) return null;

    /** @param {{value: unknown, name: string}} arg0 @returns {string|null|undefined} */
    const optionalString = ({ value: field, name }) => {
        if (field === undefined) return null;
        if (field === null) return null;
        if (typeof field !== 'string') return undefined;
        const trimmed = field.trim();
        return trimmed === '' ? null : trimmed;
    };
    const parentId = optionalString({ value: raw.parentId, name: 'parentId' });
    const leadId = optionalString({ value: raw.leadId, name: 'leadId' });
    const workspaceId = optionalString({ value: raw.workspaceId, name: 'workspaceId' });
    if (parentId === undefined || leadId === undefined || workspaceId === undefined) return null;

    let metadata = {};
    if (raw.metadata !== undefined) {
        if (!isPlainObject(raw.metadata)) return null;
        metadata = cloneValue({ value: /** @type {Record<string, unknown>} */ (raw.metadata) });
    }

    const createdAt = raw.createdAt === undefined ? 0 : raw.createdAt;
    const updatedAt = raw.updatedAt === undefined ? 0 : raw.updatedAt;
    if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) return null;
    if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) return null;
    const archivedAt = raw.archivedAt === undefined || raw.archivedAt === null ? null : raw.archivedAt;
    if (archivedAt !== null && (typeof archivedAt !== 'number' || !Number.isFinite(archivedAt))) return null;

    let lastRevision = raw.lastRevision === undefined ? null : raw.lastRevision;
    if (lastRevision !== null && typeof lastRevision !== 'number' && typeof lastRevision !== 'string') return null;

    /** @type {SessionLeaseRecord|null} */
    let lease = null;
    if (raw.lease !== undefined && raw.lease !== null) {
        if (!isPlainObject(raw.lease)) return null;
        const rawLease = /** @type {Record<string, unknown>} */ (raw.lease);
        if (typeof rawLease.leaseId !== 'string' || typeof rawLease.owner !== 'string' || typeof rawLease.rootRunId !== 'string' || typeof rawLease.acquiredAt !== 'number') {
            return null;
        }
        lease = {
            leaseId: rawLease.leaseId,
            owner: rawLease.owner,
            rootRunId: rawLease.rootRunId,
            acquiredAt: rawLease.acquiredAt
        };
    }

    let outcome = null;
    if (raw.outcome !== undefined) {
        try {
            outcome = cloneValue({ value: raw.outcome });
        } catch {
            return null;
        }
    }

    return {
        id,
        threadId,
        aliases: dedupeStrings({ values: [id, threadId, ...rawAliases] }),
        parentId,
        lineage,
        role: /** @type {SessionRole} */ (role),
        leadId,
        workspaceId,
        status: /** @type {SessionStatus} */ (status),
        outcome,
        archivedAt,
        createdAt,
        updatedAt,
        metadata,
        lastRevision,
        lease
    };
}

/**
 * @param {{ sessions: Record<string, SessionRecord> }} arg0
 * @returns {Map<string, string>}
 */
function rebuildAliases({ sessions }) {
    /** @type {Map<string, string>} */
    const aliases = new Map();
    for (const record of Object.values(sessions)) {
        const names = dedupeStrings({ values: [record.id, record.threadId, ...record.aliases] });
        for (const name of names) {
            const owner = aliases.get(name);
            if (owner !== undefined && owner !== record.id) {
                throw new ConfigurationError({
                    message: `Session alias '${name}' is owned by both '${owner}' and '${record.id}'.`,
                    options: { option: 'alias' }
                });
            }
            aliases.set(name, record.id);
        }
    }
    return aliases;
}

/**
 * @param {{ sessions: Record<string, SessionRecord> }} arg0
 * @returns {SessionRecord[]}
 */
function sortedRecords({ sessions }) {
    const records = Object.values(sessions);
    records.sort((a, b) => {
        if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    return records;
}

/**
 * @param {{ result: unknown }} arg0
 * @returns {number|string|null}
 */
function revisionFromSaveResult({ result }) {
    if (!result || typeof result !== 'object') return null;
    const r = /** @type {Record<string, unknown>} */ (result);
    const payload = isPlainObject(r.payload) ? /** @type {Record<string, unknown>} */ (r.payload) : null;
    const value = r.revision ?? r.updatedAt ?? payload?.revision ?? payload?.updatedAt;
    if (typeof value === 'number' || typeof value === 'string') return value;
    return null;
}

/**
 * @param {{ result: unknown }} arg0
 * @returns {number|string|null}
 */
function revisionFromPayload({ result }) {
    if (!result || typeof result !== 'object') return null;
    const r = /** @type {Record<string, unknown>} */ (result);
    const payload = isPlainObject(r.payload) ? /** @type {Record<string, unknown>} */ (r.payload) : null;
    const value = payload?.revision ?? payload?.updatedAt;
    if (typeof value === 'number' || typeof value === 'string') return value;
    return null;
}

/**
 * @param {{ metadata: Record<string, unknown>, outcome?: unknown }} arg0
 */
function scrubRecordSecrets({ metadata, outcome = undefined }) {
    return {
        metadata: /** @type {Record<string, unknown>} */ (scrubSecretsDeep({ value: metadata })),
        outcome: outcome !== null && typeof outcome === 'object' ? scrubSecretsDeep({ value: outcome }) : outcome
    };
}

export class SessionService {
    /** @type {string|null} */
    #indexFile;
    /** @type {import('./sessions.mjs').SessionStore|null} */
    #sessionStore;
    /** @type {import('./inbox-store.mjs').InboxStore|null} */
    #inboxStore;
    /** @type {import('./scheduler/claims.mjs').ClaimStore|null} */
    #claimStore = null;
    /** @type {Promise<import('./scheduler/claims.mjs').ClaimStore>|null} */
    #claimStorePromise = null;
    /** @type {string|null} */
    #leaseDir;
    /** @type {import('node:events').EventEmitter|null} */
    #eventEmitter;
    /** @type {() => number} */
    #now;
    /** @type {number} */
    #leaseStaleMs;
    /** @type {number} */
    #leaseRenewMs;
    /** @type {boolean} */
    #cleanupCheckpointsOnRemove;
    /** @type {Record<string, SessionRecord>} */
    #memorySessions = {};
    /** @type {Record<string, string>} */
    #memoryPendingRemovals = {};
    /** @type {Promise<void>} */
    #tail = Promise.resolve();
    /** @type {Promise<void>|null} */
    #readyPromise = null;
    /** @type {Map<string, LeaseState>} */
    #leaseStates = new Map();

    /**
     * @param {{
     *   indexFile?: string|null,
     *   sessionStore?: import('./sessions.mjs').SessionStore|null,
     *   inboxStore?: import('./inbox-store.mjs').InboxStore|null,
     *   claimStore?: import('./scheduler/claims.mjs').ClaimStore|null,
     *   leaseDir?: string|null,
     *   eventEmitter?: import('node:events').EventEmitter|null,
     *   now?: () => number,
     *   leaseStaleMs?: number,
     *   leaseRenewMs?: number,
     *   cleanupCheckpointsOnRemove?: boolean
     * }} [arg0]
     */
    constructor({
        indexFile = 'sessions/index.json',
        sessionStore = null,
        inboxStore = null,
        claimStore = null,
        leaseDir = null,
        eventEmitter = null,
        now = Date.now,
        leaseStaleMs = LIMITS.session_lease_stale_ms,
        leaseRenewMs = LIMITS.session_lease_renew_ms,
        cleanupCheckpointsOnRemove = false
    } = {}) {
        if (indexFile !== null && (typeof indexFile !== 'string' || indexFile.trim() === '')) {
            throw new ConfigurationError({ message: 'indexFile must be a non-empty string or null.', options: { option: 'indexFile' } });
        }
        if (typeof now !== 'function') {
            throw new ConfigurationError({ message: 'now must be a function.', options: { option: 'now' } });
        }
        if (typeof leaseStaleMs !== 'number' || !Number.isFinite(leaseStaleMs) || leaseStaleMs <= 0) {
            throw new ConfigurationError({ message: 'leaseStaleMs must be a finite positive number.', options: { option: 'leaseStaleMs' } });
        }
        if (typeof leaseRenewMs !== 'number' || !Number.isFinite(leaseRenewMs) || leaseRenewMs <= 0) {
            throw new ConfigurationError({ message: 'leaseRenewMs must be a finite positive number.', options: { option: 'leaseRenewMs' } });
        }
        if (typeof cleanupCheckpointsOnRemove !== 'boolean') {
            throw new ConfigurationError({ message: 'cleanupCheckpointsOnRemove must be a boolean.', options: { option: 'cleanupCheckpointsOnRemove' } });
        }
        if (sessionStore !== null && (typeof sessionStore.save !== 'function' || typeof sessionStore.load !== 'function')) {
            throw new ConfigurationError({ message: 'sessionStore must expose save and load functions.', options: { option: 'sessionStore' } });
        }
        if (inboxStore !== null && (typeof inboxStore.load !== 'function' || typeof inboxStore.save !== 'function')) {
            throw new ConfigurationError({ message: 'inboxStore must expose load and save functions.', options: { option: 'inboxStore' } });
        }
        if (claimStore !== null && (typeof claimStore.acquire !== 'function' || typeof claimStore.release !== 'function' || typeof claimStore.isClaimed !== 'function' || typeof claimStore.list !== 'function')) {
            throw new ConfigurationError({ message: 'claimStore must expose acquire, release, isClaimed and list.', options: { option: 'claimStore' } });
        }
        if (eventEmitter !== null && typeof eventEmitter.emit !== 'function') {
            throw new ConfigurationError({ message: 'eventEmitter must expose emit or be null.', options: { option: 'eventEmitter' } });
        }
        if (leaseDir !== null && (typeof leaseDir !== 'string' || leaseDir.trim() === '')) {
            throw new ConfigurationError({ message: 'leaseDir must be a non-empty string or null.', options: { option: 'leaseDir' } });
        }

        this.#indexFile = indexFile;
        this.#sessionStore = sessionStore;
        this.#inboxStore = inboxStore;
        this.#eventEmitter = eventEmitter;
        this.#now = now;
        this.#leaseStaleMs = leaseStaleMs;
        this.#leaseRenewMs = leaseRenewMs;
        this.#leaseDir = leaseDir;
        this.#cleanupCheckpointsOnRemove = cleanupCheckpointsOnRemove;
        if (claimStore !== null) this.#claimStore = claimStore;
    }

    /** @returns {Promise<import('./scheduler/claims.mjs').ClaimStore>} */
    async #ensureClaimStore() {
        if (this.#claimStore !== null) return this.#claimStore;
        if (this.#claimStorePromise === null) {
            this.#claimStorePromise = import('./scheduler/claims.mjs').then(({ createFileClaimStore, createMemoryClaimStore }) => {
                const store = this.#leaseDir !== null
                    ? createFileClaimStore({ dir: this.#leaseDir, staleMs: this.#leaseStaleMs, now: this.#now })
                    : createMemoryClaimStore();
                this.#claimStore = store;
                return store;
            });
        }
        try {
            return await this.#claimStorePromise;
        } catch (err) {
            this.#claimStorePromise = null;
            throw err;
        }
    }

    /** @returns {Promise<void>} */
    async ready() {
        if (this.#readyPromise !== null) {
            await this.#readyPromise;
            return;
        }
        const run = this.#locked({ fn: async () => { await this.#readIndexLocked(); } });
        this.#readyPromise = run.catch((err) => {
            this.#readyPromise = null;
            throw err;
        });
        await this.#readyPromise;
    }

    /** @returns {boolean} */
    hasSessionStore() {
        return this.#sessionStore !== null;
    }

    /**
     * Whether this service is configured with the exact given session store.
     * Non-object arguments (null, primitives, arrays) safely return false.
     * @param {unknown} [arg0]
     * @returns {boolean}
     */
    usesSessionStore(arg0 = {}) {
        const store = isPlainObject(arg0) ? /** @type {Record<string, unknown>} */ (arg0).store : undefined;
        return this.#sessionStore !== null && this.#sessionStore === store;
    }

    /**
     * Best-effort checkpoint cleanup after a successful removal. Never changes
     * the removal result; a failure is warned and left to host cleanup/retry.
     * @param {{ threadId: string }} arg0
     * @returns {Promise<void>}
     */
    async #cleanupRemovedCheckpoint({ threadId }) {
        if (!this.#cleanupCheckpointsOnRemove) return;
        const store = this.#sessionStore;
        if (!store || typeof store.remove !== 'function') return;
        try {
            await store.remove({ threadId });
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            sdkWarn({ prefix: 'SessionService', args: [`Failed to remove checkpoint for thread '${threadId}': ${message}`] });
        }
    }

    /**
     * @template T
     * @param {{ fn: () => Promise<T>|T }} arg0
     * @returns {Promise<T>}
     */
    async #locked({ fn }) {
        if (this.#indexFile === null) {
            const prev = this.#tail;
            const run = prev.then(fn, fn);
            this.#tail = run.then(() => {}, () => {});
            return run;
        }
        return withFileLock({ path: this.#indexFile, option: 'indexFile', fn });
    }

    /**
     * @returns {Promise<IndexState>}
     */
    async #readIndexLocked() {
        if (this.#indexFile === null) {
            /** @type {Record<string, SessionRecord>} */
            const sessions = {};
            for (const [id, record] of Object.entries(this.#memorySessions)) {
                sessions[id] = cloneRecord({ record });
            }
            return {
                sessions,
                aliases: rebuildAliases({ sessions }),
                pendingRemovals: { ...this.#memoryPendingRemovals }
            };
        }
        const filePath = /** @type {string} */ (this.#indexFile);
        const read = await readStoredJson({ filePath });
        if (read.status === 'missing') return { sessions: {}, aliases: new Map(), pendingRemovals: {} };
        if (read.status !== 'ok') {
            await this.#quarantineCorrupt({ filePath, reason: read.reason ?? read.kind ?? 'corrupt' });
            return { sessions: {}, aliases: new Map(), pendingRemovals: {} };
        }
        if (!isIndexEnvelope({ value: read.value })) {
            await this.#quarantineCorrupt({ filePath, reason: 'invalid index envelope' });
            return { sessions: {}, aliases: new Map(), pendingRemovals: {} };
        }
        const envelope = /** @type {Record<string, unknown>} */ (read.value);
        const rawSessions = /** @type {Record<string, unknown>} */ (envelope.sessions);
        /** @type {Record<string, SessionRecord>} */
        const sessions = {};
        for (const raw of Object.values(rawSessions)) {
            const record = normalizeLoadedRecord({ value: raw });
            if (record === null) {
                await this.#quarantineCorrupt({ filePath, reason: 'invalid session record' });
                return { sessions: {}, aliases: new Map(), pendingRemovals: {} };
            }
            sessions[record.id] = record;
        }
        const pendingRemovals = normalizePendingRemovals({ value: envelope.pendingRemovals });
        if (pendingRemovals === null) {
            await this.#quarantineCorrupt({ filePath, reason: 'invalid pending removals' });
            return { sessions: {}, aliases: new Map(), pendingRemovals: {} };
        }
        const aliases = rebuildAliases({ sessions });
        return { sessions, aliases, pendingRemovals };
    }

    /**
     * @param {{ filePath: string, reason: string }} arg0
     * @returns {Promise<void>}
     */
    async #quarantineCorrupt({ filePath, reason }) {
        const path = await quarantineFile({ filePath, reason });
        sdkWarn({ prefix: 'SessionService', args: [`Session index '${filePath}' is corrupt (${reason}); quarantined to '${path}' and treated as empty.`] });
        emitEvent({
            emitter: this.#eventEmitter,
            name: EVENTS.CLIENT.WARNING,
            payload: {
                code: 'SESSION_INDEX_CORRUPT',
                file: filePath,
                path,
                message: `Session index is corrupt (${reason}); quarantined.`
            }
        });
    }

    /**
     * @param {{ index: IndexState }} arg0
     * @returns {Promise<void>}
     */
    async #commitIndex({ index }) {
        for (const record of Object.values(index.sessions)) {
            const scrubbed = scrubRecordSecrets({ metadata: record.metadata, outcome: record.outcome });
            record.metadata = scrubbed.metadata;
            record.outcome = scrubbed.outcome;
        }
        /** @type {Record<string, unknown>} */
        const envelope = {
            version: 1,
            updatedAt: new Date(this.#now()).toISOString(),
            sessions: index.sessions
        };
        if (Object.keys(index.pendingRemovals).length > 0) envelope.pendingRemovals = index.pendingRemovals;
        const serialized = JSON.stringify(envelope, null, 2);
        const maxBytes = LIMITS.rea_state_max_bytes;
        if (Buffer.byteLength(serialized, 'utf8') > maxBytes) {
            throw new ConfigurationError({
                message: `Session index exceeds rea_state_max_bytes (${maxBytes} bytes).`,
                options: { option: 'rea_state_max_bytes' }
            });
        }
        if (this.#indexFile === null) {
            this.#memorySessions = index.sessions;
            this.#memoryPendingRemovals = index.pendingRemovals;
            return;
        }
        await writeJsonAtomic({ filePath: this.#indexFile, data: envelope });
    }

    /**
     * @template T
     * @param {{ fn: (arg0: { index: IndexState, events: ServiceEvent[] }) => Promise<T>|T }} arg0
     * @returns {Promise<T>}
     */
    async #runMutation({ fn }) {
        /** @type {ServiceEvent[]} */
        const events = [];
        const result = await this.#locked({
            fn: async () => {
                const index = await this.#readIndexLocked();
                return fn({ index, events });
            }
        });
        for (const event of events) {
            emitEvent({ emitter: this.#eventEmitter, name: event.name, payload: event.payload });
        }
        return result;
    }

    /**
     * @template T
     * @param {{ fn: (arg0: { index: IndexState }) => Promise<T>|T }} arg0
     * @returns {Promise<T>}
     */
    async #runRead({ fn }) {
        return this.#locked({
            fn: async () => {
                const index = await this.#readIndexLocked();
                return fn({ index });
            }
        });
    }

    /**
     * @param {{ index: IndexState, sessionId?: string|null }} arg0
     * @returns {SessionRecord}
     */
    #requireRecord({ index, sessionId }) {
        const id = normalizeId({ value: sessionId, name: 'sessionId' });
        const recordId = id === null ? undefined : index.aliases.get(id);
        const record = recordId === undefined ? undefined : index.sessions[recordId];
        if (!record) {
            throw new ConfigurationError({ message: `Unknown session '${String(sessionId)}'.`, options: { option: 'sessionId' } });
        }
        return record;
    }

    /**
     * @param {{ record: SessionRecord, forced: boolean }} arg0
     * @returns {void}
     */
    #assertRemovable({ record, forced }) {
        if (record.lease !== null) {
            throw new ConfigurationError({ message: `Session '${record.id}' still has an active lease.`, options: { option: 'lease' } });
        }
        if (record.status !== SESSION_STATUS.ARCHIVED && !forced) {
            throw new ConfigurationError({ message: `Session '${record.id}' must be archived before removal.`, options: { option: 'archived' } });
        }
    }

    /**
     * @param {{
     *   index: IndexState,
     *   events: ServiceEvent[],
     *   id: string,
     *   threadId: string,
     *   parentId: string|null,
     *   role: SessionRole,
     *   leadInput: string|null|undefined,
     *   workspaceId: string|null,
     *   metadata: Record<string, unknown>,
     *   aliases: string[]
     * }} arg0
     * @returns {Promise<SessionRecord>}
     */
    async #createRecordInDraft({ index, events, id, threadId, parentId, role, leadInput, workspaceId, metadata, aliases }) {
        for (const alias of aliases) {
            const owner = index.aliases.get(alias);
            if (owner !== undefined && owner !== id) {
                throw new ConfigurationError({ message: `Session alias '${alias}' is already owned by '${owner}'.`, options: { option: 'alias' } });
            }
        }
        /** @type {SessionRecord|null} */
        let parent = null;
        if (parentId !== null) {
            const owner = index.aliases.get(parentId);
            parent = owner === undefined ? null : index.sessions[owner] ?? null;
            if (!parent) {
                throw new ConfigurationError({ message: `Unknown parent session '${parentId}'.`, options: { option: 'parentId' } });
            }
        }
        const resolvedLead = leadInput === undefined ? (parent ? parent.leadId : null) : leadInput;
        const at = this.#now();
        /** @type {SessionRecord} */
        const record = {
            id,
            threadId,
            aliases: dedupeStrings({ values: [id, threadId, ...aliases] }),
            parentId: parent ? parent.id : null,
            lineage: parent ? [...parent.lineage, parent.id] : [],
            role,
            leadId: resolvedLead,
            workspaceId,
            status: SESSION_STATUS.IDLE,
            outcome: null,
            archivedAt: null,
            createdAt: at,
            updatedAt: at,
            metadata,
            lastRevision: null,
            lease: null
        };
        index.sessions[id] = record;
        for (const alias of record.aliases) index.aliases.set(alias, id);
        await this.#commitIndex({ index });
        events.push({
            name: EVENTS.SESSION.SERVICE_CREATED,
            payload: {
                sessionId: record.id,
                threadId: record.threadId,
                role: record.role,
                parentId: record.parentId,
                leadId: record.leadId,
                workspaceId: record.workspaceId
            }
        });
        return cloneRecord({ record });
    }

    /**
     * @param {{
     *   sessionId?: string|null,
     *   threadId?: string|null,
     *   parentId?: string|null,
     *   role?: SessionRole,
     *   leadId?: string|null,
     *   workspaceId?: string|null,
     *   metadata?: Record<string, unknown>,
     *   aliases?: string[]
     * }} [arg0]
     * @returns {Promise<SessionRecord>}
     */
    async create({
        sessionId = null,
        threadId = null,
        parentId = null,
        role = SESSION_ROLE.SESSION,
        leadId = undefined,
        workspaceId = null,
        metadata = {},
        aliases = []
    } = {}) {
        const sid = normalizeId({ value: sessionId, name: 'sessionId' });
        const tid = normalizeId({ value: threadId, name: 'threadId' });
        const pid = normalizeId({ value: parentId, name: 'parentId' });
        const validRole = validateRole({ role });
        const leadInput = leadId === undefined ? undefined : validateOptionalId({ value: leadId, name: 'leadId' });
        const ws = validateOptionalId({ value: workspaceId, name: 'workspaceId' });
        const meta = validateMetadata({ value: metadata });
        const aliasList = validateAliases({ value: aliases });

        return this.#runMutation({
            fn: async ({ index, events }) => {
                const id = sid ?? tid ?? randomUUID();
                const thr = tid ?? id;
                if (sid !== null && index.aliases.has(sid)) {
                    throw new ConfigurationError({ message: `Session '${sid}' already exists.`, options: { option: 'sessionId' } });
                }
                if (tid !== null && index.aliases.has(tid)) {
                    throw new ConfigurationError({ message: `Thread '${tid}' already exists.`, options: { option: 'threadId' } });
                }
                if (index.aliases.has(id)) {
                    throw new ConfigurationError({ message: `Session identifier '${id}' is already in use.`, options: { option: sid !== null ? 'sessionId' : 'threadId' } });
                }
                if (index.aliases.has(thr)) {
                    throw new ConfigurationError({ message: `Thread identifier '${thr}' is already in use.`, options: { option: tid !== null ? 'threadId' : 'sessionId' } });
                }
                return this.#createRecordInDraft({
                    index,
                    events,
                    id,
                    threadId: thr,
                    parentId: pid,
                    role: validRole,
                    leadInput,
                    workspaceId: ws,
                    metadata: meta,
                    aliases: aliasList
                });
            }
        });
    }

    /**
     * @param {{
     *   sessionId?: string|null,
     *   threadId?: string|null,
     *   parentId?: string|null,
     *   role?: SessionRole,
     *   leadId?: string|null,
     *   workspaceId?: string|null,
     *   metadata?: Record<string, unknown>,
     *   aliases?: string[]
     * }} [arg0]
     * @returns {Promise<SessionRecord>}
     */
    async ensureSession({
        sessionId = null,
        threadId = null,
        parentId = null,
        role = SESSION_ROLE.SESSION,
        leadId = undefined,
        workspaceId = null,
        metadata = {},
        aliases = []
    } = {}) {
        const sid = normalizeId({ value: sessionId, name: 'sessionId' });
        const tid = normalizeId({ value: threadId, name: 'threadId' });
        const pid = normalizeId({ value: parentId, name: 'parentId' });
        const validRole = validateRole({ role });
        const leadInput = leadId === undefined ? undefined : validateOptionalId({ value: leadId, name: 'leadId' });
        const ws = validateOptionalId({ value: workspaceId, name: 'workspaceId' });
        const meta = validateMetadata({ value: metadata });
        const aliasList = validateAliases({ value: aliases });

        return this.#runMutation({
            fn: async ({ index, events }) => {
                const byThread = tid === null ? null : index.aliases.get(tid) ?? null;
                const byId = sid === null ? null : index.aliases.get(sid) ?? null;

                if (byThread !== null && byId !== null && byThread !== byId) {
                    throw new ConfigurationError({
                        message: `sessionId '${sid}' and threadId '${tid}' resolve to different sessions.`,
                        options: { option: 'identity_conflict' }
                    });
                }

                const existingId = byThread ?? byId;
                if (existingId !== null) {
                    const record = index.sessions[existingId];
                    /** @type {string[]} */
                    const candidates = [...aliasList];
                    /** @type {string|null} */
                    let lastKnown = null;
                    if (byThread !== null && byId === null && sid !== null) {
                        candidates.push(sid);
                        lastKnown = sid;
                    } else if (byId !== null && byThread === null && tid !== null) {
                        candidates.push(tid);
                    }
                    for (const alias of candidates) {
                        const owner = index.aliases.get(alias);
                        if (owner !== undefined && owner !== record.id) {
                            throw new ConfigurationError({ message: `Session alias '${alias}' is already owned by '${owner}'.`, options: { option: 'alias' } });
                        }
                    }
                    const nextAliases = dedupeStrings({ values: [...record.aliases, ...candidates] });
                    const nextMetadata = { ...record.metadata, ...meta };
                    if (lastKnown !== null) nextMetadata.lastKnownSessionId = lastKnown;
                    /** @type {string[]} */
                    const fields = [];
                    if (!isDeepStrictEqual(nextAliases, record.aliases)) {
                        record.aliases = nextAliases;
                        fields.push('aliases');
                    }
                    if (!isDeepStrictEqual(nextMetadata, record.metadata)) {
                        record.metadata = nextMetadata;
                        fields.push('metadata');
                    }
                    if (fields.length > 0) {
                        for (const alias of record.aliases) index.aliases.set(alias, record.id);
                        record.updatedAt = this.#now();
                        await this.#commitIndex({ index });
                        /** @type {Record<string, unknown>} */
                        const payload = { sessionId: record.id, fields };
                        if (fields.includes('aliases') || lastKnown !== null) payload.reason = 'ensure_alias';
                        events.push({ name: EVENTS.SESSION.SERVICE_UPDATED, payload });
                    }
                    return cloneRecord({ record });
                }

                const id = sid ?? tid ?? randomUUID();
                const thr = tid ?? id;
                return this.#createRecordInDraft({
                    index,
                    events,
                    id,
                    threadId: thr,
                    parentId: pid,
                    role: validRole,
                    leadInput,
                    workspaceId: ws,
                    metadata: meta,
                    aliases: aliasList
                });
            }
        });
    }

    /**
     * @param {{ sessionId?: string|null, threadId?: string|null, alias?: string|null }} [arg0]
     * @returns {Promise<SessionRecord|null>}
     */
    async get({ sessionId = null, threadId = null, alias = null } = {}) {
        const sid = normalizeId({ value: sessionId, name: 'sessionId' });
        const tid = normalizeId({ value: threadId, name: 'threadId' });
        const al = normalizeId({ value: alias, name: 'alias' });
        return this.#runRead({
            fn: ({ index }) => {
                /** @type {Set<string>} */
                const ids = new Set();
                for (const selector of [sid, tid, al]) {
                    if (selector === null) continue;
                    const owner = index.aliases.get(selector);
                    if (owner !== undefined && index.sessions[owner]) ids.add(owner);
                }
                if (ids.size > 1) {
                    throw new ConfigurationError({ message: 'Session selectors resolve to different records.', options: { option: 'identity_conflict' } });
                }
                const id = [...ids][0];
                if (id === undefined) return null;
                return cloneRecord({ record: index.sessions[id] });
            }
        });
    }

    /**
     * @param {{ sessionId?: string|null, threadId?: string|null, alias?: string|null }} [arg0]
     * @returns {Promise<string|null>}
     */
    async resolveId({ sessionId = null, threadId = null, alias = null } = {}) {
        const record = await this.get({ sessionId, threadId, alias });
        return record ? record.id : null;
    }

    /**
     * @param {{
     *   parentId?: string|null,
     *   leadId?: string|null,
     *   workspaceId?: string|null,
     *   role?: SessionRole,
     *   status?: SessionStatus,
     *   includeArchived?: boolean
     * }} [arg0]
     * @returns {Promise<SessionRecord[]>}
     */
    async list({ parentId, leadId, workspaceId, role, status, includeArchived = false } = {}) {
        const parentFilter = parentId === undefined ? undefined : validateOptionalId({ value: parentId, name: 'parentId' });
        const leadFilter = leadId === undefined ? undefined : validateOptionalId({ value: leadId, name: 'leadId' });
        const workspaceFilter = workspaceId === undefined ? undefined : validateOptionalId({ value: workspaceId, name: 'workspaceId' });
        const roleFilter = role === undefined ? undefined : validateRole({ role });
        const statusFilter = status === undefined ? undefined : validateStatus({ status });
        return this.#runRead({
            fn: ({ index }) => {
                let records = sortedRecords({ sessions: index.sessions });
                records = records.filter((record) => {
                    if (parentFilter !== undefined && record.parentId !== parentFilter) return false;
                    if (leadFilter !== undefined && record.leadId !== leadFilter) return false;
                    if (workspaceFilter !== undefined && record.workspaceId !== workspaceFilter) return false;
                    if (roleFilter !== undefined && record.role !== roleFilter) return false;
                    if (statusFilter !== undefined) return record.status === statusFilter;
                    if (!includeArchived && record.status === SESSION_STATUS.ARCHIVED) return false;
                    return true;
                });
                return records.map((record) => cloneRecord({ record }));
            }
        });
    }

    /**
     * Updates allowlisted record fields. When `leaseId` is supplied, the update is conditional:
     * a record whose current lease does not match is returned unchanged with no write or event.
     * An archived record cannot be unarchived by a status patch; `archivedAt` is preserved when
     * such a patch is attempted, while other safe fields may still update.
     * @param {{ sessionId?: string|null, patch?: Record<string, unknown>, leaseId?: string|null }} [arg0]
     * @returns {Promise<SessionRecord>}
     */
    async update({ sessionId = null, patch, leaseId = undefined } = {}) {
        const sid = normalizeId({ value: sessionId, name: 'sessionId' });
        if (sid === null) {
            throw new ConfigurationError({ message: 'sessionId must be a non-empty string.', options: { option: 'sessionId' } });
        }
        if (!isPlainObject(patch)) {
            throw new ConfigurationError({ message: 'patch must be a plain object.', options: { option: 'patch' } });
        }
        const expectedLeaseId = leaseId === null || leaseId === undefined
            ? null
            : validateOptionalId({ value: leaseId, name: 'leaseId' });
        const patchObject = /** @type {Record<string, unknown>} */ (patch);
        for (const key of Object.keys(patchObject)) {
            if (!UPDATE_PATCH_KEYS.has(key)) {
                throw new ConfigurationError({ message: `Patch field '${key}' is not updatable.`, options: { option: 'patch' } });
            }
        }
        const requestedStatus = Object.hasOwn(patchObject, 'status')
            ? validateStatus({ status: patchObject.status })
            : undefined;
        return this.#runMutation({
            fn: async ({ index, events }) => {
                const record = this.#requireRecord({ index, sessionId: sid });
                if (expectedLeaseId !== null && record.lease?.leaseId !== expectedLeaseId) {
                    return cloneRecord({ record });
                }
                const unarchiveAttempt = record.status === SESSION_STATUS.ARCHIVED
                    && requestedStatus !== undefined
                    && requestedStatus !== SESSION_STATUS.ARCHIVED;
                /** @type {Record<string, unknown>} */
                const nextValues = {};
                /** @type {string[]} */
                const changedFields = [];
                for (const key of Object.keys(patchObject)) {
                    const value = patchObject[key];
                    switch (key) {
                        case 'status': {
                            if (unarchiveAttempt) break;
                            const status = requestedStatus ?? validateStatus({ status: value });
                            if (status !== record.status) {
                                nextValues.status = status;
                                changedFields.push('status');
                            }
                            break;
                        }
                        case 'outcome': {
                            if (value !== undefined) {
                                const outcome = cloneValue({ value });
                                if (!isDeepStrictEqual(outcome, record.outcome)) {
                                    nextValues.outcome = outcome;
                                    changedFields.push('outcome');
                                }
                            }
                            break;
                        }
                        case 'role': {
                            const role = validateRole({ role: value });
                            if (role !== record.role) {
                                nextValues.role = role;
                                changedFields.push('role');
                            }
                            break;
                        }
                        case 'leadId': {
                            const leadId = validateOptionalId({ value, name: 'leadId' });
                            if (leadId !== record.leadId) {
                                nextValues.leadId = leadId;
                                changedFields.push('leadId');
                            }
                            break;
                        }
                        case 'workspaceId': {
                            const workspaceId = validateOptionalId({ value, name: 'workspaceId' });
                            if (workspaceId !== record.workspaceId) {
                                nextValues.workspaceId = workspaceId;
                                changedFields.push('workspaceId');
                            }
                            break;
                        }
                        case 'metadata': {
                            const incoming = validateMetadata({ value });
                            const merged = { ...record.metadata, ...incoming };
                            if (!isDeepStrictEqual(merged, record.metadata)) {
                                nextValues.metadata = merged;
                                changedFields.push('metadata');
                            }
                            break;
                        }
                        case 'archivedAt': {
                            if (unarchiveAttempt) break;
                            if (value !== null && (typeof value !== 'number' || !Number.isFinite(value))) {
                                throw new ConfigurationError({ message: 'archivedAt must be a finite number or null.', options: { option: 'archivedAt' } });
                            }
                            if (value !== record.archivedAt) {
                                nextValues.archivedAt = value;
                                changedFields.push('archivedAt');
                            }
                            break;
                        }
                    }
                }
                if (changedFields.length > 0) {
                    Object.assign(record, nextValues);
                    record.updatedAt = this.#now();
                    await this.#commitIndex({ index });
                    events.push({ name: EVENTS.SESSION.SERVICE_UPDATED, payload: { sessionId: record.id, fields: changedFields } });
                }
                return cloneRecord({ record });
            }
        });
    }

    /**
     * @param {{ sessionId?: string|null, role?: SessionRole, leadId?: string|null }} [arg0]
     * @returns {Promise<SessionRecord>}
     */
    async setRole({ sessionId = null, role, leadId = undefined } = {}) {
        /** @type {Record<string, unknown>} */
        const patch = { role };
        if (leadId !== undefined) patch.leadId = leadId;
        return this.update({ sessionId, patch });
    }

    /**
     * @param {{ sessionId?: string|null, parentId?: string|null, leadId?: string|null, role?: SessionRole }} [arg0]
     * @returns {Promise<SessionRecord>}
     */
    async relink({ sessionId = null, parentId = undefined, leadId = undefined, role = undefined } = {}) {
        const sid = normalizeId({ value: sessionId, name: 'sessionId' });
        if (sid === null) {
            throw new ConfigurationError({ message: 'sessionId must be a non-empty string.', options: { option: 'sessionId' } });
        }
        const parentInput = parentId === undefined ? undefined : normalizeId({ value: parentId, name: 'parentId' });
        const leadInput = leadId === undefined ? undefined : validateOptionalId({ value: leadId, name: 'leadId' });
        const roleInput = role === undefined ? undefined : validateRole({ role });
        return this.#runMutation({
            fn: async ({ index, events }) => {
                const record = this.#requireRecord({ index, sessionId: sid });
                /** @type {string[]} */
                const fields = [];
                if (parentInput !== undefined) {
                    /** @type {SessionRecord|null} */
                    let parent = null;
                    if (parentInput !== null) {
                        const owner = index.aliases.get(parentInput);
                        parent = owner === undefined ? null : index.sessions[owner] ?? null;
                        if (!parent) {
                            throw new ConfigurationError({ message: `Unknown parent session '${parentInput}'.`, options: { option: 'parentId' } });
                        }
                        /** @type {string|null} */
                        let cursor = parent.id;
                        const seen = new Set();
                        while (cursor !== null) {
                            if (cursor === record.id || seen.has(cursor)) {
                                throw new ConfigurationError({ message: 'relink would create a parent cycle.', options: { option: 'parentId' } });
                            }
                            seen.add(cursor);
                            /** @type {SessionRecord|undefined} */
                            const current = index.sessions[cursor];
                            cursor = current ? current.parentId : null;
                        }
                    }
                    const nextParentId = parent ? parent.id : null;
                    const nextLineage = parent ? [...parent.lineage, parent.id] : [];
                    if (record.parentId !== nextParentId) {
                        record.parentId = nextParentId;
                        fields.push('parentId');
                    }
                    if (!isDeepStrictEqual(record.lineage, nextLineage)) {
                        record.lineage = nextLineage;
                        fields.push('lineage');
                    }
                }
                if (leadInput !== undefined && leadInput !== record.leadId) {
                    record.leadId = leadInput;
                    fields.push('leadId');
                }
                if (roleInput !== undefined && roleInput !== record.role) {
                    record.role = roleInput;
                    fields.push('role');
                }
                if (fields.length > 0) {
                    record.updatedAt = this.#now();
                    await this.#commitIndex({ index });
                    events.push({ name: EVENTS.SESSION.SERVICE_UPDATED, payload: { sessionId: record.id, fields } });
                }
                return cloneRecord({ record });
            }
        });
    }

    /**
     * @param {{ sessionId?: string|null, workspaceId?: string|null, patch?: Record<string, unknown> }} [arg0]
     * @returns {Promise<SessionRecord>}
     */
    async move({ sessionId = null, workspaceId = null, patch = {} } = {}) {
        if (!isPlainObject(patch)) {
            throw new ConfigurationError({ message: 'patch must be a plain object.', options: { option: 'patch' } });
        }
        const workspace = validateOptionalId({ value: workspaceId, name: 'workspaceId' });
        return this.update({ sessionId, patch: { .../** @type {Record<string, unknown>} */ (patch), workspaceId: workspace } });
    }

    /**
     * @param {{ sessionId?: string|null }} [arg0]
     * @returns {Promise<SessionRecord>}
     */
    async archive({ sessionId = null } = {}) {
        const sid = normalizeId({ value: sessionId, name: 'sessionId' });
        if (sid === null) {
            throw new ConfigurationError({ message: 'sessionId must be a non-empty string.', options: { option: 'sessionId' } });
        }
        return this.#runMutation({
            fn: async ({ index, events }) => {
                const record = this.#requireRecord({ index, sessionId: sid });
                if (record.status === SESSION_STATUS.ARCHIVED) return cloneRecord({ record });
                const at = this.#now();
                /** @type {string[]} */
                const fields = [];
                if (record.status !== SESSION_STATUS.ARCHIVED) {
                    record.status = SESSION_STATUS.ARCHIVED;
                    fields.push('status');
                }
                if (record.archivedAt === null) {
                    record.archivedAt = at;
                    fields.push('archivedAt');
                }
                record.updatedAt = at;
                await this.#commitIndex({ index });
                events.push({ name: EVENTS.SESSION.SERVICE_UPDATED, payload: { sessionId: record.id, fields } });
                return cloneRecord({ record });
            }
        });
    }

    /**
     * Removes a session record and clears its durable inbox rows.
     * Requires the record to be archived unless `force: true` (`option: 'archived'`);
     * a record with an active lease is refused even with `force: true` (`option: 'lease'`).
     * Without an inbox store, validation and deletion are one atomic index mutation.
     * With an inbox store, `remove()` first acquires the shared claim key
     * `session:<canonicalId>` as `removal:<uuid>`, then commits a single-owner
     * reservation marker under the index lock before any inbox I/O. A second
     * concurrent remover — or a caller facing an unexpired structured `rm1` token
     * from an unshared claim store — returns `{removed: false}` without clearing
     * the inbox, mutating the marker or emitting an event. The marker token is
     * `rm1.<uuid>.<expiresAtEpochMs>` where expiry is `now() + leaseStaleMs`; a
     * heartbeat (`.unref()` interval) refreshes the token and the claim while the
     * clear is in flight, and the claim is released in `finally`. Legacy
     * untimestamped tokens remain readable and non-expiring, and a retry
     * `remove()` takes over legacy or expired markers. If clearing fails, only
     * this removal's token is rolled back best-effort and the original error is
     * rethrown. The finalizer resolves the reserved canonical `id` under the
     * index lock, verifies `record.threadId === reserved.threadId` (a missing or
     * replaced record returns `{removed: false}` without deleting the new record),
     * removes the record, marker and aliases, and emits `session:service_removed`
     * once. `recover()` silently drops expired structured tokens without changing
     * its result shape. A missing record returns `{removed: false}` without a
     * claim, write or event. Mixed-version writers that drop the marker or use an
     * unshared in-memory claim store remain unprotected. Checkpoint and journal
     * files remain on disk by default. Opt in with constructor option
     * `cleanupCheckpointsOnRemove: true` together with a session store exposing
     * the optional `remove({ threadId })` capability to delete them best-effort
     * after canonical index finalization and its event (outside the index lock,
     * before the removal claim release on the inbox path); cleanup failure is
     * warned and never changes `{removed: true}`, and refused or missing removals
     * never call it. Stores without `remove` retain files for host cleanup even
     * when opted in.
     * @param {{ sessionId?: string|null, force?: boolean }} [arg0]
     * @returns {Promise<{ removed: boolean }>}
     */
    async remove({ sessionId = null, force = false } = {}) {
        const sid = normalizeId({ value: sessionId, name: 'sessionId' });
        if (sid === null) {
            throw new ConfigurationError({ message: 'sessionId must be a non-empty string.', options: { option: 'sessionId' } });
        }
        const forced = Boolean(force);
        if (this.#inboxStore === null) {
            /** @type {string|null} */
            let removedThreadId = null;
            const result = await this.#runMutation({
                fn: async ({ index, events }) => {
                    const ownerId = index.aliases.get(sid);
                    const record = ownerId === undefined ? undefined : index.sessions[ownerId];
                    if (!record) return { removed: false };
                    this.#assertRemovable({ record, forced });
                    delete index.sessions[record.id];
                    delete index.pendingRemovals[record.id];
                    index.aliases = rebuildAliases({ sessions: index.sessions });
                    await this.#commitIndex({ index });
                    removedThreadId = record.threadId;
                    events.push({
                        name: EVENTS.SESSION.SERVICE_REMOVED,
                        payload: { sessionId: record.id, threadId: record.threadId, forced }
                    });
                    return { removed: true };
                }
            });
            if (result.removed && removedThreadId !== null) {
                await this.#cleanupRemovedCheckpoint({ threadId: removedThreadId });
            }
            return result;
        }
        const inbox = this.#inboxStore;

        const precheck = await this.#runRead({
            fn: ({ index }) => {
                const ownerId = index.aliases.get(sid);
                const record = ownerId === undefined ? undefined : index.sessions[ownerId];
                if (!record) return null;
                this.#assertRemovable({ record, forced });
                return { id: record.id, threadId: record.threadId };
            }
        });
        if (precheck === null) return { removed: false };

        const claimStore = await this.#ensureClaimStore();
        const claimKey = `session:${precheck.id}`;
        const claimOwner = `removal:${randomUUID()}`;
        let claimed = false;
        try {
            claimed = await claimStore.acquire({ workItemId: claimKey, owner: claimOwner });
        } catch {
            claimed = false;
        }
        if (!claimed) return { removed: false };

        /** @type {RemovalReservationState} */
        const state = {
            id: precheck.id,
            threadId: precheck.threadId,
            tokenId: randomUUID(),
            claimKey,
            claimOwner,
            stopped: false,
            timer: null
        };
        try {
            /** @param {{ index: IndexState }} arg0 @returns {Promise<RemovalReservationOutcome>} */
            const reserve = async ({ index }) => {
                const record = index.sessions[precheck.id];
                if (!record || record.threadId !== precheck.threadId) {
                    return { status: 'missing', id: precheck.id, threadId: precheck.threadId };
                }
                this.#assertRemovable({ record, forced });
                const now = this.#now();
                if (hasActiveStructuredRemoval({ marker: index.pendingRemovals[record.id], now })) {
                    return { status: 'busy', id: record.id, threadId: record.threadId };
                }
                index.pendingRemovals[record.id] = formatRemovalToken({ tokenId: state.tokenId, expiresAt: now + this.#leaseStaleMs });
                await this.#commitIndex({ index });
                return { status: 'reserved', id: record.id, threadId: record.threadId };
            };
            const reservation = await this.#runMutation({ fn: reserve });
            if (reservation.status !== 'reserved') return { removed: false };
            state.id = reservation.id;
            state.threadId = reservation.threadId;

            this.#startRemovalHeartbeat({ state });
            // Recheck the claim right before destructive inbox I/O so a frozen
            // remover that lost it rolls back instead of clearing.
            let lostClaim = false;
            if (typeof claimStore.refresh === 'function') {
                try {
                    lostClaim = (await claimStore.refresh({ workItemId: state.claimKey, owner: state.claimOwner })) === false;
                } catch { /* claim refresh is best-effort */ }
            }
            if (lostClaim) {
                this.#stopRemovalHeartbeat({ state });
                try {
                    await this.#runMutation({
                        fn: async ({ index }) => {
                            if (dropRemovalToken({ pendingRemovals: index.pendingRemovals, id: state.id, tokenId: state.tokenId })) {
                                await this.#commitIndex({ index });
                            }
                        }
                    });
                } catch { /* rollback is best-effort */ }
                return { removed: false };
            }
            try {
                if (typeof inbox.clear === 'function') {
                    await inbox.clear({ threadId: state.threadId });
                } else {
                    await inbox.save({ threadId: state.threadId, rows: [] });
                }
            } catch (err) {
                this.#stopRemovalHeartbeat({ state });
                try {
                    await this.#runMutation({
                        fn: async ({ index }) => {
                            if (dropRemovalToken({ pendingRemovals: index.pendingRemovals, id: state.id, tokenId: state.tokenId })) {
                                await this.#commitIndex({ index });
                            }
                        }
                    });
                } catch { /* rollback is best-effort */ }
                throw err;
            }
            this.#stopRemovalHeartbeat({ state });

            const finalized = await this.#runMutation({
                fn: async ({ index, events }) => {
                    const record = index.sessions[state.id];
                    if (!record || record.threadId !== state.threadId) {
                        if (dropRemovalToken({ pendingRemovals: index.pendingRemovals, id: state.id, tokenId: state.tokenId })) {
                            await this.#commitIndex({ index });
                        }
                        return { removed: false };
                    }
                    this.#assertRemovable({ record, forced });
                    delete index.sessions[record.id];
                    delete index.pendingRemovals[record.id];
                    index.aliases = rebuildAliases({ sessions: index.sessions });
                    await this.#commitIndex({ index });
                    events.push({
                        name: EVENTS.SESSION.SERVICE_REMOVED,
                        payload: { sessionId: record.id, threadId: record.threadId, forced }
                    });
                    return { removed: true };
                }
            });
            if (finalized.removed) {
                await this.#cleanupRemovedCheckpoint({ threadId: state.threadId });
            }
            return finalized;
        } finally {
            this.#stopRemovalHeartbeat({ state });
            try {
                await claimStore.release({ workItemId: claimKey, owner: claimOwner });
            } catch { /* claim release best-effort */ }
        }
    }

    /**
     * Copies a checkpoint to a new target thread and creates its session record.
     * When the post-fork index mutation fails and `overwrite !== true`, a store
     * exposing `remove` has the new thread's checkpoint/journal removed
     * best-effort before the original index error is rethrown. `overwrite: true`
     * and stores without `remove` keep the forked checkpoint (prior target cannot
     * be restored / no delete capability).
     * @param {{ sessionId?: string|null, newSessionId?: string|null, newThreadId?: string|null, overwrite?: boolean }} [arg0]
     * @returns {Promise<SessionRecord>}
     */
    async fork({ sessionId = null, newSessionId = null, newThreadId = null, overwrite = false } = {}) {
        const sid = normalizeId({ value: sessionId, name: 'sessionId' });
        if (sid === null) {
            throw new ConfigurationError({ message: 'sessionId must be a non-empty string.', options: { option: 'sessionId' } });
        }
        const nsidInput = normalizeId({ value: newSessionId, name: 'newSessionId' });
        const ntidInput = normalizeId({ value: newThreadId, name: 'newThreadId' });
        const source = await this.#runRead({ fn: ({ index }) => cloneRecord({ record: this.#requireRecord({ index, sessionId: sid }) }) });
        const store = this.#sessionStore;
        if (!store || typeof store.fork !== 'function') {
            throw new ConfigurationError({ message: 'SessionStore does not implement fork.', options: { option: 'fork' } });
        }
        const resolvedId = nsidInput ?? ntidInput ?? randomUUID();
        const resolvedThreadId = ntidInput ?? nsidInput ?? resolvedId;
        await this.#runRead({
            fn: ({ index }) => {
                if (index.aliases.has(resolvedId)) {
                    throw new ConfigurationError({ message: `Fork target session '${resolvedId}' already exists.`, options: { option: 'newSessionId' } });
                }
                if (index.aliases.has(resolvedThreadId)) {
                    throw new ConfigurationError({ message: `Fork target thread '${resolvedThreadId}' already exists.`, options: { option: 'newThreadId' } });
                }
                return null;
            }
        });
        await store.fork({ threadId: source.threadId, newThreadId: resolvedThreadId, overwrite });
        try {
            return await this.#runMutation({
                fn: async ({ index, events }) => {
                    const currentSource = this.#requireRecord({ index, sessionId: sid });
                    if (index.aliases.has(resolvedId)) {
                        throw new ConfigurationError({ message: `Fork target session '${resolvedId}' already exists.`, options: { option: 'newSessionId' } });
                    }
                    if (index.aliases.has(resolvedThreadId)) {
                        throw new ConfigurationError({ message: `Fork target thread '${resolvedThreadId}' already exists.`, options: { option: 'newThreadId' } });
                    }
                    const at = this.#now();
                    /** @type {SessionRecord} */
                    const record = {
                        id: resolvedId,
                        threadId: resolvedThreadId,
                        aliases: dedupeStrings({ values: [resolvedId, resolvedThreadId] }),
                        parentId: null,
                        lineage: [],
                        role: SESSION_ROLE.SESSION,
                        leadId: currentSource.leadId,
                        workspaceId: currentSource.workspaceId,
                        status: SESSION_STATUS.IDLE,
                        outcome: null,
                        archivedAt: null,
                        createdAt: at,
                        updatedAt: at,
                        metadata: { ...currentSource.metadata, forkedFrom: currentSource.id },
                        lastRevision: null,
                        lease: null
                    };
                    index.sessions[record.id] = record;
                    for (const alias of record.aliases) index.aliases.set(alias, record.id);
                    await this.#commitIndex({ index });
                    events.push({
                        name: EVENTS.SESSION.SERVICE_CREATED,
                        payload: {
                            sessionId: record.id,
                            threadId: record.threadId,
                            role: record.role,
                            parentId: record.parentId,
                            leadId: record.leadId,
                            workspaceId: record.workspaceId
                        }
                    });
                    return cloneRecord({ record });
                }
            });
        } catch (error) {
            if (overwrite !== true && typeof store.remove === 'function') {
                try {
                    await store.remove({ threadId: resolvedThreadId });
                } catch (cleanupError) {
                    const message = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
                    sdkWarn({ prefix: 'SessionService', args: [`Failed to remove forked checkpoint for thread '${resolvedThreadId}': ${message}`] });
                }
            }
            throw error;
        }
    }

    /**
     * @param {{ sessionId: string, revision: number|string }} arg0
     * @returns {Promise<void>}
     */
    async #recordRevision({ sessionId, revision }) {
        await this.#runMutation({
            fn: async ({ index, events }) => {
                const record = this.#requireRecord({ index, sessionId });
                if (isDeepStrictEqual(record.lastRevision, revision)) return;
                record.lastRevision = revision;
                record.updatedAt = this.#now();
                await this.#commitIndex({ index });
                events.push({ name: EVENTS.SESSION.SERVICE_UPDATED, payload: { sessionId: record.id, fields: ['lastRevision'] } });
            }
        });
    }

    /**
     * @param {{ sessionId?: string|null, data?: Record<string, unknown>, scrubSecrets?: boolean }} [arg0]
     * @returns {Promise<unknown>}
     */
    async saveCheckpoint({ sessionId = null, data, scrubSecrets } = {}) {
        if (this.#sessionStore === null) {
            throw new ConfigurationError({ message: 'saveCheckpoint requires a sessionStore.', options: { option: 'sessionStore' } });
        }
        const record = await this.#runRead({ fn: ({ index }) => cloneRecord({ record: this.#requireRecord({ index, sessionId }) }) });
        const store = this.#sessionStore;
        const result = await store.save({
            threadId: record.threadId,
            data: /** @type {Record<string, unknown>} */ (data),
            ...(scrubSecrets !== undefined ? { scrubSecrets } : {})
        });
        const revision = revisionFromSaveResult({ result });
        if (revision !== null) await this.#recordRevision({ sessionId: record.id, revision });
        return result;
    }

    /**
     * @param {{ sessionId?: string|null }} [arg0]
     * @returns {Promise<Record<string, unknown>|null>}
     */
    async loadCheckpoint({ sessionId = null } = {}) {
        if (this.#sessionStore === null) return null;
        const record = await this.#runRead({ fn: ({ index }) => cloneRecord({ record: this.#requireRecord({ index, sessionId }) }) });
        const loaded = await this.#sessionStore.load(record.threadId);
        return /** @type {Record<string, unknown>|null} */ (loaded);
    }

    /**
     * @param {{ sessionId?: string|null, updater?: (arg0: {current: import('./sessions.mjs').SessionCheckpoint|null}) => Promise<Record<string, unknown>>|Record<string, unknown>, scrubSecrets?: boolean }} [arg0]
     * @returns {Promise<unknown>}
     */
    async updateCheckpoint({ sessionId = null, updater, scrubSecrets } = {}) {
        if (!this.#sessionStore || typeof this.#sessionStore.update !== 'function') {
            throw new ConfigurationError({ message: 'SessionStore does not implement update.', options: { option: 'update' } });
        }
        const record = await this.#runRead({ fn: ({ index }) => cloneRecord({ record: this.#requireRecord({ index, sessionId }) }) });
        const result = await this.#sessionStore.update({
            threadId: record.threadId,
            updater: /** @type {(arg0: {current: import('./sessions.mjs').SessionCheckpoint|null}) => Promise<Record<string, unknown>>|Record<string, unknown>} */ (updater),
            ...(scrubSecrets !== undefined ? { scrubSecrets } : {})
        });
        const revision = revisionFromPayload({ result });
        if (revision !== null) await this.#recordRevision({ sessionId: record.id, revision });
        return result;
    }

    /**
     * @param {{ sessionId?: string|null, newThreadId?: string|null, overwrite?: boolean }} [arg0]
     * @returns {Promise<unknown>}
     */
    async forkCheckpoint({ sessionId = null, newThreadId = null, overwrite = false } = {}) {
        if (!this.#sessionStore || typeof this.#sessionStore.fork !== 'function') {
            throw new ConfigurationError({ message: 'SessionStore does not implement fork.', options: { option: 'fork' } });
        }
        const record = await this.#runRead({ fn: ({ index }) => cloneRecord({ record: this.#requireRecord({ index, sessionId }) }) });
        const result = await this.#sessionStore.fork({
            threadId: record.threadId,
            newThreadId: /** @type {string} */ (newThreadId),
            overwrite
        });
        const revision = revisionFromPayload({ result });
        if (revision !== null) await this.#recordRevision({ sessionId: record.id, revision });
        return result;
    }

    /**
     * @param {{ key: string, token: string }} arg0
     * @returns {Promise<boolean>}
     */
    async #claimAlive({ key, token }) {
        try {
            const claimStore = await this.#ensureClaimStore();
            if (!(await claimStore.isClaimed({ workItemId: key }))) return false;
            if (typeof claimStore.refresh === 'function') {
                const refreshed = await claimStore.refresh({ workItemId: key, owner: token });
                if (!refreshed) return false;
            }
            return true;
        } catch {
            return false;
        }
    }

    /**
     * @param {{ key: string, leaseId: string, owner: string, rootRunId: string }} arg0
     * @returns {SessionLeaseHandle}
     */
    #buildDeniedHandle({ key, leaseId, owner, rootRunId }) {
        return {
            acquired: false,
            key,
            leaseId,
            owner,
            rootRunId,
            isLost: () => false,
            check: async () => false,
            release: async () => {}
        };
    }

    /**
     * @param {{ state: LeaseState }} arg0
     * @returns {SessionLeaseHandle}
     */
    #buildHandle({ state }) {
        return {
            acquired: true,
            key: state.key,
            leaseId: state.leaseId,
            owner: state.owner,
            rootRunId: state.rootRunId,
            isLost: () => state.lost,
            check: () => this.#checkState({ state }),
            release: async () => { await this.#releaseState({ state }); }
        };
    }

    /**
     * @param {{ state: LeaseState }} arg0
     * @returns {void}
     */
    #clearTimer({ state }) {
        if (state.timer !== null) {
            clearInterval(state.timer);
            state.timer = null;
        }
    }

    /**
     * @param {{ state: LeaseState, reason?: string|null }} arg0
     * @returns {void}
     */
    #markLost({ state, reason = null }) {
        if (state.lost || state.released || state.releaseDone) return;
        state.lost = true;
        this.#clearTimer({ state });
        emitEvent({
            emitter: this.#eventEmitter,
            name: EVENTS.SESSION.LEASE_LOST,
            payload: {
                sessionId: state.sessionId,
                key: state.key,
                leaseId: state.leaseId,
                owner: state.owner,
                reason
            }
        });
    }

    /**
     * @param {{ state: LeaseState, claimStore: import('./scheduler/claims.mjs').ClaimStore }} arg0
     * @returns {void}
     */
    #startHeartbeat({ state, claimStore }) {
        if (typeof claimStore.refresh !== 'function') return;
        const interval = Math.max(1, Math.min(this.#leaseRenewMs, Math.floor(this.#leaseStaleMs / 3)));
        const timer = setInterval(() => { void this.#heartbeatTick({ state }); }, interval);
        if (typeof timer.unref === 'function') timer.unref();
        state.timer = timer;
    }

    /**
     * @param {{ state: LeaseState }} arg0
     * @returns {Promise<void>}
     */
    async #heartbeatTick({ state }) {
        if (state.lost || state.released || state.releaseDone) return;
        let ok = false;
        try {
            const claimStore = await this.#ensureClaimStore();
            if (typeof claimStore.refresh === 'function') {
                ok = await claimStore.refresh({ workItemId: state.key, owner: state.token });
            }
        } catch {
            ok = false;
        }
        if (!ok && !state.lost && !state.released && !state.releaseDone) {
            this.#markLost({ state, reason: null });
        }
    }

    /**
     * @param {{ state: RemovalReservationState }} arg0
     * @returns {void}
     */
    #startRemovalHeartbeat({ state }) {
        const interval = Math.max(1, Math.min(this.#leaseRenewMs, Math.floor(this.#leaseStaleMs / 3)));
        const timer = setInterval(() => { void this.#removalHeartbeatTick({ state }); }, interval);
        if (typeof timer.unref === 'function') timer.unref();
        state.timer = timer;
    }

    /**
     * @param {{ state: RemovalReservationState }} arg0
     * @returns {void}
     */
    #stopRemovalHeartbeat({ state }) {
        state.stopped = true;
        if (state.timer !== null) {
            clearInterval(state.timer);
            state.timer = null;
        }
    }

    /**
     * Refreshes the removal marker expiry and claim heartbeat while the inbox
     * clear is in flight. Re-reads under the index lock and only writes while
     * the canonical record and this reservation token still exist, so it can
     * never resurrect a finalized or rolled-back marker.
     * @param {{ state: RemovalReservationState }} arg0
     * @returns {Promise<void>}
     */
    async #removalHeartbeatTick({ state }) {
        if (state.stopped) return;
        try {
            const claimStore = await this.#ensureClaimStore();
            if (typeof claimStore.refresh === 'function') {
                await claimStore.refresh({ workItemId: state.claimKey, owner: state.claimOwner });
            }
        } catch { /* claim heartbeat is best-effort */ }
        if (state.stopped) return;
        try {
            await this.#runMutation({
                fn: async ({ index }) => {
                    if (state.stopped) return;
                    const record = index.sessions[state.id];
                    if (!record || record.threadId !== state.threadId) return;
                    const tokens = parseRemovalTokens({ marker: index.pendingRemovals[state.id] });
                    if (!tokens.some((token) => parseRemovalToken({ token }).tokenId === state.tokenId)) return;
                    const nextToken = formatRemovalToken({ tokenId: state.tokenId, expiresAt: this.#now() + this.#leaseStaleMs });
                    index.pendingRemovals[state.id] = tokens
                        .map((token) => (parseRemovalToken({ token }).tokenId === state.tokenId ? nextToken : token))
                        .join(',');
                    await this.#commitIndex({ index });
                }
            });
        } catch { /* marker heartbeat is best-effort */ }
    }

    /**
     * @param {{ state: LeaseState }} arg0
     * @returns {Promise<boolean>}
     */
    async #checkState({ state }) {
        if (state.lost || state.released || state.releaseDone) return false;
        const alive = await this.#claimAlive({ key: state.key, token: state.token });
        if (!alive) {
            this.#markLost({ state, reason: null });
            return false;
        }
        return true;
    }

    /**
     * @param {{ state: LeaseState }} arg0
     * @returns {Promise<void>}
     */
    async #releaseState({ state }) {
        if (state.releaseDone) return;
        state.releaseDone = true;
        state.released = true;
        this.#clearTimer({ state });
        if (this.#leaseStates.get(state.leaseId) === state) this.#leaseStates.delete(state.leaseId);
        try {
            const claimStore = await this.#ensureClaimStore();
            await claimStore.release({ workItemId: state.key, owner: state.token });
        } catch { /* release is best-effort */ }
        await this.#runMutation({
            fn: async ({ index }) => {
                const record = index.sessions[state.sessionId];
                if (!record) return;
                if (record.lease?.leaseId !== state.leaseId || record.lease.owner !== state.owner) return;
                record.lease = null;
                if (record.status !== SESSION_STATUS.ARCHIVED) record.status = SESSION_STATUS.IDLE;
                record.updatedAt = this.#now();
                await this.#commitIndex({ index });
            }
        });
        if (!state.releaseEmitted) {
            state.releaseEmitted = true;
            emitEvent({
                emitter: this.#eventEmitter,
                name: EVENTS.SESSION.LEASE_RELEASED,
                payload: {
                    sessionId: state.sessionId,
                    key: state.key,
                    leaseId: state.leaseId,
                    owner: state.owner,
                    reason: 'release'
                }
            });
        }
    }

    /**
     * @param {{ sessionId?: string|null, owner?: string|null, rootRunId?: string|null, leaseId?: string|null }} [arg0]
     * @returns {Promise<SessionLeaseHandle>}
     */
    async acquireLease({ sessionId = null, owner = null, rootRunId = null, leaseId = null } = {}) {
        const sid = normalizeId({ value: sessionId, name: 'sessionId' });
        if (sid === null) {
            throw new ConfigurationError({ message: 'sessionId must be a non-empty string.', options: { option: 'sessionId' } });
        }
        const resolvedOwner = owner === null || owner === undefined
            ? `${hostname()}:${process.pid}:${randomUUID()}`
            : validateOptionalId({ value: owner, name: 'owner' }) ?? '';
        const resolvedLeaseId = leaseId === null || leaseId === undefined
            ? randomUUID()
            : validateOptionalId({ value: leaseId, name: 'leaseId' }) ?? '';
        const resolvedRootRunId = rootRunId === null || rootRunId === undefined
            ? resolvedLeaseId
            : validateOptionalId({ value: rootRunId, name: 'rootRunId' }) ?? '';
        const token = `${resolvedOwner}:${resolvedLeaseId}`;
        const claimStore = await this.#ensureClaimStore();

        const { record: snapshot, pendingRemoval } = await this.#runRead({
            fn: ({ index }) => {
                const record = this.#requireRecord({ index, sessionId: sid });
                return {
                    record: cloneRecord({ record }),
                    pendingRemoval: hasActivePendingRemoval({ marker: index.pendingRemovals[record.id], now: this.#now() })
                };
            }
        });
        if (snapshot.status === SESSION_STATUS.ARCHIVED) {
            throw new ConfigurationError({ message: `Session '${snapshot.id}' is archived.`, options: { option: 'archived' } });
        }
        const key = `session:${snapshot.id}`;
        if (pendingRemoval) {
            return this.#buildDeniedHandle({ key, leaseId: resolvedLeaseId, owner: resolvedOwner, rootRunId: resolvedRootRunId });
        }

        if (snapshot.lease !== null) {
            const sameToken = snapshot.lease.leaseId === resolvedLeaseId
                && snapshot.lease.owner === resolvedOwner
                && snapshot.lease.rootRunId === resolvedRootRunId;
            if (sameToken) {
                const existingState = this.#leaseStates.get(resolvedLeaseId);
                if (existingState && !existingState.releaseDone && existingState.owner === resolvedOwner
                    && existingState.rootRunId === resolvedRootRunId && existingState.sessionId === snapshot.id) {
                    if (existingState.handle) return existingState.handle;
                }
                const alive = await this.#claimAlive({ key, token });
                if (alive) {
                    /** @type {LeaseState} */
                    const state = {
                        sessionId: snapshot.id,
                        key,
                        leaseId: resolvedLeaseId,
                        owner: resolvedOwner,
                        token,
                        rootRunId: resolvedRootRunId,
                        lost: false,
                        released: false,
                        releaseEmitted: false,
                        releaseDone: false,
                        timer: null,
                        handle: null
                    };
                    const handle = this.#buildHandle({ state });
                    state.handle = handle;
                    this.#leaseStates.set(resolvedLeaseId, state);
                    this.#startHeartbeat({ state, claimStore });
                    return handle;
                }
            } else if (snapshot.lease.leaseId === resolvedLeaseId && snapshot.lease.owner === resolvedOwner && snapshot.lease.rootRunId !== resolvedRootRunId) {
                return this.#buildDeniedHandle({ key, leaseId: resolvedLeaseId, owner: resolvedOwner, rootRunId: resolvedRootRunId });
            }
        }

        let acquired = false;
        try {
            acquired = await claimStore.acquire({ workItemId: key, owner: token });
        } catch {
            acquired = false;
        }
        if (!acquired) {
            return this.#buildDeniedHandle({ key, leaseId: resolvedLeaseId, owner: resolvedOwner, rootRunId: resolvedRootRunId });
        }

        const acquiredAt = this.#now();
        let committed = false;
        try {
            committed = await this.#runMutation({
                fn: async ({ index, events }) => {
                    const record = index.sessions[snapshot.id];
                    if (!record) {
                        throw new ConfigurationError({ message: `Unknown session '${snapshot.id}'.`, options: { option: 'sessionId' } });
                    }
                    if (record.status === SESSION_STATUS.ARCHIVED) {
                        throw new ConfigurationError({ message: `Session '${record.id}' is archived.`, options: { option: 'archived' } });
                    }
                    if (hasActivePendingRemoval({ marker: index.pendingRemovals[record.id], now: this.#now() })) return false;
                    record.lease = { leaseId: resolvedLeaseId, owner: resolvedOwner, rootRunId: resolvedRootRunId, acquiredAt };
                    record.status = SESSION_STATUS.RUNNING;
                    record.updatedAt = acquiredAt;
                    await this.#commitIndex({ index });
                    events.push({
                        name: EVENTS.SESSION.LEASE_ACQUIRED,
                        payload: {
                            sessionId: record.id,
                            key,
                            leaseId: resolvedLeaseId,
                            owner: resolvedOwner,
                            rootRunId: resolvedRootRunId,
                            acquiredAt
                        }
                    });
                    return true;
                }
            });
        } catch (err) {
            try {
                await claimStore.release({ workItemId: key, owner: token });
            } catch { /* claim release best-effort */ }
            throw err;
        }
        if (!committed) {
            try {
                await claimStore.release({ workItemId: key, owner: token });
            } catch { /* claim release best-effort */ }
            return this.#buildDeniedHandle({ key, leaseId: resolvedLeaseId, owner: resolvedOwner, rootRunId: resolvedRootRunId });
        }

        /** @type {LeaseState} */
        const state = {
            sessionId: snapshot.id,
            key,
            leaseId: resolvedLeaseId,
            owner: resolvedOwner,
            token,
            rootRunId: resolvedRootRunId,
            lost: false,
            released: false,
            releaseEmitted: false,
            releaseDone: false,
            timer: null,
            handle: null
        };
        const handle = this.#buildHandle({ state });
        state.handle = handle;
        this.#leaseStates.set(resolvedLeaseId, state);
        this.#startHeartbeat({ state, claimStore });
        return handle;
    }

    /**
     * @param {{ sessionId?: string|null, leaseId?: string|null, rootRunId?: string|null }} [arg0]
     * @returns {Promise<boolean>}
     */
    async verifyLease({ sessionId = null, leaseId = null, rootRunId = null } = {}) {
        const sid = normalizeId({ value: sessionId, name: 'sessionId' });
        if (sid === null) return false;
        const lid = normalizeId({ value: leaseId, name: 'leaseId' });
        if (lid === null) return false;
        const root = rootRunId === null || rootRunId === undefined ? null : validateOptionalId({ value: rootRunId, name: 'rootRunId' });
        const snapshot = await this.#runRead({
            fn: ({ index }) => {
                const ownerId = index.aliases.get(sid);
                const record = ownerId === undefined ? undefined : index.sessions[ownerId];
                if (!record || !record.lease) return null;
                if (record.lease.leaseId !== lid) return null;
                if (root !== null && record.lease.rootRunId !== root) return null;
                return {
                    sessionId: record.id,
                    key: `session:${record.id}`,
                    owner: record.lease.owner,
                    rootRunId: record.lease.rootRunId
                };
            }
        });
        if (snapshot === null) return false;
        const token = `${snapshot.owner}:${lid}`;
        const alive = await this.#claimAlive({ key: snapshot.key, token });
        if (!alive) {
            const local = this.#leaseStates.get(lid);
            if (local && !local.releaseDone && local.sessionId === snapshot.sessionId
                && local.owner === snapshot.owner && local.rootRunId === snapshot.rootRunId) {
                this.#markLost({ state: local, reason: null });
            }
            return false;
        }
        return true;
    }

    /**
     * @param {{ sessionId?: string|null, leaseId?: string|null }} [arg0]
     * @returns {Promise<boolean>}
     */
    async releaseLease({ sessionId = null, leaseId = null } = {}) {
        const sid = normalizeId({ value: sessionId, name: 'sessionId' });
        if (sid === null) return false;
        const lid = normalizeId({ value: leaseId, name: 'leaseId' });
        if (lid === null) return false;
        const claim = await this.#runMutation({
            fn: async ({ index, events }) => {
                const ownerId = index.aliases.get(sid);
                const record = ownerId === undefined ? undefined : index.sessions[ownerId];
                if (!record || !record.lease || record.lease.leaseId !== lid) return null;
                const owner = record.lease.owner;
                const token = `${owner}:${lid}`;
                const sessionIdValue = record.id;
                const key = `session:${sessionIdValue}`;
                record.lease = null;
                if (record.status !== SESSION_STATUS.ARCHIVED) record.status = SESSION_STATUS.IDLE;
                record.updatedAt = this.#now();
                await this.#commitIndex({ index });
                const local = this.#leaseStates.get(lid);
                if (local && local.sessionId === sessionIdValue && local.owner === owner) {
                    this.#clearTimer({ state: local });
                    local.releaseDone = true;
                    local.released = true;
                    local.releaseEmitted = true;
                    this.#leaseStates.delete(lid);
                }
                events.push({
                    name: EVENTS.SESSION.LEASE_RELEASED,
                    payload: { sessionId: sessionIdValue, key, leaseId: lid, owner, reason: 'release' }
                });
                return { key, token };
            }
        });
        if (claim === null) return false;
        try {
            const claimStore = await this.#ensureClaimStore();
            await claimStore.release({ workItemId: claim.key, owner: claim.token });
        } catch { /* claim release best-effort */ }
        return true;
    }

    /** @returns {Promise<{released: string[], interrupted: string[]}>} */
    async recover() {
        /** @type {Array<{type: 'leased', id: string, key: string, leaseId: string, owner: string} | {type: 'running', id: string, key: string}>} */
        const snapshot = await this.#runRead({
            fn: ({ index }) => {
                const records = sortedRecords({ sessions: index.sessions });
                /** @type {Array<{type: 'leased', id: string, key: string, leaseId: string, owner: string} | {type: 'running', id: string, key: string}>} */
                const entries = [];
                for (const record of records) {
                    const key = `session:${record.id}`;
                    if (record.lease !== null) {
                        entries.push({ type: 'leased', id: record.id, key, leaseId: record.lease.leaseId, owner: record.lease.owner });
                    } else if (record.status === SESSION_STATUS.RUNNING) {
                        entries.push({ type: 'running', id: record.id, key });
                    }
                }
                return entries;
            }
        });

        /** @type {Map<string, boolean>} */
        const acquiredByKey = new Map();
        const claimStore = await this.#ensureClaimStore();
        for (const entry of snapshot) {
            if (entry.type !== 'leased') continue;
            const recoveryOwner = `recovery:${randomUUID()}`;
            let acquired = false;
            try {
                acquired = await claimStore.acquire({ workItemId: entry.key, owner: recoveryOwner });
            } catch {
                acquired = false;
            }
            acquiredByKey.set(entry.key, acquired);
            if (!acquired) continue;
            try {
                await claimStore.release({ workItemId: entry.key, owner: recoveryOwner });
            } catch { /* claim release best-effort */ }
        }

        return this.#runMutation({
            fn: async ({ index, events }) => {
                /** @type {string[]} */
                const released = [];
                /** @type {string[]} */
                const interrupted = [];
                let changed = false;
                for (const entry of snapshot) {
                    const record = index.sessions[entry.id];
                    if (!record) continue;
                    if (entry.type === 'leased') {
                        if (!acquiredByKey.get(entry.key)) continue;
                        if (record.lease === null || record.lease.leaseId !== entry.leaseId || record.lease.owner !== entry.owner) continue;
                        record.lease = null;
                        record.status = SESSION_STATUS.INTERRUPTED;
                        record.updatedAt = this.#now();
                        released.push(record.id);
                        changed = true;
                        const local = this.#leaseStates.get(entry.leaseId);
                        if (local && local.sessionId === record.id && local.owner === entry.owner) {
                            this.#clearTimer({ state: local });
                            local.releaseDone = true;
                            local.released = true;
                            local.releaseEmitted = true;
                            this.#leaseStates.delete(entry.leaseId);
                        }
                        events.push({
                            name: EVENTS.SESSION.LEASE_RELEASED,
                            payload: { sessionId: record.id, key: entry.key, leaseId: entry.leaseId, owner: entry.owner, reason: 'recover' }
                        });
                        events.push({
                            name: EVENTS.SESSION.SERVICE_UPDATED,
                            payload: { sessionId: record.id, fields: ['lease', 'status'], reason: 'recover' }
                        });
                        continue;
                    }
                    if (record.lease !== null || record.status !== SESSION_STATUS.RUNNING) continue;
                    record.status = SESSION_STATUS.INTERRUPTED;
                    record.updatedAt = this.#now();
                    interrupted.push(record.id);
                    changed = true;
                    events.push({
                        name: EVENTS.SESSION.SERVICE_UPDATED,
                        payload: { sessionId: record.id, fields: ['status'], reason: 'recover' }
                    });
                }
                const now = this.#now();
                for (const [id, marker] of Object.entries(index.pendingRemovals)) {
                    const tokens = parseRemovalTokens({ marker });
                    const remaining = tokens.filter((token) => {
                        const parsed = parseRemovalToken({ token });
                        return parsed.legacy || (parsed.tokenId !== null && parsed.expiresAt !== null && parsed.expiresAt > now);
                    });
                    if (remaining.length === tokens.length) continue;
                    if (remaining.length === 0) delete index.pendingRemovals[id];
                    else index.pendingRemovals[id] = remaining.join(',');
                    changed = true;
                }
                if (changed) await this.#commitIndex({ index });
                return { released, interrupted };
            }
        });
    }

    /** @returns {Promise<{sessions: SessionRecord[], aliasCount: number}>} */
    async snapshot() {
        return this.#runRead({
            fn: ({ index }) => ({
                sessions: sortedRecords({ sessions: index.sessions }).map((record) => cloneRecord({ record })),
                aliasCount: index.aliases.size
            })
        });
    }
}

/**
 * Creates a SessionService.
 * @param {ConstructorParameters<typeof SessionService>[0]} [options]
 * @returns {SessionService}
 */
export function createSessionService(options = {}) {
    return new SessionService(options);
}

/**
 * Attaches a borrowed session-service token (and the service) to a session
 * object for delegated/group runs. An existing non-borrowed owned lease is kept.
 * @param {{ session?: Record<string, unknown>|null, sessionService?: unknown, lease?: Record<string, unknown>|null }} [arg0]
 * @returns {Record<string, unknown>|null|undefined}
 */
export function attachSessionLease({ session, sessionService, lease } = {}) {
    if (!session || typeof session !== 'object') return session;
    if (!sessionService || typeof sessionService !== 'object') return session;
    if (!lease || typeof lease !== 'object') return session;
    if (lease.acquired === false) return session;
    const existing = /** @type {{ borrowed?: unknown }|undefined} */ (session._sessionLease);
    if (existing && typeof existing === 'object' && existing.borrowed !== true) return session;
    const leaseId = typeof lease.leaseId === 'string' && lease.leaseId.trim() !== '' ? lease.leaseId.trim() : null;
    if (leaseId === null) return session;

    let sessionId = typeof lease.sessionId === 'string' && lease.sessionId.trim() !== '' ? lease.sessionId.trim() : null;
    if (sessionId === null && typeof lease.key === 'string' && lease.key.startsWith('session:')) {
        const fromKey = lease.key.slice('session:'.length).trim();
        if (fromKey !== '') sessionId = fromKey;
    }
    if (sessionId === null && typeof session._sessionServiceId === 'string' && session._sessionServiceId.trim() !== '') {
        sessionId = session._sessionServiceId.trim();
    }
    if (sessionId === null && typeof session.sessionId === 'string' && session.sessionId.trim() !== '') {
        sessionId = session.sessionId.trim();
    }
    if (sessionId === null) return session;

    const isHandle = typeof lease.key === 'string' || typeof lease.check === 'function' || typeof lease.release === 'function';
    const ownerRunId = typeof lease.ownerRunId === 'string'
        ? lease.ownerRunId
        : typeof lease.rootRunId === 'string'
            ? lease.rootRunId
            : null;
    let owner = typeof lease.owner === 'string' ? lease.owner : null;
    if (owner === null && lease.handle && typeof lease.handle === 'object') {
        const nestedOwner = /** @type {{ owner?: unknown }} */ (lease.handle).owner;
        if (typeof nestedOwner === 'string') owner = nestedOwner;
    }
    /** @type {Record<string, unknown>} */
    const token = {
        sessionId,
        leaseId,
        rootRunId: typeof lease.rootRunId === 'string' ? lease.rootRunId : null,
        ownerRunId,
        owner,
        borrowed: true
    };
    if (isHandle) token.handle = lease;
    else if (lease.handle && typeof lease.handle === 'object') token.handle = lease.handle;
    session._sessionService = sessionService;
    session._sessionLease = token;
    return session;
}
