// @ts-check


/**
 * @file `createEngineRunner`: adapts one scheduler attempt to an engine.
 * @version 0.12.0
 *
 * @description
 * The scheduler owns claims, retries, parking, and workspaces; this module owns
 * exactly one attempt. Each adapter builds the configured engine, passes the
 * attempt's `signal`, `runContext`, tools, budget, and a normalized approval,
 * restores a checkpoint with the engine's real rehydration args, and reports
 * the attempt's tree usage: a pooled session's own spend plus its children's.
 *
 * A budgeted `dag`, `stateMachine` or `discussion` attempt gets one cap-less
 * ledger per `run()`, created before any host hook so a plan, graph, tools
 * factory or agent that spends through the provided client is folded in. The
 * `finally` in `run()` takes the delta and releases the ledger.
 *
 * Resume is per engine: `agentic` resumes the saved conversation plus a
 * continuation prompt and attaches an explicit journal (cross-attempt
 * at-most-once is not guaranteed); `dag` and `stateMachine` restore their own
 * checkpoints and save in a `finally`; `discussion` refuses a store with
 * `resume` unless `discussionResume: true` is passed, which opts into versioned
 * checkpoints saved after settled turns and in a `finally`. A store still gets
 * the durable journal for discussion so a retry cannot re-run a tool whose
 * first attempt died mid-effect.
 *
 * Progress comes from the engine's own events: a plain DAG step refreshes it on
 * `STEP_START`/`STEP_COMPLETE`/`STEP_ERROR`, a nested state-machine step on
 * `STEP_NODE_*`, a machine node on `NODE_START`/`NODE_END`, and a discussion
 * agent on `AGENT_START`/`AGENT_FINISH`/`JUDGED`. The host `onEvent` sees the
 * engine run's correlation: `workflow:start`/`state_machine:start` is the
 * engine's own envelope, directly parented to the supplied `runContext`.
 * Because the engines emit on themselves rather than on the orchestration's
 * shared emitter, an optional `eventEmitter` receives every engine event too
 * (stream deltas excepted, so the operator ring stays useful), which is what
 * puts `workflow:*`/`state_machine:*`/`discussion:*` in the operator ring.
 *
 * A `dag` attempt also mirrors its steps into an optional `todoStore` (a Map
 * the host owns) as `dag:<stepId>` rows; the mirror is one-way and its failure
 * is a `warning` event, never a step failure.
 *
 * This module never calls `workspace.remove`; cleanup belongs to the
 * scheduler's terminal sites.
 */

import { configurationError, isAbortError, MerciError } from '../../core/errors.mjs';
import { EVENTS, RunContext, emitEvent } from '../../core/events.mjs';
import { ERROR_CODES } from '../../core/constants/index.mjs';
import { LIMITS } from '../../core/limit-config.mjs';
import { sdkWarn } from '../../support/utils.mjs';
import { isPlainObject } from '../../support/validation.mjs';
import { createUserMessage } from '../../messaging/messages.mjs';
import { fallbackKind } from '../agentic-core.mjs';
import { EMPTY_OUTPUT_CODE } from '../../support/retry-policy.mjs';
import { attemptPoolView, createBudgetPool, ensureBudgetPool, poolUsageSnapshot } from '../budget-pool.mjs';
import { pooledClient, releaseAttemptLedger } from '../pooled-client.mjs';
import { normalizeApproval } from '../approval.mjs';
import { ExecutionJournal, attachJournalSink, restoreJournalSibling } from '../journal.mjs';
import { CHECKPOINT_KIND, restoreCheckpoint, saveCheckpoint } from '../planning/checkpoint.mjs';
import { WorkflowExecutor } from '../planning/executor.mjs';
import { StateMachine } from '../state-machine/machine.mjs';
import { DiscussionSession } from '../discussion-session.mjs';
import { compareProgress, stateFingerprint } from '../loops/policy.mjs';
import { attachSessionLease } from '../session-service.mjs';
import { errorFields } from './retry.mjs';
import { projectUsage, workThreadId } from './state.mjs';

/** @typedef {import('./normalize.mjs').WorkItem} WorkItem */
/** @typedef {import('../planning/executor.mjs').WorkflowStep} WorkflowStep */
/** @typedef {import('../../messaging/unified-parameter.mjs').Tool|string} RunnerTool */
/** @typedef {Function & { recordOutcome?: (arg0?: import('../knowledge/port.mjs').KnowledgeOutcomeInput) => Promise<import('../knowledge/port.mjs').KnowledgeOutcomeResult> }} RunnerKnowledgePort */

/**
 * The failure code a moderation stop carries: its own code, never the
 * retryable `EMPTY_OUTPUT`, because a retry cannot lift a vendor filter.
 */
const CONTENT_FILTERED_CODE = 'CONTENT_FILTERED';

/**
 * Engine events that carry a streamed delta. They stay on the engine: mirrored
 * into the shared emitter they would crowd the operator ring's bounded buffer,
 * and the host's `onEvent` stream already carries them.
 */
const STREAM_DELTA_EVENTS = new Set([
    EVENTS.WORKFLOW.STEP_TEXT, EVENTS.WORKFLOW.STEP_THOUGHT,
    EVENTS.WORKFLOW.STEP_THOUGHT_SIGNATURE, EVENTS.WORKFLOW.STEP_STREAM_END,
    EVENTS.STATE_MACHINE.NODE_TEXT, EVENTS.STATE_MACHINE.NODE_THOUGHT,
    EVENTS.STATE_MACHINE.NODE_THOUGHT_SIGNATURE, EVENTS.STATE_MACHINE.NODE_STREAM_END,
    EVENTS.DISCUSSION.AGENT_TEXT, EVENTS.DISCUSSION.AGENT_THOUGHT,
    EVENTS.DISCUSSION.AGENT_THOUGHT_SIGNATURE
]);

/**
 * @typedef {'completed'|'failed'|'canceled'} RunnerStatus
 */

/**
 * The one-attempt result the scheduler normalizes. `progress` defaults to
 * true; `summary` never appears in an event.
 * @typedef {Object} RunnerResult
 * @property {RunnerStatus} status
 * @property {boolean} progress
 * @property {object|null} usage
 * @property {string} [summary]
 * @property {unknown} [error]
 * @property {number} [completedSteps] the engine's settled-work count, for progress comparison
 */

/**
 * A borrowed session lease token handed to an engine adapter (the runner owns
 * the real handle and releases it after the engine settles).
 * @typedef {Object} RunnerBorrowedLease
 * @property {string} sessionId
 * @property {string|null} threadId
 * @property {string} leaseId
 * @property {string} rootRunId
 * @property {string} owner
 * @property {string} ownerRunId
 * @property {true} borrowed
 */

/**
 * The per-attempt session record + owned lease prepared before the engine runs.
 * @typedef {Object} PreparedAttemptSession
 * @property {import('../session-service.mjs').SessionRecord} record
 * @property {import('../session-service.mjs').SessionLeaseHandle} lease
 * @property {RunnerBorrowedLease} borrowedLease
 */

/**
 * A checkpoint store (`LocalFileSessionStore` or `InMemorySessionStore`).
 * @typedef {Object} RunnerStore
 * @property {(threadId: string) => Promise<Record<string, unknown>|null>} load
 * @property {(arg0: {threadId: string, data: Record<string, unknown>}) => Promise<unknown>} save
 */

/**
 * The TeamService surface the runner uses for optional non-fatal attempt
 * settlement. Methods are duck-typed so a test double or the real service fits.
 * @typedef {Object} RunnerTeamService
 * @property {Function} resolveOwner
 * @property {Function} recordReport
 * @property {Function} recordUsage
 */

/**
 * A checkpoint record as the session store returns it.
 * @typedef {Object} RunnerCheckpoint
 * @property {unknown[]} [messages]
 * @property {unknown} [journal]
 */

/**
 * The fluent chat session surface this module configures. Every method is
 * optional because a host may supply its own builder-shaped object.
 * @typedef {Object} RunnerSession
 * @property {string} [provider]
 * @property {string|null} [sessionId]
 * @property {Record<string, number>|null} [_lastRunUsage]
 * @property {import('../session-service.mjs').SessionService|null} [_sessionService]
 * @property {Record<string, unknown>|null} [_sessionLease]
 * @property {string|null} [_sessionServiceId]
 * @property {(arg0: {store: RunnerStore, threadId: string}) => RunnerSession} [withSessionStore]
 * @property {(arg0: {journal: ExecutionJournal}) => RunnerSession} [withExecutionJournal]
 * @property {(arg0: {tools: Array<RunnerTool>}) => RunnerSession} [withTools]
 * @property {(arg0: {budget: object}) => RunnerSession} [withBudget]
 * @property {(arg0: {fn: Function, options: {timeoutMs?: number}}) => RunnerSession} [withApproval]
 * @property {(arg0: {criteria?: Array<Object>, judge?: Function|null, maxRetries?: number, review?: boolean}) => RunnerSession} [withContract]
 * @property {() => Promise<RunnerCheckpoint|null>} [loadCheckpoint]
 * @property {(arg0: {
 *   initialInput: string|Array<Record<string, unknown>>,
 *   options: {signal?: AbortSignal, runContext?: object|null, onEvent: (event: unknown) => void, maxIterations?: number}
 * }) => Promise<string>} run
 */

/**
 * @typedef {Object} RunnerClient
 * @property {(model: string) => RunnerSession} session
 */

/**
 * The normalized approval both the chat builder and the engines accept.
 * @typedef {Object} NormalizedApproval
 * @property {Function} callback
 * @property {number} [timeoutMs]
 */

/**
 * A DAG plan returned by `planFor`. `steps` is optional: a plan may rely on
 * the restored checkpoint's steps.
 * @typedef {Object} RunnerPlan
 * @property {string} [objective]
 * @property {Record<string, unknown>} [context]
 * @property {Array<WorkflowStep>} [steps]
 */

/**
 * Resolve a value-or-function option for this attempt. The bag is additive: a
 * callback that ignores `client`, `budgetPool`, `runContext` and `knowledge` is unchanged.
 * `client`/`budgetPool` are null for `agentic`, which keeps its own pool.
 * @param {{value: unknown, item: WorkItem, attempt: number|null, workspace?: Record<string, unknown>|null, client?: unknown, budgetPool?: unknown, runContext?: RunContext|null, knowledge?: unknown}} arg0 -
 * @returns {unknown}
 */
function resolveOption({ value, item, attempt, workspace = null, client = null, budgetPool = null, runContext = null, knowledge = null }) {
    return typeof value === 'function'
        ? value({ item, attempt, workspace, client, budgetPool, runContext, ...(knowledge === null ? {} : { knowledge }) })
        : value;
}

/**
 * @param {{value: unknown, item: WorkItem, attempt: number|null, continuation?: boolean, knowledge?: unknown, lastFailure?: unknown}} arg0 -
 * @returns {string}
 */
function resolveText({ value, item, attempt, continuation = false, knowledge = null, lastFailure = null }) {
    // A text resolver is item/attempt scoped: it gets no client and no ledger.
    const resolved = typeof value === 'function'
        ? value({ item, attempt, continuation, lastFailure, ...(knowledge === null ? {} : { knowledge }) })
        : value;
    if (typeof resolved === 'string') return resolved;
    return resolved === null || resolved === undefined ? '' : String(resolved);
}

/**
 * @param {{value: unknown, item: WorkItem, attempt: number|null, workspace?: Record<string, unknown>|null, client?: unknown, budgetPool?: unknown, runContext?: RunContext|null, knowledge?: unknown}} arg0 -
 * @returns {Promise<Array<Record<string, unknown>>>}
 */
async function resolveAgents({ value, item, attempt, workspace = null, client = null, budgetPool = null, runContext = null, knowledge = null }) {
    const resolved = resolveOption({ value, item, attempt, workspace, client, budgetPool, runContext, knowledge });
    // Like graphFor: only a real Promise is awaited, so a thenable array passes through.
    const agents = resolved instanceof Promise ? await resolved : resolved;
    return Array.isArray(agents) ? /** @type {Array<Record<string, unknown>>} */ (agents) : [];
}

/**
 * Merge runner-level tools onto a discussion participant without duplicating
 * tools the participant already declares by name.
 * @param {{agentTools: unknown, runnerTools: Array<RunnerTool>}} arg0 -
 * @returns {Array<unknown>}
 */
function mergeAgentTools({ agentTools, runnerTools }) {
    const existing = Array.isArray(agentTools) ? agentTools : [];
    if (runnerTools.length === 0) return existing;
    if (existing.length === 0) return [...runnerTools];
    const seen = new Set(existing.map((t) => (typeof t === 'string' ? t : /** @type {{name?: string}} */ (t)?.name)).filter(Boolean));
    const extra = runnerTools.filter((t) => {
        const name = typeof t === 'string' ? t : /** @type {{name?: string}} */ (t)?.name;
        return !name || !seen.has(name);
    });
    return extra.length > 0 ? [...existing, ...extra] : existing;
}

/**
 * @param {{value: unknown, item: WorkItem, attempt: number|null, workspace: Record<string, unknown>|null, client?: unknown, budgetPool?: unknown, runContext?: RunContext|null}} arg0 -
 * @returns {Promise<Array<RunnerTool>>}
 */
async function resolveTools({ value, item, attempt, workspace, client = null, budgetPool = null, runContext = null }) {
    const resolved = resolveOption({ value, item, attempt, workspace, client, budgetPool, runContext });
    // Like graphFor: only a real Promise is awaited, so a thenable array passes through.
    const tools = resolved instanceof Promise ? await resolved : resolved;
    return Array.isArray(tools) ? /** @type {Array<RunnerTool>} */ (tools) : [];
}

/**
 * Cap a summary at the documented character limit.
 * @param {{value: unknown}} arg0 -
 * @returns {string}
 */
function capSummary({ value }) {
    const text = typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value);
    const maxChars = LIMITS.runner_summary_chars;
    return text.length > maxChars ? text.slice(0, maxChars) : text;
}

/**
 * Sum every finite numeric usage field across the executor's steps. A step may
 * carry no usage at all; no field is invented.
 * @param {{steps: Map<string, WorkflowStep>}} arg0 -
 * @returns {Record<string, number>}
 */
function usageTotals({ steps }) {
    /** @type {Record<string, number>} */
    const totals = {};
    for (const step of steps.values()) {
        const usage = step.usage;
        if (!usage || typeof usage !== 'object') continue;
        for (const [key, value] of Object.entries(usage)) {
            if (typeof value !== 'number' || !Number.isFinite(value)) continue;
            totals[key] = (totals[key] ?? 0) + value;
        }
    }
    return totals;
}

/**
 * Only the change this attempt added. Fields that did not change are omitted;
 * an empty result is `null`, so the scheduler reports "no usage" rather than
 * zeroes it did not observe.
 * @param {{before: Record<string, number>, after: Record<string, number>}} arg0 -
 * @returns {Record<string, number>|null}
 */
function usageDiff({ before, after }) {
    /** @type {Record<string, number>} */
    const diff = {};
    for (const [key, value] of Object.entries(after)) {
        const previous = Number.isFinite(before[key]) ? before[key] : 0;
        const delta = value - previous;
        if (delta !== 0) diff[key] = delta;
    }
    return Object.keys(diff).length > 0 ? diff : null;
}

/**
 * The tree ledger of the attempt's session: its own model calls plus every
 * delegated child. `null` when the session has no budget and therefore no pool.
 * `pool` is the live ledger, so a replaced pool is distinguishable from the same
 * one.
 * @typedef {Object} PoolUsageSnapshot
 * @property {Object} pool
 * @property {number} prompt_tokens
 * @property {number} completion_tokens
 * @property {number} total_tokens
 * @property {number|null} cost_usd
 */

/**
 * @param {{session: RunnerSession}} arg0 -
 * @returns {PoolUsageSnapshot|null}
 */
function poolUsage({ session }) {
    // The live pool, not `getBudgetPool`'s copy: identity is what the delta needs.
    const pool = ensureBudgetPool({ session });
    if (pool === null) return null;
    return {
        pool,
        prompt_tokens: pool.usage.prompt_tokens,
        completion_tokens: pool.usage.completion_tokens,
        total_tokens: pool.usage.total_tokens,
        cost_usd: pool.usage.cost_usd
    };
}

/**
 * The spend this attempt added: after minus before, never negative, in the
 * scheduler's spelling. A null before-cost means "no cost reported yet" and
 * counts as zero, so the first costed attempt still reports it; a null after-cost
 * stays unknown because the pool never saw a price. Nothing observed and nothing
 * reported is `null`, not a zero block. A replaced pool is unknown too.
 * @param {{before: PoolUsageSnapshot|null, after: PoolUsageSnapshot|null}} arg0 -
 * @returns {Record<string, number|null>|null}
 */
function usageDelta({ before, after }) {
    if (before === null || after === null || before.pool !== after.pool) return null;
    const cost = typeof after.cost_usd === 'number' && Number.isFinite(after.cost_usd)
        ? Math.max(0, after.cost_usd - (before.cost_usd ?? 0))
        : null;
    const projected = projectUsage({
        usage: {
            prompt_tokens: Math.max(0, after.prompt_tokens - before.prompt_tokens),
            completion_tokens: Math.max(0, after.completion_tokens - before.completion_tokens),
            total_tokens: Math.max(0, after.total_tokens - before.total_tokens),
            cost_usd: cost
        }
    });
    if (projected === null) return null;
    const input = projected.inputTokens ?? 0;
    const output = projected.outputTokens ?? 0;
    if (input === 0 && output === 0 && projected.totalTokens === 0 && projected.costUsd === null) return null;
    return {
        input_tokens: input,
        output_tokens: output,
        total_tokens: projected.totalTokens,
        cost_usd: projected.costUsd
    };
}

/**
 * The pool's usage with the ledger attached, so a delta can tell the same pool
 * from a replaced one.
 * @param {{pool: import('../budget-pool.mjs').BudgetPool}} arg0 -
 * @returns {PoolUsageSnapshot}
 */
function poolSnapshot({ pool }) {
    return { pool, ...poolUsageSnapshot({ pool }) };
}

/**
 * The spend this attempt added. A pooled attempt that observed nothing reports an
 * explicit zero so the scheduler's `usageComplete` stays true; no pool reports
 * nothing (the old contract).
 * @param {{before: PoolUsageSnapshot|null, after: PoolUsageSnapshot|null}} arg0 -
 * @returns {Record<string, number|null>}
 */
function attemptUsage({ before, after }) {
    return usageDelta({ before, after }) ?? { input_tokens: 0, output_tokens: 0, total_tokens: 0, cost_usd: null };
}

/**
 * Whether this budget carries a cap the engine would enforce — the same positive
 * rule `withBudget` applies. No cap means no attempt ledger.
 * @param {{budget: object|null}} arg0 -
 * @returns {boolean}
 */
function hasPositiveCap({ budget }) {
    const caps = engineBudget({ budget });
    if (caps === null) return false;
    const tokens = Number(caps.maxTotalTokens);
    return (Number.isFinite(tokens) && tokens > 0)
        || (typeof caps.maxBudgetUsd === 'number' && caps.maxBudgetUsd > 0);
}

/**
 * @param {{record: object, key: string}} arg0 -
 * @returns {unknown}
 */
function safeBudgetField({ record, key }) {
    try {
        return /** @type {Record<string, unknown>} */ (record)[key];
    } catch {
        return undefined;
    }
}

/**
 * The engine's budget spelling: the coordination layer writes `maxTotalUsd`,
 * the chat builder reads `maxBudgetUsd`. Both usages are the same cap, so the
 * smaller positive one wins and a hostile or non-numeric value is ignored, never
 * coerced. The scheduler's aggregate limits never reach here.
 * @param {{budget: unknown}} arg0 -
 * @returns {{maxTotalTokens?: unknown, maxBudgetUsd?: number}|null}
 */
function engineBudget({ budget }) {
    if (budget === null || typeof budget !== 'object' || Array.isArray(budget)) return null;
    /** @type {number[]} */
    const caps = [];
    for (const key of ['maxBudgetUsd', 'maxTotalUsd']) {
        const value = safeBudgetField({ record: budget, key });
        if (typeof value === 'number' && Number.isFinite(value) && value > 0) caps.push(value);
    }
    /** @type {{maxTotalTokens?: unknown, maxBudgetUsd?: number}} */
    const out = {};
    const tokens = safeBudgetField({ record: budget, key: 'maxTotalTokens' });
    if (tokens !== undefined) out.maxTotalTokens = tokens;
    if (caps.length > 0) out.maxBudgetUsd = Math.min(...caps);
    return out;
}

/**
 * Record a checkpoint failure on an attempt that already failed: the run's own
 * error stays the message, the durability failure rides it for the audit (W2C-1).
 * @param {{error: unknown, durabilityError: unknown}} arg0 -
 * @returns {void}
 */
function attachDurabilityError({ error, durabilityError }) {
    if (error === null || typeof error !== 'object') return;
    try {
        (/** @type {Record<string, unknown>} */ (error)).durabilityError = durabilityError;
    } catch {
        // A frozen error keeps its own message; the attempt is failed either way.
    }
}

/**
 * Serializes one attempt's checkpoint writes: at most one in flight, and each
 * payload is captured when the settle happens (the engine keeps mutating after
 * it). A failed write does not block the writes behind it — the caller (the
 * engine step, then the attempt) is what fails.
 * @param {{store: RunnerStore, threadId: string, kind: string}} arg0 -
 * @returns {(save: () => string) => Promise<unknown>}
 */
function checkpointQueue({ store, threadId, kind }) {
    /** @type {Promise<unknown>} */
    let tail = Promise.resolve();
    return (save) => {
        const payload = save();
        const write = tail.then(() => saveCheckpoint({ store, threadId, kind, payload }));
        tail = write.catch(() => {});
        return write;
    };
}

/**
 * The plain-taxonomy outcome stored on a session record after an attempt
 * settles: no summary or message text.
 * @param {{result: RunnerResult, runContext: RunContext|null}} arg0 -
 * @returns {Record<string, unknown>}
 */
function attemptSessionOutcome({ result, runContext }) {
    const record = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (result));
    const error = result.status === 'completed' ? null : result.error;
    const fields = errorFields({ error });
    const resultErrorCode = typeof record.errorCode === 'string' ? record.errorCode : null;
    const resultErrorName = typeof record.errorName === 'string' ? record.errorName : null;
    /** @type {string|null} */
    let failureClass = typeof record.failureClass === 'string' ? record.failureClass : null;
    if (failureClass === null && error !== null && typeof error === 'object' && !Array.isArray(error)) {
        try {
            const raw = /** @type {Record<string, unknown>} */ (error).failureClass;
            if (typeof raw === 'string') failureClass = raw;
        } catch { /* unreadable failureClass */ }
    }
    const errorCode = fields.errorCode ?? resultErrorCode;
    const errorName = fields.errorName ?? resultErrorName;
    return {
        status: result.status,
        progress: result.progress === true,
        runRunId: runContext?.runId ?? null,
        ...(errorCode !== null ? { errorCode } : {}),
        ...(errorName !== null ? { errorName } : {}),
        ...(failureClass !== null ? { failureClass } : {})
    };
}

/**
 * Warn about a session-record settle failure without masking the attempt result.
 * @param {{eventEmitter: unknown, onEvent: ((event: unknown) => void)|null, runContext: RunContext|null, sessionId: string, stage: 'release'|'update', error: unknown}} arg0 -
 * @returns {void}
 */
function warnSessionSettleFailure({ eventEmitter, onEvent, runContext, sessionId, stage, error }) {
    const reason = error instanceof Error ? error.message : String(error);
    sdkWarn({ prefix: 'ENGINE-RUNNER', args: [`Session record ${stage} failed for '${sessionId}': ${reason}`] });
    const payload = {
        source: 'session_service',
        code: 'SESSION_RECORD_UPDATE_FAILED',
        sessionId,
        stage,
        reason,
        message: 'Session record update failed.'
    };
    if (eventEmitter && typeof (/** @type {{emit?: unknown}} */ (eventEmitter)).emit === 'function') {
        emitEvent({ emitter: /** @type {import('node:events').EventEmitter} */ (eventEmitter), name: EVENTS.CLIENT.WARNING, payload, runContext });
    }
    if (typeof onEvent === 'function') {
        onEvent({ ...payload, event: EVENTS.CLIENT.WARNING, runId: runContext?.runId ?? null });
    }
}

/**
 * Release the attempt's owned session lease and record the plain outcome;
 * never throws and never masks the attempt result.
 * @param {{sessionService: import('../session-service.mjs').SessionService|null, prepared: PreparedAttemptSession|null, result: RunnerResult, runContext: RunContext|null, eventEmitter?: unknown, onEvent?: ((event: unknown) => void)|null}} arg0 -
 * @returns {Promise<void>}
 */
async function settleAttemptSession({ sessionService, prepared, result, runContext, eventEmitter = null, onEvent = null }) {
    if (!sessionService || !prepared) return;
    const { record, lease } = prepared;
    // Guarded by leaseId: a lease replaced during the run keeps the other
    // owner's record (update is a no-op) and archived status is preserved.
    const settlePatch = {
        sessionId: record.id,
        leaseId: lease.leaseId,
        patch: { status: 'idle', outcome: attemptSessionOutcome({ result, runContext }) }
    };
    try {
        await sessionService.update(settlePatch);
    } catch (error) {
        warnSessionSettleFailure({ eventEmitter, onEvent, runContext, sessionId: record.id, stage: 'update', error });
    }
    try {
        await lease.release();
    } catch (error) {
        warnSessionSettleFailure({ eventEmitter, onEvent, runContext, sessionId: record.id, stage: 'release', error });
    }
}

/**
 * Warn about a team-settlement failure without masking the attempt result.
 * @param {{eventEmitter: unknown, onEvent: ((event: unknown) => void)|null, runContext: RunContext|null, leadId: string|null, sessionId: string, stage: 'resolveOwner'|'recordUsage'|'recordReport', error: unknown}} arg0 -
 * @returns {void}
 */
function warnTeamSettleFailure({ eventEmitter, onEvent, runContext, leadId, sessionId, stage, error }) {
    const reason = error instanceof Error ? error.message : String(error);
    sdkWarn({ prefix: 'ENGINE-RUNNER', args: [`Team settlement ${stage} failed for session '${sessionId}': ${reason}`] });
    const payload = {
        source: 'team_service',
        code: 'TEAM_SETTLEMENT_FAILED',
        leadId,
        sessionId,
        stage,
        reason,
        message: 'Team settlement failed.'
    };
    if (eventEmitter && typeof (/** @type {{emit?: unknown}} */ (eventEmitter)).emit === 'function') {
        emitEvent({ emitter: /** @type {import('node:events').EventEmitter} */ (eventEmitter), name: EVENTS.CLIENT.WARNING, payload, runContext });
    }
    if (typeof onEvent === 'function') {
        onEvent({ ...payload, event: EVENTS.CLIENT.WARNING, runId: runContext?.runId ?? null });
    }
}

/**
 * Settle a completed/failed attempt through an optional TeamService: a lead is
 * resolved from the item or session owner and usage/report are recorded. Never
 * throws and never masks the attempt result; no lead is a no-op.
 * @param {{teamService: RunnerTeamService, prepared: PreparedAttemptSession, item: WorkItem, result: RunnerResult, runContext: RunContext|null, eventEmitter?: unknown, onEvent?: ((event: unknown) => void)|null}} arg0 -
 * @returns {Promise<void>}
 */
async function settleAttemptTeam({ teamService, prepared, item, result, runContext, eventEmitter = null, onEvent = null }) {
    const sessionId = prepared.record.id;
    const itemLead = /** @type {{leadId?: unknown}} */ (/** @type {unknown} */ (item)).leadId;
    /** @type {string|null} */
    let leadId = typeof itemLead === 'string' && itemLead.trim() !== '' ? itemLead : null;
    if (leadId === null) {
        try {
            const resolved = await teamService.resolveOwner({ sessionId });
            if (typeof resolved === 'string' && resolved.trim() !== '') leadId = resolved;
        } catch (error) {
            warnTeamSettleFailure({ eventEmitter, onEvent, runContext, leadId: null, sessionId, stage: 'resolveOwner', error });
            return;
        }
    }
    if (leadId === null) return;
    const usageRecord = result.usage !== null && typeof result.usage === 'object'
        ? /** @type {Record<string, unknown>} */ (result.usage)
        : {};
    const tokens = typeof usageRecord.total_tokens === 'number' && Number.isFinite(usageRecord.total_tokens) && usageRecord.total_tokens >= 0
        ? usageRecord.total_tokens
        : null;
    const cost = typeof usageRecord.cost_usd === 'number' && Number.isFinite(usageRecord.cost_usd) && usageRecord.cost_usd >= 0
        ? usageRecord.cost_usd
        : null;
    const outcome = result.status === 'completed' ? 'done' : result.status === 'canceled' ? 'aborted' : 'failed';
    const usageSettled = outcome !== 'aborted';
    const usageStatus = outcome === 'done' ? 'done' : outcome === 'aborted' ? 'waiting' : 'error';
    const reportState = outcome === 'done' ? 'done' : outcome === 'aborted' ? 'waiting' : 'failed';
    try {
        await teamService.recordUsage({
            leadId,
            sessionId,
            tokens,
            cost,
            settled: usageSettled,
            status: usageStatus
        });
    } catch (error) {
        warnTeamSettleFailure({ eventEmitter, onEvent, runContext, leadId, sessionId, stage: 'recordUsage', error });
    }
    const errorText = result.error instanceof Error
        ? result.error.message
        : (result.error === null || result.error === undefined ? null : String(result.error));
    const rawText = typeof result.summary === 'string' && result.summary !== ''
        ? result.summary
        : (errorText !== null && errorText !== '' ? errorText : outcome);
    try {
        await teamService.recordReport({
            leadId,
            report: {
                sessionId,
                state: reportState,
                text: capSummary({ value: rawText }),
                artifacts: []
            }
        });
    } catch (error) {
        warnTeamSettleFailure({ eventEmitter, onEvent, runContext, leadId, sessionId, stage: 'recordReport', error });
    }
}

/**
 * Records a completed attempt's final outcome into an opt-in write-back
 * knowledge port. Failures warn and emit `EVENTS.CLIENT.WARNING`, never
 * failing an already-succeeded attempt.
 * @param {{knowledge: RunnerKnowledgePort|null, item: WorkItem, text: string, runContext: RunContext|null, signal?: AbortSignal, onEvent?: ((event: unknown) => void)|null, eventEmitter?: unknown}} arg0 -
 * @returns {Promise<void>}
 */
async function recordAttemptOutcome({ knowledge, item, text, runContext, signal, onEvent = null, eventEmitter = null }) {
    if (!knowledge || typeof knowledge.recordOutcome !== 'function') return;
    const outcomeText = typeof text === 'string' ? text.trim() : '';
    if (!outcomeText) return;
    const title = (typeof item?.title === 'string' && item.title.trim())
        ? item.title.trim()
        : (typeof item?.identifier === 'string' && item.identifier.trim() ? item.identifier.trim() : String(item?.id ?? 'Attempt outcome'));
    try {
        await knowledge.recordOutcome({
            itemId: item?.id,
            title,
            text: outcomeText,
            runId: runContext?.runId ?? undefined,
            status: 'completed',
            signal
        });
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        sdkWarn({ prefix: 'ENGINE-RUNNER', args: [`Knowledge write-back failed for item [${String(item?.id ?? '')}]: ${reason}`] });
        const payload = { source: 'knowledge_writeback', itemId: item?.id ?? null, reason };
        if (eventEmitter && typeof (/** @type {{emit?: unknown}} */ (eventEmitter)).emit === 'function') {
            emitEvent({ emitter: /** @type {import('node:events').EventEmitter} */ (eventEmitter), name: EVENTS.CLIENT.WARNING, payload, runContext });
        }
        if (typeof onEvent === 'function') {
            onEvent({ ...payload, event: EVENTS.CLIENT.WARNING, runId: runContext?.runId ?? null });
        }
    }
}

/**
 * @param {{client: RunnerClient, model: string, store: RunnerStore|null, tools: Array<RunnerTool>, budget: object|null, approval: NormalizedApproval|null, prompt: unknown, knowledge: RunnerKnowledgePort|null, eventEmitter: unknown, resume: boolean, resumePrompt: string, onEvent: ((event: unknown) => void)|null, item: WorkItem, attempt: number|null, continuation: boolean, signal: AbortSignal, runContext: RunContext|null, reportProgress: () => void, measured: {usage: Record<string, number|null>|null}, threadId: string, maxIterations: number|null, contract: object|null, lastFailure: unknown, sessionService?: import('../session-service.mjs').SessionService|null, reaLease?: RunnerBorrowedLease|null, rea?: Record<string, unknown>|null}} arg0 -
 * @returns {Promise<RunnerResult>}
 */
async function runAgentic({
    client,
    model,
    store,
    tools,
    budget,
    approval,
    prompt,
    knowledge,
    eventEmitter,
    resume,
    resumePrompt,
    onEvent,
    item,
    attempt,
    continuation,
    signal,
    runContext,
    reportProgress,
    measured,
    threadId,
    maxIterations,
    contract,
    lastFailure,
    sessionService = null,
    reaLease = null,
    rea = null
}) {
    const session = client.session(model);
    if (contract !== null) session.withContract?.({ .../** @type {Record<string, unknown>} */ (contract) });
    if (store !== null && typeof session.withSessionStore === 'function') {
        session.withSessionStore({ store, threadId });
    }
    /** @type {string|null} */
    let ensuredSessionId = null;
    if (sessionService !== null) {
        const backendSessionId = typeof session.sessionId === 'string' && session.sessionId.trim() !== ''
            ? session.sessionId
            : null;
        const ensured = await sessionService.ensureSession({
            sessionId: backendSessionId,
            threadId,
            metadata: { engine: 'agentic' }
        });
        if (typeof ensured?.id === 'string' && ensured.id.trim() !== '') ensuredSessionId = ensured.id;
    }
    if (sessionService !== null && reaLease !== null) {
        attachSessionLease({ session: /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (session)), sessionService, lease: /** @type {Record<string, unknown>} */ (reaLease) });
        session._sessionService = sessionService;
    }
    const serviceId = ensuredSessionId
        ?? (reaLease !== null && typeof reaLease.sessionId === 'string' && reaLease.sessionId.trim() !== ''
            ? reaLease.sessionId
            : null);
    if (serviceId !== null) session._sessionServiceId = serviceId;
    // A fresh journal covers in-run retries; a resume's loadCheckpoint replaces
    // it with the saved one (SCH-07).
    session.withExecutionJournal?.({ journal: new ExecutionJournal() });
    session.withTools?.({ tools });
    if (budget !== null) session.withBudget?.({ budget });
    if (approval !== null) {
        session.withApproval?.({ fn: approval.callback, options: { timeoutMs: approval.timeoutMs } });
    }

    const resumeAttempt = resume && attempt !== null && store !== null;
    /** @type {Array<Record<string, unknown>>} */
    let savedMessages = [];
    if (resumeAttempt && typeof session.loadCheckpoint === 'function') {
        const saved = await session.loadCheckpoint();
        if (Array.isArray(saved?.messages) && saved.messages.length > 0) {
            savedMessages = /** @type {Array<Record<string, unknown>>} */ (saved.messages);
        }
    }
    /** @type {string|Array<Record<string, unknown>>} */
    let initialInput;
    if (savedMessages.length > 0) {
        initialInput = [
            ...savedMessages,
            createUserMessage({ provider: String(session.provider ?? ''), content: resumePrompt })
        ];
    } else {
        // The knowledge port is read once per fresh attempt, before the prompt resolves:
        // the block is fenced data the host's renderer may place, never instructions.
        const knowledgeBlock = knowledge === null ? null : await knowledge({ item, attempt, signal, client, budgetPool: null, runContext });
        initialInput = resolveText({ value: prompt, item, attempt, continuation, knowledge: knowledgeBlock, lastFailure });
    }

    const wrapped = (/** @type {unknown} */ event) => {
        reportProgress();
        onEvent?.(event);
    };
    const poolBefore = poolUsage({ session });
    /** @type {string} */
    let text = '';
    try {
        text = await session.run({
            initialInput,
            options: {
                signal,
                runContext,
                onEvent: wrapped,
                ...(maxIterations === null ? {} : { maxIterations }),
                ...(rea === null ? {} : { rea })
            }
        });
    } finally {
        // A failed or canceled attempt still spent tree tokens; the delta is the
        // only honest report for it.
        measured.usage = poolBefore === null ? null : usageDelta({ before: poolBefore, after: poolUsage({ session }) });
    }
    // A fallback sentinel is the loop's "no answer" notice, not an answer.
    const kind = fallbackKind({ text });
    if (kind !== null) {
        /** @type {any} */
        const error = new Error(`The agentic attempt produced no usable answer (${kind} fallback).`);
        if (kind === 'filtered') {
            // Moderation is the vendor's final verdict: an empty-output retry
            // cannot lift it, so it gets its own code and parks.
            error.code = CONTENT_FILTERED_CODE;
            error.nonRetryable = true;
        } else {
            error.code = EMPTY_OUTPUT_CODE;
        }
        return { status: 'failed', progress: true, usage: poolBefore === null ? session._lastRunUsage ?? null : measured.usage, error };
    }
    await recordAttemptOutcome({ knowledge, item, text, runContext, signal, onEvent, eventEmitter });
    return {
        status: 'completed',
        progress: true,
        usage: poolBefore === null ? session._lastRunUsage ?? null : measured.usage,
        summary: capSummary({ value: text })
    };
}

/**
 * Does this plan still have a step to run? A settle with no work left is
 * covered by the attempt's own final save, so it writes no intermediate one.
 * @param {{steps: Map<string, WorkflowStep>}} executor -
 * @returns {boolean}
 */
function hasUnsettledSteps({ steps }) {
    for (const node of steps.values()) {
        if (node.historical) continue;
        if (node.status === 'pending' || node.status === 'running') return true;
    }
    return false;
}

/** Settled steps in a plan, the DAG's progress number.
 * @param {{steps: Map<string, {status?: string}>}} arg0 -
 * @returns {number}
 */
function completedStepCount({ steps }) {
    let completed = 0;
    for (const node of steps.values()) {
        if (node.status === 'completed') completed += 1;
    }
    return completed;
}

/**
 * The engines emit on themselves, not on the orchestration's shared emitter,
 * which is why the operator ring never saw their namespaces. Re-emit the
 * engine's own events on the shared emitter; a stream delta is skipped so the
 * ring's bounded buffer keeps the lifecycle records. `onEvent` still gets the
 * engine's stream.
 * @param {{engine: {on: Function}, events: Record<string, string>, emitter: unknown}} arg0 -
 * @returns {void}
 */
function forwardEngineEvents({ engine, events, emitter }) {
    if (!emitter || typeof (/** @type {{emit?: unknown}} */ (emitter)).emit !== 'function') return;
    const shared = /** @type {{emit: (name: string, envelope: unknown) => unknown}} */ (emitter);
    for (const name of Object.values(events)) {
        if (STREAM_DELTA_EVENTS.has(name)) continue;
        engine.on(name, (/** @type {unknown} */ envelope) => { shared.emit(name, envelope); });
    }
}

/**
 * @param {{client: RunnerClient, model: string, store: RunnerStore|null, tools: Array<RunnerTool>, budget: object|null, approval: NormalizedApproval|null, objective: unknown, planFor: Function, planner: Function|null, evaluator: Function|null, knowledge: RunnerKnowledgePort|null, pool: import('../budget-pool.mjs').BudgetPool|null, todoStore: Map<string|number, import('../todos/component.mjs').TodoTask>|null, eventEmitter: unknown, resume: boolean, item: WorkItem, attempt: number|null, signal: AbortSignal, runContext: RunContext|null, onEvent: ((event: unknown) => void)|null, reportProgress: () => void, threadId: string, maxIterations: number|null, contract: object|null, planEvaluator: {evaluate: Function}|null, planEvaluateEvery: number|null, lastFailure: unknown, sessionService?: import('../session-service.mjs').SessionService|null, reaLease?: RunnerBorrowedLease|null, rea?: Record<string, unknown>|null}} arg0 -
 * @returns {Promise<RunnerResult>}
 */
async function runDag({
    client,
    model,
    store,
    tools,
    budget,
    approval,
    objective,
    planFor,
    planner,
    evaluator,
    knowledge,
    pool,
    todoStore,
    eventEmitter,
    resume,
    item,
    attempt,
    signal,
    runContext,
    onEvent,
    reportProgress,
    threadId,
    maxIterations,
    contract,
    planEvaluator,
    planEvaluateEvery,
    lastFailure,
    sessionService = null,
    reaLease = null,
    rea = null
}) {
    const resumeAttempt = resume && attempt !== null && store !== null;
    // Read before the plan: the host's planner sees the fenced block in its bag.
    const knowledgeBlock = knowledge === null ? null : await knowledge({ item, attempt, signal, client, budgetPool: attemptPoolView({ pool }), runContext });
    const knowledgeBag = knowledgeBlock === null ? {} : { knowledge: knowledgeBlock };
    const plan = /** @type {RunnerPlan} */ (await planFor({ item, attempt, signal, client, budgetPool: attemptPoolView({ pool }), runContext, ...knowledgeBag }));
    // `planner`/`evaluator` are host hooks like `planFor`: a function sees the
    // attempt and returns the object `execute()` drives (`{replan}` / `{evaluate}`).
    const hookBag = { item, attempt, signal, client, budgetPool: attemptPoolView({ pool }), runContext, ...knowledgeBag };
    const planPlanner = planner === null ? null : /** @type {import('../planning/executor.mjs').ExecutorPlanner} */ (await planner(hookBag));
    const stepEvaluator = evaluator === null ? null : /** @type {import('../planning/executor.mjs').StepEvaluator} */ (await evaluator(hookBag));
    // One writer: a step settle and the attempt's final save never race.
    const persist = store === null ? null : checkpointQueue({ store, threadId, kind: CHECKPOINT_KIND.WORKFLOW });
    const executorOptions = {
        client,
        defaultModel: model,
        tools,
        signal,
        budget: /** @type {{maxTotalTokens: number}|null} */ (budget),
        approval,
        runContext,
        maxConcurrency: LIMITS.runner_step_concurrency,
        ...(maxIterations === null ? {} : { maxIterations }),
        ...(contract === null ? {} : { contract }),
        ...(planEvaluator === null ? {} : { planEvaluator }),
        ...(planEvaluateEvery === null ? {} : { planEvaluateEvery }),
        ...(todoStore !== null ? { todoStore } : {}),
        ...(knowledge && typeof knowledge.recordOutcome === 'function' ? { knowledgePort: /** @type {import('../knowledge/port.mjs').KnowledgePort} */ (knowledge) } : {}),
        ...(persist !== null ? { onStepSettled: (/** @type {{executor: WorkflowExecutor}} */ { executor }) => (
            hasUnsettledSteps(executor) ? persist(() => executor.save()) : undefined
        ) } : {}),
        // G1-1: an INJECTED journal is the one `execute()` keeps; the executor
        // replaces a non-injected journal on every run, which would drop the sink.
        ...(store !== null ? { journal: new ExecutionJournal() } : {}),
        sessionService,
        reaLease,
        ...(rea === null ? {} : { rea }),
    };

    /** @type {WorkflowExecutor|null} */
    let executor = null;
    if (resumeAttempt) {
        const saved = await store.load(threadId);
        // The rehydration arg is the options object, not `{ options }` (SCH-04).
        executor = /** @type {WorkflowExecutor|null} */ (/** @type {unknown} */ (restoreCheckpoint({
            saved,
            kind: CHECKPOINT_KIND.WORKFLOW,
            args: [executorOptions]
        })));
    }
    executor ??= new WorkflowExecutor({ options: executorOptions });
    // G1-1: the journal's INTENT row reaches disk before a tool runs. A resumed
    // attempt also folds in the sibling written by the crashed incarnation.
    // `execute()` creates the journal lazily, so create it here to attach the
    // sink; the same object is then used for the run.
    if (store !== null) {
        executor._journal ??= new ExecutionJournal();
        if (resumeAttempt) await restoreJournalSibling({ journal: executor._journal, store, threadId });
        attachJournalSink({ journal: executor._journal, store, threadId });
    }
    if (Array.isArray(plan.steps) && plan.steps.length > 0) {
        // The same plan reattaches verify/tools while preserving statuses (SCH-05).
        executor.setSteps({ stepsList: plan.steps });
    }
    if (resumeAttempt) executor.retryFailedSteps();

    const onStep = () => { reportProgress(); };
    // A plain DAG step emits STEP_START/COMPLETE/ERROR only; a nested
    // state-machine step also emits STEP_NODE_*. Both refresh progress (AC12).
    executor.on(EVENTS.WORKFLOW.STEP_START, onStep);
    executor.on(EVENTS.WORKFLOW.STEP_COMPLETE, onStep);
    executor.on(EVENTS.WORKFLOW.STEP_ERROR, onStep);
    executor.on(EVENTS.STATE_MACHINE.NODE_START, onStep);
    executor.on(EVENTS.STATE_MACHINE.NODE_END, onStep);
    // The engine run's START is parented to the supplied runContext; forward it
    // unchanged so the host sees the correlation (SCH-22).
    if (typeof onEvent === 'function') {
        executor.on(EVENTS.WORKFLOW.START, (event) => onEvent(event));
        // A todo-mirror failure is a warning, not a step failure; the host must
        // still hear it.
        executor.on(EVENTS.CLIENT.WARNING, (event) => onEvent(event));
    }
    forwardEngineEvents({ engine: executor, events: EVENTS.WORKFLOW, emitter: eventEmitter });
    // The plan gate emits under `plan:`, not `workflow:`.
    forwardEngineEvents({ engine: executor, events: EVENTS.PLAN, emitter: eventEmitter });

    const before = usageTotals({ steps: executor.steps });
    /** @type {Record<string, number>|null} */
    let usage = null;
    /** @type {unknown} */
    let failure = null;
    try {
        await executor.execute({
            userGoal: plan.objective ?? resolveText({ value: objective, item, attempt, lastFailure }),
            context: plan.context ?? {},
            planner: planPlanner,
            evaluator: stepEvaluator
        });
    } catch (error) {
        failure = error;
    } finally {
        usage = usageDiff({ before, after: usageTotals({ steps: executor.steps }) });
    }
    if (persist !== null) {
        try {
            // Saved even when execute throws: a failed attempt must not lose
            // the state it reached (SCH-33).
            await persist(() => executor.save());
        } catch (error) {
            // W2C-1: a checkpoint that did not land cannot be resumed, so the
            // attempt fails instead of claiming completion.
            if (failure === null) return { status: 'failed', progress: true, usage, error };
            attachDurabilityError({ error: failure, durabilityError: error });
        }
    }
    if (failure !== null) throw failure;
    return {
        status: 'completed',
        progress: true,
        usage,
        completedSteps: completedStepCount({ steps: executor.steps }),
        summary: capSummary({ value: executor.toPayloadString() })
    };
}

/**
 * D-4: an implicit terminal is a dead end, not an answer — the node ran but no
 * transition matched, so the goal was never reached. Direct `StateMachine.run()`
 * still ends `done` with a warning; the scheduler must not report completion.
 * @param {{machine: StateMachine}} arg0 -
 * @returns {Error}
 */
function implicitTerminalError({ machine }) {
    return new Error(`StateMachine ended on a dead end at node "${String(machine.implicitTerminal)}" (no matching transition); the run did not complete its goal.`);
}

/**
 * @param {{client: RunnerClient, model: string, store: RunnerStore|null, tools: Array<RunnerTool>, budget: object|null, approval: NormalizedApproval|null, graphFor: Function, contract: object|null, knowledge: RunnerKnowledgePort|null, pool: import('../budget-pool.mjs').BudgetPool|null, eventEmitter: unknown, resume: boolean, item: WorkItem, attempt: number|null, signal: AbortSignal, runContext: RunContext|null, onEvent: ((event: unknown) => void)|null, reportProgress: () => void, threadId: string, sessionService?: import('../session-service.mjs').SessionService|null, reaLease?: RunnerBorrowedLease|null, rea?: Record<string, unknown>|null}} arg0 -
 * @returns {Promise<RunnerResult>}
 */
async function runStateMachine({
    client,
    model,
    store,
    tools,
    budget,
    approval,
    graphFor,
    contract,
    knowledge,
    pool,
    eventEmitter,
    resume,
    item,
    attempt,
    signal,
    runContext,
    onEvent,
    reportProgress,
    threadId,
    sessionService = null,
    reaLease = null,
    rea = null
}) {
    const resumeAttempt = resume && attempt !== null && store !== null;
    const knowledgeBlock = knowledge === null ? null : await knowledge({ item, attempt, signal, client, budgetPool: attemptPoolView({ pool }), runContext });
    const built = graphFor({ item, attempt, signal, client, budgetPool: attemptPoolView({ pool }), runContext, ...(knowledgeBlock === null ? {} : { knowledge: knowledgeBlock }) });
    // A graph may carry a `then` transition verb, so only a real Promise is awaited.
    const graph = /** @type {Record<string, unknown>} */ (built instanceof Promise ? await built : built);
    // One writer: a node settle and the attempt's final save never race.
    const persist = store === null ? null : checkpointQueue({ store, threadId, kind: CHECKPOINT_KIND.STATE_MACHINE });
    const smOptions = {
        client,
        defaultModel: model,
        tools,
        budget,
        approval,
        runContext,
        contract,
        sessionService,
        reaLease,
        ...(rea === null ? {} : { rea }),
        ...(persist !== null ? { onNodeSettled: (/** @type {{machine: StateMachine}} */ { machine }) => (
            // A terminal node leaves nothing to run: the attempt's final save covers it.
            machine.current === null ? undefined : persist(() => machine.save())
        ) } : {})
    };

    /** @type {StateMachine|null} */
    let machine = null;
    if (resumeAttempt) {
        const saved = await store.load(threadId);
        machine = /** @type {StateMachine|null} */ (/** @type {unknown} */ (restoreCheckpoint({
            saved,
            kind: CHECKPOINT_KIND.STATE_MACHINE,
            args: [graph, smOptions]
        })));
    }
    machine ??= new StateMachine({ graph, options: smOptions });
    if (machine.phase === 'done') {
        // W2C-2: a finished checkpoint is the answer; stepping it starts from
        // `current: null` and fails with `Unknown node: "null"`.
        // D-4: a finished dead end is not a finished goal.
        if (machine.implicitTerminal !== null) {
            return { status: 'failed', progress: false, usage: { total_tokens: 0 }, error: implicitTerminalError({ machine }) };
        }
        return {
            status: 'completed',
            progress: true,
            usage: { total_tokens: 0 },
            completedSteps: machine.history.length,
            summary: capSummary({ value: machine.toPayloadString() })
        };
    }
    // G1-1: same seam as the DAG — durable intent before a tool effect.
    if (store !== null) {
        if (resumeAttempt) await restoreJournalSibling({ journal: machine.journal, store, threadId });
        attachJournalSink({ journal: machine.journal, store, threadId });
    }

    const onNode = () => { reportProgress(); };
    machine.on(EVENTS.STATE_MACHINE.NODE_START, onNode);
    machine.on(EVENTS.STATE_MACHINE.NODE_END, onNode);
    if (typeof onEvent === 'function') {
        machine.on(EVENTS.STATE_MACHINE.START, (event) => onEvent(event));
        // D-4: the implicit-terminal warning is an event, not a log line that is off by default.
        machine.on(EVENTS.CLIENT.WARNING, (event) => onEvent(event));
    }
    forwardEngineEvents({ engine: machine, events: EVENTS.STATE_MACHINE, emitter: eventEmitter });

    const before = machine.usageTokens;
    /** @type {{total_tokens: number}|null} */
    let usage = null;
    /** @type {unknown} */
    let failure = null;
    try {
        await machine.run({ signal, runContext: runContext ?? undefined });
    } catch (error) {
        failure = error;
    } finally {
        usage = { total_tokens: machine.usageTokens - before };
    }
    if (persist !== null) {
        try {
            await persist(() => machine.save());
        } catch (error) {
            // W2C-1: no durable checkpoint, no completed attempt.
            if (failure === null) return { status: 'failed', progress: true, usage, error };
            attachDurabilityError({ error: failure, durabilityError: error });
        }
    }
    if (failure !== null) throw failure;
    if (machine.phase !== 'done') {
        // F2-1: no completion, no success — a failed gate (or any other phase) is a failed attempt.
        return {
            status: 'failed',
            progress: true,
            usage,
            error: new Error(`StateMachine attempt did not complete (phase: ${machine.phase}).`)
        };
    }
    if (machine.implicitTerminal !== null) {
        // D-4: the machine ended on a node with no matching transition; the
        // warning was already forwarded, and the attempt is not a completion.
        return { status: 'failed', progress: false, usage, error: implicitTerminalError({ machine }) };
    }
    const summary = capSummary({ value: machine.toPayloadString() });
    await recordAttemptOutcome({ knowledge, item, text: summary, runContext, signal, onEvent, eventEmitter });
    return {
        status: 'completed',
        progress: true,
        usage,
        completedSteps: machine.history.length,
        summary
    };
}

/**
 * @param {{client: RunnerClient, store: RunnerStore|null, tools: Array<RunnerTool>, budget: object|null, approval: NormalizedApproval|null, objective: unknown, knowledge: RunnerKnowledgePort|null, agents: unknown, pool: import('../budget-pool.mjs').BudgetPool|null, eventEmitter: unknown, resume?: boolean, discussionResume?: boolean, rea?: Record<string, unknown>|null, item: WorkItem, attempt: number|null, workspace: Record<string, unknown>|null, signal: AbortSignal, runContext: RunContext|null, onEvent: ((event: unknown) => void)|null, reportProgress: () => void, threadId: string, maxIterations: number|null, lastFailure: unknown, sessionService?: import('../session-service.mjs').SessionService|null, reaLease?: RunnerBorrowedLease|null}} arg0 -
 * @returns {Promise<RunnerResult>}
 */
async function runDiscussion({
    client,
    store,
    tools,
    budget,
    approval,
    objective,
    knowledge,
    agents,
    pool,
    eventEmitter,
    resume = true,
    discussionResume = false,
    rea = null,
    item,
    attempt,
    workspace,
    signal,
    runContext,
    onEvent,
    reportProgress,
    threadId,
    maxIterations,
    lastFailure,
    sessionService = null,
    reaLease = null
}) {
    const resumeAttempt = resume === true && attempt !== null && store !== null;
    // A retry without checkpoint loading is `attempt > 1`; the journal sibling
    // is still folded in so a tool effect cannot run twice.
    const retryAttempt = attempt !== null && attempt > 1 && store !== null;
    const knowledgeBlock = knowledge === null ? null : await knowledge({ item, attempt, signal, client, budgetPool: attemptPoolView({ pool }), runContext });
    let objectiveText = resolveText({ value: objective, item, attempt, knowledge: knowledgeBlock, lastFailure });
    if (typeof objective !== 'function' && typeof knowledgeBlock === 'string' && knowledgeBlock.length > 0) {
        objectiveText = objectiveText ? `${objectiveText}\n\n${knowledgeBlock}` : knowledgeBlock;
    }
    /** @type {Array<Parameters<DiscussionSession['addAgent']>[0]>} */
    const configuredAgents = [];
    for (const agent of await resolveAgents({ value: agents, item, attempt, workspace, client, budgetPool: attemptPoolView({ pool }), runContext, knowledge: knowledgeBlock })) {
        const withTools = tools.length > 0
            ? { ...agent, tools: mergeAgentTools({ agentTools: agent.tools, runnerTools: tools }) }
            : agent;
        const configured = maxIterations !== null && withTools.maxIterations === undefined
            ? { ...withTools, maxIterations }
            : withTools;
        configuredAgents.push(/** @type {Parameters<DiscussionSession['addAgent']>[0]} */ (configured));
    }
    const journal = store === null ? null : new ExecutionJournal();
    // Forwarded for Phase 5; the class ignores unknown keys (spread keeps the typed option bag unchanged).
    const sessionLeaseOptions = { sessionService, reaLease };
    const sessionOptions = {
        objective: objectiveText,
        budget,
        approval,
        runContext,
        budgetPool: pool,
        journal,
        journalScope: 'discussion:',
        ...sessionLeaseOptions,
        ...(rea === null ? {} : { rea })
    };
    const freshSession = () => {
        const created = new DiscussionSession({ client, options: sessionOptions });
        for (const agent of configuredAgents) created.addAgent(agent);
        return created;
    };
    /** @type {DiscussionSession} */
    let session;
    if (resumeAttempt && discussionResume === true) {
        const saved = await store.load(threadId);
        const payload = restoreCheckpoint({ saved, kind: CHECKPOINT_KIND.DISCUSSION });
        session = payload === null
            ? freshSession()
            : DiscussionSession.load({
                json: /** @type {string} */ (payload),
                options: { client, ...sessionOptions },
                agents: configuredAgents
            });
    } else {
        session = freshSession();
    }
    // G1-1: the live journal receives the saved checkpoint entries inside load,
    // then folds in the crashed incarnation's sibling. The sink is attached once.
    if (store !== null) {
        const activeJournal = session._journal ?? journal;
        if (activeJournal !== null) {
            if (resumeAttempt || retryAttempt) await restoreJournalSibling({ journal: activeJournal, store, threadId });
            attachJournalSink({ journal: activeJournal, store, threadId });
        }
    }
    const persist = discussionResume === true && store !== null
        ? checkpointQueue({ store, threadId, kind: CHECKPOINT_KIND.DISCUSSION })
        : null;
    const onAgent = () => { reportProgress(); };
    session.on(EVENTS.DISCUSSION.AGENT_START, onAgent);
    session.on(EVENTS.DISCUSSION.AGENT_FINISH, onAgent);
    session.on(EVENTS.DISCUSSION.JUDGED, onAgent);
    if (persist !== null) {
        /** @type {string|null} */
        let lastQueuedPayload = null;
        const queueSettlePersist = () => {
            try {
                const payload = session.save();
                // AGENT_FINISH/LEDGER_ENTRY/TURN_END often describe one boundary.
                if (payload === lastQueuedPayload) return;
                lastQueuedPayload = payload;
                persist(() => payload).catch(() => {});
            } catch {
                // Persistence is additive; the final save reports durability failures.
            }
        };
        for (const name of [
            EVENTS.DISCUSSION.LEDGER_ENTRY,
            EVENTS.DISCUSSION.AGENT_FINISH,
            EVENTS.DISCUSSION.AGENT_PASS,
            EVENTS.DISCUSSION.JUDGED,
            EVENTS.DISCUSSION.REPLAN,
            EVENTS.DISCUSSION.TURN_END
        ]) {
            session.on(name, queueSettlePersist);
        }
    }
    if (typeof onEvent === 'function') {
        for (const name of Object.values(EVENTS.DISCUSSION)) {
            session.on(name, (event) => onEvent(event));
        }
        session.on(EVENTS.CLIENT.WARNING, (event) => onEvent(event));
    }
    forwardEngineEvents({ engine: session, events: EVENTS.DISCUSSION, emitter: eventEmitter });
    /** @type {Record<string, unknown>|null} */
    let outcome = null;
    /** @type {unknown} */
    let failure = null;
    try {
        outcome = /** @type {Record<string, unknown>} */ (await session.conclude({
            instruction: objectiveText,
            options: { signal }
        }));
    } catch (error) {
        failure = error;
    } finally {
        if (persist !== null) {
            try {
                // Saved even when conclude throws: a failed attempt must not lose
                // the state it reached (SCH-33).
                await persist(() => session.save());
            } catch (error) {
                // W2C-1: no durable checkpoint, no completed attempt.
                if (failure === null) failure = error;
                else attachDurabilityError({ error: failure, durabilityError: error });
            }
        }
    }
    if (failure !== null) throw failure;
    const finalOutcome = /** @type {Record<string, unknown>} */ (outcome);
    const summary = capSummary({ value: finalOutcome.content });
    if (finalOutcome.accepted === true) {
        await recordAttemptOutcome({ knowledge, item, text: summary, runContext, signal, onEvent, eventEmitter });
    }
    return {
        status: finalOutcome.accepted === true ? 'completed' : 'failed',
        progress: true,
        usage: { total_tokens: session.usageTokens },
        summary
    };
}

/** @type {ReadonlySet<string>} */
const SUPPORTED_ENGINES = new Set(['agentic', 'dag', 'stateMachine', 'discussion']);

/** Every option `createEngineRunner` reads; an unknown key is refused, never dropped. */
const RUNNER_OPTIONS = Object.freeze({
    engine: true,
    client: true,
    model: true,
    store: true,
    tools: true,
    budget: true,
    approval: true,
    prompt: true,
    objective: true,
    planFor: true,
    planner: true,
    evaluator: true,
    knowledge: true,
    graphFor: true,
    agents: true,
    resume: true,
    resumePrompt: true,
    threadId: true,
    onEvent: true,
    eventEmitter: true,
    todoStore: true,
    contract: true,
    maxIterations: true,
    planEvaluator: true,
    planEvaluateEvery: true,
    sessionService: true,
    workspaceRegistry: true,
    reaTrajectoryStore: true,
    reaCompletionPolicy: true,
    teamService: true,
    discussionResume: true
});

/**
 * Build the one-attempt runner for a scheduler. Construction validates the
 * options; nothing touches a client, store, or engine until `run()`. A
 * function `threadId` must be pure and unique per item: the same id resolved
 * for a different item identifier is refused as `thread_collision`.
 *
 * A host hook gets its own bag. `tools` and `agents` get
 * `{ item, attempt, workspace, client, budgetPool, runContext }`; `planFor`,
 * `planner`, `evaluator` and `graphFor` get
 * `{ item, attempt, signal, client, budgetPool, runContext, knowledge }`, where
 * `knowledge` is the fenced block resolved once per attempt by the optional
 * `knowledge` port (a read-before-plan seam, never an instruction);
 * `prompt`, `objective` and `threadId` get `{ item, attempt }` — and `prompt`
 * also gets `continuation`, the scheduler's dispatch kind, so a retry prompt can
 * tell a continuation from a first run. `budgetPool` is
 * a frozen read-only view of the attempt ledger (caps via getters, usage as a
 * frozen copy), so hooks charge it by calling `client`, never by writing the
 * handle. The attempt's ledger exists before any hook runs, so a model call made
 * through `client` is inside the delta. `agentic` keeps its own session pool, so
 * `client` and `budgetPool` are null there. A host hook that ignores the keys
 * behaves as before. `tools`, `agents`, `planFor` and `graphFor` may return a
 * Promise and are awaited; a thenable non-Promise (a graph object with a `then`
 * transition verb) is passed through as is. A `planner`/`evaluator` hook returns
 * the object `execute()` drives: `{ replan }` (and optionally `{ plan }`) for the
 * planner, `{ evaluate }` for the evaluator. Only `dag` calls them; the other
 * engines have no plan gate to drive.
 * @param {{
 *   engine?: string,
 *   client?: unknown,
 *   model?: unknown,
 *   store?: unknown,
 *   tools?: unknown,
 *   budget?: unknown,
 *   approval?: unknown,
 *   prompt?: unknown,
 *   objective?: unknown,
 *   planFor?: unknown,
 *   planner?: unknown,
 *   evaluator?: unknown,
 *   knowledge?: unknown,
 *   graphFor?: unknown,
 *   agents?: unknown,
 *   contract?: unknown,
 *   maxIterations?: number|(() => number|null)|null,
 *   planEvaluator?: {evaluate: Function}|null,
 *   planEvaluateEvery?: number|null,
 *   resume?: boolean,
 *   resumePrompt?: string,
 *   threadId?: string|((arg0: {item: WorkItem, attempt: number|null}) => string)|null,
 *   onEvent?: ((event: unknown) => void)|null,
 *   eventEmitter?: unknown,
 *   todoStore?: Map<string|number, import('../todos/component.mjs').TodoTask>|null,
 *   sessionService?: import('../session-service.mjs').SessionService|null,
 *   workspaceRegistry?: boolean|{dir?: string, claimStore?: object}|null,
 *   reaTrajectoryStore?: import('../rea/trajectory.mjs').RunTrajectoryStore|null,
 *   reaCompletionPolicy?: 'verified_required'|'allow_unverified'|null,
 *   teamService?: RunnerTeamService|null,
 *   discussionResume?: boolean
 * }} [options] -
 * @returns {{
 *   run: (arg0: {
 *     item: WorkItem,
 *     attempt?: number|null,
 *     continuation?: boolean,
 *     workspace?: Record<string, unknown>|null,
 *     signal: AbortSignal,
 *     runContext?: RunContext|null,
 *     reportProgress?: () => void,
 *     threadId?: string|null,
 *     lastFailure?: {failureClass?: string, errorCode?: string|null, errorName?: string|null, attempt?: number, at?: number}|null
 *   }) => Promise<RunnerResult>
 * }}
 */
export function createEngineRunner(options = {}) {
    const unknown = Object.keys(options).filter((key) => !Object.hasOwn(RUNNER_OPTIONS, key));
    if (unknown.length > 0) {
        throw configurationError({ option: 'unknown_option', message: `createEngineRunner does not accept: ${unknown.join(', ')}.` });
    }
    const {
        engine,
        client = null,
        model = null,
        store = null,
        tools = [],
        budget = null,
        approval = null,
        prompt = null,
        objective = null,
        planFor = null,
        planner = null,
        evaluator = null,
        knowledge = null,
        graphFor = null,
        agents = null,
        contract = null,
        maxIterations = null,
        planEvaluator = null,
        planEvaluateEvery = null,
        resume = true,
        resumePrompt = 'Continue the task from where you left off. Do not repeat completed work.',
        threadId = null,
        onEvent = null,
        eventEmitter = null,
        todoStore = null,
        sessionService = null,
        workspaceRegistry = null,
        reaTrajectoryStore = null,
        reaCompletionPolicy = null,
        teamService = null,
        discussionResume = false
    } = options;
    if (typeof engine !== 'string' || !SUPPORTED_ENGINES.has(engine)) {
        throw configurationError({ option: 'unsupported_engine', message: `createEngineRunner: unsupported engine '${String(engine)}'.` });
    }
    if (client === null || typeof client !== 'object' || typeof (/** @type {Record<string, unknown>} */ (client)).session !== 'function') {
        throw configurationError({ option: 'missing_client', message: 'createEngineRunner: client.session(model) is required.' });
    }
    if (typeof model !== 'string' || model.length === 0) {
        throw configurationError({ option: 'missing_model', message: 'createEngineRunner: a non-empty model is required.' });
    }
    if (engine === 'agentic' && typeof prompt !== 'string' && typeof prompt !== 'function') {
        throw configurationError({ option: 'missing_prompt', message: 'createEngineRunner: agentic needs a prompt string or function.' });
    }
    if (engine === 'dag' && typeof planFor !== 'function') {
        throw configurationError({ option: 'missing_plan', message: 'createEngineRunner: dag needs planFor({ item, attempt, signal }).' });
    }
    if (planner !== null && typeof planner !== 'function') {
        throw configurationError({ option: 'invalid_planner', message: 'createEngineRunner: planner must be a function (an object-shaped planner is not supported; pass () => planner).' });
    }
    if (evaluator !== null && typeof evaluator !== 'function') {
        throw configurationError({ option: 'invalid_evaluator', message: 'createEngineRunner: evaluator must be a function (an object-shaped evaluator is not supported; pass () => evaluator).' });
    }
    if (knowledge !== null && typeof knowledge !== 'function') {
        throw configurationError({ option: 'invalid_knowledge', message: 'createEngineRunner: knowledge must be a resolver function ({item, attempt, signal, client, budgetPool, runContext}) => string|null.' });
    }
    if (engine === 'stateMachine' && typeof graphFor !== 'function') {
        throw configurationError({ option: 'missing_graph', message: 'createEngineRunner: stateMachine needs graphFor({ item, attempt }).' });
    }
    if (engine === 'discussion' && !Array.isArray(agents) && typeof agents !== 'function') {
        throw configurationError({ option: 'missing_agents', message: 'createEngineRunner: discussion needs an agents array or function.' });
    }
    if (maxIterations !== null && typeof maxIterations !== 'function' && (!Number.isInteger(maxIterations) || maxIterations < 1)) {
        throw configurationError({ option: 'maxIterations', message: 'createEngineRunner: maxIterations must be a positive integer.' });
    }
    if (planEvaluator !== null && (typeof planEvaluator !== 'object' || typeof (/** @type {{evaluate?: unknown}} */ (planEvaluator)).evaluate !== 'function')) {
        throw configurationError({ option: 'planEvaluator', message: 'createEngineRunner: planEvaluator must expose evaluate({ plan, progress, objective, context, signal }).' });
    }
    if (planEvaluateEvery !== null && (!Number.isInteger(planEvaluateEvery) || planEvaluateEvery < 1)) {
        throw configurationError({ option: 'planEvaluateEvery', message: 'createEngineRunner: planEvaluateEvery must be a positive integer.' });
    }
    if (contract !== null && (typeof contract !== 'object' || Array.isArray(contract))) {
        throw configurationError({
            option: 'contract',
            message: 'createEngineRunner: contract must be an object { criteria?, judge?, maxRetries?, review? }.'
        });
    }
    if (contract !== null && engine === 'discussion') {
        // W2C-9: only an engine that applies a completion contract may take one;
        // silently ignoring it would report a gate that never ran. A discussion
        // has its own judge and no single deliverable to gate.
        throw configurationError({
            option: 'contract',
            message: `createEngineRunner: contract is not supported by the 'discussion' engine.`
        });
    }
    if (store !== null) {
        const candidate = /** @type {Record<string, unknown>} */ (store);
        if (typeof candidate.load !== 'function' || typeof candidate.save !== 'function') {
            throw configurationError({ option: 'invalid_store', message: 'createEngineRunner: store needs load(threadId) and save({ threadId, data }).' });
        }
    }
    if (reaTrajectoryStore !== null) {
        const candidate = /** @type {unknown} */ (reaTrajectoryStore);
        const shape = candidate !== null && typeof candidate === 'object'
            ? /** @type {Record<string, unknown>} */ (candidate)
            : null;
        if (shape === null
            || typeof shape.load !== 'function'
            || typeof shape.append !== 'function'
            || typeof shape.save !== 'function'
            || typeof shape.clear !== 'function') {
            throw configurationError({
                option: 'reaTrajectoryStore',
                message: 'createEngineRunner: reaTrajectoryStore must be null or an object exposing load, append, save and clear.'
            });
        }
    }
    if (reaCompletionPolicy !== null && reaCompletionPolicy !== 'verified_required' && reaCompletionPolicy !== 'allow_unverified') {
        throw configurationError({
            option: 'reaCompletionPolicy',
            message: "createEngineRunner: reaCompletionPolicy must be null, 'verified_required', or 'allow_unverified'."
        });
    }
    if (teamService !== null) {
        const candidate = /** @type {unknown} */ (teamService);
        const shape = candidate !== null && typeof candidate === 'object'
            ? /** @type {Record<string, unknown>} */ (candidate)
            : null;
        if (shape === null
            || typeof shape.resolveOwner !== 'function'
            || typeof shape.recordReport !== 'function'
            || typeof shape.recordUsage !== 'function') {
            throw configurationError({
                option: 'teamService',
                message: 'createEngineRunner: teamService must be null or an object exposing resolveOwner, recordReport and recordUsage.'
            });
        }
    }
    const discussionResumeRaw = /** @type {unknown} */ (discussionResume);
    if (typeof discussionResumeRaw !== 'boolean') {
        throw configurationError({
            option: 'discussionResume',
            message: 'createEngineRunner: discussionResume must be a boolean.'
        });
    }
    if (todoStore !== null) {
        const candidate = /** @type {{has?: unknown, set?: unknown}} */ (todoStore);
        if (typeof candidate.has !== 'function' || typeof candidate.set !== 'function') {
            throw configurationError({ option: 'invalid_todo_store', message: 'createEngineRunner: todoStore needs has(id) and set(id, task) (a Map).' });
        }
        if (engine !== 'dag') {
            // Only the DAG mirrors its steps; accepting it elsewhere would claim
            // a todo projection that never happens.
            throw configurationError({ option: 'todo_store', message: `createEngineRunner: todoStore is only supported by the dag engine, not '${engine}'.` });
        }
    }
    if (discussionResume === true && engine !== 'discussion') {
        throw configurationError({
            option: 'discussionResume_engine',
            message: `createEngineRunner: discussionResume is only supported by the 'discussion' engine, not '${String(engine)}'.`
        });
    }
    if (discussionResume === true && (store === null || resume !== true)) {
        throw configurationError({
            option: 'discussion_resume_unavailable',
            message: 'createEngineRunner: discussionResume requires a store and resume: true.'
        });
    }
    if (engine === 'discussion' && resume && store !== null && discussionResume !== true) {
        throw configurationError({ option: 'discussion_no_resume', message: 'createEngineRunner: discussion has no checkpoint and cannot resume.' });
    }
    if (threadId !== null && typeof threadId !== 'string' && typeof threadId !== 'function') {
        throw configurationError({ option: 'invalid_thread_id', message: 'createEngineRunner: threadId must be a string or ({ item, attempt }) => string.' });
    }
    if (typeof threadId === 'string' && threadId.trim() === '') {
        throw configurationError({ option: 'invalid_thread_id', message: 'createEngineRunner: threadId must be non-empty.' });
    }
    if (sessionService !== null) {
        const candidate = /** @type {unknown} */ (sessionService);
        const shape = candidate !== null && typeof candidate === 'object'
            ? /** @type {Record<string, unknown>} */ (candidate)
            : null;
        const hasLookup = shape !== null && (typeof shape.get === 'function' || typeof shape.resolveId === 'function');
        if (shape === null
            || typeof shape.ensureSession !== 'function'
            || typeof shape.acquireLease !== 'function'
            || typeof shape.releaseLease !== 'function'
            || typeof shape.verifyLease !== 'function'
            || typeof shape.update !== 'function'
            || !hasLookup) {
            throw configurationError({
                option: 'sessionService',
                message: 'createEngineRunner: sessionService must expose ensureSession, acquireLease, releaseLease, verifyLease, update and get/resolveId.'
            });
        }
    }
    if (workspaceRegistry !== null && typeof workspaceRegistry !== 'boolean') {
        // Same opt-in shape the facade accepts: the scheduler owns actual
        // WorkspaceRegistry binding; the runner only validates and carries it.
        const shape = isPlainObject(workspaceRegistry) ? /** @type {Record<string, unknown>} */ (workspaceRegistry) : null;
        const validShape = shape !== null
            && Object.keys(shape).every((key) => key === 'dir' || key === 'claimStore')
            && (shape.dir === undefined || (typeof shape.dir === 'string' && shape.dir.trim() !== ''))
            && (shape.claimStore === undefined
                || (typeof shape.claimStore === 'object' && shape.claimStore !== null && !Array.isArray(shape.claimStore)));
        if (!validShape) {
            throw configurationError({
                option: 'workspaceRegistry',
                message: 'createEngineRunner: workspaceRegistry must be true, false, null, or { dir?, claimStore? }.'
            });
        }
    }
    const approvalPolicy = normalizeApproval({ value: approval });
    const runnerClient = /** @type {RunnerClient} */ (client);
    const runnerModel = /** @type {string} */ (model);
    const runnerStore = /** @type {RunnerStore|null} */ (store);
    const runnerBudget = engineBudget({ budget });
    const runnerSessionService = /** @type {import('../session-service.mjs').SessionService|null} */ (sessionService);
    const runnerTeamService = /** @type {RunnerTeamService|null} */ (teamService);
    /** @type {Record<string, unknown>} */
    const runnerRea = {};
    if (reaTrajectoryStore !== null) runnerRea.trajectoryStore = reaTrajectoryStore;
    if (reaCompletionPolicy !== null) runnerRea.completionPolicy = reaCompletionPolicy;
    /** @type {Record<string, unknown>|null} */
    const runnerReaOption = Object.keys(runnerRea).length > 0 ? runnerRea : null;

    /** @type {Map<string, string>} */
    const threadOwners = new Map();
    /**
     * The previous attempt's progress shape per thread. A continuation that
     * repeats the previous result reports `progress: false`, so the scheduler
     * parks it as `no_progress` instead of spending the rest of its
     * continuation budget on the same answer.
     * @type {Map<string, {completedSteps: number, failureFingerprint: string, diff: string}>}
     */
    const lastProgress = new Map();
    /**
     * @returns {number|null}
     */
    function resolveMaxIterations() {
        const value = typeof maxIterations === 'function' ? maxIterations() : maxIterations;
        return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : null;
    }
    /**
     * @param {{result: RunnerResult, threadId: string, continuation?: boolean, attempt?: number|null}} arg0 -
     * @returns {RunnerResult}
     */
    function withProgress({ result, threadId: progressThreadId, continuation = false, attempt = null }) {
        // An operator/shutdown cancel is not an attempt outcome and must not
        // wipe the prior completed fingerprint.
        if (result.status === 'canceled') return result;
        const error = result.error;
        const failed = result.status !== 'completed';
        const record = failed && error !== null && typeof error === 'object'
            ? /** @type {Record<string, unknown>} */ (error)
            : null;
        const completedSteps = Number.isInteger(result.completedSteps)
            ? /** @type {number} */ (result.completedSteps)
            : (failed ? 0 : 1);
        // Taxonomy and a fingerprint only: no raw provider or tool text is retained.
        const failureFingerprint = failed ? `${String(record?.code ?? '')}|${String(record?.name ?? '')}` : '';
        const current = {
            completedSteps,
            failureFingerprint,
            diff: typeof result.summary === 'string' && result.summary !== ''
                ? stateFingerprint({ snapshot: { diff: result.summary } })
                : ''
        };
        const previous = lastProgress.get(progressThreadId);
        lastProgress.set(progressThreadId, current);
        // Evict the oldest identifier like the completed-set does: an evicted
        // snapshot only means the next attempt reads as progress (the safe way).
        if (lastProgress.size > LIMITS.scheduler_completed_history_limit) {
            const oldest = lastProgress.keys().next().value;
            if (oldest !== undefined) lastProgress.delete(oldest);
        }
        // Only a retry or continuation is compared with the prior attempt: a
        // fresh dispatch that happens to repeat an old answer made progress.
        const repeatsPrevious = continuation === true || (typeof attempt === 'number' && attempt > 1);
        const answerChanged = !failed && current.diff !== '' && previous !== undefined && previous.diff !== '' && current.diff !== previous.diff;
        if (repeatsPrevious && previous !== undefined && !answerChanged && compareProgress({ previous, current }) <= 0) {
            result.progress = false;
        }
        return result;
    }
    /**
     * The run's thread id: the scheduler's attempt identity wins, then the
     * caller's configured string or resolver, then the scheduler's own rule.
     * @param {{item: WorkItem, attempt: number|null, runThreadId: unknown}} arg0 -
     * @returns {string}
     */
    const resolveThreadId = ({ item, attempt, runThreadId }) => {
        /** @type {unknown} */
        let resolved;
        if (runThreadId !== undefined && runThreadId !== null) resolved = runThreadId;
        else if (typeof threadId === 'function') resolved = threadId({ item, attempt });
        else if (typeof threadId === 'string') resolved = threadId;
        else resolved = workThreadId({ identifier: item.identifier });
        if (typeof resolved !== 'string' || resolved.trim() === '') {
            throw configurationError({ option: 'invalid_thread_id', message: 'createEngineRunner: the resolved threadId must be a non-empty string.' });
        }
        const owner = threadOwners.get(resolved);
        if (owner !== undefined && owner !== item.identifier) {
            throw configurationError({
                option: 'thread_collision',
                message: `createEngineRunner: thread '${resolved}' already belongs to '${owner}', not '${item.identifier}'.`
            });
        }
        threadOwners.set(resolved, item.identifier);
        return resolved;
    };

    /**
     * @param {{
     *   item: WorkItem,
     *   attempt?: number|null,
     *   continuation?: boolean,
     *   workspace?: Record<string, unknown>|null,
     *   signal: AbortSignal,
     *   runContext?: RunContext|null,
     *   reportProgress?: () => void,
     *   threadId?: string|null,
     *   lastFailure?: {failureClass?: string, errorCode?: string|null, errorName?: string|null, attempt?: number, at?: number}|null
     * }} arg0 -
     * @returns {Promise<RunnerResult>}
     */
    async function run({
        item,
        attempt = null,
        continuation = false,
        workspace = null,
        signal,
        runContext = null,
        reportProgress = () => {},
        threadId: runThreadId = null,
        lastFailure = null
    }) {
        /** @type {{usage: Record<string, number|null>|null}} */
        const measured = { usage: null };
        const resolvedThreadId = resolveThreadId({ item, attempt, runThreadId });
        /** @type {PreparedAttemptSession|null} */
        let prepared = null;
        if (runnerSessionService !== null) {
            try {
                const record = await runnerSessionService.ensureSession({
                    threadId: resolvedThreadId,
                    aliases: [`work:${item.identifier}`],
                    metadata: { engine, workItemId: item.id, identifier: item.identifier }
                });
                const lease = await runnerSessionService.acquireLease({
                    sessionId: record.id,
                    rootRunId: runContext?.runId ?? null
                });
                if (!lease.acquired) {
                    const error = new MerciError({
                        message: `Session '${record.id}' is already running under another lease.`,
                        options: { code: ERROR_CODES.CONCURRENT_RUN }
                    });
                    return withProgress({
                        threadId: resolvedThreadId,
                        continuation,
                        attempt,
                        result: { status: 'failed', progress: true, usage: measured.usage, error }
                    });
                }
                prepared = {
                    record,
                    lease,
                    borrowedLease: {
                        sessionId: record.id,
                        threadId: typeof record.threadId === 'string' && record.threadId !== '' ? record.threadId : resolvedThreadId,
                        leaseId: lease.leaseId,
                        rootRunId: lease.rootRunId,
                        owner: lease.owner,
                        ownerRunId: lease.rootRunId,
                        borrowed: true
                    }
                };
            } catch (error) {
                if (isAbortError({ err: error, signal })) {
                    return withProgress({ threadId: resolvedThreadId, continuation, attempt, result: { status: 'canceled', progress: true, usage: measured.usage } });
                }
                return withProgress({ threadId: resolvedThreadId, continuation, attempt, result: { status: 'failed', progress: true, usage: measured.usage, error } });
            }
        }
        /** @type {RunnerResult|null} */
        let result = null;
        try {
            if (engine === 'agentic') {
                try {
                    // The agentic engine owns its session pool, so it gets the raw client
                    // and no attempt ledger.
                    result = await runAgentic({
                        contract: /** @type {object|null} */ (contract),
                        client: runnerClient,
                        model: runnerModel,
                        store: runnerStore,
                        tools: await resolveTools({ value: tools, item, attempt, workspace }),
                        budget: runnerBudget,
                        approval: approvalPolicy,
                        prompt,
                        knowledge: /** @type {RunnerKnowledgePort|null} */ (knowledge),
                        eventEmitter,
                        resume,
                        resumePrompt,
                        onEvent,
                        item,
                        attempt,
                        continuation,
                        signal,
                        runContext,
                        reportProgress,
                        measured,
                        threadId: resolvedThreadId,
                        maxIterations: resolveMaxIterations(),
                        lastFailure,
                        sessionService: runnerSessionService,
                        reaLease: prepared?.borrowedLease ?? null,
                        rea: runnerReaOption
                    });
                } catch (error) {
                    if (isAbortError({ err: error, signal })) {
                        result = { status: 'canceled', progress: true, usage: measured.usage };
                    } else {
                        result = { status: 'failed', progress: true, usage: measured.usage, error };
                    }
                }
            } else {
                // One cap-less ledger per run(): every session the engine creates reports to
                // it, including the ones a host hook makes before planFor/graphFor returns.
                const pool = hasPositiveCap({ budget: runnerBudget }) ? createBudgetPool() : null;
                const engineClient = pool === null ? runnerClient : /** @type {RunnerClient} */ (pooledClient({ client: runnerClient, pool }));
                const poolBefore = pool === null ? null : poolSnapshot({ pool });
                /** @type {{error: unknown}|null} */
                let thrown = null;
                try {
                    const bag = { item, attempt, workspace, client: engineClient, budgetPool: attemptPoolView({ pool }), runContext };
                    const resolvedTools = await resolveTools({ value: tools, ...bag });
                    if (engine === 'dag') {
                        result = await runDag({
                            client: engineClient,
                            model: runnerModel,
                            store: runnerStore,
                            tools: resolvedTools,
                            budget: runnerBudget,
                            approval: approvalPolicy,
                            objective,
                            planFor: /** @type {Function} */ (planFor),
                            planner: /** @type {Function|null} */ (planner),
                            evaluator: /** @type {Function|null} */ (evaluator),
                            knowledge: /** @type {RunnerKnowledgePort|null} */ (knowledge),
                            pool,
                            todoStore,
                            eventEmitter,
                            resume,
                            item,
                            attempt,
                            signal,
                            runContext,
                            onEvent,
                            reportProgress,
                            threadId: resolvedThreadId,
                            maxIterations: resolveMaxIterations(),
                            contract: /** @type {object|null} */ (contract),
                            lastFailure,
                            planEvaluator: /** @type {{evaluate: Function}|null} */ (planEvaluator),
                            planEvaluateEvery: /** @type {number|null} */ (planEvaluateEvery),
                            sessionService: runnerSessionService,
                            reaLease: prepared?.borrowedLease ?? null,
                            rea: runnerReaOption
                        });
                    } else if (engine === 'stateMachine') {
                        result = await runStateMachine({
                            client: engineClient,
                            model: runnerModel,
                            store: runnerStore,
                            tools: resolvedTools,
                            budget: runnerBudget,
                            approval: approvalPolicy,
                            graphFor: /** @type {Function} */ (graphFor),
                            contract: /** @type {object|null} */ (contract),
                            knowledge: /** @type {RunnerKnowledgePort|null} */ (knowledge),
                            pool,
                            eventEmitter,
                            resume,
                            item,
                            attempt,
                            signal,
                            runContext,
                            onEvent,
                            reportProgress,
                            threadId: resolvedThreadId,
                            sessionService: runnerSessionService,
                            reaLease: prepared?.borrowedLease ?? null,
                            rea: runnerReaOption
                        });
                    } else {
                        result = await runDiscussion({
                            client: engineClient,
                            store: runnerStore,
                            tools: resolvedTools,
                            budget: runnerBudget,
                            approval: approvalPolicy,
                            objective,
                            knowledge: /** @type {RunnerKnowledgePort|null} */ (knowledge),
                            agents,
                            pool,
                            eventEmitter,
                            resume,
                            discussionResume,
                            rea: runnerReaOption,
                            item,
                            attempt,
                            workspace,
                            signal,
                            runContext,
                            onEvent,
                            reportProgress,
                            threadId: resolvedThreadId,
                            maxIterations: resolveMaxIterations(),
                            lastFailure,
                            sessionService: runnerSessionService,
                            reaLease: prepared?.borrowedLease ?? null
                        });
                    }
                } catch (error) {
                    thrown = { error };
                } finally {
                    if (pool !== null) {
                        // A failed or canceled attempt still spent tree tokens; the delta is
                        // the only honest report for it. The release runs after the delta.
                        measured.usage = attemptUsage({ before: poolBefore, after: poolSnapshot({ pool }) });
                        releaseAttemptLedger({ pool });
                    }
                }
                if (thrown === null && result !== null) {
                    if (pool !== null) result.usage = measured.usage;
                } else if (isAbortError({ err: thrown?.error, signal })) {
                    result = { status: 'canceled', progress: true, usage: measured.usage };
                } else {
                    result = { status: 'failed', progress: true, usage: measured.usage, error: thrown?.error };
                }
            }
        } finally {
            const settledResult = result ?? { status: 'failed', progress: true, usage: measured.usage };
            if (runnerSessionService !== null && prepared !== null) {
                await settleAttemptSession({
                    sessionService: runnerSessionService,
                    prepared,
                    result: settledResult,
                    runContext,
                    eventEmitter,
                    onEvent
                });
            }
            if (runnerTeamService !== null && prepared !== null) {
                await settleAttemptTeam({
                    teamService: runnerTeamService,
                    prepared,
                    item,
                    result: settledResult,
                    runContext,
                    eventEmitter,
                    onEvent
                });
            }
        }
        return withProgress({
            threadId: resolvedThreadId,
            continuation,
            attempt,
            result: result ?? { status: 'failed', progress: true, usage: measured.usage }
        });
    }

    return { run };
}
