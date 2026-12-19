// @ts-check
/**
 * @file RunTrajectoryStore contract with atomic file and in-memory stores.
 * @version 1.0.0
 *
 * @description
 * One JSON snapshot per run, replaced atomically under a per-run file lock.
 * Secrets are scrubbed before persistence, retention is bounded by both max
 * records and max serialized bytes, and corrupt files are quarantined rather
 * than overwritten.
 */

import { promises as fs } from 'node:fs';
import { join } from 'node:path';

import { ConfigurationError } from '../../core/errors.mjs';
import { EVENTS, emitEvent } from '../../core/events.mjs';
import { LIMITS } from '../../core/limit-config.mjs';
import { quarantineFile, readStoredJson, writeJsonAtomic } from '../../support/fs-store.mjs';
import { withFileLock } from '../../support/file-lock.mjs';
import { scrubSecretsDeep } from '../../support/redact.mjs';
import { storeFileNameFor } from '../../support/store-id.mjs';

/** Version of the persisted trajectory payload. */
export const TRAJECTORY_STORE_VERSION = 1;

/**
 * @typedef {{
 *   version: number,
 *   runId: string,
 *   revision: number,
 *   updatedAt: string,
 *   state: Record<string, unknown>,
 *   records: Array<Record<string, unknown>>
 * }} TrajectorySnapshot
 */

/**
 * @typedef {{
 *   load: (runId: string) => Promise<TrajectorySnapshot|null>,
 *   append: (arg0: { runId: string, record: Record<string, unknown>, state: Record<string, unknown> }) => Promise<TrajectorySnapshot>,
 *   save: (arg0: { runId: string, state: Record<string, unknown>, records?: Array<Record<string, unknown>> }) => Promise<TrajectorySnapshot>,
 *   clear: (runId: string) => Promise<void>
 * }} RunTrajectoryStore
 */

/**
 * Reads a limit, falling back to its registry default if the value is absent.
 * @param {{ key: 'rea_trajectory_max_records'|'rea_state_max_bytes' }} arg0
 * @returns {number}
 */
function readLimit({ key }) {
    return LIMITS[key];
}

/**
 * @template T
 * @param {T} value
 * @returns {T}
 */
function cloneJson(value) {
    if (value === undefined) return /** @type {T} */ (undefined);
    return /** @type {T} */ (JSON.parse(JSON.stringify(value)));
}

/**
 * @param {{ now: () => number }} arg0
 * @returns {string}
 */
function isoNow({ now }) {
    const raw = typeof now === 'function' ? now() : Date.now();
    const date = new Date(raw);
    return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

/**
 * @param {unknown} state
 * @returns {asserts state is Record<string, unknown>}
 */
function assertState(state) {
    if (state === null || typeof state !== 'object' || Array.isArray(state)) {
        throw new ConfigurationError({
            message: 'RunTrajectoryStore requires a plain state object.',
            options: { option: 'state' }
        });
    }
}

/**
 * @param {unknown} record
 * @returns {asserts record is Record<string, unknown>}
 */
function assertRecord(record) {
    if (record === null || typeof record !== 'object') {
        throw new ConfigurationError({
            message: 'RunTrajectoryStore.append requires a record object.',
            options: { option: 'record' }
        });
    }
}

/**
 * @param {unknown} records
 * @returns {asserts records is Array<Record<string, unknown>>}
 */
function assertRecords(records) {
    if (!Array.isArray(records)) {
        throw new ConfigurationError({
            message: 'RunTrajectoryStore.save: records must be an array when provided.',
            options: { option: 'records' }
        });
    }
}

/**
 * @param {{ payload: TrajectorySnapshot }} arg0
 * @returns {number}
 */
function payloadBytes({ payload }) {
    // Match writeJsonAtomic's 2-space serialization so the on-disk bytes cap holds.
    return Buffer.byteLength(JSON.stringify(payload, null, 2), 'utf8');
}

/**
 * Drops the oldest unprotected records until record-count and byte caps hold.
 * `run.started`, `intent.captured`, and the latest `run.ended` are protected.
 * @param {{ payload: TrajectorySnapshot, maxRecords: number, maxBytes: number }} arg0
 * @returns {{ dropped: number, kept: number }}
 */
function applyRetention({ payload, maxRecords, maxBytes }) {
    const records = payload.records;
    const protectedIdx = new Set();
    let latestEnded = -1;
    for (let i = records.length - 1; i >= 0; i -= 1) {
        if (records[i]?.type === 'run.ended') {
            latestEnded = i;
            break;
        }
    }
    for (let i = 0; i < records.length; i += 1) {
        const type = records[i]?.type;
        if (type === 'run.started' || type === 'intent.captured' || i === latestEnded) {
            protectedIdx.add(i);
        }
    }
    let dropped = 0;
    while (records.length > maxRecords || payloadBytes({ payload }) > maxBytes) {
        const idx = records.findIndex((_, i) => !protectedIdx.has(i));
        if (idx === -1) break;
        records.splice(idx, 1);
        /** @type {Set<number>} */
        const shifted = new Set();
        for (const protectedIndex of protectedIdx) {
            if (protectedIndex < idx) shifted.add(protectedIndex);
            else if (protectedIndex > idx) shifted.add(protectedIndex - 1);
        }
        protectedIdx.clear();
        for (const protectedIndex of shifted) protectedIdx.add(protectedIndex);
        dropped += 1;
    }
    return { dropped, kept: records.length };
}

/**
 * @param {{ payload: TrajectorySnapshot, scrubSecrets: boolean, maxRecords: number, maxBytes: number }} arg0
 * @returns {{ payload: TrajectorySnapshot, dropped: number, kept: number }}
 */
function preparePayload({ payload, scrubSecrets, maxRecords, maxBytes }) {
    let next = payload;
    if (scrubSecrets) {
        next = /** @type {TrajectorySnapshot} */ (scrubSecretsDeep({ value: next, includeInstances: false }));
    }
    const { dropped, kept } = applyRetention({ payload: next, maxRecords, maxBytes });
    return { payload: next, dropped, kept };
}

/**
 * @param {{ value: unknown, runId: string }} arg0
 * @returns {boolean}
 */
function isValidSnapshot({ value, runId }) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const snapshot = /** @type {Record<string, unknown>} */ (value);
    if (snapshot.version !== TRAJECTORY_STORE_VERSION) return false;
    if (snapshot.runId !== runId) return false;
    if (typeof snapshot.revision !== 'number' || !Number.isInteger(snapshot.revision) || snapshot.revision < 1) return false;
    if (typeof snapshot.updatedAt !== 'string') return false;
    if (!snapshot.state || typeof snapshot.state !== 'object' || Array.isArray(snapshot.state)) return false;
    if (!Array.isArray(snapshot.records)) return false;
    return true;
}

/**
 * File-backed trajectory store: one atomic JSON file per run.
 */
export class LocalFileRunTrajectoryStore {
    /** @type {string} */
    #dir;
    /** @type {import('node:events').EventEmitter|null} */
    #eventEmitter;
    /** @type {boolean} */
    #scrubSecrets;
    /** @type {() => number} */
    #now;

    /**
     * @param {{ dir?: string, eventEmitter?: import('node:events').EventEmitter|null, scrubSecrets?: boolean, now?: () => number }} [arg0]
     */
    constructor({ dir = 'rea-runs', eventEmitter = null, scrubSecrets = true, now = Date.now } = {}) {
        this.#dir = dir;
        this.#eventEmitter = eventEmitter;
        this.#scrubSecrets = scrubSecrets !== false;
        this.#now = typeof now === 'function' ? now : Date.now;
    }

    /**
     * @param {{ runId: string }} arg0
     * @returns {string}
     */
    #file({ runId }) {
        return join(this.#dir, storeFileNameFor({ id: runId, kind: 'run' }));
    }

    /**
     * @param {Record<string, unknown>} payload
     * @returns {void}
     */
    #emit(payload) {
        emitEvent({ emitter: this.#eventEmitter, name: EVENTS.CLIENT.WARNING, payload });
    }

    /**
     * @param {{ runId: string, filePath: string }} arg0
     * @returns {Promise<TrajectorySnapshot|null>}
     */
    async #read({ runId, filePath }) {
        const read = await readStoredJson({ filePath, version: TRAJECTORY_STORE_VERSION });
        if (read.status === 'missing') return null;
        if (read.status === 'corrupt' || !isValidSnapshot({ value: read.value, runId })) {
            const reason = read.status === 'corrupt'
                ? (read.reason ?? read.kind ?? 'corrupt')
                : 'invalid trajectory payload';
            const quarantinePath = await quarantineFile({ filePath, reason });
            this.#emit({
                code: 'REA_TRAJECTORY_QUARANTINED',
                runId,
                reason,
                path: quarantinePath
            });
            return null;
        }
        return /** @type {TrajectorySnapshot} */ (cloneJson(read.value));
    }

    /**
     * @param {{ runId: string, filePath: string, state: Record<string, unknown>, records: Array<Record<string, unknown>>, revision: number }} arg0
     * @returns {Promise<TrajectorySnapshot>}
     */
    async #persist({ runId, filePath, state, records, revision }) {
        const payload = {
            version: TRAJECTORY_STORE_VERSION,
            runId,
            revision,
            updatedAt: isoNow({ now: this.#now }),
            state: cloneJson(state),
            records: cloneJson(records)
        };
        const maxBytes = readLimit({ key: 'rea_state_max_bytes' });
        const prepared = preparePayload({
            payload,
            scrubSecrets: this.#scrubSecrets,
            maxRecords: readLimit({ key: 'rea_trajectory_max_records' }),
            maxBytes
        });
        if (payloadBytes({ payload: prepared.payload }) > maxBytes) {
            throw new ConfigurationError({
                message: `Trajectory state for run "${runId}" exceeds rea_state_max_bytes (${maxBytes} bytes).`,
                options: { option: 'rea_state_max_bytes' }
            });
        }
        await writeJsonAtomic({ filePath, data: prepared.payload });
        if (prepared.dropped > 0) {
            this.#emit({
                code: 'REA_TRAJECTORY_TRUNCATED',
                dropped: prepared.dropped,
                kept: prepared.kept
            });
        }
        return /** @type {TrajectorySnapshot} */ (cloneJson(prepared.payload));
    }

    /**
     * @param {string} runId
     * @returns {Promise<TrajectorySnapshot|null>}
     */
    async load(runId) {
        const filePath = this.#file({ runId });
        return this.#read({ runId, filePath });
    }

    /**
     * Append one record and persist the full current state with it.
     * @param {{ runId?: string, record?: Record<string, unknown>, state?: Record<string, unknown> }} [arg0]
     * @returns {Promise<TrajectorySnapshot>}
     */
    async append({ runId, record, state } = {}) {
        const id = /** @type {string} */ (runId);
        const filePath = this.#file({ runId: id });
        assertState(state);
        assertRecord(record);
        return withFileLock({
            path: filePath,
            option: 'runId',
            fn: async () => {
                const existing = await this.#read({ runId: id, filePath });
                const records = existing ? [...existing.records, cloneJson(record)] : [cloneJson(record)];
                return this.#persist({
                    runId: id,
                    filePath,
                    state,
                    records,
                    revision: (existing?.revision ?? 0) + 1
                });
            }
        });
    }

    /**
     * Save state (and optionally replace records) under the run lock.
     * @param {{ runId?: string, state?: Record<string, unknown>, records?: Array<Record<string, unknown>> }} [arg0]
     * @returns {Promise<TrajectorySnapshot>}
     */
    async save({ runId, state, records } = {}) {
        const id = /** @type {string} */ (runId);
        const filePath = this.#file({ runId: id });
        assertState(state);
        if (records !== undefined) assertRecords(records);
        return withFileLock({
            path: filePath,
            option: 'runId',
            fn: async () => {
                const existing = await this.#read({ runId: id, filePath });
                const nextRecords = records !== undefined
                    ? cloneJson(records)
                    : (existing ? existing.records : []);
                return this.#persist({
                    runId: id,
                    filePath,
                    state,
                    records: nextRecords,
                    revision: (existing?.revision ?? 0) + 1
                });
            }
        });
    }

    /**
     * @param {string} runId
     * @returns {Promise<void>}
     */
    async clear(runId) {
        const filePath = this.#file({ runId });
        await withFileLock({
            path: filePath,
            option: 'runId',
            fn: async () => {
                try {
                    await fs.unlink(filePath);
                } catch (error) {
                    if (/** @type {{code?: string}} */ (error)?.code !== 'ENOENT') throw error;
                }
            }
        });
    }
}

/**
 * Process-local trajectory store with the same contract and deep copies.
 */
export class InMemoryRunTrajectoryStore {
    /** @type {Map<string, TrajectorySnapshot>} */
    #runs = new Map();
    /** @type {boolean} */
    #scrubSecrets;
    /** @type {() => number} */
    #now;

    /**
     * @param {{ scrubSecrets?: boolean, now?: () => number }} [arg0]
     */
    constructor({ scrubSecrets = false, now = Date.now } = {}) {
        this.#scrubSecrets = scrubSecrets === true;
        this.#now = typeof now === 'function' ? now : Date.now;
    }

    /**
     * @param {{ runId: unknown }} arg0
     * @returns {string}
     */
    #validateRunId({ runId }) {
        storeFileNameFor({ id: /** @type {string} */ (runId), kind: 'run' });
        return /** @type {string} */ (runId);
    }

    /**
     * @param {{ runId: string, state: Record<string, unknown>, records: Array<Record<string, unknown>>, revision: number }} arg0
     * @returns {TrajectorySnapshot}
     */
    #persist({ runId, state, records, revision }) {
        const payload = {
            version: TRAJECTORY_STORE_VERSION,
            runId,
            revision,
            updatedAt: isoNow({ now: this.#now }),
            state: cloneJson(state),
            records: cloneJson(records)
        };
        const maxBytes = readLimit({ key: 'rea_state_max_bytes' });
        const prepared = preparePayload({
            payload,
            scrubSecrets: this.#scrubSecrets,
            maxRecords: readLimit({ key: 'rea_trajectory_max_records' }),
            maxBytes
        });
        if (payloadBytes({ payload: prepared.payload }) > maxBytes) {
            throw new ConfigurationError({
                message: `Trajectory state for run "${runId}" exceeds rea_state_max_bytes (${maxBytes} bytes).`,
                options: { option: 'rea_state_max_bytes' }
            });
        }
        const stored = /** @type {TrajectorySnapshot} */ (cloneJson(prepared.payload));
        this.#runs.set(runId, stored);
        return /** @type {TrajectorySnapshot} */ (cloneJson(stored));
    }

    /**
     * @param {string} runId
     * @returns {Promise<TrajectorySnapshot|null>}
     */
    async load(runId) {
        const id = this.#validateRunId({ runId });
        const stored = this.#runs.get(id);
        return stored ? /** @type {TrajectorySnapshot} */ (cloneJson(stored)) : null;
    }

    /**
     * @param {{ runId?: string, record?: Record<string, unknown>, state?: Record<string, unknown> }} [arg0]
     * @returns {Promise<TrajectorySnapshot>}
     */
    async append({ runId, record, state } = {}) {
        const id = this.#validateRunId({ runId: /** @type {string} */ (runId) });
        assertState(state);
        assertRecord(record);
        const existing = this.#runs.get(id) ?? null;
        const records = existing ? [...existing.records, cloneJson(record)] : [cloneJson(record)];
        return this.#persist({
            runId: id,
            state,
            records,
            revision: (existing?.revision ?? 0) + 1
        });
    }

    /**
     * @param {{ runId?: string, state?: Record<string, unknown>, records?: Array<Record<string, unknown>> }} [arg0]
     * @returns {Promise<TrajectorySnapshot>}
     */
    async save({ runId, state, records } = {}) {
        const id = this.#validateRunId({ runId: /** @type {string} */ (runId) });
        assertState(state);
        if (records !== undefined) assertRecords(records);
        const existing = this.#runs.get(id) ?? null;
        const nextRecords = records !== undefined
            ? cloneJson(records)
            : (existing ? existing.records : []);
        return this.#persist({
            runId: id,
            state,
            records: nextRecords,
            revision: (existing?.revision ?? 0) + 1
        });
    }

    /**
     * @param {string} runId
     * @returns {Promise<void>}
     */
    async clear(runId) {
        const id = this.#validateRunId({ runId });
        this.#runs.delete(id);
    }
}
