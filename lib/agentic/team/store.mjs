// @ts-check
/**
 * @file TeamStore contract with atomic file and in-memory stores.
 * @version 1.0.0
 *
 * @description
 * One flat TeamRecord JSON envelope per lead, written atomically under a
 * per-lead file lock. The store owns revision and updatedAt, scrubs secrets
 * before persistence, enforces rea_state_max_bytes and quarantines corrupt
 * files instead of overwriting them.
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
import { normalizeTeamRecord, TEAM_VERSION } from './records.mjs';

/** Version of the persisted TeamStore envelope. */
export const TEAM_STORE_VERSION = 1;

/**
 * @typedef {import('./records.mjs').TeamRecord} TeamRecord
 * @typedef {(current: TeamRecord|null) => TeamRecord|null|Promise<TeamRecord|null>} TeamUpdater
 * @typedef {{
 *   load: (leadId: string) => Promise<TeamRecord|null>,
 *   save: (arg0: { leadId: string, data: TeamRecord }) => Promise<{ file?: string, payload: TeamRecord }>,
 *   update: (arg0: { leadId: string, updater: TeamUpdater }) => Promise<TeamRecord|null>,
 *   list: () => Promise<string[]>
 * }} TeamStore
 */

/** @param {{ message: string, option: string }} arg0 @returns {never} */
function throwOption({ message, option }) {
    throw new ConfigurationError({ message, options: { option } });
}

/** @template T @param {{ value: T }} arg0 @returns {T} */
function cloneValue({ value }) {
    return structuredClone(value);
}

/** @param {{ now: unknown }} arg0 @returns {void} */
function validateNow({ now }) {
    if (typeof now !== 'function') {
        throwOption({ message: 'TeamStore: now must be a function.', option: 'now' });
    }
}

/** @param {{ eventEmitter: unknown }} arg0 @returns {void} */
function validateEventEmitter({ eventEmitter }) {
    if (eventEmitter !== null && (typeof eventEmitter !== 'object' || typeof (/** @type {{emit?: unknown}} */ (eventEmitter)).emit !== 'function')) {
        throwOption({ message: 'TeamStore: eventEmitter must be null or emit-capable.', option: 'eventEmitter' });
    }
}

/** @param {{ leadId: unknown }} arg0 @returns {string} */
function validateLeadId({ leadId }) {
    if (typeof leadId !== 'string' || leadId.trim() === '') {
        throwOption({ message: 'TeamStore: leadId must be a non-empty string.', option: 'id' });
    }
    storeFileNameFor({ id: leadId, kind: 'team' });
    return leadId;
}

/** @param {{ payload: TeamRecord }} arg0 @returns {number} */
function payloadBytes({ payload }) {
    return Buffer.byteLength(JSON.stringify(payload, null, 2), 'utf8');
}

/**
 * @param {{ leadId: unknown, data: unknown, requireLeadMatch: boolean }} arg0
 * @returns {TeamRecord}
 */
function normalizeInputRecord({ leadId, data, requireLeadMatch }) {
    if (!isPlainObject(data)) {
        throwOption({ message: 'TeamStore: record data must be a plain TeamRecord object.', option: 'team' });
    }
    const record = /** @type {Record<string, unknown>} */ (data);
    if (requireLeadMatch && record.leadId !== leadId) {
        throwOption({ message: `TeamStore: record leadId does not match requested leadId.`, option: 'team' });
    }
    const candidate = /** @type {Record<string, unknown>} */ ({ ...record, leadId });
    if (candidate.updatedAt === undefined || candidate.updatedAt === null) candidate.updatedAt = 0;
    if (candidate.revision === undefined) candidate.revision = 0;
    return normalizeTeamRecord({ value: candidate, now: () => 0 });
}

/**
 * @param {{ payload: TeamRecord, scrubSecrets: boolean, maxBytes: number }} arg0
 * @returns {TeamRecord}
 */
function preparePayload({ payload, scrubSecrets, maxBytes }) {
    let prepared = payload;
    if (scrubSecrets) {
        prepared = /** @type {TeamRecord} */ (scrubSecretsDeep({ value: payload, includeInstances: false }));
    }
    if (payloadBytes({ payload: prepared }) > maxBytes) {
        throwOption({
            message: `Team record for lead "${payload.leadId}" exceeds rea_state_max_bytes (${maxBytes} bytes).`,
            option: 'rea_state_max_bytes'
        });
    }
    return prepared;
}

/**
 * @param {{ value: unknown, expectedLeadId?: string|null, fileName?: string|null }} arg0
 * @returns {{ ok: true, record: TeamRecord } | { ok: false, reason: string }}
 */
function validateStoredRecord({ value, expectedLeadId = null, fileName = null }) {
    if (!isPlainObject(value)) return { ok: false, reason: 'invalid team payload' };
    const record = /** @type {Record<string, unknown>} */ (value);
    if (record.version !== TEAM_VERSION) return { ok: false, reason: 'invalid team payload' };
    if (typeof record.leadId !== 'string' || record.leadId.trim() === '') {
        return { ok: false, reason: 'invalid team payload' };
    }
    if (expectedLeadId !== null && record.leadId !== expectedLeadId) {
        return { ok: false, reason: 'leadId mismatch' };
    }
    if (fileName !== null) {
        let expectedFileName = '';
        try {
            expectedFileName = storeFileNameFor({ id: record.leadId, kind: 'team' });
        } catch {
            return { ok: false, reason: 'invalid team payload' };
        }
        if (expectedFileName !== fileName) return { ok: false, reason: 'leadId mismatch' };
    }
    if (typeof record.revision !== 'number' || typeof record.updatedAt !== 'number') {
        return { ok: false, reason: 'invalid team payload' };
    }
    try {
        return { ok: true, record: normalizeTeamRecord({ value: record, now: () => 0 }) };
    } catch {
        return { ok: false, reason: 'invalid team payload' };
    }
}

/**
 * File-backed team store: one atomic JSON file per lead.
 */
export class LocalFileTeamStore {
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
    constructor({ dir = 'teams', eventEmitter = null, scrubSecrets = true, now = Date.now } = {}) {
        if (typeof dir !== 'string' || dir.trim() === '') {
            throwOption({ message: 'LocalFileTeamStore: dir must be a non-empty string.', option: 'dir' });
        }
        validateEventEmitter({ eventEmitter });
        validateNow({ now });
        this.#dir = dir;
        this.#eventEmitter = eventEmitter;
        this.#scrubSecrets = scrubSecrets !== false;
        this.#now = now;
    }

    /** @param {{ leadId: string }} arg0 @returns {{ filePath: string, fileName: string }} */
    #pathFor({ leadId }) {
        validateLeadId({ leadId });
        const fileName = storeFileNameFor({ id: leadId, kind: 'team' });
        return { filePath: join(this.#dir, fileName), fileName };
    }

    /** @param {{ leadId: string|null, reason: string, path: string }} arg0 @returns {void} */
    #warnCorrupt({ leadId, reason, path }) {
        emitEvent({
            emitter: this.#eventEmitter,
            name: EVENTS.CLIENT.WARNING,
            payload: { code: 'TEAM_STORE_CORRUPT', leadId, reason, path }
        });
    }

    /**
     * @param {{ leadId: string, filePath: string, fileName: string }} arg0
     * @returns {Promise<TeamRecord|null>}
     */
    async #read({ leadId, filePath, fileName }) {
        const read = await readStoredJson({ filePath, version: TEAM_VERSION });
        if (read.status === 'missing') return null;
        let reason = '';
        /** @type {TeamRecord|null} */
        let record = null;
        if (read.status !== 'ok') {
            reason = read.reason ?? read.kind ?? 'corrupt';
        } else {
            const checked = validateStoredRecord({ value: read.value, expectedLeadId: leadId, fileName });
            if (checked.ok) record = checked.record;
            else reason = checked.reason;
        }
        if (reason !== '' || record === null) {
            const safeReason = reason === '' ? 'invalid team payload' : reason;
            const quarantinePath = await quarantineFile({ filePath, reason: safeReason });
            this.#warnCorrupt({ leadId, reason: safeReason, path: quarantinePath });
            return null;
        }
        return cloneValue({ value: record });
    }

    /** @param {{ payload: TeamRecord }} arg0 @returns {TeamRecord} */
    #prepare({ payload }) {
        return preparePayload({
            payload,
            scrubSecrets: this.#scrubSecrets,
            maxBytes: LIMITS.rea_state_max_bytes
        });
    }

    /**
     * @param {{ leadId?: string, data?: TeamRecord }} [arg0]
     * @returns {Promise<{ file: string, payload: TeamRecord }>}
     */
    async save({ leadId, data } = {}) {
        const id = validateLeadId({ leadId });
        const normalized = normalizeInputRecord({ leadId: id, data, requireLeadMatch: true });
        const { filePath, fileName } = this.#pathFor({ leadId: id });
        return withFileLock({
            path: filePath,
            option: 'leadId',
            fn: async () => {
                const existing = await this.#read({ leadId: id, filePath, fileName });
                const next = {
                    ...normalized,
                    revision: (existing?.revision ?? 0) + 1,
                    updatedAt: this.#now()
                };
                const prepared = this.#prepare({ payload: next });
                await writeJsonAtomic({ filePath, data: prepared });
                return { file: filePath, payload: cloneValue({ value: prepared }) };
            }
        });
    }

    /**
     * @param {{ leadId?: string, updater?: TeamUpdater }} [arg0]
     * @returns {Promise<TeamRecord|null>}
     */
    async update({ leadId, updater } = {}) {
        const id = validateLeadId({ leadId });
        if (typeof updater !== 'function') {
            throwOption({ message: 'TeamStore.update requires an updater function.', option: 'updater' });
        }
        const { filePath, fileName } = this.#pathFor({ leadId: id });
        return withFileLock({
            path: filePath,
            option: 'leadId',
            fn: async () => {
                const current = await this.#read({ leadId: id, filePath, fileName });
                const input = current ? cloneValue({ value: current }) : null;
                const result = await updater(input);
                if (result === null) return current ? cloneValue({ value: current }) : null;
                const normalized = normalizeInputRecord({ leadId: id, data: result, requireLeadMatch: false });
                const next = {
                    ...normalized,
                    revision: (current?.revision ?? 0) + 1,
                    updatedAt: this.#now()
                };
                const prepared = this.#prepare({ payload: next });
                await writeJsonAtomic({ filePath, data: prepared });
                return cloneValue({ value: prepared });
            }
        });
    }

    /** @param {string} leadId @returns {Promise<TeamRecord|null>} */
    async load(leadId) {
        const id = validateLeadId({ leadId });
        const { filePath, fileName } = this.#pathFor({ leadId: id });
        return this.#read({ leadId: id, filePath, fileName });
    }

    /** @returns {Promise<string[]>} */
    async list() {
        /** @type {Array<import('node:fs').Dirent>} */
        let entries;
        try {
            entries = await readdir(this.#dir, { withFileTypes: true });
        } catch (error) {
            if (/** @type {{code?: string}} */ (error)?.code === 'ENOENT') return [];
            throw error;
        }
        /** @type {Set<string>} */
        const ids = new Set();
        for (const entry of entries) {
            if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.includes('.corrupt-')) continue;
            const filePath = join(this.#dir, entry.name);
            const read = await readStoredJson({ filePath, version: TEAM_VERSION });
            if (read.status === 'missing') continue;
            let reason = '';
            let leadId = null;
            if (read.status !== 'ok') {
                reason = read.reason ?? read.kind ?? 'corrupt';
            } else {
                const raw = read.value;
                if (isPlainObject(raw) && typeof raw.leadId === 'string' && raw.leadId.trim() !== '') {
                    leadId = raw.leadId;
                }
                const checked = validateStoredRecord({ value: raw, fileName: entry.name });
                if (checked.ok) {
                    ids.add(checked.record.leadId);
                    continue;
                }
                reason = checked.reason;
            }
            const safeReason = reason === '' ? 'invalid team payload' : reason;
            const quarantinePath = await quarantineFile({ filePath, reason: safeReason });
            this.#warnCorrupt({ leadId, reason: safeReason, path: quarantinePath });
        }
        return [...ids].sort();
    }
}

/**
 * Process-local team store with the same contract and deep copies.
 */
export class InMemoryTeamStore {
    /** @type {Map<string, TeamRecord>} */
    #records = new Map();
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

    /** @param {{ leadId: string, payload: TeamRecord }} arg0 @returns {TeamRecord} */
    #persist({ leadId, payload }) {
        const prepared = preparePayload({
            payload,
            scrubSecrets: this.#scrubSecrets,
            maxBytes: LIMITS.rea_state_max_bytes
        });
        const stored = cloneValue({ value: prepared });
        this.#records.set(leadId, stored);
        return cloneValue({ value: stored });
    }

    /**
     * @template T
     * @param {{ leadId: string, run: () => T|Promise<T> }} arg0
     * @returns {Promise<T>}
     */
    async #enqueue({ leadId, run }) {
        const previous = this.#tails.get(leadId) ?? Promise.resolve();
        const task = previous.catch(() => undefined).then(run);
        const tail = task.then(() => undefined, () => undefined);
        this.#tails.set(leadId, tail);
        try {
            return await task;
        } finally {
            if (this.#tails.get(leadId) === tail) this.#tails.delete(leadId);
        }
    }

    /**
     * @param {{ leadId?: string, data?: TeamRecord }} [arg0]
     * @returns {Promise<{ payload: TeamRecord }>}
     */
    async save({ leadId, data } = {}) {
        const id = validateLeadId({ leadId });
        const normalized = normalizeInputRecord({ leadId: id, data, requireLeadMatch: true });
        return this.#enqueue({
            leadId: id,
            run: () => {
                const existing = this.#records.get(id) ?? null;
                const payload = {
                    ...normalized,
                    revision: (existing?.revision ?? 0) + 1,
                    updatedAt: this.#now()
                };
                return { payload: this.#persist({ leadId: id, payload }) };
            }
        });
    }

    /**
     * @param {{ leadId: string, updater: TeamUpdater }} arg0
     * @returns {Promise<TeamRecord|null>}
     */
    async #runUpdate({ leadId, updater }) {
        const current = this.#records.get(leadId) ?? null;
        const input = current ? cloneValue({ value: current }) : null;
        const result = await updater(input);
        if (result === null) return current ? cloneValue({ value: current }) : null;
        const normalized = normalizeInputRecord({ leadId, data: result, requireLeadMatch: false });
        const payload = {
            ...normalized,
            revision: (current?.revision ?? 0) + 1,
            updatedAt: this.#now()
        };
        return this.#persist({ leadId, payload });
    }

    /**
     * @param {{ leadId?: string, updater?: TeamUpdater }} [arg0]
     * @returns {Promise<TeamRecord|null>}
     */
    async update({ leadId, updater } = {}) {
        const id = validateLeadId({ leadId });
        if (typeof updater !== 'function') {
            throwOption({ message: 'TeamStore.update requires an updater function.', option: 'updater' });
        }
        return this.#enqueue({ leadId: id, run: () => this.#runUpdate({ leadId: id, updater }) });
    }

    /** @param {string} leadId @returns {Promise<TeamRecord|null>} */
    async load(leadId) {
        const id = validateLeadId({ leadId });
        const stored = this.#records.get(id);
        return stored ? cloneValue({ value: stored }) : null;
    }

    /** @returns {Promise<string[]>} */
    async list() {
        return [...this.#records.keys()].sort();
    }
}
