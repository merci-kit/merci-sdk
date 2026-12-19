// @ts-check
/**
 * @file Canonical REA kernel constants and record factories.
 * @version 1.0.0
 *
 * @description
 * Frozen enums and pure factories for RunState and LoopRecord. Everything here
 * is plain serializable data so every engine can share one trajectory shape.
 */

import { ConfigurationError } from '../../core/errors.mjs';

export const REA_PHASE = Object.freeze({
    INTENT: 'intent',
    REASON: 'reason',
    ACT: 'act',
    OBSERVE: 'observe',
    ADJUST: 'adjust',
    ENDED: 'ended'
});

export const REA_RECORD_TYPE = Object.freeze({
    RUN_STARTED: 'run.started',
    INTENT_CAPTURED: 'intent.captured',
    PLAN_UPDATED: 'plan.updated',
    ACTION_SELECTED: 'action.selected',
    ACTION_STARTED: 'action.started',
    OBSERVATION: 'observation',
    REFLECTION: 'reflection',
    MEMORY_UPDATED: 'memory.updated',
    APPROVAL_REQUESTED: 'approval.requested',
    APPROVAL_RESOLVED: 'approval.resolved',
    DECISION: 'decision',
    RUN_ENDED: 'run.ended'
});

export const REA_RUN_STATUS = Object.freeze({
    RUNNING: 'running',
    DONE: 'done',
    UNVERIFIED: 'unverified',
    FAILED: 'failed',
    ABORTED: 'aborted',
    AWAITING_HUMAN: 'awaiting_human'
});

export const REA_STOP_REASON = Object.freeze({
    HUMAN_STOP: 'human_stop',
    ABORTED: 'aborted',
    SAFETY_BLOCK: 'safety_block',
    BUDGET: 'budget',
    TIMEOUT: 'timeout',
    MAX_TURNS: 'max_turns',
    MAX_STEPS: 'max_steps',
    MAX_REPLANS: 'max_replans',
    MAX_FOLLOW_UPS: 'max_follow_ups',
    MAX_INBOX_TURNS: 'max_inbox_turns',
    VERIFICATION: 'verification',
    NO_PROGRESS: 'no_progress',
    DEGRADED_COMPLETION: 'degraded_completion',
    COMPLETED: 'completed',
    UNVERIFIED_COMPLETION: 'unverified_completion',
    ERROR: 'error'
});

export const REA_DECISION_KIND = Object.freeze({
    CONTINUE: 'continue',
    RETRY: 'retry',
    REPLAN: 'replan',
    COMPACT: 'compact',
    REGROUND: 'reground',
    AWAIT_APPROVAL: 'await_approval',
    STOP: 'stop'
});

export const REA_COMPLETION_POLICY = Object.freeze({
    VERIFIED_REQUIRED: 'verified_required',
    ALLOW_UNVERIFIED: 'allow_unverified'
});

/** @type {Set<string>} */
const RECORD_TYPES = new Set(Object.values(REA_RECORD_TYPE));
/** @type {Set<string>} */
const COMPLETION_POLICIES = new Set(Object.values(REA_COMPLETION_POLICY));

/** @param {{ value: unknown }} arg0 @returns {Record<string, unknown>} */
function asObject({ value }) {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? /** @type {Record<string, unknown>} */ (value)
        : {};
}

/** @param {{ value: unknown }} arg0 @returns {unknown[]} */
function cloneArray({ value }) {
    if (!Array.isArray(value)) return [];
    try {
        return structuredClone(value);
    } catch {
        return [...value];
    }
}

/**
 * @param {{ runId?: unknown }} arg0
 * @returns {string}
 */
function requireRunId({ runId }) {
    if (typeof runId !== 'string' || runId.trim() === '') {
        throw new ConfigurationError({
            message: 'createRunState requires a non-empty string runId.',
            options: { option: 'runId' }
        });
    }
    return runId;
}

/**
 * Creates a plain serializable RunState with every default filled.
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
 *   intent?: {goal?: string, constraints?: unknown[], successCriteria?: unknown[], origin?: string}|null,
 *   plan?: unknown,
 *   limits?: Record<string, unknown>|null,
 *   completionPolicy?: 'verified_required'|'allow_unverified',
 *   now?: () => number
 * }} [arg0]
 * @returns {Record<string, unknown>}
 */
export function createRunState({
    runId,
    parentRunId = null,
    sessionId = null,
    threadId = null,
    ownerRunId = null,
    leaseId = null,
    leadId = null,
    workspaceId = null,
    objective = null,
    intent = null,
    plan = null,
    limits = null,
    completionPolicy = undefined,
    now = Date.now
} = {}) {
    const id = requireRunId({ runId });
    const policy = completionPolicy ?? REA_COMPLETION_POLICY.ALLOW_UNVERIFIED;
    if (!COMPLETION_POLICIES.has(policy)) {
        throw new ConfigurationError({
            message: `createRunState: unknown completionPolicy '${String(policy)}'.`,
            options: { option: 'completionPolicy' }
        });
    }
    const rawIntent = asObject({ value: intent });
    const rawLimits = asObject({ value: limits });
    const clock = typeof now === 'function' ? now : Date.now;
    const at = clock();
    return {
        version: 1,
        runId: id,
        parentRunId: parentRunId ?? null,
        sessionId: sessionId ?? null,
        threadId: threadId ?? null,
        ownerRunId: ownerRunId ?? null,
        leaseId: leaseId ?? null,
        leadId: leadId ?? null,
        workspaceId: workspaceId ?? null,
        objective: typeof objective === 'string' ? objective : objective == null ? '' : String(objective),
        intent: {
            goal: typeof rawIntent.goal === 'string' ? rawIntent.goal : rawIntent.goal == null ? '' : String(rawIntent.goal),
            constraints: cloneArray({ value: rawIntent.constraints }),
            successCriteria: cloneArray({ value: rawIntent.successCriteria }),
            origin: typeof rawIntent.origin === 'string' ? rawIntent.origin : 'host'
        },
        plan: plan ?? null,
        phase: REA_PHASE.INTENT,
        iteration: 0,
        globalIteration: null,
        attempt: 1,
        startedAt: at,
        updatedAt: at,
        endedAt: null,
        limits: {
            maxIterations: rawLimits.maxIterations ?? null,
            maxFollowUps: rawLimits.maxFollowUps ?? null,
            maxConsecutiveEmpty: rawLimits.maxConsecutiveEmpty ?? null,
            maxSchemaRetries: rawLimits.maxSchemaRetries ?? null,
            maxInboxTurns: rawLimits.maxInboxTurns ?? null,
            maxElapsedMs: rawLimits.maxElapsedMs ?? null,
            maxTotalTokens: rawLimits.maxTotalTokens ?? null,
            maxBudgetUsd: rawLimits.maxBudgetUsd ?? null
        },
        completionPolicy: policy,
        usage: null,
        progress: null,
        budget: null,
        verification: null,
        status: REA_RUN_STATUS.RUNNING,
        stopReason: null,
        detail: null,
        failureClass: null,
        deliverableRef: null,
        trajectoryRef: null,
        error: null
    };
}

/**
 * Builds an append-only LoopRecord correlated to the run and phase.
 * @param {{
 *   run?: Record<string, unknown>,
 *   type?: string,
 *   payload?: Record<string, unknown>,
 *   phase?: string,
 *   seq?: number,
 *   now?: () => number
 * }} [arg0]
 * @returns {Record<string, unknown>}
 */
export function createLoopRecord({ run, type, payload = {}, phase = undefined, seq, now = Date.now } = {}) {
    if (!run || typeof run !== 'object' || typeof run.runId !== 'string' || run.runId === '') {
        throw new ConfigurationError({
            message: 'createLoopRecord requires a run with a runId.',
            options: { option: 'run' }
        });
    }
    if (typeof type !== 'string' || !RECORD_TYPES.has(type)) {
        throw new ConfigurationError({
            message: `createLoopRecord: unknown record type '${String(type)}'.`,
            options: { option: 'type' }
        });
    }
    if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 1) {
        throw new ConfigurationError({
            message: 'createLoopRecord: seq must be a positive integer.',
            options: { option: 'seq' }
        });
    }
    if (payload !== undefined && payload !== null && (typeof payload !== 'object' || Array.isArray(payload))) {
        throw new ConfigurationError({
            message: 'createLoopRecord: payload must be an object.',
            options: { option: 'payload' }
        });
    }
    const body = payload && typeof payload === 'object' ? payload : {};
    const clock = typeof now === 'function' ? now : Date.now;
    return {
        seq,
        type,
        runId: run.runId,
        parentRunId: run.parentRunId ?? null,
        sessionId: run.sessionId ?? null,
        phase: phase ?? run.phase ?? null,
        at: clock(),
        ...body
    };
}
