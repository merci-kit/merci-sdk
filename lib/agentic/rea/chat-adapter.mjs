// @ts-check
/**
 * @file Chat-loop integration helpers + legacy finishReason/status mapping.
 */
import { LIMITS } from '../../core/limit-config.mjs';
import { RunContext } from '../../core/events.mjs';
import {
    AbortedError,
    BudgetExceededError,
    GuardrailViolationError,
    MerciError,
    OrchestrationExhaustedError,
    configurationError
} from '../../core/errors.mjs';
import { isPlainObject, isRecordObject } from '../../support/validation.mjs';
import { extractUserText } from '../guardrails.mjs';
import { sessionEmitter } from '../agentic-step-utils.mjs';
import {
    REA_COMPLETION_POLICY,
    REA_STOP_REASON
} from './records.mjs';
import { createReaRun } from './controller.mjs';
import { LocalFileRunTrajectoryStore } from './trajectory.mjs';

/**
 * @typedef {{
 *   eventEmitter?: { emit: Function }|null,
 *   sessionId?: string|null,
 *   _contract?: Record<string, unknown>|null,
 *   _reaVerifiers?: Array<import('./verification.mjs').Verifier>|null,
 *   _reaCompletionPolicy?: 'verified_required'|'allow_unverified'|null,
 *   _reaTrajectoryStore?: import('./trajectory.mjs').RunTrajectoryStore|null,
 *   _threadId?: string,
 *   _sessionLease?: { ownerRunId?: string|null, leaseId?: string|null, rootRunId?: string|null, handle?: { owner?: string } }|null,
 *   _leadId?: string|null,
 *   _workspace?: { workspaceId?: string, id?: string }|null,
 *   _agentContext?: { objective?: string|null }|null,
 *   _budget?: { maxTotalTokens?: number, maxBudgetUsd?: number }|null,
 *   _maxElapsedMs?: number|null
 * }} ChatSessionLike
 */

/**
 * @typedef {{
 *   rea?: Record<string, unknown>,
 *   contract?: Record<string, unknown>|null,
 *   budget?: { maxTotalTokens?: number, maxBudgetUsd?: number }|null,
 *   maxIterations?: number,
 *   maxFollowUps?: number,
 *   maxConsecutiveEmpty?: number,
 *   maxSchemaRetries?: number,
 *   maxInboxTurns?: number,
 *   maxElapsedMs?: number|null,
 *   signal?: AbortSignal|null
 * }} ChatOptions
 */

/**
 * @typedef {{
 *   truncated?: boolean,
 *   contentFiltered?: boolean,
 *   exhausted?: string|null,
 *   [key: string]: unknown
 * }} ChatRunState
 */

/** @typedef {import('./controller.mjs').ReaRun} ReaRun */
/** @typedef {{ stop?: boolean, stopReason?: string|null, detail?: string|null }} DecisionLike */

/**
 * @typedef {{
 *   trajectoryStore: import('./trajectory.mjs').RunTrajectoryStore|null,
 *   trajectoryDir: string|null,
 *   completionPolicy: 'verified_required'|'allow_unverified'|null,
 *   verifiers: Array<import('./verification.mjs').Verifier>|null,
 *   hasReaConfig: boolean
 * }} NormalizedEngineReaOptions
 */

/**
 * @typedef {{
 *   runId?: string,
 *   parentRunId?: string|null,
 *   sessionId?: string|null,
 *   threadId?: string|null
 * }} EngineReaRunContextLike
 */

/**
 * @typedef {{
 *   ownerRunId?: string|null,
 *   rootRunId?: string|null,
 *   leaseId?: string|null,
 *   sessionId?: string|null,
 *   threadId?: string|null,
 *   handle?: { owner?: string }
 * }} EngineReaLeaseLike
 */

/**
 * @typedef {{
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
 *   verifiers?: Array<import('./verification.mjs').Verifier>,
 *   signal?: AbortSignal|null,
 *   runContext?: RunContext|null,
 *   emitter?: import('node:events').EventEmitter|null,
 *   trajectoryStore?: import('./trajectory.mjs').RunTrajectoryStore|null,
 *   trajectoryDir?: string|null,
 *   [key: string]: unknown
 * }} EngineReaRunOptions
 */

/** @type {Set<string>} */
const ALLOWED_ENGINE_REA_KEYS = new Set([
    'trajectoryStore',
    'trajectoryDir',
    'completionPolicy',
    'verifiers'
]);

/** Kernel correlation keys that `extra` may never override. @type {Set<string>} */
const RESERVED_REA_RUN_KEYS = new Set([
    'runId',
    'parentRunId',
    'sessionId',
    'threadId',
    'ownerRunId',
    'leaseId',
    'leadId',
    'workspaceId',
    'runContext',
    'emitter'
]);

/** @type {Set<string>} */
const NON_HARD_REASONS = new Set([
    REA_STOP_REASON.COMPLETED,
    REA_STOP_REASON.UNVERIFIED_COMPLETION,
    REA_STOP_REASON.DEGRADED_COMPLETION,
    REA_STOP_REASON.MAX_TURNS,
    REA_STOP_REASON.MAX_STEPS,
    REA_STOP_REASON.MAX_REPLANS,
    REA_STOP_REASON.MAX_FOLLOW_UPS,
    REA_STOP_REASON.MAX_INBOX_TURNS,
    REA_STOP_REASON.VERIFICATION,
    REA_STOP_REASON.ERROR
]);

/**
 * Derive a chat intent from messages unless an explicit intent is supplied.
 * @param {{ messages?: Array<unknown>, intent?: unknown }} [arg0]
 * @returns {{ goal: string, constraints: unknown[], successCriteria: unknown[], origin: string }}
 */
export function chatIntentFromMessages({ messages = [], intent = undefined } = {}) {
    if (intent && typeof intent === 'object' && !Array.isArray(intent)) {
        const record = /** @type {Record<string, unknown>} */ (intent);
        return {
            goal: typeof record.goal === 'string' ? record.goal : String(record.goal ?? ''),
            constraints: Array.isArray(record.constraints) ? [...record.constraints] : [],
            successCriteria: Array.isArray(record.successCriteria) ? [...record.successCriteria] : [],
            origin: typeof record.origin === 'string' ? record.origin : 'chat'
        };
    }
    const rows = /** @type {Array<import('../../messaging/unified-message.mjs').MessageRow>} */ (messages);
    const goal = extractUserText({ messages: rows }) || '';
    return { goal, constraints: [], successCriteria: [], origin: 'chat' };
}

/**
 * Create the REA controller for one chat run.
 * @param {{
 *   session: ChatSessionLike,
 *   opts?: ChatOptions,
 *   runCtx: import('../../core/events.mjs').RunContext,
 *   runState?: ChatRunState|null,
 *   runUsage?: Record<string, unknown>|null
 * }} arg0
 * @returns {ReaRun}
 */
export function createChatReaRun({ session, opts = {}, runCtx, runState = null, runUsage = null }) {
    const reaOpts = opts.rea ?? {};
    const hasContract = Boolean(opts.contract ?? session._contract);
    const reaVerifiers = Array.isArray(reaOpts.verifiers)
        ? /** @type {Array<import('./verification.mjs').Verifier>} */ (reaOpts.verifiers)
        : undefined;
    const verifiers = reaVerifiers ?? session._reaVerifiers ?? [];
    const hasVerification = hasContract || verifiers.length > 0;
    const reaPolicy = reaOpts.completionPolicy === REA_COMPLETION_POLICY.VERIFIED_REQUIRED
        || reaOpts.completionPolicy === REA_COMPLETION_POLICY.ALLOW_UNVERIFIED
        ? reaOpts.completionPolicy
        : undefined;
    const completionPolicy = reaPolicy
        ?? session._reaCompletionPolicy
        ?? (hasVerification ? REA_COMPLETION_POLICY.VERIFIED_REQUIRED : REA_COMPLETION_POLICY.ALLOW_UNVERIFIED);
    const reaTrajectoryStore = reaOpts.trajectoryStore && typeof reaOpts.trajectoryStore === 'object'
        ? /** @type {import('./trajectory.mjs').RunTrajectoryStore} */ (reaOpts.trajectoryStore)
        : undefined;
    const trajectoryDir = typeof reaOpts.trajectoryDir === 'string' ? reaOpts.trajectoryDir : null;
    const trajectoryStore = reaTrajectoryStore
        ?? session._reaTrajectoryStore
        ?? (trajectoryDir
            ? new LocalFileRunTrajectoryStore({ dir: trajectoryDir, eventEmitter: /** @type {import('node:events').EventEmitter|null} */ (session.eventEmitter ?? null) })
            : null);
    const budget = opts.budget ?? session._budget ?? null;
    const lease = session._sessionLease ?? null;
    const objective = typeof reaOpts.objective === 'string'
        ? reaOpts.objective
        : session._agentContext?.objective ?? '';
    return createReaRun({
        runId: runCtx?.runId,
        parentRunId: runCtx?.parentRunId ?? null,
        sessionId: runCtx?.sessionId ?? session.sessionId ?? null,
        threadId: session._threadId ?? null,
        ownerRunId: lease?.ownerRunId ?? lease?.handle?.owner ?? lease?.rootRunId ?? null,
        leaseId: lease?.leaseId ?? null,
        leadId: session._leadId ?? null,
        workspaceId: session._workspace?.workspaceId ?? session._workspace?.id ?? null,
        objective,
        intent: chatIntentFromMessages({ messages: [], intent: reaOpts.intent }),
        limits: {
            maxIterations: opts.maxIterations ?? LIMITS.max_iterations,
            maxFollowUps: opts.maxFollowUps ?? LIMITS.max_follow_ups,
            maxConsecutiveEmpty: opts.maxConsecutiveEmpty ?? LIMITS.max_consecutive_empty,
            maxSchemaRetries: opts.maxSchemaRetries ?? LIMITS.max_schema_retries,
            maxInboxTurns: opts.maxInboxTurns ?? LIMITS.max_inbox_turns,
            maxElapsedMs: opts.maxElapsedMs ?? session._maxElapsedMs ?? null,
            maxTotalTokens: budget?.maxTotalTokens ?? null,
            maxBudgetUsd: budget?.maxBudgetUsd ?? null
        },
        completionPolicy,
        verifiers,
        signal: opts.signal ?? null,
        runContext: runCtx ?? null,
        emitter: sessionEmitter({ session }),
        trajectoryStore,
        ...(typeof reaOpts.now === 'function' ? { now: /** @type {() => number} */ (reaOpts.now) } : {}),
        ...(typeof reaOpts.idFactory === 'function' ? { idFactory: /** @type {() => string} */ (reaOpts.idFactory) } : {}),
        ...(typeof reaOpts.maxRecords === 'number' ? { maxRecords: reaOpts.maxRecords } : {})
    });
}

/**
 * Finalize a successful chat run through the kernel.
 * @param {{
 *   reaRun: ReaRun,
 *   finishReason: string,
 *   runState?: ChatRunState|null,
 *   deliverable: unknown,
 *   verification?: {passed: boolean, results?: Array<{name: string, passed: boolean}>}|null,
 *   session?: ChatSessionLike|null,
 *   elapsedMs?: number|null,
 *   maxElapsedMs?: number|null,
 *   messages?: Array<unknown>
 * }} arg0
 * @returns {Promise<Record<string, unknown>>}
 */
export async function finishChatRun({
    reaRun,
    finishReason,
    runState,
    deliverable,
    verification = null,
    session = null,
    elapsedMs = null,
    maxElapsedMs = null,
    messages = []
}) {
    let resolvedVerification = verification;
    if (resolvedVerification === null || resolvedVerification === undefined) {
        if (reaRun?.hasVerifiers?.()) {
            resolvedVerification = await reaRun.runVerifiers({
                context: { output: deliverable, messages, session }
            });
        } else {
            resolvedVerification = null;
        }
    }
    const degraded = runState?.truncated === true
        || runState?.contentFiltered === true
        || ['empty', 'schema'].includes(runState?.exhausted ?? '');
    const structuralCap = finishReason === 'max_turns' ? { reason: 'max_turns' } : null;
    const deadlineExceeded = typeof maxElapsedMs === 'number' && maxElapsedMs > 0
        && elapsedMs !== null && elapsedMs !== undefined && elapsedMs >= maxElapsedMs;
    const verificationFailed = resolvedVerification ? resolvedVerification.passed === false : false;
    return await reaRun.decide({
        signals: {
            degradedCompletion: degraded,
            structuralCap,
            deadlineExceeded,
            verificationFailed
        },
        verification: resolvedVerification,
        progress: null,
        proposal: {
            kind: 'stop',
            reason: finishReason,
            verified: resolvedVerification?.passed === true,
            deliverable,
            detail: finishReason
        }
    });
}

/**
 * Map a canonical decision back to the legacy finishReason vocabulary.
 * @param {{ decision?: DecisionLike|null, finishReason?: string|null }} [arg0]
 * @returns {string|null}
 */
export function legacyFinishReasonFor({ decision, finishReason = null } = {}) {
    if (!decision?.stop) return finishReason;
    const reason = decision.stopReason;
    if (reason === REA_STOP_REASON.COMPLETED
        || reason === REA_STOP_REASON.UNVERIFIED_COMPLETION
        || reason === REA_STOP_REASON.DEGRADED_COMPLETION) {
        return finishReason;
    }
    if (reason === REA_STOP_REASON.MAX_TURNS) return 'max_turns';
    if (reason === REA_STOP_REASON.BUDGET) return 'budget';
    if (reason === REA_STOP_REASON.ABORTED || reason === REA_STOP_REASON.HUMAN_STOP) return 'aborted';
    return 'error';
}

/**
 * Throw only for hard stop reasons produced by the kernel.
 * @param {{ decision?: DecisionLike|null, errorFactory?: ((decision: DecisionLike) => Error)|Error|null }} [arg0]
 */
export function throwForReaStop({ decision, errorFactory = null } = {}) {
    if (!decision?.stop) return undefined;
    const reason = decision.stopReason ?? REA_STOP_REASON.ERROR;
    if (NON_HARD_REASONS.has(reason)) return undefined;
    if (errorFactory !== null && errorFactory !== undefined) {
        const error = typeof errorFactory === 'function' ? errorFactory(decision) : errorFactory;
        if (error instanceof Error) throw error;
    }
    const message = decision.detail || `Run stopped: ${reason}`;
    if (reason === REA_STOP_REASON.HUMAN_STOP || reason === REA_STOP_REASON.ABORTED) {
        throw new AbortedError({ message });
    }
    if (reason === REA_STOP_REASON.BUDGET) {
        throw new BudgetExceededError({ message });
    }
    if (reason === REA_STOP_REASON.SAFETY_BLOCK) {
        throw new GuardrailViolationError({ message });
    }
    if (reason === REA_STOP_REASON.TIMEOUT || reason === REA_STOP_REASON.NO_PROGRESS) {
        throw new OrchestrationExhaustedError({ message, options: { limit: reason } });
    }
    throw new MerciError({ message, options: { code: reason } });
}

/**
 * Validate and normalize the `rea` option accepted by adopted engines.
 * `rea` is null or a plain object with only `trajectoryStore`, `trajectoryDir`,
 * `completionPolicy` and `verifiers`.
 * @param {{ rea?: unknown }} [arg0]
 * @returns {NormalizedEngineReaOptions}
 */
export function normalizeEngineReaOptions({ rea = null } = {}) {
    if (rea === null || rea === undefined) {
        return {
            trajectoryStore: null,
            trajectoryDir: null,
            completionPolicy: null,
            verifiers: null,
            hasReaConfig: false
        };
    }
    if (!isPlainObject(rea)) {
        throw configurationError({ option: 'rea', message: 'rea must be a plain object or null.' });
    }
    const record = /** @type {Record<string, unknown>} */ (rea);
    for (const key of Object.keys(record)) {
        if (!ALLOWED_ENGINE_REA_KEYS.has(key)) {
            throw configurationError({ option: 'rea', message: `rea: unknown option '${key}'.` });
        }
    }

    /** @type {import('./trajectory.mjs').RunTrajectoryStore|null} */
    let trajectoryStore = null;
    const rawStore = record.trajectoryStore ?? null;
    if (rawStore !== null) {
        if (!isRecordObject(rawStore)
            || typeof rawStore.append !== 'function'
            || typeof rawStore.save !== 'function') {
            throw configurationError({
                option: 'trajectoryStore',
                message: 'rea.trajectoryStore must be null or an object exposing append() and save() functions.'
            });
        }
        trajectoryStore = /** @type {import('./trajectory.mjs').RunTrajectoryStore} */ (rawStore);
    }

    let trajectoryDir = null;
    const rawDir = record.trajectoryDir ?? null;
    if (rawDir !== null) {
        if (typeof rawDir !== 'string' || rawDir.trim() === '') {
            throw configurationError({
                option: 'trajectoryDir',
                message: 'rea.trajectoryDir must be null or a non-empty string.'
            });
        }
        trajectoryDir = rawDir;
    }

    /** @type {'verified_required'|'allow_unverified'|null} */
    let completionPolicy = null;
    const rawPolicy = record.completionPolicy ?? null;
    if (rawPolicy !== null) {
        if (rawPolicy !== REA_COMPLETION_POLICY.VERIFIED_REQUIRED
            && rawPolicy !== REA_COMPLETION_POLICY.ALLOW_UNVERIFIED) {
            throw configurationError({
                option: 'completionPolicy',
                message: "rea.completionPolicy must be null, 'verified_required', or 'allow_unverified'."
            });
        }
        completionPolicy = rawPolicy;
    }

    /** @type {Array<import('./verification.mjs').Verifier>|null} */
    let verifiers = null;
    const rawVerifiers = record.verifiers ?? null;
    if (rawVerifiers !== null) {
        if (!Array.isArray(rawVerifiers)) {
            throw configurationError({
                option: 'verifiers',
                message: 'rea.verifiers must be null or an array of verifier objects.'
            });
        }
        const entries = /** @type {Array<unknown>} */ (rawVerifiers);
        for (const entry of entries) {
            if (!isRecordObject(entry)) {
                throw configurationError({
                    option: 'verifiers',
                    message: 'rea.verifiers must be null or an array of verifier objects.'
                });
            }
        }
        verifiers = /** @type {Array<import('./verification.mjs').Verifier>} */ (entries);
    }

    return { trajectoryStore, trajectoryDir, completionPolicy, verifiers, hasReaConfig: true };
}

/**
 * Unwrap an already-normalized `rea` result when an engine stored the output of
 * `normalizeEngineReaOptions` and passes it back in.
 * @param {unknown} rea
 * @returns {unknown}
 */
function engineReaInputFor(rea) {
    if (!isPlainObject(rea)) return rea;
    const record = /** @type {Record<string, unknown>} */ (rea);
    if (typeof record.hasReaConfig !== 'boolean') return rea;
    if (!Object.keys(record).every((key) => key === 'hasReaConfig' || ALLOWED_ENGINE_REA_KEYS.has(key))) return rea;
    return {
        trajectoryStore: record.trajectoryStore ?? null,
        trajectoryDir: record.trajectoryDir ?? null,
        completionPolicy: record.completionPolicy ?? null,
        verifiers: record.verifiers ?? null
    };
}

/**
 * Build `createReaRun` options for an engine-owned kernel run.
 * `extra` is merged last and may override non-correlation options; kernel
 * correlation keys (`runId`, `parentRunId`, `sessionId`, `threadId`,
 * `ownerRunId`, `leaseId`, `leadId`, `workspaceId`, `runContext`, `emitter`)
 * are ignored when present in `extra`.
 * @param {{
 *   rea?: unknown,
 *   contract?: Record<string, unknown>|null,
 *   objective?: string,
 *   intent?: Record<string, unknown>|null,
 *   limits?: Record<string, unknown>|null,
 *   signal?: AbortSignal|null,
 *   runContext?: EngineReaRunContextLike|null,
 *   emitter?: import('node:events').EventEmitter|null,
 *   session?: ChatSessionLike|null,
 *   lease?: EngineReaLeaseLike|null,
 *   sessionId?: string|null,
 *   threadId?: string|null,
 *   leadId?: string|null,
 *   workspaceId?: string|null,
 *   extra?: Record<string, unknown>|null
 * }} [arg0]
 * @returns {EngineReaRunOptions}
 */
export function resolveEngineReaRunOptions({
    rea = null,
    contract = null,
    objective = '',
    intent = null,
    limits = null,
    signal = null,
    runContext = null,
    emitter = null,
    session = null,
    lease = null,
    sessionId = null,
    threadId = null,
    leadId = null,
    workspaceId = null,
    extra = null
} = {}) {
    const normalized = normalizeEngineReaOptions({ rea: engineReaInputFor(rea) });
    const sessionVerifiers = session?._reaVerifiers;
    const verifiers = normalized.verifiers
        ?? (Array.isArray(sessionVerifiers) ? sessionVerifiers : []);
    const hasContract = contract !== null && contract !== undefined;
    const completionPolicy = normalized.completionPolicy
        ?? (hasContract || verifiers.length > 0
            ? REA_COMPLETION_POLICY.VERIFIED_REQUIRED
            : REA_COMPLETION_POLICY.ALLOW_UNVERIFIED);
    const resolvedRunId = runContext?.runId;
    const resolvedParentRunId = runContext?.parentRunId ?? null;
    const resolvedSessionId = runContext?.sessionId ?? sessionId ?? lease?.sessionId ?? session?.sessionId ?? null;
    const resolvedThreadId = session?._threadId ?? threadId ?? runContext?.threadId ?? lease?.threadId ?? null;
    const resolvedOwnerRunId = lease?.ownerRunId ?? lease?.rootRunId ?? lease?.handle?.owner ?? null;
    const resolvedLeadId = session?._leadId ?? leadId ?? null;
    const resolvedWorkspaceId = session?._workspace?.workspaceId ?? session?._workspace?.id ?? workspaceId ?? null;
    /** @type {EngineReaRunOptions} */
    const options = {
        runId: resolvedRunId,
        parentRunId: resolvedParentRunId,
        sessionId: resolvedSessionId,
        threadId: resolvedThreadId,
        ownerRunId: resolvedOwnerRunId,
        leaseId: lease?.leaseId ?? null,
        leadId: resolvedLeadId,
        workspaceId: resolvedWorkspaceId,
        objective,
        intent: intent ?? null,
        limits: limits ?? null,
        signal: signal ?? null,
        runContext: runContext instanceof RunContext ? runContext : null,
        emitter: emitter ?? null,
        trajectoryStore: normalized.trajectoryStore,
        trajectoryDir: normalized.trajectoryDir,
        completionPolicy,
        verifiers
    };
    if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
        for (const [key, value] of Object.entries(extra)) {
            if (RESERVED_REA_RUN_KEYS.has(key) || value === undefined) continue;
            options[key] = value;
        }
    }
    return options;
}

/**
 * Record a terminal failure on an engine-owned REA run, best-effort.
 * Never throws over the original error; repeats are safe via the controller
 * terminal guard.
 * @param {{
 *   reaRun?: ReaRun|null,
 *   error?: unknown,
 *   classification?: string|null,
 *   verificationFailed?: boolean,
 *   humanStopped?: boolean
 * }} [arg0]
 * @returns {Promise<Record<string, unknown>|null>}
 */
export async function recordEngineReaFailure({
    reaRun = null,
    error,
    classification = null,
    verificationFailed = false,
    humanStopped = false
} = {}) {
    if (!reaRun || typeof reaRun.fail !== 'function') return null;
    try {
        const result = await reaRun.fail({ error, classification, verificationFailed, humanStopped });
        return /** @type {Record<string, unknown>|null} */ (result ?? null);
    } catch {
        return null;
    }
}
