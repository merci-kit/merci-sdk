// @ts-check
/**
 * @file REA run controller: phases, records, verification, approvals, decisions, outcome, events, persistence.
 */
import { randomUUID } from 'node:crypto';
import { LIMITS } from '../../core/limit-config.mjs';
import { EVENTS, RunContext, emitEvent } from '../../core/events.mjs';
import {
    AbortedError,
    BudgetExceededError,
    ConfigurationError,
    GuardrailViolationError,
    MaxTurnsExceededError,
    VerificationError,
    isAbortError
} from '../../core/errors.mjs';
import {
    REA_DECISION_KIND,
    REA_PHASE,
    REA_RECORD_TYPE,
    REA_RUN_STATUS,
    REA_STOP_REASON,
    createLoopRecord,
    createRunState
} from './records.mjs';
import { evaluateStop } from './stop-policy.mjs';
import { runVerifiers as runConfiguredVerifiers } from './verification.mjs';
import {
    createApprovalRequest,
    findPendingApprovals,
    resolveApprovalRecord
} from './approval.mjs';
import { LocalFileRunTrajectoryStore } from './trajectory.mjs';

/**
 * @typedef {{
 *   version: number,
 *   runId: string,
 *   parentRunId: string|null,
 *   sessionId: string|null,
 *   threadId: string|null,
 *   ownerRunId: string|null,
 *   leaseId: string|null,
 *   leadId: string|null,
 *   workspaceId: string|null,
 *   objective: string|null,
 *   intent: { goal: string, constraints: unknown[], successCriteria: unknown[], origin: string },
 *   plan: unknown,
 *   phase: string,
 *   iteration: number,
 *   globalIteration: number|null,
 *   attempt: number,
 *   startedAt: number,
 *   updatedAt: number,
 *   endedAt: number|null,
 *   limits: Record<string, unknown>,
 *   completionPolicy: 'verified_required'|'allow_unverified',
 *   usage: Record<string, unknown>|null,
 *   progress: Record<string, unknown>|null,
 *   budget: Record<string, unknown>|null,
 *   verification: { passed: boolean, results?: Array<{ name: string, passed: boolean }> }|null,
 *   status: string,
 *   stopReason: string|null,
 *   detail: string|null,
 *   failureClass: string|null,
 *   deliverableRef: string|null,
 *   trajectoryRef: string|null,
 *   error: string|null
 * }} RunState
 * @typedef {Record<string, unknown>} LoopRecord
 * @typedef {import('./verification.mjs').Verifier} Verifier
 * @typedef {{
 *   load: (runId: string) => Promise<unknown>,
 *   append: (arg0: { runId: string, record: LoopRecord, state: RunState }) => Promise<unknown>,
 *   save: (arg0: { runId: string, state: RunState, records?: LoopRecord[] }) => Promise<unknown>,
 *   clear: (runId: string) => Promise<void>
 * }} RunTrajectoryStore
 * @typedef {{
 *   aborted?: boolean,
 *   humanStopped?: boolean,
 *   safetyBlocked?: boolean,
 *   budgetExceeded?: boolean,
 *   deadlineExceeded?: boolean,
 *   structuralCap?: { reason: string, detail?: string }|null,
 *   verificationFailed?: boolean,
 *   noProgress?: boolean,
 *   unrecoverableError?: boolean,
 *   degradedCompletion?: boolean,
 *   proposal?: { kind: string, verified?: boolean, reason?: string, detail?: string, [key: string]: unknown }|null
 * }} StopSignals
 */

/** @type {Set<string>} */
const TERMINAL_STATUSES = new Set([
    REA_RUN_STATUS.DONE,
    REA_RUN_STATUS.UNVERIFIED,
    REA_RUN_STATUS.FAILED,
    REA_RUN_STATUS.ABORTED
]);

const EVENT_BY_RECORD_TYPE = Object.freeze({
    [REA_RECORD_TYPE.RUN_STARTED]: EVENTS.REA.RUN_STARTED,
    [REA_RECORD_TYPE.INTENT_CAPTURED]: EVENTS.REA.INTENT_CAPTURED,
    [REA_RECORD_TYPE.PLAN_UPDATED]: EVENTS.REA.PLAN_UPDATED,
    [REA_RECORD_TYPE.ACTION_SELECTED]: EVENTS.REA.ACTION_SELECTED,
    [REA_RECORD_TYPE.ACTION_STARTED]: EVENTS.REA.ACTION_STARTED,
    [REA_RECORD_TYPE.OBSERVATION]: EVENTS.REA.OBSERVATION,
    [REA_RECORD_TYPE.REFLECTION]: EVENTS.REA.REFLECTION,
    [REA_RECORD_TYPE.MEMORY_UPDATED]: EVENTS.REA.MEMORY_UPDATED,
    [REA_RECORD_TYPE.APPROVAL_REQUESTED]: EVENTS.REA.APPROVAL_REQUESTED,
    [REA_RECORD_TYPE.APPROVAL_RESOLVED]: EVENTS.REA.APPROVAL_RESOLVED,
    [REA_RECORD_TYPE.DECISION]: EVENTS.REA.DECISION,
    [REA_RECORD_TYPE.RUN_ENDED]: EVENTS.REA.RUN_ENDED
});

const RESERVED_RECORD_KEYS = new Set(['seq', 'type', 'runId', 'parentRunId', 'sessionId', 'phase', 'at']);

/** @param {Record<string, unknown>} value */
function stripReserved(value) {
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [key, entry] of Object.entries(value ?? {})) {
        if (!RESERVED_RECORD_KEYS.has(key) && entry !== undefined) out[key] = entry;
    }
    return out;
}

/** @param {unknown} error */
function errorMessage(error) {
    try {
        if (error instanceof Error) return error.message;
        if (error && typeof error === 'object' && 'message' in error) return String(/** @type {{message?: unknown}} */ (error).message ?? '');
        return String(error ?? '');
    } catch {
        return 'Unknown error';
    }
}

/** @param {{ err: unknown, signal?: AbortSignal|null }} arg0 */
function safeIsAbort({ err, signal: abortSignal = null }) {
    try {
        return isAbortError({ err, signal: abortSignal ?? undefined });
    } catch {
        return false;
    }
}

/**
 * @param {Record<string, unknown>|null|undefined} usage
 * @returns {Record<string, unknown>|null}
 */
function normalizeUsage(usage) {
    if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null;
    const raw = /** @type {Record<string, unknown>} */ (usage);
    /** @type {Record<string, unknown>} */
    const out = { ...raw };
    if (out.prompt_tokens !== undefined) out.promptTokens = out.prompt_tokens;
    if (out.completion_tokens !== undefined) out.completionTokens = out.completion_tokens;
    if (out.cost_usd !== undefined) out.costUsd = out.cost_usd;
    return out;
}

/**
 * Create a REA run controller.
 * @param {{
 *   runId?: string,
 *   parentRunId?: string|null,
 *   sessionId?: string|null,
 *   threadId?: string|null,
 *   ownerRunId?: string|null,
 *   leaseId?: string|null,
 *   leadId?: string|null,
 *   workspaceId?: string|null,
 *   objective?: string|null,
 *   intent?: Record<string, unknown>|null,
 *   limits?: Record<string, unknown>|null,
 *   completionPolicy?: 'verified_required'|'allow_unverified',
 *   verifiers?: Verifier[],
 *   signal?: AbortSignal|null,
 *   runContext?: RunContext|null,
 *   emitter?: import('node:events').EventEmitter|null,
 *   trajectoryStore?: RunTrajectoryStore|null,
 *   trajectoryDir?: string|null,
 *   now?: () => number,
 *   idFactory?: () => string,
 *   maxRecords?: number
 * }} [options]
 */
export function createReaRun(options = {}) {
    const now = typeof options.now === 'function' ? options.now : Date.now;
    const idFactory = typeof options.idFactory === 'function' ? options.idFactory : randomUUID;
    const runId = options.runId ?? idFactory();
    const emitter = options.emitter ?? null;
    const runContext = options.runContext instanceof RunContext
        ? options.runContext
        : new RunContext({ runId, parentRunId: options.parentRunId ?? null, sessionId: options.sessionId ?? null });
    const verifiers = Array.isArray(options.verifiers) ? options.verifiers : [];
    const trajectoryStore = options.trajectoryStore
        ?? (options.trajectoryDir ? new LocalFileRunTrajectoryStore({ dir: options.trajectoryDir, eventEmitter: emitter, now }) : null);
    const signal = options.signal ?? null;
    const maxRecords = Number.isInteger(options.maxRecords) && /** @type {number} */ (options.maxRecords) > 0
        ? /** @type {number} */ (options.maxRecords)
        : LIMITS.rea_trajectory_max_records;
    const state = createRunState({
        runId,
        parentRunId: options.parentRunId ?? null,
        sessionId: options.sessionId ?? null,
        threadId: options.threadId ?? null,
        ownerRunId: options.ownerRunId ?? null,
        leaseId: options.leaseId ?? null,
        leadId: options.leadId ?? null,
        workspaceId: options.workspaceId ?? null,
        objective: options.objective ?? null,
        intent: options.intent ?? null,
        limits: options.limits ?? null,
        completionPolicy: options.completionPolicy,
        now
    });
    const currentState = /** @type {RunState} */ (/** @type {unknown} */ (state));
    /** @type {LoopRecord[]} */
    const records = [];
    /** @type {Map<string, Record<string, unknown>>} */
    const approvals = new Map();
    /** @type {Set<string>} */
    const resolvedApprovals = new Set();
    let seq = 0;
    let started = false;

    const isTerminal = () => TERMINAL_STATUSES.has(currentState.status);
    const touch = () => { currentState.updatedAt = now(); };

    /** @param {unknown} error */
    const warnSaveFailure = (error) => {
        emitEvent({
            emitter,
            name: EVENTS.CLIENT.WARNING,
            payload: { code: 'REA_TRAJECTORY_SAVE_FAILED', runId, error: errorMessage(error) },
            runContext
        });
    };

    /** @param {{ runId: string, state: RunState, records: LoopRecord[] }} input */
    const saveState = async ({ runId: id, state: persistedState, records: persistedRecords }) => {
        if (!trajectoryStore || typeof trajectoryStore.save !== 'function') return;
        try {
            await trajectoryStore.save({ runId: id, state: persistedState, records: persistedRecords });
        } catch (error) {
            warnSaveFailure(error);
        }
    };

    /**
     * @param {{ type: string, [key: string]: unknown }} arg0
     */
    const appendRecord = async ({ type, ...payload }) => {
        seq += 1;
        touch();
        const record = createLoopRecord({ run: state, type, payload: stripReserved(payload), seq, now });
        records.push(record);
        if (records.length > maxRecords) {
            // Keep the opening records and the latest tail; trajectory stores
            // apply the same retention rule to persisted snapshots.
            let dropIndex = 2;
            while (dropIndex < records.length - 1 && records.length > maxRecords) {
                records.splice(dropIndex, 1);
            }
        }
        if (trajectoryStore && typeof trajectoryStore.append === 'function') {
            try {
                await trajectoryStore.append({ runId, record, state: currentState });
            } catch (error) {
                warnSaveFailure(error);
            }
        }
        const eventName = EVENT_BY_RECORD_TYPE[/** @type {keyof typeof EVENT_BY_RECORD_TYPE} */ (type)];
        if (eventName) {
            emitEvent({ emitter, name: eventName, payload: { ...record }, runContext });
        }
        return record;
    };

    /** @param {{ goal?: unknown, constraints?: unknown[], successCriteria?: unknown[], origin?: unknown }|null|undefined} intent */
    const normalizeIntent = (intent) => ({
        goal: typeof intent?.goal === 'string' ? intent.goal : String(intent?.goal ?? ''),
        constraints: Array.isArray(intent?.constraints) ? [...intent.constraints] : [],
        successCriteria: Array.isArray(intent?.successCriteria) ? [...intent.successCriteria] : [],
        origin: typeof intent?.origin === 'string' ? intent.origin : 'host'
    });

    /** @returns {{ state: RunState, records: LoopRecord[], pendingApprovals: Array<Record<string, unknown>> }} */
    const snapshotRaw = () => ({
        state: structuredClone(/** @type {RunState} */ (state)),
        records: structuredClone(records),
        pendingApprovals: structuredClone(findPendingApprovals({ records, runId }))
    });

    /** @param {{ error?: unknown, humanStopped?: boolean, verificationFailed?: boolean }} [arg0] */
    const classifyFail = ({ error, humanStopped = false, verificationFailed = false } = {}) => {
        if (safeIsAbort({ err: error, signal: signal?.aborted ? signal : null })) {
            return {
                status: REA_RUN_STATUS.ABORTED,
                stopReason: humanStopped === true ? REA_STOP_REASON.HUMAN_STOP : REA_STOP_REASON.ABORTED
            };
        }
        if (error instanceof BudgetExceededError) return { status: REA_RUN_STATUS.FAILED, stopReason: REA_STOP_REASON.BUDGET };
        if (error instanceof GuardrailViolationError) return { status: REA_RUN_STATUS.FAILED, stopReason: REA_STOP_REASON.SAFETY_BLOCK };
        if (error instanceof MaxTurnsExceededError) return { status: REA_RUN_STATUS.FAILED, stopReason: REA_STOP_REASON.MAX_TURNS };
        if (verificationFailed === true || error instanceof VerificationError) {
            return { status: REA_RUN_STATUS.FAILED, stopReason: REA_STOP_REASON.VERIFICATION };
        }
        return { status: REA_RUN_STATUS.FAILED, stopReason: REA_STOP_REASON.ERROR };
    };

    /** @param {Record<string, unknown>} decision */
    const decisionPayload = (decision) => {
        const record = /** @type {Record<string, unknown>} */ (decision.record ?? null);
        return {
            ...stripReserved(record ?? {}),
            stopped: decision.stop === true,
            status: decision.status ?? currentState.status,
            stopReason: decision.stopReason ?? currentState.stopReason,
            decisionKind: decision.decisionKind ?? (decision.stop ? 'stop' : 'continue'),
            reason: decision.reason ?? decision.stopReason ?? decision.detail ?? decision.decisionKind ?? null,
            ...(decision.detail !== undefined ? { detail: decision.detail } : {}),
            ...(decision.failureClass !== undefined ? { failureClass: decision.failureClass } : {})
        };
    };

    const run = {
        get runId() { return runId; },
        get isEnded() { return currentState.endedAt !== null || isTerminal(); },

        /** @param {{ input?: Record<string, unknown>|null, intent?: Record<string, unknown>|null }} [arg0] */
        async start({ input = null, intent = null } = {}) {
            if (started) return snapshotRaw();
            started = true;
            const source = /** @type {Record<string, unknown>} */ (input ?? {});
            const derived = intent ?? {
                goal: typeof source.goal === 'string' ? source.goal : String(source.text ?? ''),
                constraints: [],
                successCriteria: [],
                origin: 'host'
            };
            currentState.intent = normalizeIntent(/** @type {Record<string, unknown>|null|undefined} */ (derived));
            if (!currentState.objective) currentState.objective = currentState.intent.goal || null;
            currentState.phase = REA_PHASE.INTENT;
            currentState.status = REA_RUN_STATUS.RUNNING;
            await appendRecord({ type: REA_RECORD_TYPE.RUN_STARTED, input: null });
            currentState.phase = REA_PHASE.REASON;
            await appendRecord({ type: REA_RECORD_TYPE.INTENT_CAPTURED, intent: currentState.intent });
            return snapshotRaw();
        },

        /** @param {{ plan?: unknown, reason?: string|null }} [arg0] */
        async setPlan({ plan, reason = null } = {}) {
            if (isTerminal()) return null;
            currentState.plan = plan ?? null;
            currentState.phase = REA_PHASE.REASON;
            return await appendRecord({ type: REA_RECORD_TYPE.PLAN_UPDATED, plan: plan ?? null, reason });
        },

        /** @param {{ iteration?: number, globalIteration?: number|null }} [arg0] */
        async noteIteration({ iteration, globalIteration = null } = {}) {
            if (isTerminal()) return;
            if (typeof iteration === 'number') currentState.iteration = iteration;
            if (globalIteration !== undefined) currentState.globalIteration = globalIteration;
            touch();
            await saveState({ runId, state: currentState, records });
        },

        /** @param {{ attempt?: number, previousError?: string|null }} [arg0] */
        async beginAttempt({ attempt = 1, previousError = null } = {}) {
            if (isTerminal()) return;
            currentState.attempt = attempt;
            touch();
            if (attempt > 1) {
                currentState.phase = REA_PHASE.REASON;
                await appendRecord({
                    type: REA_RECORD_TYPE.REFLECTION,
                    kind: 'retry',
                    attempt,
                    previousError
                });
                await appendRecord({
                    type: REA_RECORD_TYPE.DECISION,
                    kind: REA_DECISION_KIND.RETRY,
                    decisionKind: REA_DECISION_KIND.RETRY,
                    reason: previousError ?? 'retry',
                    failureClass: null,
                    attempt
                });
            } else {
                await saveState({ runId, state: currentState, records });
            }
        },

        /** @param {{ action?: Record<string, unknown> }} [arg0] */
        async selectAction({ action } = {}) {
            if (isTerminal()) return null;
            if (!action || typeof action !== 'object' || typeof /** @type {Record<string, unknown>} */ (action).type !== 'string') {
                throw new ConfigurationError({ message: 'selectAction requires an action with a string type.', options: { option: 'action' } });
            }
            currentState.phase = REA_PHASE.ACT;
            return await appendRecord({ type: REA_RECORD_TYPE.ACTION_SELECTED, action });
        },

        /** @param {{ action?: Record<string, unknown> }} [arg0] */
        async startAction({ action } = {}) {
            if (isTerminal()) return null;
            const lastSelected = [...records].reverse().find((record) => record.type === REA_RECORD_TYPE.ACTION_SELECTED);
            if (!lastSelected) {
                throw new ConfigurationError({ message: 'startAction requires a previously selected action.', options: { option: 'action' } });
            }
            currentState.phase = REA_PHASE.ACT;
            const chosen = action && typeof action === 'object' ? action : /** @type {Record<string, unknown>} */ (lastSelected.action);
            return await appendRecord({ type: REA_RECORD_TYPE.ACTION_STARTED, action: chosen });
        },

        /** @param {{ observation?: Record<string, unknown> }} [arg0] */
        async observe({ observation } = {}) {
            if (isTerminal()) return null;
            const obs = observation && typeof observation === 'object' ? /** @type {Record<string, unknown>} */ (observation) : {};
            if (obs.usage !== undefined) {
                currentState.usage = { ...(currentState.usage ?? {}), ...(normalizeUsage(/** @type {Record<string, unknown>} */ (obs.usage)) ?? {}) };
            }
            if (obs.progress && typeof obs.progress === 'object') {
                currentState.progress = { ...(currentState.progress ?? {}), .../** @type {Record<string, unknown>} */ (obs.progress) };
            }
            if (typeof obs.iteration === 'number') currentState.iteration = obs.iteration;
            currentState.phase = REA_PHASE.OBSERVE;
            return await appendRecord({
                type: REA_RECORD_TYPE.OBSERVATION,
                observation: obs,
                ...stripReserved(obs)
            });
        },

        /** @param {{ reflection?: Record<string, unknown> }} [arg0] */
        async reflect({ reflection } = {}) {
            if (isTerminal()) return null;
            const ref = reflection && typeof reflection === 'object' ? /** @type {Record<string, unknown>} */ (reflection) : {};
            if (ref.verification && typeof ref.verification === 'object') {
                currentState.verification = /** @type {{ passed: boolean, results?: Array<{ name: string, passed: boolean }> }} */ (ref.verification);
            }
            if (ref.noProgress === true) {
                currentState.progress = { ...(currentState.progress ?? {}), noProgress: true };
            }
            currentState.phase = REA_PHASE.ADJUST;
            return await appendRecord({
                type: REA_RECORD_TYPE.REFLECTION,
                reflection: ref,
                ...stripReserved(ref)
            });
        },

        /** @param {{ update?: Record<string, unknown> }} [arg0] */
        async recordMemoryUpdated({ update } = {}) {
            if (isTerminal()) return null;
            if (!currentState.phase) currentState.phase = REA_PHASE.OBSERVE;
            return await appendRecord({
                type: REA_RECORD_TYPE.MEMORY_UPDATED,
                update: update ?? null,
                ...(update && typeof update === 'object' ? stripReserved(/** @type {Record<string, unknown>} */ (update)) : {})
            });
        },

        /** @param {{ context?: unknown, signal?: AbortSignal|null }} [arg0] */
        async runVerifiers({ context = null, signal: verifierSignal = null } = {}) {
            const result = await runConfiguredVerifiers({
                verifiers,
                run: state,
                context,
                signal: verifierSignal ?? signal
            });
            currentState.verification = result;
            currentState.phase = REA_PHASE.ADJUST;
            touch();
            await appendRecord({
                type: REA_RECORD_TYPE.REFLECTION,
                kind: 'verification',
                passed: result.passed,
                results: result.results,
                verification: result
            });
            return result;
        },

        hasVerifiers() {
            return verifiers.length > 0;
        },

        /** @param {{ kind?: string, payload?: unknown, timeoutMs?: number|null }} [arg0] */
        async requestApproval({ kind, payload = null, timeoutMs = null } = {}) {
            const request = createApprovalRequest({
                run: state,
                kind: /** @type {string} */ (kind),
                payload,
                timeoutMs,
                idFactory,
                now
            });
            const id = String(/** @type {Record<string, unknown>} */ (request).id ?? idFactory());
            const stored = { .../** @type {Record<string, unknown>} */ (request), id };
            approvals.set(id, stored);
            currentState.status = REA_RUN_STATUS.AWAITING_HUMAN;
            touch();
            await appendRecord({
                type: REA_RECORD_TYPE.APPROVAL_REQUESTED,
                ...stripReserved(stored),
                request: stored,
                id,
                kind,
                payload,
                timeoutMs
            });
            return stored;
        },

        /** @param {{ id?: string, approved?: boolean, resolution?: unknown }} [arg0] */
        async resolveApproval({ id, approved = false, resolution = null } = {}) {
            const key = String(id ?? '');
            if (!approvals.has(key) || resolvedApprovals.has(key)) {
                throw new ConfigurationError({
                    message: `Unknown or already-resolved approval request "${key}".`,
                    options: { option: 'approvalId' }
                });
            }
            const request = /** @type {Record<string, unknown>} */ (approvals.get(key));
            resolvedApprovals.add(key);
            const resolved = resolveApprovalRecord({
                request,
                approved: approved === true,
                resolution,
                now
            });
            if (approved === true) currentState.status = REA_RUN_STATUS.RUNNING;
            touch();
            return await appendRecord({
                type: REA_RECORD_TYPE.APPROVAL_RESOLVED,
                ...stripReserved(/** @type {Record<string, unknown>} */ (resolved)),
                id: key,
                approved: approved === true,
                resolution
            });
        },

        /** @param {{ signals?: Record<string, unknown>, proposal?: { kind: string, verified?: boolean, reason?: string, detail?: string, [key: string]: unknown }|null, verification?: { passed: boolean, results?: Array<{ name: string, passed: boolean }> }|null, progress?: Record<string, unknown>|null, budget?: Record<string, unknown>|null, error?: unknown, classification?: string|null }} [arg0] */
        async decide({
            signals = {},
            proposal = null,
            verification = null,
            progress = null,
            budget = null,
            error = null,
            classification = null
        } = {}) {
            if (isTerminal()) {
                return {
                    stop: true,
                    status: currentState.status,
                    stopReason: currentState.stopReason,
                    detail: currentState.detail,
                    decisionKind: 'stop'
                };
            }
            /** @type {StopSignals & Record<string, unknown>} */
            const normalized = {};
            for (const [key, value] of Object.entries(signals ?? {})) {
                if (typeof value === 'boolean') {
                    if (value === true) normalized[key] = true;
                } else if (value !== undefined && value !== null) {
                    normalized[key] = value;
                }
            }
            if (signal?.aborted === true && normalized.humanStopped !== true) normalized.aborted = true;
            if (verification !== null && verification !== undefined) {
                currentState.verification = verification;
                if (normalized.verificationFailed === undefined) {
                    normalized.verificationFailed = verification.passed === false;
                    if (normalized.verificationFailed !== true) delete normalized.verificationFailed;
                }
            }
            if (progress !== null && progress !== undefined) {
                const progressRecord = progress;
                currentState.progress = { ...(currentState.progress ?? {}), ...progressRecord };
                if (progressRecord.noProgress === true) normalized.noProgress = true;
            }
            if (budget !== null && budget !== undefined) {
                currentState.budget = budget;
                if (budget.exceeded === true) normalized.budgetExceeded = true;
            }
            if (error !== null && error !== undefined) {
                const message = errorMessage(error);
                currentState.error = message;
                if (classification !== null && classification !== undefined) currentState.failureClass = String(classification);
                const failure = /** @type {object} */ (error);
                if (safeIsAbort({ err: error, signal: signal?.aborted ? signal : null })) {
                    normalized.aborted = normalized.humanStopped === true ? false : true;
                    if (normalized.humanStopped === true) delete normalized.aborted;
                } else if (failure instanceof BudgetExceededError) {
                    normalized.budgetExceeded = true;
                } else if (failure instanceof GuardrailViolationError) {
                    normalized.safetyBlocked = true;
                } else if (failure instanceof MaxTurnsExceededError) {
                    normalized.structuralCap = { reason: REA_STOP_REASON.MAX_TURNS };
                } else if (failure instanceof VerificationError) {
                    normalized.verificationFailed = true;
                } else {
                    normalized.unrecoverableError = true;
                }
            }
            normalized.proposal = proposal;
            const result = evaluateStop({
                run: state,
                signals: normalized,
                verification: verification ?? currentState.verification ?? null
            });
            if (result.stop) {
                const decisionKind = REA_DECISION_KIND.STOP;
                const payload = {
                    kind: decisionKind,
                    decisionKind,
                    reason: proposal?.reason ?? result.stopReason,
                    status: result.status,
                    stopReason: result.stopReason,
                    ...(result.detail !== undefined ? { detail: result.detail } : {}),
                    ...(currentState.failureClass !== null ? { failureClass: currentState.failureClass } : {}),
                    ...(proposal ? { proposal } : {})
                };
                await appendRecord({ type: REA_RECORD_TYPE.DECISION, ...payload });
                currentState.status = result.status;
                currentState.stopReason = result.stopReason;
                currentState.detail = result.detail ?? null;
                currentState.endedAt = now();
                currentState.phase = REA_PHASE.ENDED;
                touch();
                await appendRecord({
                    type: REA_RECORD_TYPE.RUN_ENDED,
                    status: result.status,
                    stopReason: result.stopReason,
                    ...(result.detail !== undefined ? { detail: result.detail } : {})
                });
                return { ...result, kind: decisionKind, decisionKind, reason: payload.reason, record: payload };
            }
            const decisionKind = result.decisionKind;
            const payload = {
                decisionKind,
                kind: decisionKind,
                reason: proposal?.reason ?? decisionKind,
                ...(proposal ? { proposal } : {}),
                ...(currentState.failureClass !== null ? { failureClass: currentState.failureClass } : {})
            };
            if (decisionKind === REA_DECISION_KIND.CONTINUE
                || decisionKind === REA_DECISION_KIND.RETRY
                || decisionKind === REA_DECISION_KIND.REPLAN) {
                currentState.phase = REA_PHASE.REASON;
            } else if (decisionKind === REA_DECISION_KIND.AWAIT_APPROVAL) {
                currentState.status = REA_RUN_STATUS.AWAITING_HUMAN;
                currentState.phase = REA_PHASE.ADJUST;
            } else {
                currentState.phase = REA_PHASE.ADJUST;
            }
            await appendRecord({ type: REA_RECORD_TYPE.DECISION, ...payload });
            return { ...result, kind: decisionKind, decisionKind, reason: payload.reason, record: payload };
        },

        /** @param {{ error?: unknown, classification?: string|null, humanStopped?: boolean, verificationFailed?: boolean }} [arg0] */
        async fail({ error, classification = null, humanStopped = false, verificationFailed = false } = {}) {
            if (isTerminal()) {
                return {
                    stop: true,
                    status: currentState.status,
                    stopReason: currentState.stopReason,
                    detail: currentState.detail,
                    decisionKind: 'stop'
                };
            }
            const failed = classifyFail({ error, humanStopped, verificationFailed });
            const detail = errorMessage(error) || null;
            if (classification !== null && classification !== undefined) currentState.failureClass = String(classification);
            currentState.error = detail;
            currentState.status = failed.status;
            currentState.stopReason = failed.stopReason;
            currentState.detail = detail;
            currentState.endedAt = now();
            currentState.phase = REA_PHASE.ADJUST;
            touch();
            const payload = {
                decisionKind: REA_DECISION_KIND.STOP,
                kind: REA_DECISION_KIND.STOP,
                reason: failed.stopReason,
                status: failed.status,
                stopReason: failed.stopReason,
                ...(detail !== null ? { detail } : {}),
                ...(currentState.failureClass !== null ? { failureClass: currentState.failureClass } : {})
            };
            await appendRecord({ type: REA_RECORD_TYPE.DECISION, ...payload });
            currentState.phase = REA_PHASE.ENDED;
            await appendRecord({
                type: REA_RECORD_TYPE.RUN_ENDED,
                status: failed.status,
                stopReason: failed.stopReason,
                ...(detail !== null ? { detail } : {})
            });
            return {
                stop: true,
                kind: 'stop',
                status: failed.status,
                stopReason: failed.stopReason,
                reason: payload.reason,
                detail: detail ?? undefined,
                decisionKind: 'stop',
                record: payload
            };
        },

        snapshot() {
            return snapshotRaw();
        }
    };
    return run;
}

/** @typedef {ReturnType<typeof createReaRun>} ReaRun */
