// @ts-check
/**
 * @file TeamService — mechanism-only lead/worker aggregate.
 * @version 1.0.0
 *
 * @description
 * Roster, assignments, append-only decisions, reports, objectiveRef and
 * namespaced extensions over an injectable TeamStore. SessionService is used
 * only through its public async methods when attached; this module never
 * imports session-service or any engine module statically.
 */

import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { ConfigurationError } from '../../core/errors.mjs';
import { EVENTS, emitEvent } from '../../core/events.mjs';
import { isPlainObject } from '../../support/validation.mjs';
import { normalizeTeamRecord, TEAM_STATUS, TEAM_VERSION } from './records.mjs';

/**
 * @typedef {import('./records.mjs').TeamRecord} TeamRecord
 * @typedef {import('./records.mjs').TeamRosterEntry} TeamRosterEntry
 * @typedef {import('./records.mjs').TeamReport} TeamReport
 * @typedef {import('./store.mjs').TeamStore} TeamStore
 * @typedef {{
 *   get: (arg0: { sessionId?: string|null }) => Promise<Record<string, unknown>|null>,
 *   relink: (arg0: { sessionId?: string|null, parentId?: string|null, leadId?: string|null, role?: string }) => Promise<unknown>,
 *   ensureSession: (arg0: Record<string, unknown>) => Promise<unknown>,
 *   update: (arg0: { sessionId?: string|null, patch: Record<string, unknown> }) => Promise<unknown>
 * }} SessionServiceLike
 * @typedef {{ emit: (name: string, payload: unknown) => void }} EventEmitterLike
 * @typedef {{
 *   leadId: string,
 *   revision: number,
 *   updatedAt: number,
 *   rosterCount: number,
 *   openAssignments: number,
 *   reportCount: number
 * }} TeamSummary
 */

/** @type {Set<string>} */
const STATUS_VALUES = new Set(Object.values(TEAM_STATUS));
const REPORT_STATE_CONFIG = Object.freeze({
    done: Object.freeze({ status: TEAM_STATUS.DONE, settled: true }),
    failed: Object.freeze({ status: TEAM_STATUS.ERROR, settled: true }),
    waiting: Object.freeze({ status: TEAM_STATUS.WAITING, settled: false }),
    'needs-decision': Object.freeze({ status: TEAM_STATUS.WAITING, settled: false })
});
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** @param {string} message @returns {never} */
function failTeam(message) {
    throw new ConfigurationError({ message, options: { option: 'team' } });
}

/** @template T @param {{ value: T }} arg0 @returns {T} */
function cloneValue({ value }) {
    return structuredClone(value);
}

/** @param {{ value: unknown, label: string }} arg0 @returns {string} */
function requireString({ value, label }) {
    if (typeof value !== 'string') failTeam(`${label} must be a string.`);
    return value;
}

/** @param {{ value: unknown, label: string }} arg0 @returns {string} */
function requireNonEmptyString({ value, label }) {
    if (typeof value !== 'string' || value.trim() === '') failTeam(`${label} must be a non-empty string.`);
    return value;
}

/** @param {{ value: unknown, label: string }} arg0 @returns {string|null} */
function optionalString({ value, label }) {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string') failTeam(`${label} must be a string or null.`);
    return value;
}

/**
 * @param {{ value: unknown, label: string }} arg0
 * @returns {unknown}
 */
function cloneJson({ value, label }) {
    try {
        return JSON.parse(JSON.stringify(value));
    } catch {
        failTeam(`${label} must be JSON-serializable.`);
    }
}

/** @param {{ value: unknown, label: string }} arg0 @returns {void} */
function assertNoForbiddenKeys({ value, label }) {
    if (Array.isArray(value)) {
        for (const item of value) assertNoForbiddenKeys({ value: item, label });
        return;
    }
    if (!isPlainObject(value)) return;
    const record = /** @type {Record<string, unknown>} */ (value);
    for (const [key, child] of Object.entries(record)) {
        if (FORBIDDEN_KEYS.has(key)) failTeam(`${label} contains forbidden key '${key}'.`);
        assertNoForbiddenKeys({ value: child, label });
    }
}

/**
 * @param {{ value: unknown, label: string }} arg0
 * @returns {number}
 */
function requireFiniteNumber({ value, label }) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        failTeam(`${label} must be a finite number.`);
    }
    return value;
}

/**
 * @param {{ value: unknown, label: string, optional?: boolean }} arg0
 * @returns {number|null}
 */
function optionalFiniteNumber({ value, label, optional = true }) {
    if (optional && (value === undefined || value === null)) return null;
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        failTeam(`${label} must be a finite number.`);
    }
    return value;
}

/**
 * @param {{ value: unknown, label: string }} arg0
 * @returns {number|null}
 */
function optionalNonNegativeNumber({ value, label }) {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        failTeam(`${label} must be a finite non-negative number or null.`);
    }
    return value;
}

/** @param {{ value: unknown }} arg0 @returns {boolean} */
function isEmitCapable({ value }) {
    return value !== null && typeof value === 'object' && typeof (/** @type {{emit?: unknown}} */ (value)).emit === 'function';
}

/**
 * @param {{ value: unknown, methods: string[], option: string, label: string }} arg0
 * @returns {Record<string, unknown>}
 */
function requireServiceShape({ value, methods, option, label }) {
    if (value === null || typeof value !== 'object') {
        throw new ConfigurationError({ message: `TeamService: ${label} must expose ${methods.join(', ')}.`, options: { option } });
    }
    const record = /** @type {Record<string, unknown>} */ (value);
    for (const method of methods) {
        if (typeof record[method] !== 'function') {
            throw new ConfigurationError({
                message: `TeamService: ${label} must expose ${methods.join(', ')}.`,
                options: { option }
            });
        }
    }
    return record;
}

export class TeamService {
    /** @type {TeamStore} */
    #store;
    /** @type {SessionServiceLike|null} */
    #sessionService;
    /** @type {import('node:events').EventEmitter|null} */
    #eventEmitter;
    /** @type {() => number} */
    #now;

    /**
     * @param {{
     *   store?: TeamStore,
     *   sessionService?: SessionServiceLike|null,
     *   eventEmitter?: EventEmitterLike|null,
     *   now?: () => number
     * }} [arg0]
     */
    constructor({ store, sessionService = null, eventEmitter = null, now = Date.now } = {}) {
        this.#store = /** @type {TeamStore} */ (requireServiceShape({
            value: store,
            methods: ['load', 'save', 'update', 'list'],
            option: 'store',
            label: 'store'
        }));
        if (sessionService !== null) {
            requireServiceShape({
                value: sessionService,
                methods: ['get', 'relink', 'ensureSession', 'update'],
                option: 'sessionService',
                label: 'sessionService'
            });
        }
        if (eventEmitter !== null && !isEmitCapable({ value: eventEmitter })) {
            throw new ConfigurationError({
                message: 'TeamService: eventEmitter must be null or emit-capable.',
                options: { option: 'eventEmitter' }
            });
        }
        if (typeof now !== 'function') {
            throw new ConfigurationError({
                message: 'TeamService: now must be a function.',
                options: { option: 'now' }
            });
        }
        this.#sessionService = /** @type {SessionServiceLike|null} */ (sessionService);
        this.#eventEmitter = /** @type {import('node:events').EventEmitter|null} */ (eventEmitter);
        this.#now = now;
    }

    /** @param {{ leadId: unknown }} arg0 @returns {string} */
    #requireLeadId({ leadId }) {
        return requireNonEmptyString({ value: leadId, label: 'leadId' });
    }

    /** @param {{ name: string, payload: Record<string, unknown> }} arg0 @returns {void} */
    #emit({ name, payload }) {
        emitEvent({ emitter: this.#eventEmitter, name, payload });
    }

    /** @param {string} leadId @returns {TeamRecord} */
    #emptyRecord(leadId) {
        return normalizeTeamRecord({ value: { version: TEAM_VERSION, leadId }, now: () => 0 });
    }

    /**
     * @param {{ leadId?: string }} [arg0]
     * @returns {Promise<TeamRecord|null>}
     */
    async getTeam({ leadId } = {}) {
        const id = this.#requireLeadId({ leadId });
        const record = await this.#store.load(id);
        return record ? cloneValue({ value: record }) : null;
    }

    /** @returns {Promise<TeamSummary[]>} */
    async listTeam() {
        const ids = [...(await this.#store.list())].sort();
        /** @type {TeamSummary[]} */
        const summaries = [];
        for (const leadId of ids) {
            const record = await this.#store.load(leadId);
            if (!record) continue;
            summaries.push({
                leadId: record.leadId,
                revision: record.revision,
                updatedAt: record.updatedAt,
                rosterCount: record.roster.length,
                openAssignments: record.assignments.filter((assignment) => assignment.supersededAt === null).length,
                reportCount: record.reports.length
            });
        }
        return summaries;
    }

    /**
     * @param {{ sessionId?: string }} [arg0]
     * @returns {Promise<TeamRecord>}
     */
    async createLead({ sessionId } = {}) {
        const sid = requireNonEmptyString({ value: sessionId, label: 'sessionId' });
        let leadId = sid;
        if (this.#sessionService) {
            const session = await this.#sessionService.get({ sessionId: sid });
            if (!session) failTeam(`Session '${sid}' was not found.`);
            const archivedAt = /** @type {{archivedAt?: number|null}} */ (session).archivedAt ?? null;
            if (archivedAt !== null || session.status === 'archived') {
                failTeam(`Session '${sid}' is archived and cannot become a lead.`);
            }
            if (session.parentId !== null && session.parentId !== undefined) {
                failTeam(`Session '${sid}' is not a root session and cannot become a lead.`);
            }
            leadId = requireNonEmptyString({ value: session.id, label: 'session.id' });
            if (session.role !== 'lead' || session.leadId !== leadId) {
                await this.#sessionService.update({ sessionId: leadId, patch: { role: 'lead', leadId } });
            }
        }
        let created = false;
        const updated = await this.#store.update({
            leadId,
            updater: (current) => {
                if (current) return null;
                created = true;
                return this.#emptyRecord(leadId);
            }
        });
        if (!updated) failTeam(`Team record for lead '${leadId}' could not be created.`);
        if (created) {
            this.#emit({
                name: EVENTS.TEAM.CREATED,
                payload: { leadId, revision: updated.revision }
            });
        }
        return cloneValue({ value: updated });
    }

    /**
     * @param {{ sessionId?: string, leadId?: string, reparent?: boolean }} [arg0]
     * @returns {Promise<TeamRecord>}
     */
    async handOver({ sessionId, leadId, reparent = true } = {}) {
        const sessionService = this.#sessionService;
        if (!sessionService) failTeam('handOver requires an attached sessionService.');
        const sid = requireNonEmptyString({ value: sessionId, label: 'sessionId' });
        const lid = this.#requireLeadId({ leadId });
        const targetTeam = await this.#store.load(lid);
        if (!targetTeam) failTeam(`Target lead record '${lid}' was not found.`);
        const targetSession = await sessionService.get({ sessionId: lid });
        if (!targetSession || targetSession.id !== lid || targetSession.role !== 'lead') {
            failTeam(`Target session '${lid}' must exist as a lead.`);
        }
        const source = await sessionService.get({ sessionId: sid });
        if (!source) failTeam(`Session '${sid}' was not found.`);
        const archivedAt = /** @type {{archivedAt?: number|null}} */ (source).archivedAt ?? null;
        if (archivedAt !== null || source.status === 'archived') {
            failTeam(`Session '${sid}' is archived and cannot be handed over.`);
        }
        if (source.role === 'lead') failTeam(`Session '${sid}' is already a lead and cannot be handed over.`);
        const sourceId = requireNonEmptyString({ value: source.id, label: 'session.id' });
        if (sourceId === lid) failTeam('A lead cannot hand over to itself.');
        const fromLeadId = typeof source.leadId === 'string' && source.leadId !== '' ? source.leadId : null;
        const reparented = reparent === true && (source.parentId === null || source.parentId === undefined);
        await sessionService.relink({
            sessionId: sourceId,
            parentId: reparented ? lid : undefined,
            leadId: lid,
            role: 'worker'
        });
        let changed = false;
        const updated = await this.#store.update({
            leadId: lid,
            updater: (current) => {
                if (!current) failTeam(`Target lead record '${lid}' was not found.`);
                const memberKey = `local:${sourceId}`;
                const existing = current.roster.find((entry) => entry.memberKey === memberKey) ?? null;
                const entry = {
                    memberKey,
                    parentSessionId: lid,
                    sessionId: sourceId,
                    nodeId: null,
                    title: null,
                    status: TEAM_STATUS.RUNNING,
                    settled: false,
                    tokens: existing?.tokens ?? null,
                    cost: existing?.cost ?? null,
                    born: existing?.born ?? this.#now()
                };
                const roster = existing
                    ? current.roster.map((item) => (item.memberKey === memberKey ? entry : item))
                    : [...current.roster, entry];
                changed = true;
                return { ...current, roster };
            }
        });
        if (changed && updated) {
            this.#emit({
                name: EVENTS.TEAM.HANDOVER,
                payload: {
                    leadId: lid,
                    revision: updated.revision,
                    sessionId: sourceId,
                    fromLeadId,
                    reparented
                }
            });
            this.#emit({
                name: EVENTS.TEAM.UPDATED,
                payload: { leadId: lid, revision: updated.revision, fields: ['roster'] }
            });
        }
        if (!updated) failTeam(`Target lead record '${lid}' was not found.`);
        return cloneValue({ value: updated });
    }

    /**
     * @param {{ leadId?: string, sessionId?: string, parentSessionId?: string|null, nodeId?: string|null, title?: string|null }} [arg0]
     * @returns {Promise<TeamRecord>}
     */
    async attachWorker({ leadId, sessionId, parentSessionId = leadId, nodeId = null, title = null } = {}) {
        const lid = this.#requireLeadId({ leadId });
        const sid = requireNonEmptyString({ value: sessionId, label: 'sessionId' });
        if (parentSessionId !== null) {
            requireNonEmptyString({ value: parentSessionId, label: 'parentSessionId' });
        }
        if (nodeId !== null) requireNonEmptyString({ value: nodeId, label: 'nodeId' });
        if (title !== null) requireString({ value: title, label: 'title' });
        const existingTeam = await this.#store.load(lid);
        if (!existingTeam) failTeam(`Team record for lead '${lid}' was not found.`);
        if (this.#sessionService) {
            const session = await this.#sessionService.get({ sessionId: sid });
            if (!session) failTeam(`Session '${sid}' was not found.`);
            await this.#sessionService.relink({ sessionId: sid, leadId: lid, role: 'worker' });
        }
        const memberKey = `${nodeId ?? 'local'}:${sid}`;
        let changed = false;
        const updated = await this.#store.update({
            leadId: lid,
            updater: (current) => {
                if (!current) failTeam(`Team record for lead '${lid}' was not found.`);
                const existing = current.roster.find((entry) => entry.memberKey === memberKey) ?? null;
                const entry = {
                    memberKey,
                    parentSessionId: parentSessionId ?? null,
                    sessionId: sid,
                    nodeId: nodeId ?? null,
                    title: title ?? null,
                    status: TEAM_STATUS.RUNNING,
                    settled: false,
                    tokens: existing?.tokens ?? null,
                    cost: existing?.cost ?? null,
                    born: existing?.born ?? this.#now()
                };
                const roster = existing
                    ? current.roster.map((item) => (item.memberKey === memberKey ? entry : item))
                    : [...current.roster, entry];
                changed = true;
                return { ...current, roster };
            }
        });
        if (!updated) failTeam(`Team record for lead '${lid}' was not found.`);
        if (changed) {
            this.#emit({
                name: EVENTS.TEAM.WORKER_ATTACHED,
                payload: {
                    leadId: lid,
                    revision: updated.revision,
                    memberKey,
                    sessionId: sid,
                    parentSessionId: parentSessionId ?? null,
                    nodeId: nodeId ?? null,
                    title: title ?? null
                }
            });
        }
        return cloneValue({ value: updated });
    }

    /**
     * @param {{ leadId?: string, report?: Record<string, unknown> }} [arg0]
     * @returns {Promise<TeamRecord>}
     */
    async recordReport({ leadId, report } = {}) {
        const lid = this.#requireLeadId({ leadId });
        if (!isPlainObject(report)) failTeam('report must be a plain object.');
        const reportRecord = /** @type {Record<string, unknown>} */ (report);
        const state = reportRecord.state;
        if (typeof state !== 'string' || !Object.hasOwn(REPORT_STATE_CONFIG, state)) {
            failTeam(`report.state must be one of ${Object.keys(REPORT_STATE_CONFIG).join('/')}.`);
        }
        if (typeof reportRecord.text !== 'string') failTeam('report.text must be a string.');
        const text = reportRecord.text;
        const artifactsInput = reportRecord.artifacts === undefined ? [] : reportRecord.artifacts;
        if (!Array.isArray(artifactsInput)) failTeam('report.artifacts must be an array.');
        const artifacts = /** @type {unknown[]} */ (cloneJson({ value: artifactsInput, label: 'report.artifacts' }));
        const sessionId = optionalString({ value: reportRecord.sessionId, label: 'report.sessionId' });
        if (sessionId !== null && sessionId.trim() === '') failTeam('report.sessionId must be a non-empty string or null.');
        const id = reportRecord.id === undefined || reportRecord.id === null
            ? randomUUID()
            : requireNonEmptyString({ value: reportRecord.id, label: 'report.id' });
        const providedAt = optionalFiniteNumber({ value: reportRecord.at, label: 'report.at' });
        let at = providedAt;
        const stateConfig = REPORT_STATE_CONFIG[/** @type {keyof typeof REPORT_STATE_CONFIG} */ (state)];
        let changed = false;
        const updated = await this.#store.update({
            leadId: lid,
            updater: (current) => {
                if (!current) failTeam(`Team record for lead '${lid}' was not found.`);
                if (current.reports.some((item) => item.id === id)) failTeam(`Report id '${id}' already exists.`);
                if (at === null) at = this.#now();
                /** @type {TeamReport} */
                const entry = {
                    id,
                    at,
                    sessionId,
                    state: /** @type {TeamReport['state']} */ (state),
                    text,
                    artifacts
                };
                const roster = sessionId === null
                    ? current.roster
                    : current.roster.map((member) => (member.sessionId === sessionId
                        ? { ...member, status: stateConfig.status, settled: stateConfig.settled }
                        : member));
                changed = true;
                return { ...current, roster, reports: [...current.reports, entry] };
            }
        });
        if (!updated) failTeam(`Team record for lead '${lid}' was not found.`);
        if (changed) {
            this.#emit({
                name: EVENTS.TEAM.REPORT_RECORDED,
                payload: {
                    leadId: lid,
                    revision: updated.revision,
                    reportId: id,
                    sessionId,
                    state
                }
            });
        }
        return cloneValue({ value: updated });
    }

    /**
     * @param {{ leadId?: string, sessionId?: string|null, memberKey?: string|null, tokens?: number|null, cost?: number|null, settled?: boolean|null, status?: string|null }} [arg0]
     * @returns {Promise<TeamRecord>}
     */
    async recordUsage({
        leadId, sessionId = null, memberKey = null,
        tokens = null, cost = null, settled = null, status = undefined
    } = {}) {
        const lid = this.#requireLeadId({ leadId });
        const member = memberKey === undefined || memberKey === null
            ? null
            : requireNonEmptyString({ value: memberKey, label: 'memberKey' });
        const sid = sessionId === undefined || sessionId === null
            ? null
            : requireNonEmptyString({ value: sessionId, label: 'sessionId' });
        if (member === null && sid === null) failTeam('recordUsage requires memberKey or sessionId.');
        const tokensInput = optionalNonNegativeNumber({ value: tokens, label: 'tokens' });
        const costInput = optionalNonNegativeNumber({ value: cost, label: 'cost' });
        if (settled !== null && settled !== undefined && typeof settled !== 'boolean') {
            failTeam('settled must be a boolean or null.');
        }
        const settledInput = typeof settled === 'boolean' ? settled : null;
        const statusInput = status === undefined || status === null ? null : status;
        if (statusInput !== null && (typeof statusInput !== 'string' || !STATUS_VALUES.has(statusInput))) {
            failTeam(`status must be one of ${[...STATUS_VALUES].join('/')}.`);
        }
        let changed = false;
        const updated = await this.#store.update({
            leadId: lid,
            updater: (current) => {
                if (!current) failTeam(`Team record for lead '${lid}' was not found.`);
                const index = member !== null
                    ? current.roster.findIndex((entry) => entry.memberKey === member)
                    : current.roster.findIndex((entry) => entry.sessionId === sid);
                if (index === -1) failTeam('recordUsage did not match any roster entry.');
                const entry = current.roster[index];
                const nextTokens = tokensInput === null ? entry.tokens : tokensInput;
                const nextCost = costInput === null ? entry.cost : costInput;
                const nextSettled = settledInput === null ? entry.settled : settledInput;
                const nextStatus = statusInput === null ? entry.status : statusInput;
                if (nextTokens === entry.tokens
                    && nextCost === entry.cost
                    && nextSettled === entry.settled
                    && nextStatus === entry.status) {
                    return null;
                }
                const roster = current.roster.map((item, itemIndex) => (itemIndex === index
                    ? {
                        ...item,
                        tokens: nextTokens,
                        cost: nextCost,
                        settled: nextSettled,
                        status: /** @type {TeamRosterEntry['status']} */ (nextStatus)
                    }
                    : item));
                changed = true;
                return { ...current, roster };
            }
        });
        if (!updated) failTeam(`Team record for lead '${lid}' was not found.`);
        if (changed) {
            this.#emit({
                name: EVENTS.TEAM.UPDATED,
                payload: { leadId: lid, revision: updated.revision, fields: ['roster'] }
            });
        }
        return cloneValue({ value: updated });
    }

    /**
     * @param {{ leadId?: string, member?: string, workRef?: string|null, id?: string|null }} [arg0]
     * @returns {Promise<TeamRecord>}
     */
    async assign({ leadId, member, workRef = null, id = null } = {}) {
        const lid = this.#requireLeadId({ leadId });
        const memberValue = requireNonEmptyString({ value: member, label: 'member' }).trim();
        let workRefValue = null;
        if (workRef !== null && workRef !== undefined) {
            if (typeof workRef !== 'string') failTeam('workRef must be a string or null.');
            const trimmedRef = workRef.trim();
            workRefValue = trimmedRef === '' ? null : trimmedRef;
        }
        const assignmentId = id === undefined || id === null
            ? randomUUID()
            : requireNonEmptyString({ value: id, label: 'id' });
        let outMember = memberValue;
        let outWorkRef = workRefValue;
        let changed = false;
        const updated = await this.#store.update({
            leadId: lid,
            updater: (current) => {
                if (!current) failTeam(`Team record for lead '${lid}' was not found.`);
                if (current.assignments.some((entry) => entry.id === assignmentId)) {
                    failTeam(`Assignment id '${assignmentId}' already exists.`);
                }
                const at = this.#now();
                const assignments = current.assignments.map((entry) => (entry.member === memberValue && entry.supersededAt === null
                    ? { ...entry, supersededAt: at }
                    : entry));
                assignments.push({ id: assignmentId, member: memberValue, workRef: workRefValue, sentAt: at, supersededAt: null });
                outMember = memberValue;
                outWorkRef = workRefValue;
                changed = true;
                return { ...current, assignments };
            }
        });
        if (!updated) failTeam(`Team record for lead '${lid}' was not found.`);
        if (changed) {
            this.#emit({
                name: EVENTS.TEAM.ASSIGNMENT_RECORDED,
                payload: {
                    leadId: lid,
                    revision: updated.revision,
                    assignmentId,
                    member: outMember,
                    workRef: outWorkRef
                }
            });
        }
        return cloneValue({ value: updated });
    }

    /**
     * @param {{ leadId?: string, input?: Record<string, unknown> }} [arg0]
     * @returns {Promise<TeamRecord>}
     */
    addDecision = async ({ leadId, input } = {}) => {
        const lid = this.#requireLeadId({ leadId });
        if (!isPlainObject(input)) failTeam('decision input must be a plain object.');
        const inputRecord = /** @type {Record<string, unknown>} */ (input);
        const topic = requireNonEmptyString({ value: inputRecord.topic, label: 'input.topic' });
        const decision = requireNonEmptyString({ value: inputRecord.decision, label: 'input.decision' });
        const reason = optionalString({ value: inputRecord.reason, label: 'input.reason' });
        const authority = inputRecord.authority === undefined ? 'lead' : inputRecord.authority;
        if (authority !== 'lead' && authority !== 'user') {
            failTeam("input.authority must be 'lead' or 'user'.");
        }
        const refsInput = inputRecord.refs === undefined ? [] : inputRecord.refs;
        if (!Array.isArray(refsInput) || refsInput.some((ref) => typeof ref !== 'string')) {
            failTeam('input.refs must be an array of strings.');
        }
        const refs = [...refsInput];
        const supersedes = inputRecord.supersedes === undefined || inputRecord.supersedes === null
            ? null
            : requireNonEmptyString({ value: inputRecord.supersedes, label: 'input.supersedes' });
        const decisionId = inputRecord.id === undefined || inputRecord.id === null
            ? randomUUID()
            : requireNonEmptyString({ value: inputRecord.id, label: 'input.id' });
        let at = optionalFiniteNumber({ value: inputRecord.at, label: 'input.at' });
        let changed = false;
        const updated = await this.#store.update({
            leadId: lid,
            updater: (current) => {
                if (!current) failTeam(`Team record for lead '${lid}' was not found.`);
                if (current.decisions.some((entry) => entry.id === decisionId)) {
                    failTeam(`Decision id '${decisionId}' already exists.`);
                }
                if (supersedes !== null) {
                    const target = current.decisions.find((entry) => entry.id === supersedes);
                    if (!target) failTeam(`Decision to supersede '${supersedes}' was not found.`);
                    if (current.decisions.some((entry) => entry.supersedes === target.id)) {
                        failTeam(`Decision '${supersedes}' was already superseded.`);
                    }
                    if (target.authority === 'user' && authority !== 'user') {
                        failTeam('A user-authority decision can only be superseded by a user-authority decision.');
                    }
                }
                if (at === null) at = this.#now();
                const entry = {
                    id: decisionId,
                    at,
                    topic,
                    decision,
                    reason,
                    authority: /** @type {'lead'|'user'} */ (authority),
                    supersedes,
                    refs: [...refs]
                };
                changed = true;
                return { ...current, decisions: [...current.decisions, entry] };
            }
        });
        if (!updated) failTeam(`Team record for lead '${lid}' was not found.`);
        if (changed) {
            this.#emit({
                name: EVENTS.TEAM.DECISION_RECORDED,
                payload: {
                    leadId: lid,
                    revision: updated.revision,
                    decisionId,
                    topic,
                    authority,
                    supersedes
                }
            });
        }
        return cloneValue({ value: updated });
    };

    /**
     * @param {{ leadId?: string, namespace?: string, patch?: Record<string, unknown>|null }} [arg0]
     * @returns {Promise<TeamRecord>}
     */
    async updateExtension({ leadId, namespace, patch = null } = {}) {
        const lid = this.#requireLeadId({ leadId });
        if (typeof namespace !== 'string') failTeam('namespace must be a non-empty string.');
        const ns = namespace.trim();
        if (ns === '' || FORBIDDEN_KEYS.has(ns)) failTeam(`namespace '${namespace}' is invalid.`);
        const deleteMode = patch === null || patch === undefined;
        let patchClone = null;
        if (!deleteMode) {
            if (!isPlainObject(patch)) failTeam('patch must be a plain object or null.');
            patchClone = /** @type {Record<string, unknown>} */ (cloneJson({ value: patch, label: 'patch' }));
            if (!isPlainObject(patchClone)) failTeam('patch must be a JSON object.');
            assertNoForbiddenKeys({ value: patchClone, label: 'patch' });
        }
        let changed = false;
        const updated = await this.#store.update({
            leadId: lid,
            updater: (current) => {
                if (!current) failTeam(`Team record for lead '${lid}' was not found.`);
                const extensions = current.extensions;
                const hasExisting = Object.hasOwn(extensions, ns);
                const existing = hasExisting ? extensions[ns] : null;
                if (hasExisting && !isPlainObject(existing)) {
                    failTeam(`extensions.${ns} must be a plain object.`);
                }
                if (deleteMode) {
                    if (!hasExisting) return null;
                    const nextExtensions = { ...extensions };
                    delete nextExtensions[ns];
                    changed = true;
                    return { ...current, extensions: nextExtensions };
                }
                const merged = { ...(existing ?? {}), ...(patchClone ?? {}) };
                const mergedClone = /** @type {Record<string, unknown>} */ (cloneJson({ value: merged, label: 'merged extension' }));
                if (hasExisting && isDeepStrictEqual(mergedClone, existing)) return null;
                changed = true;
                return { ...current, extensions: { ...extensions, [ns]: mergedClone } };
            }
        });
        if (!updated) failTeam(`Team record for lead '${lid}' was not found.`);
        if (changed) {
            this.#emit({
                name: EVENTS.TEAM.UPDATED,
                payload: { leadId: lid, revision: updated.revision, fields: ['extensions'] }
            });
        }
        return cloneValue({ value: updated });
    }

    /**
     * @param {{ leadId?: string, objectiveRef?: string|null }} [arg0]
     * @returns {Promise<TeamRecord>}
     */
    async setObjectiveRef({ leadId, objectiveRef } = {}) {
        const lid = this.#requireLeadId({ leadId });
        let next = null;
        if (objectiveRef !== null) {
            if (typeof objectiveRef !== 'string') failTeam('objectiveRef must be a string or null.');
            const trimmed = objectiveRef.trim();
            next = trimmed === '' ? null : trimmed;
        }
        let changed = false;
        const updated = await this.#store.update({
            leadId: lid,
            updater: (current) => {
                if (!current) failTeam(`Team record for lead '${lid}' was not found.`);
                if (current.objectiveRef === next) return null;
                changed = true;
                return { ...current, objectiveRef: next };
            }
        });
        if (!updated) failTeam(`Team record for lead '${lid}' was not found.`);
        if (changed) {
            this.#emit({
                name: EVENTS.TEAM.UPDATED,
                payload: { leadId: lid, revision: updated.revision, fields: ['objectiveRef'] }
            });
        }
        return cloneValue({ value: updated });
    }

    /**
     * @param {{ sessionId?: string|null }} [arg0]
     * @returns {Promise<string|null>}
     */
    async resolveOwner({ sessionId } = {}) {
        const sessionService = this.#sessionService;
        if (!sessionService) return null;
        if (sessionId === null || sessionId === undefined || sessionId === '') return null;
        if (typeof sessionId !== 'string') failTeam('sessionId must be a string.');
        const start = sessionId.trim();
        if (start === '') return null;
        /** @type {string|null} */
        let current = start;
        /** @type {Set<string>} */
        const visited = new Set();
        while (current !== null) {
            const record = await sessionService.get({ sessionId: current });
            if (!record) return null;
            const recordId = typeof record.id === 'string' && record.id !== '' ? record.id : current;
            if (visited.has(recordId)) return null;
            visited.add(recordId);
            if (record.role === 'lead') return recordId;
            if (typeof record.leadId === 'string' && record.leadId !== '') return record.leadId;
            const parentId = record.parentId;
            if (typeof parentId !== 'string' || parentId === '') return null;
            current = parentId;
        }
        return null;
    }

    /**
     * @param {{ leadId?: string }} [arg0]
     * @returns {Promise<TeamRosterEntry[]>}
     */
    async rosterFor({ leadId } = {}) {
        const id = this.#requireLeadId({ leadId });
        const record = await this.#store.load(id);
        return record ? cloneValue({ value: record.roster }) : [];
    }

    /**
     * @param {{ leadId?: string }} [arg0]
     * @returns {Promise<TeamRecord|null>}
     */
    async snapshot({ leadId } = {}) {
        const id = this.#requireLeadId({ leadId });
        const record = await this.#store.load(id);
        return record ? cloneValue({ value: record }) : null;
    }
}

/**
 * Creates a TeamService.
 * @param {ConstructorParameters<typeof TeamService>[0]} [options]
 * @returns {TeamService}
 */
export function createTeamService(options = {}) {
    return new TeamService(options);
}
