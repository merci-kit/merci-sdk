// @ts-check

/**
 * @file Step utilities, event forwarding, guardrails, deliverable validation, and stream draining for the agentic loop.
 * @version 0.12.0
 *
 * @description
 * Leaf helper module for `agentic-core.mjs`. Houses message-row inspection,
 * abort/approval/criteria/due-step helpers, event forwarders, guardrail and
 * structured-output checks, memory distillation triggers, `drainStepWithHooks`,
 * `stepAgentic`, and `defaultDisplay`.
 */
import { executeTools } from '../tools/tool-execution.mjs';
import { FALLBACK_MESSAGE } from '../core/constants/index.mjs';
import { AbortedError, GuardrailViolationError, MaxTurnsExceededError } from '../core/errors.mjs';
import { EVENTS, RunContext, currentRunContext, emitEvent } from '../core/events.mjs';
import { extractAndParseJson } from '../support/json.mjs';
import { log, sdkError, sdkWarn } from '../support/utils.mjs';
import { createStreamLogger } from '../support/event-logger.mjs';
import { failureFingerprint } from './loops/policy.mjs';
import { assertVerifyVerdict } from './outcomes.mjs';

/** @typedef {import('./agentic-core.mjs').Criterion} Criterion */
/** @typedef {import('./agentic-core.mjs').DueStep} DueStep */
/** @typedef {import('./agentic-core.mjs').MessageRow} MessageRow */
/** @typedef {import('./agentic-core.mjs').Session} Session */
/** @typedef {import('./agentic-core.mjs').StepOutcome} StepOutcome */
/** @typedef {import('./agentic-core.mjs').StepStreamEvent} StepStreamEvent */

/**
 * @typedef {Object} GuardrailVerdict
 * @property {import('../core/errors.mjs').GuardrailRule|null} [rule]
 * @property {'input'|'output'|null} [phase]
 * @property {boolean} [blocked]
 * @property {string} [message]
 */

/**
 * @typedef {Object} GuardrailRunner
 * @property {(arg0: {phase: 'input'|'output', text: string}) => Promise<GuardrailVerdict|null|undefined>} check
 */

/**
 * @typedef {Object} ExhaustedTurnInfo
 * @property {number} maxTurns
 * @property {number} iterationsUsed
 * @property {Array<MessageRow>} messages
 * @property {string|null} partialOutput
 */

const DEFAULT_SCHEMA_CORRECTION_PREFIX = 'Your previous response did not contain valid JSON for the requested schema';

/**
 * The emitter a session reports to. A Session exposes a structural `{emit}` (a
 * test double or a host wrapper), while the event sinks want a real
 * EventEmitter; this is the single place the two are reconciled.
 * @param {{session?: Session|null}} [arg0]
 * @returns {import('node:events').EventEmitter|null}
 */
export function sessionEmitter({ session } = {}) {
    return /** @type {import('node:events').EventEmitter|null} */ (session?.eventEmitter ?? null);
}

/**
 * The text an appended assistant row carries, or '' for other rows (a tool
 * call, a tool result, a user turn). Used by per-row output guardrails.
 * @param {{m?: MessageRow|null}} [arg0]
 * @returns {string}
 */
export function assistantText({ m } = {}) {
    if (!m || typeof m !== 'object') return '';
    if (m.role !== 'assistant' && m.role !== 'model' && m.type !== 'assistant_message_text') return '';
    const content = m.content ?? m.parts ?? null;
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content
        .map((part) => {
            if (typeof part === 'string') return part;
            const block = /** @type {{type?: string, text?: string}|null|undefined} */ (part);
            return block && block.type === 'text' && typeof block.text === 'string' ? block.text : '';
        })
        .filter(Boolean)
        .join('\n');
}

/**
 * Reports whether a conversation row represents one or more assistant tool calls
 * across all supported provider message shapes.
 * @param {{m?: MessageRow|null}} [arg0]
 * @returns {boolean}
 */
export function isToolCallMessage({ m } = {}) {
    if (!m) return false;
    if (m.type === 'assistant_message_tool' || m.type === 'assistant_tool_call') return true;
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) return true;
    if (m.role === 'model' && Array.isArray(m.parts)
        && m.parts.some((p) => Boolean(p && p.functionCall))) return true;
    if (m.role === 'assistant' && Array.isArray(m.content)
        && m.content.some((b) => Boolean(b && b.type === 'tool_use'))) return true;
    return false;
}

/**
 * Fingerprints every tool call in a message row across all four backend shapes.
 * Used by the autoExtend progress signal: an unseen fingerprint means the model
 * learned something new.
 * @param {{m?: MessageRow|null}} [arg0]
 * @returns {string[]} 12-char hex fingerprints (possibly empty).
 */
export function toolCallFingerprints({ m } = {}) {
    if (!m) return [];
    /**
     * @param {{name?: unknown, args?: unknown}} arg0
     * @returns {string}
     */
    const fp = ({ name, args }) => failureFingerprint({
        action: 'tool',
        input: String(name ?? ''),
        signature: typeof args === 'string' ? args : JSON.stringify(args ?? '')
    });
    if (m.type === 'assistant_message_tool' || m.type === 'assistant_tool_call') {
        return [fp({ name: m.toolName ?? m.name, args: m.content ?? m.arguments })];
    }
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
        return m.tool_calls.map((raw) => {
            const tc = /** @type {{function?: {name?: unknown, arguments?: unknown}, name?: unknown, arguments?: unknown, input?: unknown}|null|undefined} */ (raw);
            return fp({ name: tc?.function?.name ?? tc?.name, args: tc?.function?.arguments ?? tc?.arguments ?? tc?.input });
        });
    }
    if (m.role === 'model' && Array.isArray(m.parts)) {
        return m.parts
            .filter((p) => Boolean(p?.functionCall))
            .map((p) => {
                const fc = /** @type {{name?: unknown, args?: unknown}} */ (p.functionCall);
                return fp({ name: fc.name, args: fc.args });
            });
    }
    if (m.role === 'assistant' && Array.isArray(m.content)) {
        return m.content
            .filter((b) => Boolean(b?.type === 'tool_use'))
            .map((raw) => {
                const b = /** @type {{name?: unknown, input?: unknown}} */ (raw);
                return fp({ name: b.name, args: b.input });
            });
    }
    return [];
}

/**
 * Handles an exhausted turn budget: a user handler may return a controlled
 * output string; a usable partial answer is returned as-is; otherwise the run
 * throws `MaxTurnsExceededError` (whose message IS the MAX_ITERATIONS sentinel
 * so downstream string-prefix guards keep recognising an exhausted run).
 * @param {{session?: Session|null, errorHandlers?: {max_turns?: Function}|null, info: ExhaustedTurnInfo, runCtx: RunContext}} arg0
 * @returns {Promise<string>} controlled or partial output
 */
export async function finishExhausted({ session, errorHandlers, info, runCtx }) {
    /** @param {boolean} handled */
    const emit = (handled) => runCtx.emit({ emitter: sessionEmitter({ session }), name: EVENTS.CLIENT.MAX_TURNS_EXCEEDED, payload: {
        handled,
        maxTurns: info.maxTurns,
        iterationsUsed: info.iterationsUsed
    } });
    const handler = errorHandlers && typeof errorHandlers.max_turns === 'function' ? errorHandlers.max_turns : null;
    if (handler) {
        const out = await handler(info);
        if (typeof out === 'string' && out.length > 0) {
            emit(true);
            return out;
        }
    }
    if (info.partialOutput) {
        emit(true);
        return info.partialOutput;
    }
    emit(false);
    throw new MaxTurnsExceededError({ message: FALLBACK_MESSAGE.MAX_ITERATIONS, options: {
        maxTurns: info.maxTurns,
        iterationsUsed: info.iterationsUsed,
        partialOutput: info.partialOutput
    } });
}

/**
 * Returns the session's exposed tool array, or `null` when absent.
 * @param {{session?: Session|null}} [arg0]
 * @returns {Array<Object>|null}
 */
export function getBackendTools({ session } = {}) {
    return Array.isArray(session?._tools) ? session._tools : null;
}

/**
 * Applies a fallback approval policy to a session without overwriting an
 * existing session-level policy. The session's own `withApproval()` wins; a
 * session without one gets the engine's policy so gated tools work inside
 * DAG/SM/MAA steps too.
 * @template {Session} T
 * @param {{session: T, policy: {callback: Function, timeoutMs?: number}|null|undefined}} arg0 -
 * @returns {T}
 */
export function applyApprovalPolicy({ session, policy }) {
    const target = /** @type {Session} */ (session);
    if (policy && target && !target._approvalPolicy) target._approvalPolicy = policy;
    return session;
}

/**
 * Throws `AbortedError` when `signal` is aborted; returns silently otherwise.
 * Centralized so the loop and every agentic consumer (executor, state machine,
 * discussion) agree.
 * @param {{signal: AbortSignal|null|undefined, message?: string}} arg0 -
 * @returns {void}
 */
export function throwIfAborted({ signal, message = 'Agentic loop aborted.' }) {
    if (signal && signal.aborted) {
        throw new AbortedError({ message, options: { cause: signal.reason } });
    }
}

/**
 * Forwards step text/thought/signature/end deltas onto an orchestrator's own
 * event names.
 * @param {{emit: Function, textEvent: string, thoughtEvent: string, makePayload: (arg0: { content: string }) => Record<string, unknown>, thoughtSignatureEvent?: string, streamEndEvent?: string}} arg0 - (eventName, payload) => void.
 * @returns {(e: StepStreamEvent) => void} the onEvent handler.
 */
export function forwardStreamEvents({ emit, textEvent, thoughtEvent, makePayload, thoughtSignatureEvent, streamEndEvent }) {
    return (e) => {
        if (e?.type === 'text' && e.content) emit({ name: textEvent, payload: makePayload({ content: e.content }) });
        if (e?.type === 'thought' && e.content) emit({ name: thoughtEvent, payload: makePayload({ content: e.content }) });
        if (e?.type === 'thought_signature' && thoughtSignatureEvent) {
            const base = makePayload({ content: '' });
            emit({ name: thoughtSignatureEvent, payload: { ...base, signature: e.signature } });
        }
        if (e?.type === 'stream_end' && streamEndEvent) {
            emit({ name: streamEndEvent, payload: makePayload({ content: '' }) });
        }
    };
}

/**
 * Forwards stream events plus tool lifecycle events (`tool_call_start`,
 * `tool_call_end`) emitted around `executeTools`.
 * @param {{emit: Function, textEvent: string, thoughtEvent: string, toolStartEvent?: string, toolEndEvent?: string, thoughtSignatureEvent?: string, makePayload: (arg0: { content: string }) => Record<string, unknown>}} arg0 - (eventName, payload) => void.
 * @returns {(e: StepStreamEvent) => void} the onEvent handler.
 */
export function forwardToolEvents({ emit, textEvent, thoughtEvent, toolStartEvent, toolEndEvent, thoughtSignatureEvent, makePayload }) {
    const forwardStream = forwardStreamEvents({ emit, textEvent, thoughtEvent, makePayload, thoughtSignatureEvent });
    /** @param {Record<string, unknown>} base */
    const correlation = (base) => {
        /** @type {Record<string, unknown>} */
        const out = {};
        for (const k of ['agent', 'type', 'stepId', 'nodeId', 'turn', 'subagent']) {
            if (base && base[k] !== undefined) out[k] = base[k];
        }
        return out;
    };
    return (e) => {
        if (!e) return;
        if (e.type === 'tool_call_start' && toolStartEvent) {
            const base = makePayload({ content: '' });
            emit({ name: toolStartEvent, payload: { ...correlation(base), name: e.name, args: e.args } });
        } else if (e.type === 'tool_call_end' && toolEndEvent) {
            const base = makePayload({ content: '' });
            emit({ name: toolEndEvent, payload: { ...correlation(base), name: e.name, result: e.result } });
        } else {
            forwardStream(e);
        }
    };
}

/**
 * Used by the executor's per-node verify and the StateMachine's completion gate.
 * Both a criterion and the judge must return a verdict with a boolean
 * `passed`; anything else is a `ConfigurationError` (fail closed, D-2).
 * @param {{ctx: Object, criteria?: Array<Criterion>, judge?: Function|null, judgeOnPass?: boolean, signal?: AbortSignal|null}} arg0 - The context the checks run against.
 * @returns {Promise<Array<{name: string, passed: boolean, evidence: string}>>}
 */
export async function runCriteriaChecks({ ctx, criteria = [], judge = null, judgeOnPass = false, signal = null }) {
    const checks = [];
    for (const crit of criteria) {
        const r = await crit.check(ctx);
        assertVerifyVerdict({ verdict: r, label: `Criterion "${crit.name}"` });
        checks.push({ name: crit.name, passed: r.passed, evidence: r.evidence ?? '' });
    }
    if (judge && (!judgeOnPass || checks.every(x => x.passed))) {
        const j = await judge({ ctx, signal });
        assertVerifyVerdict({ verdict: j, label: 'Judge' });
        checks.push({ name: 'judge', passed: j.passed, evidence: j.evidence ?? '' });
    }
    return checks;
}

/**
 * Runs the steps that are due and returns one settled result per step, in
 * input order.
 * @param {{steps: Array<DueStep>}} arg0 - the steps due this round.
 * @returns {Promise<Array<StepOutcome>>} one settled result per step, in input order.
 */
export async function runDueSteps({ steps }) {
    const settled = await Promise.allSettled(steps.map((s) => s.run()));
    return steps.map((step, i) => ({ step, ...settled[i] }));
}

/**
 * Triggers asynchronous memory distillation without propagating rejections to
 * the caller: errors are logged via the SDK logger, a `memory:distill:error`
 * event is emitted on the session's emitter, and the error is stored on
 * `MemoryManager.lastDistillError`. When a host `reaRun` is supplied, changed
 * errors/rejections are also recorded as best-effort `memory.updated` error
 * records (terminal controller runs ignore late records).
 * @param {{session?: Session|null, messages?: Array<MessageRow>, distillOptions?: Record<string, unknown>, reaRun?: import('./rea/controller.mjs').ReaRun|null}} [arg0]
 * @returns {void}
 */
export function fireAndForgetDistill({ session, messages = [], distillOptions = {}, reaRun = null } = {}) {
    const mm = session?._memoryManager;
    if (!mm) return;
    const manager = /** @type {{ shouldSync: Function, distill: Function, lastDistillError?: unknown }} */ (mm);
    const client = session._memoryClient || session.client || session;
    const emitter = session.eventEmitter ?? null;
    const previousError = manager.lastDistillError;
    /** @param {unknown} error */
    const recordError = (error) => {
        if (!reaRun || typeof reaRun.recordMemoryUpdated !== 'function') return;
        const msg = error && typeof error === 'object' && 'message' in error
            ? /** @type {{message?: unknown}} */ (error).message
            : error;
        const text = typeof msg === 'string' ? msg : String(msg ?? error ?? '');
        try {
            Promise.resolve(reaRun.recordMemoryUpdated({
                update: { kind: 'memory_distill', status: 'error', error: text }
            })).catch(() => {});
        } catch { /* record is best-effort */ }
    };
    Promise.resolve(manager.distill({ messages, client, modelToUse: session.model, options: { ...distillOptions, emitter } }))
        .then(() => {
            if (manager.lastDistillError && manager.lastDistillError !== previousError) {
                recordError(manager.lastDistillError);
            }
        })
        .catch((error) => {
            const msg = error && typeof error === 'object' && 'message' in error
                ? /** @type {{message?: unknown}} */ (error).message
                : error;
            sdkError({ prefix: 'MEMORY', args: [`Unexpected distill rejection: ${msg ?? error}`] });
            recordError(error);
        });
}

/**
 * Fires the memory sync exactly when the manager says these messages should be
 * distilled. The caller owns the "this result was delivered" condition; this
 * helper owns the shared `shouldSync` gate and the distill options shape.
 * When a `reaRun` is supplied and `recordScheduled !== false`, the scheduled
 * update is recorded best-effort on it (callers that already await a scheduled
 * record pass `recordScheduled: false` to avoid duplicates).
 * @param {{session?: Session|null, messages?: Array<MessageRow>, signal?: AbortSignal, runContext?: RunContext, reaRun?: import('./rea/controller.mjs').ReaRun|null, recordScheduled?: boolean}} [arg0]
 * @returns {void}
 */
export function maybeDistill({ session, messages = [], signal, runContext, reaRun = null, recordScheduled = true } = {}) {
    if (session?._memoryManager && session._memoryManager.shouldSync({ messages })) {
        fireAndForgetDistill({ session, messages, distillOptions: { signal, runContext }, reaRun });
        if (reaRun && recordScheduled !== false && typeof reaRun.recordMemoryUpdated === 'function') {
            try {
                Promise.resolve(reaRun.recordMemoryUpdated({
                    update: { kind: 'memory_distill', status: 'scheduled' }
                })).catch(() => {});
            } catch { /* record is best-effort */ }
        }
    }
}

/**
 * Runs one side of the conversation past the guardrails.
 *
 * A `block` rule refuses the run with a typed error; a `warn` rule reports
 * the match and lets the run continue. Either way the match is announced as
 * an event, so a policy decision is always observable.
 *
 * @param {{guardrails: GuardrailRunner, session?: Session|null, phase: 'input'|'output', text: string}} arg0
 * @returns {Promise<void>}
 */
export async function applyGuardrail({ guardrails, session, phase, text }) {
    const verdict = await guardrails.check({ phase, text });
    if (!verdict?.rule) return;
    emitEvent({ emitter: sessionEmitter({ session }), name: EVENTS.GUARDRAIL.TRIPPED, payload: {
        rule: verdict.rule.name,
        phase: verdict.phase,
        action: verdict.rule.action,
        blocked: verdict.blocked
    } });
    if (!verdict.blocked) {
        sdkWarn({ prefix: 'GUARDRAIL', args: [`Guardrail "${verdict.rule.name}" matched on the ${verdict.phase} (${verdict.rule.action}).`] });
        return;
    }
    throw new GuardrailViolationError({
        message: `Guardrail "${verdict.rule.name}" blocked the ${verdict.phase}: ${verdict.message ?? 'the content was refused.'}`,
        options: { rule: verdict.rule, phase: verdict.phase }
    });
}

/**
 * Validates a final assistant deliverable against `session._outputSchema` when
 * configured, emitting `EVENTS.STEP.SCHEMA_VALIDATION_FAILED` and building a
 * corrective prompt on failure.
 * @param {{session?: Session|null, content: string, onEvent?: ((event: Record<string, unknown>) => void)|null, correctionPrefix?: string}} arg0
 * @returns {Promise<{ok: true, content: string} | {ok: false, content: string, correction: string}>}
 */
export async function validateDeliverable({ session, content, onEvent, correctionPrefix = DEFAULT_SCHEMA_CORRECTION_PREFIX }) {
    const schema = session?._outputSchema;
    if (!schema) return { ok: true, content };
    const { describeParseFailure } = await import('./planning/planner-utils.mjs');
    const parsed = extractAndParseJson({
        input: content,
        schema: /** @type {import('../support/json.mjs').SchemaLike} */ (schema),
    });
    if (parsed.success) return { ok: true, content };
    if (onEvent) onEvent({ type: EVENTS.STEP.SCHEMA_VALIDATION_FAILED, error: parsed.error, content });
    return {
        ok: false,
        content: `${FALLBACK_MESSAGE.SCHEMA_VALIDATION} (schema validation failed: ${parsed.error})`,
        correction: `${correctionPrefix} (${describeParseFailure({ parsed })}). Output ONLY the JSON object — no prose, no markdown code fences.`
    };
}

/**
 * The characters a step streamed before it threw, carried outside the error
 * object: a caller's error may be frozen or non-extensible, and annotating it
 * must never turn into a TypeError inside the failure path.
 * @type {WeakMap<object, number>}
 */
export const streamedCharsByError = new WeakMap();

/**
 * The streamed size the drain recorded for this error, or `null` when the error
 * did not come through `drainStepWithHooks` (a synchronous step() throw).
 * @param {{err?: unknown}} [arg0]
 * @returns {number|null}
 */
export function streamedCharsOf({ err } = {}) {
    if (!err || typeof err !== 'object') return null;
    return streamedCharsByError.get(/** @type {object} */ (err)) ?? null;
}

/**
 * Drains a step generator, executes tool requests with hooks/approvals/journal,
 * and aggregates usage across the step's events into `result.usage` so the loop
 * and compaction have real token data.
 * @param {{gen: AsyncGenerator<StepStreamEvent, unknown, unknown>, tools: Array<Object>, onEvent?: Function|null, signal?: AbortSignal|null, emitter?: import('node:events').EventEmitter|null, runContext?: RunContext|null, approval?: {callback: Function, timeoutMs?: number}|null, journal?: import('./journal.mjs').ExecutionJournal|null, boundary?: string|number|null, hooks?: import('../core/hooks.mjs').HookRegistry|null, toolTimeoutMs?: number|null, maxParallelTools?: number|null, spillOutput?: ((arg0: {name: string, content: string}) => Promise<string>)|null, permissionMode?: 'default'|'acceptEdits'|'bypassPermissions', onBeforeTools?: ((arg0: {usage: {prompt_tokens: number, completion_tokens: number, total_tokens: number, cache_creation_input_tokens: number, cache_read_input_tokens: number, reasoning_tokens: number, credits?: Record<string, unknown>, cost_usd?: number}, streamedChars: number}) => void)|null, onToolsCommitted?: ((arg0: {messages: Array<MessageRow>}) => void)|null}} arg0 -
 */
export async function drainStepWithHooks({ gen, tools, onEvent, signal, emitter = null, runContext = null, approval = null, journal = null, boundary = null, hooks = null, toolTimeoutMs = null, maxParallelTools = null, spillOutput = null, permissionMode = 'default', onBeforeTools = null, onToolsCommitted = null }) {
    /** @type {{ prompt_tokens: number, completion_tokens: number, total_tokens: number, cache_creation_input_tokens: number, cache_read_input_tokens: number, reasoning_tokens: number, credits?: Record<string, unknown>, cost_usd?: number }} */
    const usage = {
        prompt_tokens: 0, completion_tokens: 0, total_tokens: 0,
        cache_creation_input_tokens: 0, cache_read_input_tokens: 0, reasoning_tokens: 0
    };
    // B-8: the text streamed before a failure. Usage frames arrive at the end,
    // so a mid-stream disconnect spent this and reported nothing.
    let streamedChars = 0;
    let beforeToolsCalled = false;
    try {
        let result = await gen.next();
        while (!result.done) {
            throwIfAborted({ signal, message: 'Step drain aborted.' });
            const event = result.value;
            const calls = event?.calls ?? [];
            if (event && event.type === 'tool_request') {
                if (!beforeToolsCalled && typeof onBeforeTools === 'function') {
                    beforeToolsCalled = true;
                    usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
                    onBeforeTools({ usage: { ...usage }, streamedChars });
                }
                if (onEvent) {
                    for (const call of calls) {
                        onEvent({ type: EVENTS.STEP.TOOL_CALL_START, name: call.name || call.function?.name || '', args: call.args ?? call.arguments ?? call.input ?? '' });
                    }
                }
                /** @type {Array<{result?: unknown}>} */
                const toolResults = await executeTools({ toolCalls: calls, toolLibrary: tools, signal, emitter, runContext, approval, journal, boundary, hooks, toolTimeoutMs, maxParallelTools, spillOutput, permissionMode });
                let hasToolEndEventError = false;
                /** @type {unknown} */
                let toolEndEventError = null;
                if (onEvent && toolResults) {
                    for (let i = 0; i < calls.length; i++) {
                        const call = calls[i];
                        if (!call) continue;
                        const name = call.name || call.function?.name || '';
                        try {
                            onEvent({ type: EVENTS.STEP.TOOL_CALL_END, name, result: toolResults[i]?.result ?? toolResults[i] });
                        } catch (err) {
                            if (!hasToolEndEventError) {
                                hasToolEndEventError = true;
                                toolEndEventError = err;
                            }
                        }
                    }
                }
                result = await gen.next(toolResults);
                if (hasToolEndEventError) {
                    const committed = /** @type {{messages?: Array<MessageRow>}|null|undefined} */ (result?.value)?.messages;
                    if (Array.isArray(committed)) onToolsCommitted?.({ messages: committed });
                    throw toolEndEventError;
                }
            } else {
                if (event?.type === 'text' && event.content) streamedChars += String(event.content).length;
                if (event?.type === 'quota' && event.data) {
                    usage.prompt_tokens = Math.max(usage.prompt_tokens, event.data.prompt_tokens ?? 0);
                    usage.completion_tokens = Math.max(usage.completion_tokens, event.data.completion_tokens ?? 0);
                    usage.cache_creation_input_tokens = Math.max(usage.cache_creation_input_tokens, event.data.cache_creation_input_tokens ?? 0);
                    usage.cache_read_input_tokens = Math.max(usage.cache_read_input_tokens, event.data.cache_read_input_tokens ?? 0);
                    usage.reasoning_tokens = Math.max(usage.reasoning_tokens, event.data.reasoning_tokens ?? 0);
                    // The cost the backend reported (USD). Absent when the
                    // backend reported none — an unknown cost, never zero.
                    if (typeof event.data.cost_usd === 'number' && Number.isFinite(event.data.cost_usd)) {
                        usage.cost_usd = Math.max(usage.cost_usd ?? 0, event.data.cost_usd);
                    }
                    if (event.data.updated || event.data.spent) usage.credits = event.data;
                }
                if (onEvent && event) onEvent(event);
                result = await gen.next();
            }
        }
        if (onEvent) onEvent({ type: EVENTS.STEP.STREAM_END });
        usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
        return { ...(/** @type {Record<string, unknown>|null|undefined} */ (result.value) || {}), usage };
    } catch (err) {
        // A step that reported usage and then threw still spent it (B1): carry the
        // partial usage on the error so the loop can charge the failed attempt.
        if (err && typeof err === 'object') {
            streamedCharsByError.set(err, streamedChars);
            // A frozen or non-extensible error cannot take the annotation; the map
            // above is what the loop reads, so the estimate still lands (B-8).
            if (Object.isExtensible(err)) {
                const failure = /** @type {{usage?: unknown, streamedChars?: number}} */ (err);
                if (!failure.usage) failure.usage = { ...usage };
                if (failure.streamedChars === undefined) failure.streamedChars = streamedChars;
            }
        }
        throw err;
    } finally {
        try { await gen.return?.(undefined); } catch { /* generator cleanup */ }
    }
}

/**
 * Executes a single agentic step generator, triggering memory distillation when
 * the step completes.
 * @param {{session: Session, messages: Array<MessageRow>, options?: {signal?: AbortSignal, runContext?: RunContext, thoughtSignature?: string|null, forceTextResponse?: boolean, reaRun?: import('./rea/controller.mjs').ReaRun|null}}} arg0 -
 * @returns {AsyncGenerator<StepStreamEvent, unknown, unknown>}
 */
export async function* stepAgentic({ session, messages, options = {} }) {
    throwIfAborted({ signal: options.signal });
    const stepRunCtx = RunContext.child(options.runContext ?? currentRunContext());
    const gen = /** @type {Function} */ (session.step)({ messages: [...messages], options: { ...options, runContext: stepRunCtx } });
    let result = await gen.next();
    while (!result.done) {
        const yielded = yield result.value;
        result = await gen.next(yielded);
    }

    const resultMessages = (result.value && result.value.messages) || messages;
    if (result.value && result.value.done) {
        maybeDistill({
            session,
            messages: resultMessages,
            signal: options.signal,
            runContext: stepRunCtx,
            reaRun: options.reaRun ?? null
        });
    }

    return result.value;
}

/**
 * Returns the default display `{ onEvent }` for runAgenticLoop consumers:
 * thinking via the logger, text/tool deltas to stdout (the first text delta of
 * each turn is prefixed with `Assistant > ` so the answer is labelled exactly
 * once), newline on stream_end. Also surfaces the events it used to drop
 * silently (mid-stream error, truncation, schema failure, content filter,
 * compaction).
 *
 * `stream` adds the granular step-stream logger (`createStreamLogger`): a level
 * string (or `true` = `'debug'`, `false` to disable). Default `'debug'`, so
 * `-v`/`LOG_LEVEL=debug` turns on the full step stream (quota, first_token,
 * finish, …) for every example with no per-example wiring.
 * @param {{also?: Function, stream?: string|boolean}} arg0
 * @returns {{onEvent: (e: StepStreamEvent) => void}}
 */
export function defaultDisplay({ also, stream = 'debug' } = {}) {
    let labeled = false;
    const streamLog = stream ? createStreamLogger({ level: stream === true ? 'debug' : stream }) : null;
    return {
        onEvent: (e) => {
            if (!e) return;
            if (also) also(e);
            if (streamLog) streamLog(e);
            if (e.type === EVENTS.STEP.THOUGHT) log.thinking({ t: e.content });
            else if (e.type === EVENTS.STEP.TEXT) {
                const chunk = String(e.content ?? '');
                if (!labeled && chunk) { log.assistant({ m: '', isStreaming: true }); labeled = true; }
                process.stdout.write(chunk);
            }
            else if (e.type === EVENTS.STEP.TOOL_CALL_START) log.toolCall({ n: e.name, a: e.args });
            else if (e.type === EVENTS.STEP.TOOL_CALL_END) log.toolResult({ n: e.name, r: e.result });
            else if (e.type === EVENTS.STEP.STREAM_END) { if (labeled) { process.stdout.write('\n'); labeled = false; } }
            // Notables the renderer used to drop silently — a mid-stream vendor
            // error, a truncated answer, a schema failure, or a compaction must
            // never be invisible.
            else if (e.type === EVENTS.CLIENT.ERROR) log.error({ m: `stream error (${e.error_type ?? 'unknown'})`, d: e.error_message ?? '' });
            else if (e.type === EVENTS.STEP.SCHEMA_VALIDATION_FAILED) log.warn({ m: `schema validation failed: ${e.error}` });
            else if (e.type === EVENTS.STEP.TRUNCATED) log.warn({ m: 'response truncated by the token limit' });
            else if (e.type === EVENTS.STEP.CONTENT_FILTERED) log.warn({ m: 'response stopped by provider content moderation' });
            else if (e.type === EVENTS.STEP.COMPACTION) log.event({ type: 'compaction', payload: { dropped: e.dropped, summarized: e.summarized } });
        },
    };
}
