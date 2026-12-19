// @ts-check

/**
 * @file Shared agentic loop for all Merci SDK backends.
 * @version 0.12.0
 *
 * @description
 * Single source of truth for the "tool-use then synthesize" iteration policy.
 * Owns the iteration limit, the forceTextResponse on the last turn, the
 * consecutive-empty-response guard, and the FALLBACK_MESSAGE selection.
 *
 * Backends expose a single contract: step(messages, options) yields unified
 * events (text, quota, tool_request) and returns a final state with
 * { done, content, messages, thoughtSignature, ...backendExtras }.
 */
import { LIMITS } from '../core/limit-config.mjs';
import { dedupeMessages } from '../messaging/messages.mjs';
import { noulQuestion } from '../messaging/decision.mjs';
import {
    FALLBACK_MESSAGE,
    PENULTIMATE_ITERATION_REMINDER,
    ProviderType
} from '../core/constants/index.mjs';
import { BudgetExceededError, MaxTurnsExceededError, ConfigurationError, GuardrailViolationError, OrchestrationExhaustedError, isAbortError } from '../core/errors.mjs';
import { NoRetryPolicy, runWithRetry, sleepAbortable } from '../support/retry-policy.mjs';
import { extractUserText, withToolGuardrails } from './guardrails.mjs';
import { EVENTS, RunContext, currentRunContext, stampStreamEvent, runWithRunContext } from '../core/events.mjs';
import { enterPhase, PHASES } from '../core/lifecycle.mjs';
import { interleavePendingRows, claimSteerRows, claimInboxTurn, restoreInboxRows } from './pending-inbox.mjs';
import { runCriteriaChecks } from './agentic-step-utils.mjs';
import { FailureClass, classifyFailure, failureEvidence } from './loops/policy.mjs';
import { ExecutionJournal } from './journal.mjs';
import { assertNotInFlight, fallbackKind, streamErrorToRetryError } from './outcomes.mjs';
import { compactHistory, createSyntheticUserMessage } from './agentic-compaction.mjs';
import { decisionTokensFromEvent, mergeRunUsage } from './decision-usage.mjs';
import {
    chatIntentFromMessages,
    createChatReaRun,
    finishChatRun,
    throwForReaStop
} from './rea/chat-adapter.mjs';
import {
    addProvenance,
    budgetUsage,
    createLoopBudgetController,
    dropBlockedOutput,
    usageSnapshot
} from './agentic-budget.mjs';
import { createLoopBudgetHandle } from './rea/budget.mjs';
import {
    applyGuardrail,
    assistantText,
    drainStepWithHooks,
    finishExhausted,
    getBackendTools,
    isToolCallMessage,
    maybeDistill,
    runDueSteps,
    sessionEmitter,
    streamedCharsOf,
    throwIfAborted,
    toolCallFingerprints,
    validateDeliverable
} from './agentic-step-utils.mjs';

export {
    EMPTY_FALLBACK_CAUSE,
    SCHEMA_FALLBACK_CAUSE,
    assertNotInFlight,
    assertUsableOutput,
    assertVerifyVerdict,
    fallbackKind,
    isSdkFallbackOutput,
    isTransientFallbackKind,
    normalizeAgentOutput,
    resolveExhaustionOpts,
    schemaCorrection,
    streamErrorToRetryError
} from './outcomes.mjs';

export {
    adjustCutForToolPairs,
    compactHistory
} from './agentic-compaction.mjs';

export {
    applyApprovalPolicy,
    defaultDisplay,
    drainStepWithHooks,
    forwardStreamEvents,
    forwardToolEvents,
    runCriteriaChecks,
    runDueSteps,
    stepAgentic,
    throwIfAborted
} from './agentic-step-utils.mjs';

/**
 * One unit of engine work: `{ key, run }` where `run` is a zero-arg async
 * function (the engine closes over its signal, session, and gate config)
 * resolving to the step result.
 * @typedef {Object} DueStep
 * @property {string} [key]
 * @property {() => Promise<unknown>} run
 */

/**
 * The DueStep plus its `Promise.allSettled` entry, in input order.
 * @typedef {Object} StepOutcome
 * @property {DueStep} step
 * @property {'fulfilled'|'rejected'} status
 * @property {unknown} [value]
 * @property {unknown} [reason]
 */

/**
 * One unified step event as the session's `step()` yields it.
 * @typedef {Object} StepStreamEvent
 * @property {string} [type]
 * @property {string} [content]
 * @property {string} [signature]
 * @property {string} [name]
 * @property {Object|null} [args]
 * @property {Object|null} [result]
 * @property {string} [error_type]
 * @property {string} [error_message]
 * @property {string} [error]
 * @property {number} [dropped]
 * @property {number} [summarized]
 * @property {Array<{id?: string, name?: string, function?: {name?: string}, args?: unknown, arguments?: unknown, input?: unknown}>} [calls]
 * @property {{prompt_tokens?: number, completion_tokens?: number, cache_creation_input_tokens?: number, cache_read_input_tokens?: number, reasoning_tokens?: number, cost_usd?: number, updated?: Object, spent?: Object}} [data]
 */

/**
 * One acceptance/verification criterion.
 * @typedef {Object} Criterion
 * @property {string} name
 * @property {Function} check
 */

/**
 * A single conversation row. Arbitrary across backends — only the fields this
 * file reads are meaningful here, and the rest rides along untouched.
 * @typedef {Object} MessageRow
 * @property {string} [role]
 * @property {string} [type]
 * @property {string|Array<{type?: string, text?: string}>|null} [content]
 * @property {Array<Object>} [tool_calls]
 * @property {string} [tool_call_id]
 * @property {Array<{type?: string, text?: string, functionCall?: Object, functionResponse?: Object, toolResult?: Object}>} [parts]
 * @property {string} [name]
 * @property {string} [id]
 * @property {string} [text]
 * @property {string} [toolName]
 * @property {Object} [arguments]
 * @property {string|Object|null} [result]
 * @property {Object} [functionResponse]
 * @property {string} [merciInjection]
 */

/**
 * The backend ChatSession — duck-typed. Only the fields this file reads.
 * @typedef {Object} Session
 * @property {{emit: Function}|null} [eventEmitter]
 * @property {string} [provider]
 * @property {string} [model]
 * @property {string|null} [sessionId] - Stable conversation id (stamped on run events).
 * @property {Object|null|undefined} [client]
 * @property {{embed?: Function, provider?: string}|null} [_memoryClient]
 * @property {{ shouldSync: Function, distill: Function }|null} [_memoryManager]
 * @property {Object|null} [_outputSchema]
 * @property {Object|null} [_guardrails]
 * @property {Array<Object>} [_tools]
 * @property {Array<MessageRow>} [_lastStepMessages]
 * @property {string} [_lastRunText] - The last completed run's deliverable.
 * @property {string|null} [_lastRunFinishReason] - The last run's finish reason.
 * @property {Object|null} [_retryPolicy]
 * @property {{ maxTotalTokens?: number, maxBudgetUsd?: number }|null} [_budget]
 * @property {{callback: Function, timeoutMs?: number}|null} [_approvalPolicy]
 * @property {boolean} [_runInFlight] - Reentrancy guard for runAgenticLoop.
 * @property {symbol|null} [_runToken] - Reentrancy ownership token for runAgenticLoop.
 * @property {import('./journal.mjs').ExecutionJournal|null} [_journal] - Session-level execution journal fallback.
 * @property {(options?: Record<string, unknown>) => Promise<unknown>} [_maybeObjectivePass]
 * @property {number|null} [_maxElapsedMs]
 * @property {import('./rea/trajectory.mjs').RunTrajectoryStore|null} [_reaTrajectoryStore]
 * @property {'verified_required'|'allow_unverified'|null} [_reaCompletionPolicy]
 * @property {Array<import('./rea/verification.mjs').Verifier>|null} [_reaVerifiers]
 * @property {{state: Object, records: Array<Object>, pendingApprovals: Array<Object>}|null} [_lastReaRun]
 * @property {Function} [step]
 */

/**
 * Usage accumulator (per-step, per-attempt and run-level all share this shape).
 * @typedef {Object} UsageState
 * @property {number} promptTokens
 * @property {number} completionTokens
 * @property {number} cacheCreationTokens
 * @property {number} cacheReadTokens
 * @property {number} reasoningTokens
 * @property {Record<string, unknown>|null} credits
 * @property {number} [estTokens] - Tokens estimated for steps that reported none.
 * @property {number|null} costUsd - The cost **the backend reported** (USD); `null` when it reported none.
 * @property {number} [costUnreportedCalls] - Calls that reported tokens but no cost (B-9): the USD sum is a lower bound while this is > 0.
 * @property {boolean} [budgetNoticeEmitted] - Whether the "no cost reported" notice already fired in this run.
 */

/**
 * Loop option bag for runAgenticLoop / runAgenticLoopInner.
 * @typedef {Object} LoopOptions
 * @property {import('../support/retry-policy.mjs').RetryPolicy} [retryPolicy]
 * @property {AbortSignal} [signal]
 * @property {{maxTotalTokens?: number, maxBudgetUsd?: number}} [budget] - A cap for
 * THIS run and this session only. It does not create or move the tree's pool (D12):
 * use `withBudget` for a cap that bounds children.
 * @property {Function} [followUp]
 * @property {number} [maxFollowUps]
 * @property {boolean|{maxExtensions?: number, minNovelToolCalls?: number, isProgressing?: Function}} [autoExtend]
 * @property {import('./decision-gate.mjs').DecisionGate|null} [decisionGate] - Opt-in: one bounded extension when the gate is certain one more round finishes.
 * @property {{max_turns?: Function}} [errorHandlers]
 * @property {Function|null} [onEvent]
 * @property {Function} [onIterationStart]
 * @property {Function} [onLimitReached]
 * @property {string} [thoughtSignature]
 * @property {{callback: Function, timeoutMs?: number}|null} [approval]
 * @property {{thresholdTokens?: number, keepRecent?: number, summarize?: Function}|null} [compaction]
 * @property {number} [maxIterations]
 * @property {number|null} [maxElapsedMs]
 * @property {{criteria?: Array<{name: string, check: Function}>, judge?: Function|null, maxRetries?: number}} [contract] - Opt-in completion gate on the final answer.
 * @property {number} [maxConsecutiveEmpty]
 * @property {number} [maxInboxTurns] - Cap on inbox-driven continuation turns in THIS run (default MERCI_LIMIT_MAX_INBOX_TURNS): how many times a `steer`/`queue` message may add a turn before it waits for the next run.
 * @property {boolean} [waitForBackground] - `drainInbox()` only: wait for live background subagents before taking a turn (default true).
 * @property {number} [backgroundTimeoutMs] - `drainInbox()` only: how long that wait may last before the queue is left for the next call (default MERCI_LIMIT_INBOX_BACKGROUND_WAIT_MS).
 * @property {{left: number, exhausted?: boolean}} [__inboxBudget] - Internal: the run's shared inbox-turn budget, so the outer run and the turns inside it spend one cap instead of one cap each.
 * @property {'run'|'caller'} [__inboxTurns] - Internal: who drives the next inbox turn. `drainInbox()` sets `caller`, so one call answers exactly one queued message.
 * @property {number} [maxSchemaRetries] - Bounded corrective retries for a schema-invalid structured deliverable (default MERCI_LIMIT_MAX_SCHEMA_RETRIES; 0 disables).
 * @property {RunContext} [runContext] - The caller's context. A nested loop started from a tool must pass it: budget admission uses the run-id ancestry to tell an ancestor's in-flight reservation (which it must never wait on) from a concurrent sibling's.
 * @property {import('./journal.mjs').ExecutionJournal} [journal] - Orchestrator-shared execution journal (overrides the session's).
 * @property {boolean} [resume] - Restore the durable journal sibling for this thread before the run (default true; pass false to start fresh).
 * @property {string} [boundaryPrefix] - Scope prefix for this run's journal tool keys (DAG step / SM node), so sibling steps cannot replay each other.
 * @property {Record<string, unknown>} [rea] - REA kernel options (trajectoryStore, trajectoryDir, completionPolicy, verifiers, intent, objective).
 * @property {import('./rea/controller.mjs').ReaRun} [__reaRun] - Internal: REA controller for this run.
 * @property {{passed?: boolean, results?: Array<{name?: string, passed?: boolean, failed?: string[], evidence?: unknown, tokens?: number}>}|null} [__reaVerification] - Internal: shared contract verification slot.
 * @property {import('./journal.mjs').ExecutionJournal} [__journal] - Internal: resolved journal passed to the inner loop.
 * @property {{lastCommitted: Array<MessageRow>|null}} [__boundary] - Internal: run-scoped retry boundary holder.
 * @property {{committed: boolean}} [__openingCommitted] - Internal: flipped to true once a step commits.
 * @property {symbol} [__runToken] - Internal: token proving caller already holds _runInFlight.
 */

/**
 * Internal extended view of `Session` covering optional private runtime fields
 * read or written inside the agentic loop.
 * @typedef {Session & {
 *   _jaiSpec?: unknown,
 *   _parameters?: unknown,
 *   _lastRunUsage?: import('./agentic-budget.mjs').UsageSnapshotRecord,
 *   _lastRunCitations?: Array<import('./agentic-budget.mjs').ProvenanceItem>,
 *   _lastRunSources?: Array<import('./agentic-budget.mjs').ProvenanceItem>,
 *   _lastRunTruncated?: boolean,
 *   _lastRunTruncatedBy?: string|null,
 *   _lastRunContentFiltered?: boolean,
 *   _lastRunFallbackKind?: string|null,
 *   withParameters?: (arg0: {params: (b: {reasoningEffort: (arg0: {v: string}) => unknown}) => unknown}) => unknown,
 *   getSystemMessage?: () => string,
 *   _requestTools?: () => unknown,
 *   _hooks?: import('../core/hooks.mjs').HookRegistry|null,
 *   _apiObserver?: import('../support/api-observer.mjs').ApiObserver|null,
 *   _toolTimeoutMs?: number|null,
 *   _maxParallelTools?: number|null,
 *   _permissionRules?: {mode?: 'default'|'acceptEdits'|'bypassPermissions'}|null,
 *   _toolSpill?: ((arg0: {name: string, content: string}) => Promise<string>)|null,
 *   _reaTrajectoryStore?: import('./rea/trajectory.mjs').RunTrajectoryStore|null,
 *   _reaCompletionPolicy?: 'verified_required'|'allow_unverified'|null,
 *   _reaVerifiers?: Array<import('./rea/verification.mjs').Verifier>|null,
 *   _lastReaRun?: {state: Object, records: Array<Object>, pendingApprovals: Array<Object>}|null,
 * }} LoopSession
 */

/**
 * Per-attempt mutable telemetry and provenance state.
 * @typedef {UsageState & {
 *   steps: number,
 *   truncated: boolean,
 *   truncatedBy: 'length'|'premature_end'|null,
 *   contentFiltered: boolean,
 *   hadStreamError: boolean,
 *   exhausted: string|null,
 *   citations: Array<import('./agentic-budget.mjs').ProvenanceItem>,
 *   sources: Array<import('./agentic-budget.mjs').ProvenanceItem>,
 *   _provenanceKeys: Set<string>,
 *   judgedOutputRows: Set<MessageRow>,
 * }} RunState
 */

/**
 * Run-level cumulative usage state spanning retry attempts.
 * @typedef {UsageState & {
 *   estTokens: number,
 *   budgetNoticeEmitted: boolean,
 *   reasoningLowered: boolean,
 * }} RunUsage
 */

/**
 * Final state returned by a drained backend step generator.
 * @typedef {Object} StepFinalState
 * @property {Array<MessageRow>} [messages]
 * @property {import('./agentic-budget.mjs').UsageFrame} [usage]
 * @property {{error_message?: string, error_type?: string}|null} [streamError]
 * @property {string|null} [thoughtSignature]
 * @property {boolean} [truncated]
 * @property {'length'|'premature_end'} [truncatedBy]
 * @property {boolean} [contentFiltered]
 * @property {string} [content]
 * @property {Array<import('./agentic-budget.mjs').ProvenanceItem>} [citations]
 * @property {Array<import('./agentic-budget.mjs').ProvenanceItem>} [sources]
 */

const SYNTHESIS_NUDGE = 'The tool results are in. Provide your final answer now, synthesizing what you learned.';

/**
 * Validates a completion contract. Fail closed: a malformed criterion is a
 * configuration error, not a silently skipped gate.
 * @param {{value: unknown}} arg0 -
 * @returns {{criteria: Array<{name: string, check: Function}>, judge: Function|null, maxRetries: number}|null}
 */
function normalizeRunContract({ value }) {
    if (value === null || value === undefined) return null;
    if (typeof value !== 'object' || Array.isArray(value)) {
        throw new ConfigurationError({ message: 'contract must be an object ({ criteria, judge, maxRetries }).', options: { option: 'contract' } });
    }
    const record = /** @type {{criteria?: unknown, judge?: unknown, maxRetries?: unknown}} */ (value);
    const criteria = record.criteria ?? [];
    if (!Array.isArray(criteria)) {
        throw new ConfigurationError({ message: 'contract.criteria must be an array of { name, check }.', options: { option: 'contract' } });
    }
    for (const criterion of criteria) {
        const entry = /** @type {{name?: unknown, check?: unknown}|null} */ (criterion);
        if (!entry || typeof entry.name !== 'string' || entry.name.trim() === '' || typeof entry.check !== 'function') {
            throw new ConfigurationError({ message: 'contract.criteria entries need a non-empty name and a check(ctx) function.', options: { option: 'contract' } });
        }
    }
    const judge = record.judge ?? null;
    if (judge !== null && typeof judge !== 'function') {
        throw new ConfigurationError({ message: 'contract.judge must be a function ({ ctx, signal }) or null.', options: { option: 'contract' } });
    }
    // The contract's retry budget is the SDK's default retry count, not a new knob.
    const maxRetries = Number(record.maxRetries ?? LIMITS.default_retry_limit);
    if (!Number.isInteger(maxRetries) || maxRetries < 0) {
        throw new ConfigurationError({ message: 'contract.maxRetries must be a non-negative integer.', options: { option: 'contract' } });
    }
    if (criteria.length === 0 && judge === null) return null;
    return { criteria: /** @type {Array<{name: string, check: Function}>} */ (criteria), judge, maxRetries };
}

const CONTRACT_FEEDBACK_PREFIX = 'Your previous answer did not satisfy the completion contract. Rework it so every failed check passes, and state the evidence:';

/**
 * The retry turn after a failed contract check: the failed names and their
 * evidence, bounded so a chatty criterion cannot grow the prompt without end.
 * @param {{failed: Array<{name: string, evidence: string}>}} arg0 -
 * @returns {string}
 */
function contractFeedback({ failed }) {
    const lines = failed.map((check) => `- ${check.name}: ${check.evidence || 'no evidence'}`);
    const body = `${CONTRACT_FEEDBACK_PREFIX}\n${lines.join('\n')}`;
    return body.length > LIMITS.runner_summary_chars ? `${body.slice(0, LIMITS.runner_summary_chars)}…` : body;
}

const SCHEMA_CORRECTION_PREFIX = 'Your previous response did not contain valid JSON for the requested schema';

/**
 * Tool rounds run until the model answers with text. `opts.followUp` then turns that
 * single answer into a staged loop: it is called with the answer, and any string it
 * returns is appended as the NEXT USER TURN, giving the model a fresh iteration budget
 * to review, verify and follow up. Return null/undefined to stop. Capped by
 * `opts.maxFollowUps`. This is the whole "keeps working instead of answering once"
 * behaviour — every caller of `session.run` (DAG steps, MAA agents, SM nodes) gets it.
 * @param {{session: Session, messages: Array<MessageRow>, opts?: LoopOptions}} arg0 - The backend ChatSession.
 * @returns {Promise<string>}
 */
export async function runAgenticLoop({ session, messages, opts = {} }) {
    const inherited = Boolean(opts.__runToken && session._runToken && opts.__runToken === session._runToken);
    if (!inherited) {
        assertNotInFlight({ flag: session._runInFlight, label: 'This session already has a run in flight; concurrent runs on one session are not supported.' });
        session._runInFlight = true;
    }
    try {
        const guardrails = /** @type {import('./agentic-step-utils.mjs').GuardrailRunner|null} */ (session._guardrails ?? null);
        if (guardrails) {
            try {
                await applyGuardrail({ guardrails, session, phase: 'input', text: extractUserText({ messages }) });
            } catch (err) {
                if (err instanceof GuardrailViolationError) {
                    const runCtx = RunContext.child(opts.runContext ?? currentRunContext());
                    if (!runCtx.sessionId && session.sessionId) runCtx.sessionId = session.sessionId;
                    const rea = createChatReaRun({ session, opts, runCtx, runState: null, runUsage: null });
                    await rea.start({
                        input: { messages },
                        intent: chatIntentFromMessages({ messages, intent: opts.rea?.intent })
                    });
                    await rea.fail({ error: err, humanStopped: false });
                    session._lastReaRun = rea.snapshot();
                }
                throw err;
            }
        }
        const before = session._lastStepMessages;
        try {
            const { deliverable, runCtx, runState, reaRun, finishReason, startTs } = await runAgenticLoopUnlocked({ session, messages, opts });
            const deliverableText = typeof deliverable === 'string' ? deliverable : String(deliverable ?? '');
            // The per-row check already judged the assistant row this answer came
            // from; judging it again doubled the trip events and the check cost.
            // A sentinel the loop assembled itself is not that row, so it is judged.
            const judgedRow = [...(runState?.judgedOutputRows ?? [])].some((row) => assistantText({ m: row }) === deliverableText);
            if (guardrails && !judgedRow) {
                try {
                    await applyGuardrail({ guardrails, session, phase: 'output', text: deliverableText });
                } catch (err) {
                    session._lastRunFinishReason = 'error';
                    session._lastRunText = '';
                    if (reaRun) {
                        await reaRun.fail({ error: err, humanStopped: false });
                        session._lastReaRun = reaRun.snapshot();
                    }
                    throw err;
                }
            }
            // B-6: only after the output guardrail passed. Distilling inside the
            // loop handed the blocked answer to long-term memory before it was judged.
            // W2B-10: an empty or sentinel deliverable is not an answer, so there
            // is nothing worth remembering (and nothing to distil a cost for).
            if (deliverableText.trim() && fallbackKind({ text: deliverableText }) === null) {
                const distillMessages = session._lastStepMessages ?? messages;
                const willDistill = Boolean(session._memoryManager && session._memoryManager.shouldSync({ messages: distillMessages }));
                maybeDistill({
                    session,
                    messages: distillMessages,
                    signal: opts.signal,
                    runContext: runCtx,
                    reaRun: reaRun ?? null,
                    recordScheduled: false
                });
                if (willDistill && reaRun) {
                    await reaRun.recordMemoryUpdated({ update: { kind: 'memory_distill', status: 'scheduled' } });
                }
            }
            if (reaRun) {
                const slot = opts.__reaVerification;
                const stateVerification = reaRun.snapshot().state.verification ?? null;
                const verification = slot && typeof slot.passed === 'boolean'
                    ? {
                        passed: slot.passed,
                        results: (slot.results ?? []).map((entry) => ({
                            name: entry.name ?? 'verifier',
                            passed: entry.passed === true
                        }))
                    }
                    : stateVerification;
                await finishChatRun({
                    reaRun,
                    finishReason,
                    runState,
                    deliverable,
                    verification,
                    session,
                    elapsedMs: Date.now() - startTs,
                    maxElapsedMs: opts.maxElapsedMs ?? session._maxElapsedMs ?? null,
                    messages: /** @type {{messages?: Array<MessageRow>}|null} */ (runState)?.messages ?? messages
                });
                session._lastReaRun = reaRun.snapshot();
            }
            return deliverable;
        } catch (err) {
            // A refused answer must not stay in the transcript, but the tool
            // rows of this run are already side effects: dropping them would
            // make a resumed session disagree with the journal. Covers both the
            // deliverable check and the inner loop's per-row check (B-6).
            if (err instanceof GuardrailViolationError) {
                dropBlockedOutput({ session, before });
                if (opts.__boundary?.lastCommitted) {
                    opts.__boundary.lastCommitted = Array.isArray(session._lastStepMessages) ? session._lastStepMessages : null;
                }
            }
            throw err;
        }
    } finally {
        if (!inherited) session._runInFlight = false;
    }
}

/**
 * Runs the agentic loop with retry policy, RunContext propagation, lifecycle
 * phase framing, usage reporting, and error classification.
 * @param {{session: LoopSession, messages: Array<MessageRow>, opts?: LoopOptions}} arg0
 * @returns {Promise<{deliverable: string, runCtx: RunContext, runState: RunState|null, reaRun: import('./rea/controller.mjs').ReaRun, finishReason: string, startTs: number}>}
 */
async function runAgenticLoopUnlocked({ session, messages, opts = {} }) {
    const runCtx = RunContext.child(opts.runContext ?? currentRunContext());
    if (!runCtx.sessionId && session.sessionId) runCtx.sessionId = session.sessionId;
    const reaRun = createChatReaRun({ session, opts, runCtx, runState: null, runUsage: null });
    const reaVerification = { passed: /** @type {boolean|undefined} */ (undefined), results: /** @type {Array<{name?: string, passed?: boolean, failed?: string[], evidence?: unknown, tokens?: number}>} */ ([]) };
    opts = { ...opts, __reaRun: reaRun, __reaVerification: reaVerification };
    const reaIntent = chatIntentFromMessages({ messages, intent: opts.rea?.intent });
    await reaRun.start({ input: { messages }, intent: reaIntent });
    /** @type {string|null} */
    let previousAttemptError = null;
    let attempt = 0;
    // The inbox-turn budget is created ONCE per run (not per retry attempt) and
    // shared with the loop and with `run()` through `opts.__inboxBudget`: a host
    // that enqueues on every token is bounded by one cap, and rows over it stay
    // pending and visible instead of being dropped.
    const inboxBudget = /** @type {{left: number, exhausted?: boolean}} */ (opts.__inboxBudget ?? {
        left: Number(opts.maxInboxTurns ?? LIMITS.max_inbox_turns)
    });
    const runRetryPolicy = /** @type {import('../support/retry-policy.mjs').RetryPolicy} */ (opts.retryPolicy ?? session._retryPolicy ?? new NoRetryPolicy());
    /** @type {{lastCommitted: Array<MessageRow>|null}} */
    const runBoundary = opts.__boundary ?? { lastCommitted: null };
    const journal = opts.journal ?? session._journal ?? new ExecutionJournal({ runId: runCtx.runId });
    let attemptMessages = messages;

    /** @type {RunState|null} */
    let runState = null;
    const rawOnEvent = typeof opts.onEvent === 'function' ? opts.onEvent : null;
    /** @type {((event: Record<string, unknown>) => void)|null} */
    const onEvent = rawOnEvent
        ? (e) => { rawOnEvent(stampStreamEvent({ event: e, runContext: runCtx })); }
        : null;
    const startTs = Date.now();
    runCtx.emit({ emitter: sessionEmitter({ session }), name: EVENTS.CLIENT.RUN_START, payload: {
        provider: session.provider,
        model: session.model
    } });
    return runWithRunContext({ runContext: runCtx, fn: () => enterPhase({ ctx: { emitter: sessionEmitter({ session }), runContext: runCtx }, phase: PHASES.RUN, fn: async () => {
        /** @type {RunUsage} */
        const runUsage = {
            promptTokens: 0, completionTokens: 0,
            cacheCreationTokens: 0, cacheReadTokens: 0, reasoningTokens: 0,
            credits: null,
            costUsd: null,
            costUnreportedCalls: 0,
            estTokens: 0,
            // The "the backend reported no cost" notice fires once per run.
            budgetNoticeEmitted: false,
            // Set when synthesis recovery lowered reasoning effort; the
            // run-level finally restores the caller's effort when it is true.
            reasoningLowered: false,
        };
        // Synthesis recovery lowers reasoning effort for one retry, not for the
        // session's lifetime: snapshot the two fields it touches so the finally
        // below can put them back.
        const beforeJaiSpec = session._jaiSpec;
        const beforeParameters = session._parameters;
        /** @type {{tokens: number, cost: number|null}} */
        const runDecisionSink = { tokens: 0, cost: 0 };
        const runDecisionGate = opts.decisionGate && typeof opts.decisionGate.withUsage === 'function'
            ? opts.decisionGate.withUsage({
                onUsage: (event) => {
                    const counted = decisionTokensFromEvent(event);
                    runDecisionSink.tokens += counted.tokens;
                    runDecisionSink.cost = counted.cost === null || runDecisionSink.cost === null
                        ? null
                        : runDecisionSink.cost + counted.cost;
                },
            })
            : opts.decisionGate;
        const mergedRunUsage = (base = budgetUsage({ runUsage })) => /** @type {import('./agentic-budget.mjs').UsageSnapshotRecord} */ (
            mergeRunUsage({
                usage: /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (base)),
                decisionTokens: runDecisionSink.tokens,
                decisionCost: runDecisionSink.cost,
            }) ?? base
        );
        try {
            const deliverable = await runWithRetry({
                operation: async () => {
                    attempt += 1;
                    await reaRun.beginAttempt({ attempt, previousError: previousAttemptError });
                    /** @type {RunState} */
                    const attemptState = {
                        promptTokens: 0, completionTokens: 0,
                        cacheCreationTokens: 0, cacheReadTokens: 0, reasoningTokens: 0,
                        credits: null,
                        costUsd: null,
                        costUnreportedCalls: 0,
                        steps: 0, truncated: false, truncatedBy: null, contentFiltered: false, hadStreamError: false, exhausted: null,
                        citations: [], sources: [], _provenanceKeys: new Set(),
                        // The assistant rows the per-row output check already judged, so
                        // the same answer is not judged (and reported) a second time as
                        // the deliverable.
                        judgedOutputRows: new Set()
                    };
                    runState = attemptState;
                    try {
                        return await runAgenticLoopInner({
                            session,
                            messages: attemptMessages,
                            opts: { ...opts, ...(runDecisionGate !== undefined ? { decisionGate: runDecisionGate } : {}), onEvent, __journal: journal, __boundary: runBoundary, __inboxBudget: inboxBudget },
                            runCtx,
                            runState: attemptState,
                            runUsage
                        });
                    } catch (err) {
                        previousAttemptError = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
                        throw err;
                    }
                },
                policy: runRetryPolicy,
                signal: opts.signal,
                vendorName: session.provider,
                onRetry: (meta) => {
                    attemptMessages = runBoundary.lastCommitted ?? messages;
                    // The step-level retry reports itself; this one must too, or
                    // a recovered mid-run failure reads as a silent second
                    // iteration in the event stream.
                    const observer = session._apiObserver;
                    if (observer && typeof observer.onRetry === 'function') observer.onRetry({ meta, runContext: runCtx });
                }
            });
            const finalRunState = /** @type {RunState} */ (runState);
            const finishReason = finalRunState.hadStreamError ? 'error'
                : finalRunState.contentFiltered ? 'content_filtered'
                : finalRunState.truncated ? (finalRunState.truncatedBy === 'premature_end' ? 'premature_end' : 'length')
                : finalRunState.exhausted ?? 'stop';
            session._lastRunText = deliverable;
            session._lastRunUsage = mergedRunUsage();
            session._lastRunCitations = finalRunState.citations ?? [];
            session._lastRunSources = finalRunState.sources ?? [];
            // The outcome `run()` cannot return (it resolves to a bare string). Without
            // it a consumer sees a truncated or fallback answer as a normal one.
            session._lastRunFinishReason = finishReason;
            session._lastRunTruncated = finalRunState.truncated;
            session._lastRunTruncatedBy = finalRunState.truncatedBy ?? null;
            session._lastRunContentFiltered = finalRunState.contentFiltered;
            session._lastRunFallbackKind = fallbackKind({ text: typeof deliverable === 'string' ? deliverable : '' });
            runCtx.emit({ emitter: sessionEmitter({ session }), name: EVENTS.CLIENT.RUN_END, payload: {
                finishReason,
                durationMs: Date.now() - startTs,
                steps: finalRunState.steps,
                truncated: finalRunState.truncated,
                ...(finalRunState.truncatedBy ? { truncatedBy: finalRunState.truncatedBy } : {}),
                usage: mergedRunUsage(usageSnapshot({ runState: runUsage })),
                ...((finalRunState.citations ?? []).length ? { citations: finalRunState.citations } : {}),
                ...((finalRunState.sources ?? []).length ? { sources: finalRunState.sources } : {})
            } });
            return { deliverable, runCtx, runState: finalRunState, reaRun, finishReason, startTs };
        } catch (err) {
            session._lastRunUsage = mergedRunUsage();
            const e = /** @type {{code?: string, name?: string, message?: unknown, context?: unknown, failureClass?: string}|null|undefined} */ (
                err && typeof err === 'object' ? err : null
            );
            // One guarded read: a hostile getter must not suppress the run:end report.
            /** @type {{aborted: boolean, failureClass: string, code: string, name: string, message: string, context?: unknown}} */
            let report = { aborted: false, failureClass: FailureClass.UNKNOWN, code: 'Error', name: 'Error', message: '' };
            try {
                const aborted = isAbortError({ err });
                report = {
                    aborted,
                    failureClass: aborted ? FailureClass.UNKNOWN : classifyFailure({ evidence: failureEvidence({ result: { errorCode: e?.code ?? null, errorName: e?.name ?? null } }) }),
                    code: e?.code ?? e?.name ?? 'Error',
                    name: e?.name ?? 'Error',
                    message: String(e?.message ?? err),
                    ...(e?.context ? { context: e.context } : {})
                };
            } catch { /* the fallback report stands */ }
            if (report.aborted) {
                runCtx.emit({ emitter: sessionEmitter({ session }), name: EVENTS.CLIENT.ABORTED, payload: { reason: report.message } });
            } else {
                // Diagnostic only; a frozen error refuses the property and keeps its shape.
                if (e) {
                    try { e.failureClass = report.failureClass; } catch { /* frozen error */ }
                }
                runCtx.emit({ emitter: sessionEmitter({ session }), name: EVENTS.ERRORS.THROWN, payload: {
                    code: report.code,
                    name: report.name,
                    message: report.message,
                    ...(report.context ? { context: report.context } : {})
                } });
            }
            const failedRunState = /** @type {RunState|null} */ (runState);
            const failFinishReason = report.aborted ? 'aborted'
                : err instanceof BudgetExceededError ? 'budget'
                : err instanceof MaxTurnsExceededError ? 'max_turns'
                : 'error';
            const verificationFailed = report.aborted
                ? false
                : err instanceof OrchestrationExhaustedError
                    && opts.__reaVerification?.passed === false;
            await reaRun.fail({
                error: err,
                classification: report.failureClass,
                humanStopped: false,
                verificationFailed
            });
            session._lastReaRun = reaRun.snapshot();
            session._lastRunFinishReason = failFinishReason;
            runCtx.emit({ emitter: sessionEmitter({ session }), name: EVENTS.CLIENT.RUN_END, payload: {
                finishReason: failFinishReason,
                // A stable class, never a message; an abort is not a failure class.
                ...(report.aborted ? {} : { failureClass: report.failureClass }),
                // The run threw to its caller, whatever the reason.
                failed: true,
                durationMs: Date.now() - startTs,
                steps: failedRunState?.steps ?? 0,
                truncated: failedRunState?.truncated ?? false,
                usage: mergedRunUsage(usageSnapshot({ runState: runUsage })),
            } });
            throw err;
        } finally {
            if (runUsage.reasoningLowered === true) {
                session._jaiSpec = beforeJaiSpec;
                session._parameters = beforeParameters;
            }
        }
    } }) });
}

/**
 * Single attempt of the agentic tool-use / synthesis iteration loop.
 * @param {{session: LoopSession, messages: Array<MessageRow>, opts?: LoopOptions, runCtx: RunContext, runState: RunState, runUsage: RunUsage}} arg0
 * @returns {Promise<string>}
 */
async function runAgenticLoopInner({ session, messages, opts = {}, runCtx, runState, runUsage }) {
    const maxIterations       = opts.maxIterations       ?? LIMITS.max_iterations;
    const maxConsecutiveEmpty = opts.maxConsecutiveEmpty ?? LIMITS.max_consecutive_empty;
    const maxFollowUps        = opts.maxFollowUps        ?? LIMITS.max_follow_ups;
    const contract            = normalizeRunContract({ value: opts.contract });
    const reaRun              = opts.__reaRun;
    let contractRetries       = 0;

    /** @param {{ kind?: string, reason: string, signals?: Record<string, unknown>, progress?: Record<string, unknown>|null }} arg0 */
    const recordDecision = async ({ kind = 'continue', reason, signals = {}, progress = null }) => {
        if (!reaRun) return null;
        const decision = await reaRun.decide({ signals, proposal: { kind, reason }, progress });
        throwForReaStop({ decision });
        return decision;
    };

    /**
     * Evaluates the opt-in completion contract on a candidate deliverable.
     * Clears cached draft content before queuing a retry so an empty or
     * exhausted follow-up can never ship a contract-rejected answer.
     * @param {{deliverable: string, retryAllowed?: boolean}} arg0
     * @returns {Promise<'pass'|'retry'>}
     */
    async function enforceContract({ deliverable, retryAllowed = true }) {
        if (contract === null) return 'pass';
        const checks = await runCriteriaChecks({
            ctx: { output: deliverable, text: deliverable, messages: currentMessages, session },
            criteria: contract.criteria,
            judge: contract.judge,
            judgeOnPass: true,
            signal
        });
        const failed = checks.filter((check) => !check.passed);
        /** @param {{ passed: boolean }} arg0 */
        const markVerification = async ({ passed }) => {
            const slot = opts.__reaVerification;
            if (slot && typeof slot === 'object') {
                slot.passed = passed;
                slot.results = checks;
            }
            return { passed, results: checks };
        };
        if (failed.length === 0) {
            const verification = await markVerification({ passed: true });
            if (reaRun) {
                await reaRun.reflect({
                    reflection: {
                        kind: 'verification',
                        passed: true,
                        checks: checks.map((check) => ({ name: check.name, passed: check.passed })),
                        verification
                    }
                });
            }
            return 'pass';
        }
        const verification = await markVerification({ passed: false });
        if (reaRun) {
            await reaRun.reflect({
                reflection: {
                    kind: 'verification',
                    passed: false,
                    failed: failed.map((check) => check.name),
                    verification
                }
            });
        }
        runCtx.emit({ emitter: sessionEmitter({ session }), name: EVENTS.CLIENT.WARNING, payload: {
            code: 'CONTRACT_VERIFY_FAIL',
            attempt: contractRetries + 1,
            failed: failed.map((check) => check.name)
        } });
        if (!retryAllowed || contractRetries >= contract.maxRetries) {
            runState.exhausted = 'verification';
            throw new OrchestrationExhaustedError({
                message: `The answer did not satisfy the completion contract after ${contractRetries + 1} attempt(s): ${failed.map((check) => check.name).join(', ')}.`,
                options: { limit: contract.maxRetries, nonRetryable: true }
            });
        }
        contractRetries += 1;
        lastGoodContent = null;
        contentFilteredSeen = false;
        currentMessages = [...currentMessages, createSyntheticUserMessage({ provider: session.provider, content: contractFeedback({ failed }) })];
        consecutiveEmpty = 0;
        stageQueued = true;
        return 'retry';
    }
    // The inbox-turn budget bounds ONE run: every turn a submitted message adds is
    // a turn a host could add forever (a host that enqueues on every token). The
    // caller shares it through `opts.__inboxBudget`, so a turn inside the loop and
    // a turn the caller adds after the loop spend one cap, not one cap each. Rows
    // over the cap stay pending and visible; they are never dropped.
    const inboxBudget = /** @type {{left: number, exhausted?: boolean}} */ (opts.__inboxBudget ?? {
        left: Number(opts.maxInboxTurns ?? LIMITS.max_inbox_turns)
    });

    /** @param {{merciId?: string, delivery?: string}|null|undefined} row */
    function emitInboxDelivered(row) {
        runCtx.emit({ emitter: sessionEmitter({ session }), name: EVENTS.SESSION.INPUT_DELIVERED, payload: {
            inboxId: row?.merciId ?? null,
            delivery: row?.delivery ?? null
        } });
    }

    /** @returns {Array<import('../messaging/unified-message.mjs').MessageRow>} */
    const claimInboxTurnOrRefuse = () => {
        // `drainInbox()` owns the next turn itself, so the run must not run ahead
        // of it: one turn per drain iteration is what makes each queued message
        // come back with its own answer.
        if (opts.__inboxTurns === 'caller') return [];
        return claimInboxTurn({ session, budget: inboxBudget, onClaim: emitInboxDelivered, onExhausted: ({ pending }) => {
            runCtx.emit({ emitter: sessionEmitter({ session }), name: EVENTS.CLIENT.WARNING, payload: {
                code: 'INBOX_TURNS_EXHAUSTED',
                message: `The run's inbox-turn cap (${LIMITS.max_inbox_turns}) is spent; ${pending} submitted message(s) stay pending on the session inbox.`
            } });
        } });
    };

    const onIterationStart = typeof opts.onIterationStart === 'function' ? opts.onIterationStart : null;
    const onEvent          = typeof opts.onEvent === 'function'
        ? /** @type {(event: Record<string, unknown>) => void} */ (opts.onEvent)
        : null;
    const onLimitReached   = typeof opts.onLimitReached === 'function' ? opts.onLimitReached : null;
    const followUp         = typeof opts.followUp === 'function' ? opts.followUp : null;
    const signal           = opts.signal || null;
    const maxSchemaRetries = opts.maxSchemaRetries ?? LIMITS.max_schema_retries;
    let schemaRetries      = 0;

    throwIfAborted({ signal });

    let currentMessages = dedupeMessages({ messages: [...messages] });
    // Rows a compaction fold removed across this journal's history. Seeded
    // from the durable journal so resumed runs never collide on b<N> keys.
    let foldOffset = opts.__journal?.foldOffset ?? 0;
    let thoughtSignature = opts.thoughtSignature ?? null;
    let consecutiveEmpty = 0;
    let followUpRound = 0;
    let stageQueued = false;
    let hadToolRound = false;
    let reasoningLowered = false;
    let synthesisRecoveries = 0;
    let contentFilteredSeen = false;
    /** @type {string|null} */
    let lastGoodContent = null;

    const tools = getBackendTools({ session });
    if (tools === null) {
        throw new ConfigurationError({ message: 'agentic-core: session does not expose its tool library.' });
    }
    const approval = opts.approval ?? session._approvalPolicy ?? null;
    const budget = createLoopBudgetHandle({
        controller: createLoopBudgetController({ session, opts, runCtx, runState, runUsage }),
        run: reaRun
    });

    // SP7 — rows injected into `currentMessages` that no completed step has
    // seen yet. A failed turn restores exactly these; a completed step
    // acknowledges them.
    /** @type {Array<Object>} */
    let unacknowledgedRows = [];

    let extensionRound = 0;
    let autoExtensionRound = 0;
    let dmExtensionRound = 0;
    let hitlExtensionRound = 0;
    const autoExtend = opts.autoExtend ?? false;
    const autoExtendOpts = (typeof autoExtend === 'object' && autoExtend !== null) ? autoExtend : {};
    const maxAutoExtensions = autoExtendOpts.maxExtensions ?? LIMITS.max_follow_up_extensions;
    const minNovelToolCalls = autoExtendOpts.minNovelToolCalls ?? LIMITS.auto_extend_min_novel_tool_calls;
    const isProgressing = typeof autoExtendOpts.isProgressing === 'function' ? autoExtendOpts.isProgressing : null;
    const errorHandlers = opts.errorHandlers ?? null;
    const seenToolFingerprints = new Set();
    let lastRoundNovelCalls = 0;

    const lowerSynthesisReasoningOnce = () => {
        if (reasoningLowered) return;
        if (session.provider !== ProviderType.JETBRAINS) return;
        if (typeof session.withParameters !== 'function') return;
        session.withParameters({ params: (b) => b.reasoningEffort({ v: 'low' }) });
        reasoningLowered = true;
        // Read by the run-level finally: the lowering is undone when the run
        // ends, so the next run starts at the caller's effort again.
        runUsage.reasoningLowered = true;
        runCtx.emit({ emitter: sessionEmitter({ session }), name: EVENTS.CLIENT.WARNING, payload: {
            code: 'SYNTHESIS_REASONING_LOWERED',
            message: 'Synthesis after a tool round produced no text — lowering reasoning effort for the retry.'
        } });
    };

    /** @param {{ iteration: number }} arg0 @returns {Promise<boolean>} */
    const recoverSynthesis = async ({ iteration }) => {
        if (session.provider !== ProviderType.JETBRAINS) return false;
        if (typeof session.withParameters !== 'function') return false;
        if (synthesisRecoveries >= maxConsecutiveEmpty) return false;
        if (iteration >= maxIterations - 1) return false;
        synthesisRecoveries += 1;
        lowerSynthesisReasoningOnce();
        await sleepAbortable({ ms: LIMITS.synthesis_retry_backoff_ms * synthesisRecoveries, signal });
        currentMessages = [...currentMessages, createSyntheticUserMessage({ provider: session.provider, content: SYNTHESIS_NUDGE })];
        return true;
    };

    try {
    while (true) {
        throwIfAborted({ signal });
        /** @type {string|null} */
        let stageContent = null;

        for (let i = 0; i < maxIterations; i++) {
            throwIfAborted({ signal, message: 'Agentic loop aborted mid-iteration.' });
            const globalIteration = extensionRound * maxIterations + i;
            const isLastIteration = (i === maxIterations - 1);
            if (isLastIteration) {
                runCtx.emit({ emitter: sessionEmitter({ session }), name: EVENTS.CLIENT.TOOL_WARNING, payload: { message: 'Maximum tool iteration limit reached.' } });
            }
            const reaAction = { type: 'model_step', iteration: i, globalIteration, forceTextResponse: isLastIteration };
            if (reaRun) {
                await reaRun.noteIteration({ iteration: i, globalIteration });
                await reaRun.selectAction({ action: reaAction });
            }
            runCtx.emit({ emitter: sessionEmitter({ session }), name: EVENTS.CLIENT.RUN_ITERATION_START, payload: {
                iteration: i,
                globalIteration,
                maxIterations
            } });
            if (onIterationStart) await onIterationStart({ i, globalIteration, iterMax: maxIterations, extRound: extensionRound, signal });

            if (typeof session._maybeObjectivePass === 'function') {
                await session._maybeObjectivePass({ signal, messages: currentMessages, runContext: runCtx });
            }

            let stepTruncatedEmitted = false;
            let turnStartLength = currentMessages.length;
            const stepBudget = await budget.admitStep({ messages: currentMessages, signal });

            /** @type {StepOutcome} */
            let turnOutcome;
            try {
                // SP7: a steer that arrived while the previous step ran joins the
                // conversation now, before this step's request is assembled.
                const steeredThisTurn = claimSteerRows({ session, onClaim: emitInboxDelivered });
                if (steeredThisTurn.length > 0) {
                    currentMessages = interleavePendingRows({
                        rows: /** @type {Array<import('../messaging/unified-message.mjs').MessageRow>} */ (currentMessages),
                        pending: /** @type {Array<import('../messaging/unified-message.mjs').MessageRow>} */ (steeredThisTurn)
                    });
                    unacknowledgedRows.push(...steeredThisTurn);
                }
                // Intra-turn snapshot: the delegation path (`task.mjs`) reads this
                // WHILE the turn is in flight, so it must see the rows sent to the
                // model — including on turn 1. The authoritative value is committed
                // after the turn, below (A2).
                session._lastStepMessages = currentMessages;
                turnStartLength = currentMessages.length;
                const gen = /** @type {Function} */ (session.step)({ messages: currentMessages, options: {
                    forceTextResponse: isLastIteration,
                    thoughtSignature,
                    isLastIteration,
                    signal,
                    runContext: runCtx,
                    maxOutputTokens: stepBudget.maxOutputTokens
                } });
                const stepBoundary = `${opts.boundaryPrefix ?? ''}b${turnStartLength + foldOffset}`;
                /** @type {((e: StepStreamEvent) => void)|null} */
                const stepOnEvent = onEvent
                    ? (e) => {
                        if (e?.type === EVENTS.STEP.TRUNCATED) stepTruncatedEmitted = true;
                        else if (e?.type === EVENTS.STEP.RESTART) stepTruncatedEmitted = false;
                        onEvent(/** @type {Record<string, unknown>} */ (e));
                    }
                    : null;

                if (reaRun) await reaRun.startAction({ action: reaAction });
                turnOutcome = (await runDueSteps({ steps: [{
                    key: `turn-${globalIteration}`,
                    run: () => drainStepWithHooks({
                        gen,
                        tools,
                        onEvent: stepOnEvent,
                        signal,
                        emitter: sessionEmitter({ session }),
                        runContext: runCtx,
                        approval,
                        journal: opts.__journal ?? null,
                        boundary: stepBoundary,
                        hooks: withToolGuardrails({ guardrails: /** @type {import('./guardrails.mjs').Guardrails|null} */ (session._guardrails ?? null), hooks: session._hooks ?? null }),
                        toolTimeoutMs: session._toolTimeoutMs,
                        maxParallelTools: session._maxParallelTools ?? null,
                        spillOutput: session._toolSpill ?? null,
                        permissionMode: session._permissionRules?.mode ?? 'default',
                        onBeforeTools: ({ usage, streamedChars }) => {
                            // LLM stream has finished: commit its spend, free the pool
                            // reservation, and acknowledge any steer the model acted on.
                            unacknowledgedRows = [];
                            stepBudget.settleUsage({ usage, streamedChars });
                            stepBudget.release();
                        },
                        onToolsCommitted: ({ messages: committed }) => {
                            const deduped = dedupeMessages({ messages: committed });
                            session._lastStepMessages = deduped;
                            if (opts.__boundary) opts.__boundary.lastCommitted = deduped;
                        },
                    }),
                }] }))[0];
            } finally {
                // The call has settled: release any remaining in-flight reservation
                // and caller slot before result processing. Idempotent if already
                // released in `onBeforeTools`; synchronous so no sibling sees a gap.
                stepBudget.release();
            }

            if (turnOutcome.status === 'rejected') {
                const reason = turnOutcome.reason;
                stepBudget.chargeFailure({ reason, streamedChars: streamedCharsOf({ err: reason }) });
                throw reason;
            }

            const finalState = /** @type {StepFinalState} */ (turnOutcome.value ?? {});
            runState.steps++;
            const billedPromptTokens = finalState?.usage?.prompt_tokens ?? 0;
            stepBudget.settleUsage({ usage: finalState?.usage, content: finalState?.content ?? '' });
            for (const citation of finalState?.citations ?? []) addProvenance({ runState, list: 'citations', item: citation });
            for (const source of finalState?.sources ?? []) addProvenance({ runState, list: 'sources', item: source });
            budget.enforcePostStepCaps();

            if (finalState?.streamError) {
                runState.hadStreamError = true;
                // A provider that dies mid-stream produced no answer. Throwing
                // (instead of returning a sentinel) is what lets `runWithRetry`
                // apply the run-level policy; the sentinel was reported as success.
                throw streamErrorToRetryError({ error: finalState.streamError });
            }

            const newMessages = finalState.messages || currentMessages;
            const appendedRows = newMessages.length > currentMessages.length
                ? newMessages.slice(currentMessages.length)
                : [];
            const hasNewToolCalls = appendedRows.some(m => isToolCallMessage({ m }));

            unacknowledgedRows = [];
            currentMessages = dedupeMessages({ messages: newMessages });
            // A dedupe that drops a re-delivered row can shrink the array below
            // the turn's start; the boundary must not walk back over it.
            const dedupeDelta = Math.max(0, turnStartLength - currentMessages.length);
            if (dedupeDelta > 0) {
                foldOffset += dedupeDelta;
                opts.__journal?.advanceFoldOffset?.({ delta: dedupeDelta });
            }
            thoughtSignature = finalState.thoughtSignature ?? thoughtSignature;
            if (opts.__boundary) opts.__boundary.lastCommitted = currentMessages;
            // A2 — the authoritative writer of the step transcript, AFTER the
            // turn: the rows the model actually committed.
            session._lastStepMessages = currentMessages;
            if (opts.__openingCommitted) opts.__openingCommitted.committed = true;

            if (reaRun) {
                await reaRun.observe({
                    observation: {
                        actionType: 'model_step',
                        iteration: i,
                        steps: runState.steps,
                        rowsAdded: appendedRows.length,
                        content: String(finalState.content ?? ''),
                        usage: finalState.usage ?? null,
                        truncated: finalState.truncated === true,
                        truncatedBy: finalState.truncatedBy ?? null,
                        contentFiltered: finalState.contentFiltered === true,
                        streamError: finalState.streamError ?? null,
                        toolCalls: appendedRows.filter((m) => isToolCallMessage({ m })).length
                    }
                });
            }

            // B-6: judge every assistant text row this step appended, not only the
            // deliverable. A blocked secret in an interim turn otherwise stays in
            // the transcript (and reaches memory and checkpoints) beside the tool
            // round.
            const stepGuardrails = /** @type {import('./agentic-step-utils.mjs').GuardrailRunner|null} */ (session._guardrails ?? null);
            if (stepGuardrails) {
                for (const row of appendedRows) {
                    const rowText = assistantText({ m: row });
                    if (!rowText.trim()) continue;
                    try {
                        await applyGuardrail({ guardrails: stepGuardrails, session, phase: 'output', text: rowText });
                        runState.judgedOutputRows.add(row);
                    } catch (err) {
                        // Delete exactly the refused row; a row that carries tool
                        // calls stays with its text stripped so results stay paired.
                        currentMessages = isToolCallMessage({ m: row })
                            ? currentMessages.map(r => (r === row
                                ? { ...row, content: '', ...(Array.isArray(row.parts) ? { parts: row.parts.filter(p => p.type !== 'text') } : {}) }
                                : r))
                            : currentMessages.filter(r => r !== row);
                        session._lastStepMessages = currentMessages;
                        if (opts.__boundary) opts.__boundary.lastCommitted = currentMessages;
                        throw err;
                    }
                }
            }

            if (opts.compaction && typeof opts.compaction === 'object') {
                const beforeFold = currentMessages.length;
                // The trigger is the size the backend billed for this step's
                // prompt (cache reads and writes included), not a row estimate
                // that cannot see the system prompt or the tool schemas.
                const promptSize = billedPromptTokens
                    + (finalState?.usage?.cache_creation_input_tokens ?? 0)
                    + (finalState?.usage?.cache_read_input_tokens ?? 0);
                const beforeCompaction = currentMessages;
                currentMessages = await compactHistory({
                    messages: currentMessages,
                    compaction: opts.compaction,
                    session,
                    signal,
                    onEvent,
                    promptTokens: promptSize,
                    beforeSummarize: () => budget.assertCompactionBudget(),
                    onUsage: (usage) => {
                        budget.recordCompactionUsage({ usage: /** @type {import('./agentic-budget.mjs').UsageFrame} */ (usage) });
                    },
                });
                // W2-5: a rewritten history invalidates the reported size.
                if (currentMessages !== beforeCompaction) {
                    budget.invalidatePromptFloor();
                    session._lastStepMessages = currentMessages;
                    if (opts.__boundary) opts.__boundary.lastCommitted = currentMessages;
                    const foldDelta = Math.max(0, beforeFold - currentMessages.length);
                    if (foldDelta > 0) {
                        foldOffset += foldDelta;
                        opts.__journal?.advanceFoldOffset?.({ delta: foldDelta });
                        await opts.__journal?.persist?.();
                    }
                }
            }

            if (hasNewToolCalls) {
                consecutiveEmpty = 0;
                hadToolRound = true;
                let novelCalls = 0;
                for (const row of appendedRows) {
                    for (const fp of toolCallFingerprints({ m: row })) {
                        if (!seenToolFingerprints.has(fp)) {
                            seenToolFingerprints.add(fp);
                            novelCalls++;
                        }
                    }
                }
                lastRoundNovelCalls = novelCalls;
                if (maxIterations >= 2 && i + 2 === maxIterations) {
                    currentMessages = [...currentMessages, createSyntheticUserMessage({ provider: session.provider, content: PENULTIMATE_ITERATION_REMINDER })];
                }
                runCtx.emit({ emitter: sessionEmitter({ session }), name: EVENTS.CLIENT.RUN_ITERATION_END, payload: {
                    iteration: i, globalIteration, maxIterations, steps: runState.steps, hadToolRound: true
                } });
                // A tool round with a result (compaction/journal tests repeat the
                // same call with changing output) or a 1-2 iteration cap (legacy
                // max-turns/followUp/autoExtend contracts) keeps the existing
                // continuation behavior; a repeated no-result request past two
                // steps is the new no-progress signal.
                const hasToolResultRow = appendedRows.some((row) =>
                    row?.role === 'tool'
                    || row?.type === 'tool_message'
                    || row?.type === 'tool_result_message'
                    || row?.type === 'tool_result');
                const noProgress = hadToolRound
                    && lastRoundNovelCalls === 0
                    && runState.steps >= 2
                    && maxIterations > 2
                    && !hasToolResultRow;
                await recordDecision({
                    kind: 'continue',
                    reason: 'tool_round',
                    signals: { noProgress },
                    progress: { novelToolCalls: lastRoundNovelCalls, iterationsUsed: (extensionRound + 1) * maxIterations }
                });
                continue;
            }

            if (finalState?.truncated) {
                const partial = String(finalState.content || '').trim();
                const truncatedNote = finalState.truncatedBy === 'premature_end'
                    ? FALLBACK_MESSAGE.TRUNCATED_BY_PROVIDER
                    : FALLBACK_MESSAGE.TRUNCATED;
                if (finalState.contentFiltered) {
                    await recordDecision({
                        kind: 'continue',
                        reason: 'content_filtered',
                        signals: { degradedCompletion: true },
                        progress: { iterationsUsed: (extensionRound + 1) * maxIterations }
                    });
                    // Remove the moderation-blocked answer from the transcript
                    // before any synthesis retry; tool-call rows keep their call
                    // metadata with text stripped.
                    const blockedRows = appendedRows.filter(r => assistantText({ m: r }).trim() || isToolCallMessage({ m: r }));
                    if (blockedRows.length > 0) {
                        for (const row of blockedRows) {
                            if (!currentMessages.includes(row)) continue;
                            currentMessages = isToolCallMessage({ m: row })
                                ? currentMessages.map(r => (r === row
                                    ? { ...row, content: '', ...(Array.isArray(row.parts) ? { parts: row.parts.filter(p => p.type !== 'text') } : {}) }
                                    : r))
                                : currentMessages.filter(r => r !== row);
                        }
                        session._lastStepMessages = currentMessages;
                        if (opts.__boundary) opts.__boundary.lastCommitted = currentMessages;
                    }
                    if (!contentFilteredSeen) {
                        contentFilteredSeen = true;
                        if (onEvent) onEvent({ type: EVENTS.STEP.CONTENT_FILTERED });
                        runCtx.emit({ emitter: sessionEmitter({ session }), name: EVENTS.CLIENT.WARNING, payload: {
                            code: 'CONTENT_FILTERED',
                            message: "The provider's content moderation stopped the response."
                        } });
                    }
                    if (hadToolRound && await recoverSynthesis({ iteration: i })) continue;
                    runState.contentFiltered = true;
                    const filteredOut = lastGoodContent ?? FALLBACK_MESSAGE.CONTENT_FILTERED;
                    await enforceContract({ deliverable: filteredOut, retryAllowed: false });
                    return filteredOut;
                }
                if (hadToolRound && await recoverSynthesis({ iteration: i })) continue;
                runState.truncated = true;
                runState.truncatedBy = finalState.truncatedBy ?? null;
                if (onEvent && !stepTruncatedEmitted) {
                    onEvent({ type: EVENTS.STEP.TRUNCATED, ...(finalState.truncatedBy ? { reason: finalState.truncatedBy } : {}) });
                }
                const truncatedOut = partial
                    ? partial + truncatedNote
                    : `${FALLBACK_MESSAGE.EMPTY_RESPONSE} ${lastGoodContent ?? ''}`.trim() + truncatedNote;
                await recordDecision({
                    kind: 'continue',
                    reason: 'truncated',
                    signals: { degradedCompletion: true },
                    progress: { iterationsUsed: (extensionRound + 1) * maxIterations }
                });
                if (await enforceContract({ deliverable: truncatedOut }) === 'retry') break;
                return truncatedOut;
            }

            const isEmpty = !finalState.content || !String(finalState.content).trim();
            if (isEmpty) {
                thoughtSignature = null;
                if (hadToolRound) {
                    if (await recoverSynthesis({ iteration: i })) {
                        await recordDecision({
                            kind: 'continue',
                            reason: 'empty',
                            signals: { degradedCompletion: true },
                            progress: { iterationsUsed: (extensionRound + 1) * maxIterations }
                        });
                        continue;
                    }
                    if (session.provider === ProviderType.JETBRAINS) {
                        runState.exhausted = 'empty';
                        const emptyOut = lastGoodContent ?? FALLBACK_MESSAGE.EMPTY_RESPONSE;
                        await enforceContract({ deliverable: emptyOut, retryAllowed: false });
                        await recordDecision({
                            kind: 'continue',
                            reason: 'empty',
                            signals: { degradedCompletion: true },
                            progress: { iterationsUsed: (extensionRound + 1) * maxIterations }
                        });
                        return emptyOut;
                    }
                    currentMessages = [...currentMessages, createSyntheticUserMessage({ provider: session.provider, content: SYNTHESIS_NUDGE })];
                    hadToolRound = false;
                    await recordDecision({
                        kind: 'continue',
                        reason: 'empty',
                        signals: { degradedCompletion: true },
                        progress: { iterationsUsed: (extensionRound + 1) * maxIterations }
                    });
                    continue;
                }
            } else {
                hadToolRound = false;
            }

            if (finalState.content && String(finalState.content).trim()) {
                const validation = await validateDeliverable({
                    session,
                    content: finalState.content,
                    onEvent,
                    correctionPrefix: SCHEMA_CORRECTION_PREFIX
                });
                if (!validation.ok && schemaRetries < maxSchemaRetries) {
                    await recordDecision({
                        kind: 'retry',
                        reason: 'schema',
                        progress: { iterationsUsed: (extensionRound + 1) * maxIterations }
                    });
                    schemaRetries++;
                    currentMessages = [...currentMessages, createSyntheticUserMessage({ provider: session.provider, content: validation.correction })];
                    consecutiveEmpty = 0;
                    stageQueued = true;
                    break;
                }
                const deliverable = validation.content;
                schemaRetries = 0;
                lastGoodContent = deliverable;
                stageContent = deliverable;
                if (followUp && followUpRound < maxFollowUps) {
                    const next = await followUp({
                        round: followUpRound,
                        content: deliverable,
                        messages: currentMessages,
                        signal
                    });
                    if (next) {
                        await recordDecision({
                            kind: 'continue',
                            reason: 'follow_up',
                            progress: { iterationsUsed: (extensionRound + 1) * maxIterations }
                        });
                        currentMessages = [...currentMessages, createSyntheticUserMessage({ provider: session.provider, content: String(next) })];
                        followUpRound++;
                        stageQueued = true;
                        break;
                    }
                }
                if (!validation.ok) {
                    runState.exhausted = 'schema';
                    await recordDecision({
                        kind: 'continue',
                        reason: 'schema_fallback',
                        signals: { degradedCompletion: true },
                        progress: { iterationsUsed: (extensionRound + 1) * maxIterations }
                    });
                }
                // SP7: input that arrived during the final step is a new
                // instruction, not something to drop on the floor.
                const turnRowsAtEnd = claimInboxTurnOrRefuse();
                if (turnRowsAtEnd.length > 0) {
                    currentMessages = interleavePendingRows({
                        rows: /** @type {Array<import('../messaging/unified-message.mjs').MessageRow>} */ (currentMessages),
                        pending: /** @type {Array<import('../messaging/unified-message.mjs').MessageRow>} */ (turnRowsAtEnd)
                    });
                    unacknowledgedRows.push(...turnRowsAtEnd);
                    await recordDecision({
                        kind: 'continue',
                        reason: 'inbox_turn',
                        progress: { iterationsUsed: (extensionRound + 1) * maxIterations }
                    });
                    lastGoodContent = null;
                    stageContent = null;
                    contentFilteredSeen = false;
                    stageQueued = true;
                    break;
                }
                if (await enforceContract({ deliverable }) === 'retry') break;
                return deliverable;
            }
            consecutiveEmpty++;
            // The same promise on the empty-answer path: a message the user sent
            // must not be stranded because this turn produced nothing.
            const queuedAfterEmpty = claimInboxTurnOrRefuse();
            if (queuedAfterEmpty.length > 0) {
                currentMessages = interleavePendingRows({
                    rows: /** @type {Array<import('../messaging/unified-message.mjs').MessageRow>} */ (currentMessages),
                    pending: /** @type {Array<import('../messaging/unified-message.mjs').MessageRow>} */ (queuedAfterEmpty)
                });
                unacknowledgedRows.push(...queuedAfterEmpty);
                await recordDecision({
                    kind: 'continue',
                    reason: 'inbox_turn',
                    progress: { iterationsUsed: (extensionRound + 1) * maxIterations }
                });
                consecutiveEmpty = 0;
                lastGoodContent = null;
                stageContent = null;
                contentFilteredSeen = false;
                stageQueued = true;
                break;
            }
            if (consecutiveEmpty >= maxConsecutiveEmpty) {
                runState.exhausted = 'empty';
                const emptyOut = lastGoodContent ?? FALLBACK_MESSAGE.EMPTY_RESPONSE;
                await enforceContract({ deliverable: emptyOut, retryAllowed: false });
                await recordDecision({
                    kind: 'continue',
                    reason: 'empty',
                    signals: { degradedCompletion: true },
                    progress: { iterationsUsed: (extensionRound + 1) * maxIterations }
                });
                return emptyOut;
            }
            // ponytail: emitted only on a full or tool-round iteration; early break/return paths (schema retry, follow-up) do not emit.
            runCtx.emit({ emitter: sessionEmitter({ session }), name: EVENTS.CLIENT.RUN_ITERATION_END, payload: {
                iteration: i, globalIteration, maxIterations, steps: runState.steps, hadToolRound: !!hadToolRound
            } });
        }

        if (stageQueued) {
            stageQueued = false;
            consecutiveEmpty = 0;
            continue;
        }

        if (followUp && followUpRound < maxFollowUps) {
            const next = await followUp({
                round: followUpRound,
                content: stageContent ?? '',
                messages: currentMessages,
                signal
            });
            if (next) {
                await recordDecision({
                    kind: 'continue',
                    reason: 'follow_up',
                    progress: { iterationsUsed: (extensionRound + 1) * maxIterations }
                });
                currentMessages = [...currentMessages, createSyntheticUserMessage({ provider: session.provider, content: String(next) })];
                followUpRound++;
                consecutiveEmpty = 0;
                continue;
            }
        }

        const iterationsUsed = (extensionRound + 1) * maxIterations;

        if (autoExtend && autoExtensionRound < maxAutoExtensions) {
            const progressing = isProgressing
                ? isProgressing({ novelToolCalls: lastRoundNovelCalls, iterationsUsed, maxIterations })
                : lastRoundNovelCalls >= minNovelToolCalls;
            if (progressing) {
                autoExtensionRound++;
                extensionRound++;
                runCtx.emit({ emitter: sessionEmitter({ session }), name: EVENTS.CLIENT.MAX_TURNS_EXTENDED, payload: {
                    reason: 'progress',
                    novelToolCalls: lastRoundNovelCalls,
                    extensionRound: autoExtensionRound,
                    maxExtensions: maxAutoExtensions,
                    iterationsUsed
                } });
                await recordDecision({
                    kind: 'continue',
                    reason: 'auto_extend',
                    progress: { iterationsUsed }
                });
                consecutiveEmpty = 0;
                lastRoundNovelCalls = 0;
                continue;
            }
        }

        // One bounded extension when the decision surface is certain one more
        // round plausibly finishes the task. Never more than one per run.
        if (!autoExtend && dmExtensionRound < 1 && opts.decisionGate?.available) {
            const dm = await opts.decisionGate.gate({
                state: { iterationsUsed, novelToolCalls: lastRoundNovelCalls, partialOutput: String(lastGoodContent ?? '').slice(0, 2000) },
                question: noulQuestion({
                    instructions: 'The tool-round limit is reached; would one more round plausibly produce the final answer?',
                    criteria: { true: 'One more tool round can plausibly finish the task.', false: 'Another round would repeat work without finishing.' }
                }),
                signal
            });
            if (!dm.escalated && dm.verdict === true && dm.certainty !== null && dm.certainty >= LIMITS.decision_skip_certainty) {
                dmExtensionRound++;
                extensionRound++;
                runCtx.emit({ emitter: sessionEmitter({ session }), name: EVENTS.CLIENT.MAX_TURNS_EXTENDED, payload: {
                    reason: 'decision_gate',
                    extensionRound: dmExtensionRound,
                    maxExtensions: 1,
                    iterationsUsed
                } });
                await recordDecision({
                    kind: 'continue',
                    reason: 'decision_gate',
                    progress: { iterationsUsed }
                });
                consecutiveEmpty = 0;
                lastRoundNovelCalls = 0;
                continue;
            }
        }

        if (onLimitReached && hitlExtensionRound < LIMITS.max_follow_up_extensions) {
            hitlExtensionRound++;
            extensionRound++;
            const extend = await onLimitReached({
                reason: `Maximum tool iteration limit reached (${maxIterations} per round, ${iterationsUsed} total used so far).`,
                iterationsUsed,
                extensionRound: hitlExtensionRound,
                maxExtensions: LIMITS.max_follow_up_extensions,
                signal
            });
            if (extend) {
                await recordDecision({
                    kind: 'continue',
                    reason: 'hitl_extension',
                    progress: { iterationsUsed }
                });
                consecutiveEmpty = 0;
                lastRoundNovelCalls = 0;
                continue;
            }
        }

        if (reaRun) {
            await reaRun.decide({
                signals: { structuralCap: { reason: 'max_turns', detail: 'maxIterations' } },
                proposal: { kind: 'stop', reason: 'max_turns', deliverable: lastGoodContent }
            });
        }
        const controlled = await finishExhausted({ session, errorHandlers, info: {
            maxTurns: maxIterations,
            iterationsUsed,
            messages: currentMessages,
            partialOutput: lastGoodContent
        }, runCtx });
        runState.exhausted = 'max_turns';
        await enforceContract({ deliverable: controlled, retryAllowed: false });
        return controlled;
    }
    } catch (err) {
        if (opts.__boundary?.lastCommitted) {
            session._lastStepMessages = opts.__boundary.lastCommitted;
        }
        throw err;
    } finally {
        if (unacknowledgedRows.length > 0) {
            restoreInboxRows({ session, rows: unacknowledgedRows });
            unacknowledgedRows = [];
        }
    }
}
