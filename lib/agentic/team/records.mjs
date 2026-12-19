// @ts-check
/**
 * @file Canonical team record constants and normalizer.
 * @version 1.0.0
 *
 * @description
 * Frozen team enums plus a validating normalizer for the durable TeamRecord
 * aggregate. Timestamps are epoch-ms numbers; every read and write is cloned.
 */

import { ConfigurationError } from '../../core/errors.mjs';
import { isPlainObject } from '../../support/validation.mjs';

/** Version of the persisted TeamRecord shape. */
export const TEAM_VERSION = 1;

/** Lifecycle statuses a roster member may carry. */
export const TEAM_STATUS = Object.freeze({
    RUNNING: 'running',
    DONE: 'done',
    ERROR: 'error',
    WAITING: 'waiting'
});

/** Report states accepted by recordReport/normalize. @type {Set<string>} */
const REPORT_STATES = new Set(['done', 'failed', 'waiting', 'needs-decision']);
/** Authority values accepted by decisions. @type {Set<string>} */
const DECISION_AUTHORITIES = new Set(['lead', 'user']);
/** Roster statuses. @type {Set<string>} */
const ROSTER_STATUSES = new Set(Object.values(TEAM_STATUS));
/** Prototype-polluting keys rejected inside extension maps. */
const FORBIDDEN_EXTENSION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
/** Exact top-level TeamRecord keys; anything else is rejected. */
const RECORD_KEYS = new Set([
    'version', 'leadId', 'revision', 'roster', 'assignments', 'decisions',
    'reports', 'objectiveRef', 'extensions', 'updatedAt'
]);

/**
 * @typedef {Object} TeamRosterEntry
 * @property {string} memberKey
 * @property {string|null} parentSessionId
 * @property {string|null} sessionId
 * @property {string|null} nodeId
 * @property {string|null} title
 * @property {'running'|'done'|'error'|'waiting'} status
 * @property {boolean} settled
 * @property {number|null} tokens
 * @property {number|null} cost
 * @property {number|null} born
 */

/**
 * @typedef {Object} TeamAssignment
 * @property {string} id
 * @property {string} member
 * @property {string|null} workRef
 * @property {number} sentAt
 * @property {number|null} supersededAt
 */

/**
 * @typedef {Object} TeamDecision
 * @property {string} id
 * @property {number} at
 * @property {string} topic
 * @property {string} decision
 * @property {string|null} reason
 * @property {'lead'|'user'} authority
 * @property {string|null} supersedes
 * @property {string[]} refs
 */

/**
 * @typedef {Object} TeamReport
 * @property {string} id
 * @property {number} at
 * @property {string|null} sessionId
 * @property {'done'|'failed'|'waiting'|'needs-decision'} state
 * @property {string} text
 * @property {unknown[]} artifacts
 */

/**
 * @typedef {Object} TeamRecord
 * @property {number} version
 * @property {string} leadId
 * @property {number} revision
 * @property {TeamRosterEntry[]} roster
 * @property {TeamAssignment[]} assignments
 * @property {TeamDecision[]} decisions
 * @property {TeamReport[]} reports
 * @property {string|null} objectiveRef
 * @property {Record<string, Record<string, unknown>>} extensions
 * @property {number} updatedAt
 */

/** @param {string} message @returns {never} */
function fail(message) {
    throw new ConfigurationError({ message: `TeamRecord: ${message}`, options: { option: 'team' } });
}

/** @param {{value: unknown, label: string}} arg0 @returns {Record<string, unknown>} */
function requirePlain({ value, label }) {
    if (!isPlainObject(value)) fail(`${label} must be a plain object.`);
    return /** @type {Record<string, unknown>} */ (value);
}

/** @param {{value: unknown, label: string}} arg0 @returns {string} */
function requireString({ value, label }) {
    if (typeof value !== 'string') fail(`${label} must be a string.`);
    return value;
}

/** @param {{value: unknown, label: string}} arg0 @returns {string} */
function requireNonEmptyString({ value, label }) {
    if (typeof value !== 'string' || value.trim() === '') fail(`${label} must be a non-empty string.`);
    return value;
}

/** @param {{value: unknown, label: string}} arg0 @returns {string|null} */
function optionalString({ value, label }) {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string') fail(`${label} must be a string or null.`);
    return value;
}

/** @param {{value: unknown, label: string}} arg0 @returns {string|null} */
function optionalNonEmptyString({ value, label }) {
    if (value === undefined || value === null) return null;
    return requireNonEmptyString({ value, label });
}

/** @param {{value: unknown, label: string}} arg0 @returns {number} */
function requireFiniteNumber({ value, label }) {
    if (typeof value !== 'number' || !Number.isFinite(value)) fail(`${label} must be a finite number.`);
    return value;
}

/** @param {{value: unknown, label: string}} arg0 @returns {number|null} */
function optionalFiniteNumber({ value, label }) {
    if (value === undefined || value === null) return null;
    return requireFiniteNumber({ value, label });
}

/** @param {{value: unknown, label: string}} arg0 @returns {number|null} */
function optionalNonNegativeNumber({ value, label }) {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        fail(`${label} must be a finite non-negative number or null.`);
    }
    return value;
}

/** @param {{value: unknown, label: string}} arg0 @returns {boolean} */
function optionalBoolean({ value, label }) {
    if (value === undefined || value === null) return false;
    if (typeof value !== 'boolean') fail(`${label} must be a boolean.`);
    return value;
}

/** @param {{value: unknown}} arg0 @returns {unknown} */
function cloneJsonValue({ value }) {
    try {
        return JSON.parse(JSON.stringify(value));
    } catch {
        fail('must be JSON-serializable.');
    }
}

/**
 * @param {{value: unknown}} arg0
 * @returns {Record<string, Record<string, unknown>>}
 */
function normalizeExtensions({ value }) {
    if (value === undefined || value === null) return {};
    if (!isPlainObject(value)) fail('extensions must be a plain object.');
    /** @type {Record<string, Record<string, unknown>>} */
    const out = {};
    for (const [namespace, raw] of Object.entries(value)) {
        if (namespace.trim() === '' || FORBIDDEN_EXTENSION_KEYS.has(namespace)) {
            fail(`extensions namespace '${namespace}' is invalid.`);
        }
        if (!isPlainObject(raw)) fail(`extensions.${namespace} must be a plain object.`);
        out[namespace] = /** @type {Record<string, unknown>} */ (cloneJsonValue({ value: raw }));
    }
    return out;
}

/**
 * @param {{value: unknown, index: number}} arg0
 * @returns {TeamRosterEntry}
 */
function normalizeRosterEntry({ value, index }) {
    const entry = requirePlain({ value, label: `roster[${index}]` });
    const status = entry.status;
    if (typeof status !== 'string' || !ROSTER_STATUSES.has(status)) {
        fail(`roster[${index}].status must be one of ${[...ROSTER_STATUSES].join('/')}.`);
    }
    return {
        memberKey: requireNonEmptyString({ value: entry.memberKey, label: `roster[${index}].memberKey` }),
        parentSessionId: optionalNonEmptyString({ value: entry.parentSessionId, label: `roster[${index}].parentSessionId` }),
        sessionId: optionalNonEmptyString({ value: entry.sessionId, label: `roster[${index}].sessionId` }),
        nodeId: optionalNonEmptyString({ value: entry.nodeId, label: `roster[${index}].nodeId` }),
        title: optionalString({ value: entry.title, label: `roster[${index}].title` }),
        status: /** @type {'running'|'done'|'error'|'waiting'} */ (status),
        settled: optionalBoolean({ value: entry.settled, label: `roster[${index}].settled` }),
        tokens: optionalNonNegativeNumber({ value: entry.tokens, label: `roster[${index}].tokens` }),
        cost: optionalNonNegativeNumber({ value: entry.cost, label: `roster[${index}].cost` }),
        born: optionalFiniteNumber({ value: entry.born, label: `roster[${index}].born` })
    };
}

/**
 * @param {{value: unknown, index: number}} arg0
 * @returns {TeamAssignment}
 */
function normalizeAssignment({ value, index }) {
    const entry = requirePlain({ value, label: `assignments[${index}]` });
    const workRef = entry.workRef;
    if (workRef !== undefined && workRef !== null && typeof workRef !== 'string') {
        fail(`assignments[${index}].workRef must be a string or null.`);
    }
    return {
        id: requireNonEmptyString({ value: entry.id, label: `assignments[${index}].id` }),
        member: requireNonEmptyString({ value: entry.member, label: `assignments[${index}].member` }),
        workRef: workRef === undefined || workRef === null ? null : workRef,
        sentAt: requireFiniteNumber({ value: entry.sentAt, label: `assignments[${index}].sentAt` }),
        supersededAt: optionalFiniteNumber({ value: entry.supersededAt, label: `assignments[${index}].supersededAt` })
    };
}

/**
 * @param {{value: unknown, index: number}} arg0
 * @returns {TeamDecision}
 */
function normalizeDecision({ value, index }) {
    const entry = requirePlain({ value, label: `decisions[${index}]` });
    const authority = entry.authority === undefined ? 'lead' : entry.authority;
    if (typeof authority !== 'string' || !DECISION_AUTHORITIES.has(authority)) {
        fail(`decisions[${index}].authority must be 'lead' or 'user'.`);
    }
    const reason = entry.reason;
    if (reason !== undefined && reason !== null && typeof reason !== 'string') {
        fail(`decisions[${index}].reason must be a string or null.`);
    }
    const supersedes = entry.supersedes;
    if (supersedes !== undefined && supersedes !== null && typeof supersedes !== 'string') {
        fail(`decisions[${index}].supersedes must be a string or null.`);
    }
    const refs = entry.refs === undefined ? [] : entry.refs;
    if (!Array.isArray(refs) || refs.some((ref) => typeof ref !== 'string')) {
        fail(`decisions[${index}].refs must be an array of strings.`);
    }
    return {
        id: requireNonEmptyString({ value: entry.id, label: `decisions[${index}].id` }),
        at: requireFiniteNumber({ value: entry.at, label: `decisions[${index}].at` }),
        topic: requireNonEmptyString({ value: entry.topic, label: `decisions[${index}].topic` }),
        decision: requireNonEmptyString({ value: entry.decision, label: `decisions[${index}].decision` }),
        reason: reason === undefined || reason === null ? null : reason,
        authority: /** @type {'lead'|'user'} */ (authority),
        supersedes: supersedes === undefined || supersedes === null ? null : supersedes,
        refs: [...refs]
    };
}

/**
 * @param {{value: unknown, index: number}} arg0
 * @returns {TeamReport}
 */
function normalizeReport({ value, index }) {
    const entry = requirePlain({ value, label: `reports[${index}]` });
    const state = entry.state;
    if (typeof state !== 'string' || !REPORT_STATES.has(state)) {
        fail(`reports[${index}].state must be one of ${[...REPORT_STATES].join('/')}.`);
    }
    const artifacts = entry.artifacts === undefined ? [] : entry.artifacts;
    if (!Array.isArray(artifacts)) fail(`reports[${index}].artifacts must be an array.`);
    return {
        id: requireNonEmptyString({ value: entry.id, label: `reports[${index}].id` }),
        at: requireFiniteNumber({ value: entry.at, label: `reports[${index}].at` }),
        sessionId: optionalNonEmptyString({ value: entry.sessionId, label: `reports[${index}].sessionId` }),
        state: /** @type {'done'|'failed'|'waiting'|'needs-decision'} */ (state),
        text: requireString({ value: entry.text, label: `reports[${index}].text` }),
        artifacts: /** @type {unknown[]} */ (cloneJsonValue({ value: artifacts }))
    };
}

/**
 * @template T
 * @param {{values: unknown, label: string, id: (entry: T) => string, normalize: (arg0: {value: unknown, index: number}) => T}} arg0
 * @returns {T[]}
 */
function normalizeCollection({ values, label, id, normalize }) {
    const list = values === undefined ? [] : values;
    if (!Array.isArray(list)) fail(`${label} must be an array.`);
    const out = list.map((value, index) => normalize({ value, index }));
    const seen = new Set();
    for (const entry of out) {
        const key = id(entry);
        if (seen.has(key)) fail(`${label} contains duplicate id '${key}'.`);
        seen.add(key);
    }
    return out;
}

/**
 * Validates, fills defaults and deep-clones a TeamRecord. Throws
 * ConfigurationError({options:{option:'team'}}) on invalid input.
 * @param {{ value?: unknown, now?: () => number }} [arg0]
 * @returns {TeamRecord}
 */
export function normalizeTeamRecord({ value, now = Date.now } = {}) {
    const raw = requirePlain({ value, label: 'record' });
    for (const key of Object.keys(raw)) {
        if (!RECORD_KEYS.has(key)) fail(`unknown top-level key '${key}'.`);
    }
    if (raw.version !== TEAM_VERSION) fail(`version must be ${TEAM_VERSION}.`);
    const leadId = requireNonEmptyString({ value: raw.leadId, label: 'leadId' });
    const revision = raw.revision === undefined ? 0 : raw.revision;
    if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 0) {
        fail('revision must be a non-negative integer.');
    }
    const clock = typeof now === 'function' ? now : Date.now;
    const providedUpdatedAt = raw.updatedAt;
    let updatedAt;
    if (providedUpdatedAt === undefined || providedUpdatedAt === null) {
        updatedAt = clock();
        if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) {
            fail('now() must return a finite epoch-ms number.');
        }
    } else {
        updatedAt = requireFiniteNumber({ value: providedUpdatedAt, label: 'updatedAt' });
    }
    const objectiveRef = raw.objectiveRef === undefined || raw.objectiveRef === null
        ? null
        : requireString({ value: raw.objectiveRef, label: 'objectiveRef' });
    const extensions = normalizeExtensions({ value: raw.extensions });
    const roster = normalizeCollection({
        values: raw.roster,
        label: 'roster',
        id: (entry) => entry.memberKey,
        normalize: normalizeRosterEntry
    });
    const assignments = normalizeCollection({
        values: raw.assignments,
        label: 'assignments',
        id: (entry) => entry.id,
        normalize: normalizeAssignment
    });
    const decisions = normalizeCollection({
        values: raw.decisions,
        label: 'decisions',
        id: (entry) => entry.id,
        normalize: normalizeDecision
    });
    const reports = normalizeCollection({
        values: raw.reports,
        label: 'reports',
        id: (entry) => entry.id,
        normalize: normalizeReport
    });
    return {
        version: TEAM_VERSION,
        leadId,
        revision,
        roster,
        assignments,
        decisions,
        reports,
        objectiveRef,
        extensions,
        updatedAt
    };
}
