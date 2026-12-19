// @ts-check
/**
 * @file Async spawn/session/team lifecycle helpers.
 * @version 1.0.0
 *
 * @description
 * Called from existing async spawn chains only. Every service call is caught
 * independently, errors are reported through onWarning without throwing, and
 * sync spawn APIs stay synchronous. Services are passed structurally; this
 * module imports no engine or session-service module.
 */

import { LIMITS } from '../../core/limit-config.mjs';
import { sumSpawnUsage } from '../spawn-registry.mjs';

/**
 * @typedef {{
 *   resolveOwner: (arg0: { sessionId: string|null }) => Promise<unknown>|unknown,
 *   attachWorker: (arg0: Record<string, unknown>) => Promise<unknown>|unknown,
 *   recordUsage: (arg0: Record<string, unknown>) => Promise<unknown>|unknown,
 *   recordReport: (arg0: Record<string, unknown>) => Promise<unknown>|unknown
 * }} TeamLifecycleService
 */

/**
 * @typedef {{
 *   ensureSession: (arg0: Record<string, unknown>) => Promise<unknown>|unknown
 * }} SessionLifecycleService
 */

/** @param {unknown} error @returns {string} */
function errorMessage(error) {
    if (error && typeof error === 'object' && typeof (/** @type {{message?: unknown}} */ (error)).message === 'string') {
        return /** @type {string} */ (/** @type {{message: string}} */ (error).message);
    }
    return String(error ?? '');
}

/** @param {{ values: unknown[] }} arg0 @returns {string|null} */
function firstNonEmptyString({ values }) {
    for (const value of values) {
        if (typeof value === 'string' && value.trim() !== '') return value;
    }
    return null;
}

/**
 * Calls onWarning safely; a throwing warning callback is swallowed.
 * @param {{ onWarning: unknown, error: unknown, stage: string, spawnId: string|null }} arg0
 * @returns {void}
 */
function safeWarn({ onWarning, error, stage, spawnId }) {
    if (typeof onWarning !== 'function') return;
    try {
        onWarning(error, { stage, spawnId });
    } catch {
        // Warning callbacks must never break the spawn lifecycle.
    }
}

/** @param {{ target: unknown, key: string, value: string|null, overwrite?: boolean }} arg0 @returns {void} */
function setIfAbsent({ target, key, value, overwrite = false }) {
    if (!target || typeof target !== 'object' || typeof value !== 'string' || value === '') return;
    try {
        const record = /** @type {Record<string, unknown>} */ (target);
        const current = record[key];
        if (overwrite || current === null || current === undefined || current === '') record[key] = value;
    } catch {
        // A frozen host object must not break the hook.
    }
}

/** @param {{ parentSession: unknown, spawn: unknown }} arg0 @returns {string|null} */
function parentSessionIdFor({ parentSession, spawn }) {
    const parent = parentSession && typeof parentSession === 'object'
        ? /** @type {Record<string, unknown>} */ (parentSession)
        : {};
    const record = spawn && typeof spawn === 'object' ? /** @type {Record<string, unknown>} */ (spawn) : {};
    return firstNonEmptyString({
        values: [
            record.parentSessionId,
            parent._sessionServiceId,
            parent.sessionId,
            parent._explicitSessionId
        ]
    });
}

/** @param {{ spawn: unknown, childSession: unknown }} arg0 @returns {string|null} */
function deriveChildSessionId({ spawn, childSession }) {
    const record = spawn && typeof spawn === 'object' ? /** @type {Record<string, unknown>} */ (spawn) : {};
    const child = childSession && typeof childSession === 'object'
        ? /** @type {Record<string, unknown>} */ (childSession)
        : {};
    // The child's own session record id wins over the spawn's first-record id:
    // a hedged (or fallback) attempt has its own record and must attach as its
    // own worker while `spawn.sessionId` keeps the first record.
    return firstNonEmptyString({
        values: [
            child._sessionServiceId,
            child._explicitSessionId,
            child.sessionId,
            record.sessionId,
            child._threadId
        ]
    });
}

/**
 * Registers a spawned worker session with the team and session services.
 * Never throws; failures are collected and reported through onWarning.
 * @param {{
 *   parentSession?: Record<string, unknown>|null,
 *   spawn?: Record<string, unknown>|null,
 *   childSession?: Record<string, unknown>|null,
 *   profile?: { name?: string }|null,
 *   teamService?: TeamLifecycleService|null,
 *   sessionService?: SessionLifecycleService|null,
 *   onWarning?: ((error: unknown, meta: {stage: string, spawnId: string|null}) => void)|null
 * }} [arg0]
 * @returns {Promise<{ attached: boolean, leadId: string|null, childSessionId: string|null, memberKey: string|null, errors: Array<{stage: string, message: string}> }>}
 */
export async function registerSpawnWorker({
    parentSession = null, spawn = null, childSession = null, profile = null,
    teamService = null, sessionService = null, onWarning = null
} = {}) {
    /** @type {Array<{stage: string, message: string}>} */
    const errors = [];
    const spawnId = spawn && typeof spawn.id === 'string' ? spawn.id : null;
    /** @param {{ stage: string, error: unknown }} arg0 @returns {void} */
    const recordError = ({ stage, error }) => {
        errors.push({ stage, message: errorMessage(error) });
        safeWarn({ onWarning, error, stage, spawnId });
    };
    if (!teamService) {
        return { attached: false, leadId: null, childSessionId: null, memberKey: null, errors: [] };
    }
    const parentId = parentSessionIdFor({ parentSession, spawn });
    /** @type {string|null} */
    let leadId = null;
    try {
        if (typeof teamService.resolveOwner === 'function') {
            const resolved = await teamService.resolveOwner({ sessionId: parentId });
            if (typeof resolved === 'string' && resolved !== '') leadId = resolved;
        }
    } catch (error) {
        recordError({ stage: 'resolveOwner', error });
    }
    const resolvedLeadId = leadId;
    if (leadId === null) {
        leadId = firstNonEmptyString({
            values: [
                parentSession && typeof parentSession === 'object' ? parentSession._leadId : null,
                spawn && typeof spawn === 'object' ? spawn.leadId : null
            ]
        });
    }
    if (leadId === null) {
        return { attached: false, leadId: null, childSessionId: null, memberKey: null, errors };
    }
    setIfAbsent({ target: spawn, key: 'parentSessionId', value: parentId });
    setIfAbsent({ target: spawn, key: 'leadId', value: leadId, overwrite: resolvedLeadId !== null });

    /** @type {string|null} */
    let childSessionId = deriveChildSessionId({ spawn, childSession });
    let ensureOk = true;
    if (sessionService && childSession) {
        const child = /** @type {Record<string, unknown>} */ (childSession);
        const rawId = childSessionId;
        const threadId = firstNonEmptyString({ values: [child._threadId, rawId] });
        try {
            if (typeof sessionService.ensureSession === 'function') {
                const ensured = await sessionService.ensureSession({
                    sessionId: rawId,
                    threadId,
                    parentId: parentId ?? null,
                    role: 'worker',
                    metadata: { spawnId: spawn && typeof spawn.id === 'string' ? spawn.id : null }
                });
                const ensuredId = ensured && typeof ensured === 'object' && typeof (/** @type {{id?: unknown}} */ (ensured)).id === 'string'
                    ? /** @type {{id: string}} */ (ensured).id
                    : null;
                if (ensuredId !== null && ensuredId !== '') {
                    childSessionId = ensuredId;
                    setIfAbsent({ target: spawn, key: 'sessionId', value: ensuredId });
                    setIfAbsent({ target: child, key: '_sessionServiceId', value: ensuredId });
                }
            }
        } catch (error) {
            ensureOk = false;
            recordError({ stage: 'ensureSession', error });
        }
    }
    if (!sessionService || ensureOk) {
        setIfAbsent({ target: spawn, key: 'sessionId', value: childSessionId });
    }
    if (!childSession || childSessionId === null || !ensureOk) {
        return {
            attached: false,
            leadId,
            childSessionId,
            memberKey: null,
            errors
        };
    }
    const nodeId = spawn && typeof spawn.nodeId === 'string' && spawn.nodeId !== '' ? spawn.nodeId : null;
    const title = profile && typeof profile.name === 'string' ? profile.name : null;
    let attached = false;
    let memberKey = null;
    try {
        if (typeof teamService.attachWorker === 'function') {
            await teamService.attachWorker({
                leadId,
                sessionId: childSessionId,
                parentSessionId: parentId,
                nodeId,
                title
            });
            attached = true;
            memberKey = `${nodeId ?? 'local'}:${childSessionId}`;
        }
    } catch (error) {
        recordError({ stage: 'attachWorker', error });
    }
    return { attached, leadId, childSessionId, memberKey, errors };
}

/** @typedef {import('../spawn-registry.mjs').SpawnUsage} SpawnUsage */
/** @typedef {{ sessionId: string, usage: SpawnUsage|null }} AttemptUsage */
/** @typedef {{ tokens: number|null, cost: number|null, settled: boolean, status: string }} RecordedAttemptUsage */
/**
 * @typedef {{
 *   leadId: string,
 *   winnerSessionId: string|null,
 *   usageSettled: boolean,
 *   usageStatus: string,
 *   teamService: TeamLifecycleService,
 *   spawnId: string|null,
 *   onWarning: ((error: unknown, meta: {stage: string, spawnId: string|null}) => void)|null,
 *   recorded: Map<string, RecordedAttemptUsage>,
 *   chain: Promise<void>,
 *   reconcileQueued: boolean,
 *   settling: boolean,
 *   reconcileAfterSettle: boolean
 * }} SpawnSettlementState
 */

/** @type {WeakMap<Record<string, unknown>, SpawnSettlementState>} */
const SPAWN_SETTLEMENT_STATE = new WeakMap();

/**
 * The exact usage fields recorded for one attempt (TeamService replaces, not
 * accumulates, so absolute values keep late reconciliation idempotent).
 * @param {{ attempt: AttemptUsage, isWinner: boolean, usageSettled: boolean, usageStatus: string }} arg0
 * @returns {{ sessionId: string, tokens: number|null, cost: number|null, settled: boolean, status: string }}
 */
function attemptUsagePayload({ attempt, isWinner, usageSettled, usageStatus }) {
    const usage = attempt.usage;
    const tokens = usage && Object.hasOwn(usage, 'total_tokens') ? usage.total_tokens ?? null : null;
    const cost = usage && Object.hasOwn(usage, 'cost_usd') ? usage.cost_usd ?? null : null;
    return {
        sessionId: attempt.sessionId,
        tokens,
        cost,
        settled: isWinner ? usageSettled : false,
        status: isWinner ? usageStatus : 'waiting',
    };
}

/**
 * Records one attempt's usage and updates the state only after the service call
 * succeeds.
 * @param {{
 *   state: SpawnSettlementState,
 *   payload: { sessionId: string, tokens: number|null, cost: number|null, settled: boolean, status: string },
 *   recordError: ((arg0: {stage: string, error: unknown}) => void)|null
 * }} arg0
 * @returns {Promise<void>}
 */
async function recordSpawnAttemptUsage({ state, payload, recordError }) {
    try {
        await state.teamService.recordUsage({
            leadId: state.leadId,
            sessionId: payload.sessionId,
            tokens: payload.tokens,
            cost: payload.cost,
            settled: payload.settled,
            status: payload.status,
        });
        state.recorded.set(payload.sessionId, {
            tokens: payload.tokens,
            cost: payload.cost,
            settled: payload.settled,
            status: payload.status,
        });
    } catch (err) {
        if (recordError) recordError({ stage: 'recordUsage', error: err });
        else safeWarn({ onWarning: state.onWarning, error: err, stage: 'recordUsage', spawnId: state.spawnId });
    }
}

/**
 * Non-blocking reconciliation for a hedged attempt that reports its usage after
 * the spawn settled. Only changed per-attempt values are written; TeamService
 * replaces tokens/cost so absolute usage never double counts.
 * shortcut: only attempt settlement and explicit settleSpawnServices calls
 * reconcile late usage; a third-party mutation after attempt completion needs a
 * later settle/continueSpawn.
 * @param {{ spawn?: Record<string, unknown>|null, teamService?: TeamLifecycleService|null }} [arg0]
 * @returns {void}
 */
export function scheduleSpawnUsageReconciliation({ spawn = null, teamService = null } = {}) {
    if (!spawn || typeof spawn !== 'object' || !teamService) return;
    const state = SPAWN_SETTLEMENT_STATE.get(spawn);
    if (!state || state.teamService !== teamService) return;
    if (state.settling) {
        state.reconcileAfterSettle = true;
        return;
    }
    if (state.reconcileQueued) return;
    state.reconcileQueued = true;
    state.chain = state.chain.then(async () => {
        state.reconcileQueued = false;
        const attempts = attemptUsageEntries({ record: spawn });
        for (const attempt of attempts) {
            const isWinner = state.winnerSessionId === null
                ? attempts.length === 1
                : attempt.sessionId === state.winnerSessionId;
            const payload = attemptUsagePayload({
                attempt,
                isWinner,
                usageSettled: state.usageSettled,
                usageStatus: state.usageStatus,
            });
            const previous = state.recorded.get(payload.sessionId);
            if (previous
                && previous.tokens === payload.tokens
                && previous.cost === payload.cost
                && previous.settled === payload.settled
                && previous.status === payload.status) {
                continue;
            }
            await recordSpawnAttemptUsage({ state, payload, recordError: null });
        }
    }).catch(() => {
        // Late reconciliation is best-effort and must not surface as an unhandled rejection.
    });
}

/**
 * The distinct attempt session ids of a spawn with each attempt's own spend.
 * Real records expose the additive `usageBySession` map; a plain record falls
 * back to its sessions list, then to the single/legacy `spawn.sessionId`.
 * @param {{ record: Record<string, unknown> }} arg0
 * @returns {Array<AttemptUsage>}
 */
function attemptUsageEntries({ record }) {
    /** @type {Array<AttemptUsage>} */
    const entries = [];
    /** @param {{ sessionId: unknown, usage: unknown }} arg0 */
    const add = ({ sessionId, usage }) => {
        if (typeof sessionId !== 'string' || sessionId.trim() === '') return;
        /** @type {SpawnUsage|null} */
        const usageValue = usage && typeof usage === 'object'
            ? /** @type {SpawnUsage} */ (/** @type {unknown} */ (usage))
            : null;
        const index = entries.findIndex((entry) => entry.sessionId === sessionId);
        if (index === -1) {
            entries.push({ sessionId, usage: usageValue });
            return;
        }
        // A fallback retry can reuse one session id; its spend sums onto the
        // single roster entry for that id.
        entries[index].usage = sumSpawnUsage([entries[index].usage, usageValue]);
    };
    const bySession = record.usageBySession;
    if (bySession instanceof Map) {
        const map = /** @type {Map<unknown, unknown>} */ (/** @type {unknown} */ (bySession));
        for (const [sessionId, usage] of map) add({ sessionId, usage });
    } else if (bySession && typeof bySession === 'object' && !Array.isArray(bySession)) {
        for (const [sessionId, usage] of Object.entries(/** @type {Record<string, unknown>} */ (bySession))) {
            add({ sessionId, usage });
        }
    } else if (Array.isArray(record.sessions)) {
        for (const session of record.sessions) {
            if (!session || typeof session !== 'object') continue;
            const child = /** @type {Record<string, unknown>} */ (session);
            add({
                sessionId: firstNonEmptyString({
                    values: [child._sessionServiceId, child._explicitSessionId, child.sessionId],
                }),
                usage: child._lastRunUsage,
            });
        }
    }
    if (entries.length === 0 && typeof record.sessionId === 'string' && record.sessionId !== '') {
        entries.push({
            sessionId: record.sessionId,
            usage: record.usage && typeof record.usage === 'object'
                ? /** @type {SpawnUsage} */ (/** @type {unknown} */ (record.usage))
                : null,
        });
    }
    return entries;
}

/**
 * Settles spawn usage and a report through the team service. Never throws;
 * usage and report failures are caught independently.
 * @param {{
 *   spawn?: Record<string, unknown>|null,
 *   parentSession?: Record<string, unknown>|null,
 *   teamService?: TeamLifecycleService|null,
 *   sessionService?: SessionLifecycleService|null,
 *   outcome?: string,
 *   result?: unknown,
 *   error?: unknown,
 *   onWarning?: ((error: unknown, meta: {stage: string, spawnId: string|null}) => void)|null
 * }} [arg0]
 * @returns {Promise<{ settled: false }|{ settled: true, errors: Array<{stage: string, message: string}> }>}
 */
export async function settleSpawnServices({
    spawn = null, parentSession = null, teamService = null, sessionService = null,
    outcome, result = null, error = null, onWarning = null
} = {}) {
    if (!teamService) return { settled: false };
    /** @type {Array<{stage: string, message: string}>} */
    const errors = [];
    const spawnId = spawn && typeof spawn.id === 'string' ? spawn.id : null;
    /** @param {{ stage: string, error: unknown }} arg0 @returns {void} */
    const recordError = ({ stage, error: err }) => {
        errors.push({ stage, message: errorMessage(err) });
        safeWarn({ onWarning, error: err, stage, spawnId });
    };
    const parent = parentSession && typeof parentSession === 'object'
        ? /** @type {Record<string, unknown>} */ (parentSession)
        : {};
    const record = spawn && typeof spawn === 'object' ? /** @type {Record<string, unknown>} */ (spawn) : {};
    const lookupId = firstNonEmptyString({
        values: [
            parent._sessionServiceId,
            parent.sessionId,
            parent._explicitSessionId,
            record.parentSessionId
        ]
    });
    /** @type {string|null} */
    let leadId = null;
    try {
        if (typeof teamService.resolveOwner === 'function') {
            const resolved = await teamService.resolveOwner({ sessionId: lookupId });
            if (typeof resolved === 'string' && resolved !== '') leadId = resolved;
        }
    } catch (err) {
        recordError({ stage: 'resolveOwner', error: err });
    }
    if (leadId === null) {
        leadId = firstNonEmptyString({ values: [parent._leadId, record.leadId] });
    }
    if (leadId === null) return { settled: false };

    const outcomeKey = outcome === 'done' ? 'done' : outcome === 'aborted' ? 'aborted' : 'failed';
    const usageSettled = outcomeKey !== 'aborted';
    const usageStatus = outcomeKey === 'done' ? 'done' : outcomeKey === 'aborted' ? 'waiting' : 'error';
    const reportState = outcomeKey === 'done' ? 'done' : outcomeKey === 'aborted' ? 'waiting' : 'failed';
    const session = record.session && typeof record.session === 'object'
        ? /** @type {Record<string, unknown>} */ (record.session)
        : {};
    const winner = record.winner && typeof record.winner === 'object'
        ? /** @type {Record<string, unknown>} */ (record.winner)
        : null;
    // Winner id keeps the legacy first-record pin for a winner-first hedge; a
    // winner-second hedge reports the winning attempt's own session id.
    const winnerSessionId = winner
        ? firstNonEmptyString({
            values: [
                session._sessionServiceId,
                winner._sessionServiceId,
                session._explicitSessionId,
                winner._explicitSessionId,
                session.sessionId,
                winner.sessionId,
                record.sessionId
            ],
        })
        : firstNonEmptyString({
            values: [record.sessionId, session._sessionServiceId, session._explicitSessionId, session.sessionId],
        });
    const attempts = attemptUsageEntries({ record });
    if (attempts.length === 0 && winnerSessionId !== null) {
        attempts.push({
            sessionId: winnerSessionId,
            usage: record.usage && typeof record.usage === 'object'
                ? /** @type {SpawnUsage} */ (/** @type {unknown} */ (record.usage))
                : null,
        });
    }

    /** @type {SpawnSettlementState} */
    let state = {
        leadId,
        winnerSessionId,
        usageSettled,
        usageStatus,
        teamService,
        spawnId,
        onWarning,
        recorded: new Map(),
        chain: Promise.resolve(),
        reconcileQueued: false,
        settling: false,
        reconcileAfterSettle: false,
    };
    const stateKey = spawn && typeof spawn === 'object' ? spawn : null;
    const existingState = stateKey ? SPAWN_SETTLEMENT_STATE.get(stateKey) : null;
    if (existingState) {
        // Serialize after any queued late reconciliation before writing this turn.
        existingState.settling = true;
        await existingState.chain;
        existingState.leadId = leadId;
        existingState.winnerSessionId = winnerSessionId;
        existingState.usageSettled = usageSettled;
        existingState.usageStatus = usageStatus;
        existingState.teamService = teamService;
        existingState.spawnId = spawnId;
        existingState.onWarning = onWarning;
        state = existingState;
    } else if (stateKey) {
        SPAWN_SETTLEMENT_STATE.set(stateKey, state);
    }

    state.settling = true;
    try {
        for (const attempt of attempts) {
            const isWinner = state.winnerSessionId === null
                ? attempts.length === 1
                : attempt.sessionId === state.winnerSessionId;
            const payload = attemptUsagePayload({
                attempt,
                isWinner,
                usageSettled: state.usageSettled,
                usageStatus: state.usageStatus,
            });
            await recordSpawnAttemptUsage({ state, payload, recordError });
        }
    } finally {
        state.settling = false;
    }
    if (state.reconcileAfterSettle) {
        state.reconcileAfterSettle = false;
        scheduleSpawnUsageReconciliation({ spawn, teamService });
    }

    try {
        const rawText = outcomeKey === 'done'
            ? String(result ?? '')
            : (error === null || error === undefined ? '' : errorMessage(error));
        if (rawText !== '') {
            const text = rawText.slice(0, LIMITS.runner_summary_chars);
            await teamService.recordReport({
                leadId,
                report: {
                    sessionId: winnerSessionId,
                    state: reportState,
                    text,
                    artifacts: []
                }
            });
        }
    } catch (err) {
        recordError({ stage: 'recordReport', error: err });
    }
    return { settled: true, errors };
}
