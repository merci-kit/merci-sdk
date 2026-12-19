// @ts-check

/**
 * @file Discussion turn execution, parallel rounds, aggregation, replanning, and conclude pipeline.
 * @version 0.12.0
 */
import { extractAndParseJson } from '../support/json.mjs';
import { StateMachine } from './state-machine/machine.mjs';
import {
    throwIfAborted,
    normalizeAgentOutput,
    runDueSteps,
    isSdkFallbackOutput,
    assertUsableOutput,
    assertNotInFlight,
    schemaCorrection,
} from './agentic-core.mjs';
import { runStep } from './step.mjs';
import { normalizeHandoff, merciEnvelope, shouldInheritGoal } from './agent-context.mjs';
import { runDelegationLadder } from './task.mjs';
import { attemptPoolView } from './budget-pool.mjs';
import { isAbortError, ConfigurationError, VerificationError, BudgetExceededError } from '../core/errors.mjs';
import { LIMITS } from '../core/limit-config.mjs';
import { getCircuitBreaker, circuitKey } from '../support/retry-policy.mjs';
import { EVENTS } from '../core/events.mjs';
import {
    isSubstantiveEntry,
    assertAuthorName,
    buildContext,
    commitEntry,
    fallbackCause,
    recordAgentError,
    persistConclusion,
} from './discussion-ledger.mjs';

/** @typedef {import('./discussion-session.mjs').DiscussionSession} DiscussionSession */
/** @typedef {import('./discussion-session.mjs').DiscussionState} DiscussionState */
/** @typedef {import('./discussion-session.mjs').DiscussionContext} DiscussionContext */
/** @typedef {import('./discussion-session.mjs').DiscussionAgent} DiscussionAgent */
/** @typedef {import('./discussion-session.mjs').DiscussionClient} DiscussionClient */
/** @typedef {import('./discussion-session.mjs').GroupSession} GroupSession */
/** @typedef {import('./discussion-session.mjs').LedgerEntry} LedgerEntry */
/** @typedef {import('./discussion-session.mjs').TurnOptions} TurnOptions */
/** @typedef {import('./discussion-session.mjs').VerdictEntry} VerdictEntry */
/** @typedef {import('./discussion-session.mjs').PhaseOptions & {allowPass?: boolean}} DiscussPhaseOptions */
/** @typedef {import('./discussion-session.mjs').ConcludeOptions & {allowPass?: boolean, discuss?: DiscussPhaseOptions, plan?: {tasks?: Array<import('./discussion-session.mjs').DiscussionTask>, context?: Object, sequential?: boolean, allowPass?: boolean}}} ConcludeOptions */
/** @typedef {import('./discussion-session.mjs').SummarizeOption} SummarizeOption */
/** @typedef {import('./agent-context.mjs').AgentContext} AgentContext */

/**
 * Internal turn options extending public TurnOptions with parallel context capture
 * and bounded stateSchema retry tracking.
 * @typedef {TurnOptions & {onContext?: (ctx: AgentContext|null|undefined) => void, _schemaAttempt?: number, _reaRecordActions?: boolean}} InternalTurnOptions
 */

/**
 * Options accepted by `aggregate()`.
 * @typedef {Object} AggregateOptions
 * @property {string} [name]
 * @property {string} [persona]
 * @property {string} [model]
 * @property {string} [provider]
 * @property {DiscussionClient|null} [client]
 * @property {Array<Object>} [tools]
 * @property {Function} [execute]
 * @property {AbortSignal} [signal]
 * @property {Function} [followUp]
 * @property {number} [tail]
 * @property {SummarizeOption} [summarize]
 */

/**
 * Executes a single agent turn (code agent, verified StateMachine turn, or
 * standard/laddered LLM step), validates output/stateSchema/PASS, and commits
 * (or returns when deferred) the resulting ledger entry.
 * @param {{session: DiscussionSession, state: DiscussionState, ctx: DiscussionContext, agent: DiscussionAgent, instruction: string|undefined, type?: string, options?: InternalTurnOptions}} arg0
 * @returns {Promise<LedgerEntry>}
 */
export async function runAgentTurn({ session, state, ctx, agent, instruction, type = 'discussion', options = {} }) {
    throwIfAborted({ signal: options.signal, message: 'Discussion aborted.' });
    const recordAction = options._reaRecordActions !== false
        && session._reaSuppressActions !== true
        && (type === 'discussion' || type === 'revision' || type === 'task');
    const actionType = type === 'revision' ? 'revision' : (type === 'task' ? 'task' : 'agent_turn');
    const action = { type: actionType, agent: agent.name, turn: state.turn, round: state.round };
    if (recordAction) await session._reaBeginAction({ action });
    const tokensBefore = session._usageTokens;
    const usdBefore = session._usageUsd;
    try {
        const entry = await runAgentTurnInner({ session, state, ctx, agent, instruction, type, options });
        if (recordAction) {
            const passed = entry?.error !== true;
            const error = passed
                ? null
                : String(entry?.content ?? '').replace(/^\[error:\s*/, '').replace(/\]\s*$/, '').slice(0, LIMITS.runner_summary_chars);
            await session._reaObserve({
                observation: {
                    actionType,
                    author: agent.name,
                    type,
                    turn: state.turn,
                    round: state.round,
                    passed,
                    error,
                    usage: {
                        total_tokens: Math.max(0, session._usageTokens - tokensBefore),
                        cost_usd: Math.max(0, session._usageUsd - usdBefore)
                    }
                }
            });
        }
        return entry;
    } catch (err) {
        if (recordAction) {
            const message = err instanceof Error ? err.message : String(err);
            await session._reaObserve({
                observation: {
                    actionType,
                    author: agent.name,
                    type,
                    turn: state.turn,
                    round: state.round,
                    passed: false,
                    error: message.slice(0, LIMITS.runner_summary_chars),
                    usage: {
                        total_tokens: Math.max(0, session._usageTokens - tokensBefore),
                        cost_usd: Math.max(0, session._usageUsd - usdBefore)
                    }
                }
            });
        }
        throw err;
    }
}

/**
 * @param {{session: DiscussionSession, state: DiscussionState, ctx: DiscussionContext, agent: DiscussionAgent, instruction: string|undefined, type?: string, options?: InternalTurnOptions}} arg0
 * @returns {Promise<LedgerEntry>}
 */
async function runAgentTurnInner({ session, state, ctx, agent, instruction, type = 'discussion', options = {} }) {
    const { signal, followUp, verify, maxRetries, tail, summarize } = options;
    session._runCtx.emit({ emitter: session, name: EVENTS.DISCUSSION.AGENT_START, payload: { agent: agent.name, type, turn: state.turn } });
    /** @type {string} */
    let content;
    /** @type {string|null} */
    let contentSignature = null;
    try {
        if (agent.execute) {
            const handoff = normalizeHandoff({ handoff: agent.handoff ?? session._handoff });
            const goalClean = !shouldInheritGoal({ ctx: session._agentContext ?? session._objective, handoff });
            const execCtx = goalClean || !session._agentContext ? null : session._agentContext.child();
            options.onContext?.(execCtx);
            // A code agent's own model calls join the attempt ledger only
            // through this view.
            const execClient = ctx.agentOwner({ agent });
            const raw = await agent.execute({
                instruction,
                type,
                signal,
                ledger: [...state.ledger],
                agent: { name: agent.name, persona: agent.persona },
                objective: goalClean ? null : (session._objective ?? null),
                agentContext: execCtx,
                _merci: execCtx ? merciEnvelope({ ctx: execCtx }) : {},
                handoff,
                runContext: session._runCtx,
                client: execClient,
                budgetPool: attemptPoolView({ pool: session._budgetPool }),
            });
            content = normalizeAgentOutput({ raw });
            if (!options.deferred) ctx.commitObjectiveFrom({ ctx: execCtx });
        } else if (verify) {
            const owner = ctx.agentOwner({ agent });
            const turnGoalCleanForVerify = !shouldInheritGoal({ ctx: session._agentContext, handoff: normalizeHandoff({ handoff: agent.handoff ?? session._handoff }) });
            const verifyContext = turnGoalCleanForVerify || !session._agentContext ? undefined : session._agentContext.child();
            options.onContext?.(verifyContext);
            const ledgerText = (await buildContext({ session, state, agent, instruction, tail, summarize, signal }))
                .map((m) => `${m.role}: ${typeof m.content === 'string' ? m.content : JSON.stringify(m.content)}`)
                .join('\n');
            const graph = {
                entry: 'turn',
                nodes: [{
                    id: 'turn',
                    model: agent.model,
                    systemPrompt: agent.persona || null,
                    userPromptTemplate: ledgerText,
                    tools: agent.tools || [],
                    verify,
                    ...(agent.maxIterations ? { maxIterations: agent.maxIterations } : {}),
                }],
                edges: [],
            };
            const sm = new StateMachine({
                graph,
                options: {
                    client: owner,
                    defaultModel: agent.model,
                    journal: session._journal ?? undefined,
                    journalScope: `${session._journalScope}${agent.name}:`,
                    contextProcessors: session._contextProcessors,
                    objective: turnGoalCleanForVerify ? undefined : session._objective ?? undefined,
                    agentContext: verifyContext,
                    handoff: agent.handoff ?? session._handoff ?? null,
                    contract: { maxRetries },
                    approval: session._approvalPolicy,
                    sessionPolicy: session._sessionPolicy,
                    ...(session._budget ? { budget: session._remainingBudget() } : {}),
                    memoryProvider: session._memoryProvider,
                    memoryOptions: session._memoryOptions,
                    todoStore: session._todosStore,
                    todoOptions: session._todosOptions,
                    autoExtend: agent.autoExtend ?? session._autoExtend,
                    errorHandlers: agent.errorHandlers ?? session._errorHandlers,
                },
            });
            sm.on(EVENTS.STATE_MACHINE.NODE_TEXT, (e) => session._runCtx.emit({ emitter: session, name: EVENTS.DISCUSSION.AGENT_TEXT, payload: { agent: agent.name, type, content: e.content } }));
            sm.on(EVENTS.STATE_MACHINE.NODE_THOUGHT, (e) => session._runCtx.emit({ emitter: session, name: EVENTS.DISCUSSION.AGENT_THOUGHT, payload: { agent: agent.name, type, content: e.content } }));
            sm.on(EVENTS.STATE_MACHINE.NODE_THOUGHT_SIGNATURE, (e) => session._runCtx.emit({ emitter: session, name: EVENTS.DISCUSSION.AGENT_THOUGHT_SIGNATURE, payload: { agent: agent.name, type, signature: e.signature } }));
            sm.on(EVENTS.STATE_MACHINE.VERIFY_START, (e) => session._runCtx.emit({ emitter: session, name: EVENTS.DISCUSSION.VERIFY_START, payload: { agent: agent.name, type, ...e } }));
            sm.on(EVENTS.STATE_MACHINE.VERIFY_PASS, (e) => session._runCtx.emit({ emitter: session, name: EVENTS.DISCUSSION.VERIFY_PASS, payload: { agent: agent.name, type, attempt: 0, evidence: e.evidence ?? '', ...e } }));
            sm.on(EVENTS.STATE_MACHINE.VERIFY_FAIL, (e) => session._runCtx.emit({ emitter: session, name: EVENTS.DISCUSSION.VERIFY_FAIL, payload: { agent: agent.name, type, attempt: (e.attempts ?? 1) - 1, evidence: e.evidence ?? '', ...e } }));
            sm.on(EVENTS.STATE_MACHINE.VERIFY_RETRY, (e) => session._runCtx.emit({ emitter: session, name: EVENTS.DISCUSSION.VERIFY_RETRY, payload: { agent: agent.name, type, attempt: e.attempt ?? 0, evidence: e.evidence ?? '', ...e } }));
            await sm.run({ signal, followUp, runContext: session._runCtx });
            session._usageTokens += Number(sm.usageTokens) || 0;
            session._usageUsd += Number(sm.usageUsd) || 0;
            if (!options.deferred) ctx.commitObjectiveFrom({ ctx: verifyContext });
            const nodeOutput = sm.context.get({ k: 'turn' });
            content = nodeOutput === undefined ? sm.toPayloadString() : /** @type {string} */ (nodeOutput);
        } else {
            const owner = ctx.agentOwner({ agent });
            const turnGoalClean = !shouldInheritGoal({ ctx: session._agentContext, handoff: normalizeHandoff({ handoff: agent.handoff ?? session._handoff }) });
            const turnContext = session._agentContext && !turnGoalClean ? session._agentContext.child() : null;
            options.onContext?.(turnContext);
            const history = await buildContext({ session, state, agent, instruction, tail, summarize, signal });
            const exhaustion = session._exhaustionOpts({ agent });
            const hedgeMs = agent.hedgeAfterMs;
            const useLadder = !!agent.fallbackModel || (typeof hedgeMs === 'number' && Number.isFinite(hedgeMs) && hedgeMs > 0);
            const sessionFactory = /** @type {{session: (model: string|undefined) => GroupSession, provider?: string}} */ (/** @type {unknown} */ (owner));
            /** @param {{modelOverride?: string, runSignal?: AbortSignal|null}} arg0 */
            const runTurn = ({ modelOverride, runSignal }) => {
                const model = modelOverride ?? agent.model;
                const turnSession = session._applyPolicies({ session: sessionFactory.session(model), owner });
                return runStep({
                    step: /** @type {import('./step.mjs').Step} */ (/** @type {unknown} */ (agent)),
                    deps: {
                        client: owner,
                        model,
                        session: turnSession,
                        decisionGate: session._decisionGate,
                        journal: session._journal,
                        journalBoundary: `${session._journalScope}${agent.name}:`,
                        contextProcessors: session._contextProcessors,
                        systemPrompt: agent.persona || '',
                        messages: history,
                        tools: agent.tools || [],
                        handoff: normalizeHandoff({ handoff: agent.handoff ?? session._handoff }),
                        agentContext: turnContext,
                        capabilities: {
                            skills: session._skills,
                            skillsPreload: session._skillsPreload,
                            memoryProvider: session._memoryProvider,
                            memoryOptions: session._memoryOptions,
                            todoStore: session._todosStore,
                            todoOptions: session._todosOptions,
                        },
                        approvalPolicy: session._approvalPolicy,
                        sessionPolicy: session._sessionPolicy,
                        // The turn sees the group's remaining budget (the documented
                        // contract). The pool is still the live cap and the pre-call
                        // reservation is what stops a parallel wave from spending the
                        // same remainder twice (E-1).
                        budget: session._remainingBudget(),
                        signal: runSignal,
                        followUp,
                        autoExtend: exhaustion.autoExtend ?? false,
                        errorHandlers: exhaustion.errorHandlers ?? null,
                        maxIterations: agent.maxIterations,
                        sessionId: session._runCtx?.runId ?? null,
                        runContext: session._runCtx,
                        emitter: session,
                        toolEvents: true,
                        events: {
                            text: EVENTS.DISCUSSION.AGENT_TEXT,
                            thought: EVENTS.DISCUSSION.AGENT_THOUGHT,
                            thoughtSignature: EVENTS.DISCUSSION.AGENT_THOUGHT_SIGNATURE,
                            toolStart: EVENTS.DISCUSSION.TOOL_CALL_START,
                            toolEnd: EVENTS.DISCUSSION.TOOL_CALL_END,
                            makePayload: ({ content: payloadContent }) => ({ agent: agent.name, type, content: payloadContent }),
                        },
                    },
                }).then((outcome) => {
                    if (agent.fallbackModel) assertUsableOutput({ text: outcome.result, what: 'agent produced no usable text' });
                    return outcome;
                });
            };
            const ownerProvider = sessionFactory?.provider ?? agent.provider ?? undefined;
            const outcome = useLadder
                ? await runDelegationLadder({
                    profile: /** @type {import('./task.mjs').TaskAgent} */ (/** @type {unknown} */ (agent)),
                    breaker: agent.circuitBreaker ?? getCircuitBreaker({ client: owner, key: circuitKey({ provider: ownerProvider ?? '', model: agent.model ?? '' }) }),
                    provider: ownerProvider,
                    signal,
                    eventEmitter: session,
                    stepRun: session._runCtx,
                    attempt: runTurn,
                })
                : await runTurn({ runSignal: signal });
            content = outcome.result;
            contentSignature = outcome.signature;
            session._usageTokens += Number(outcome.usage?.total_tokens) || 0;
            session._usageUsd += Number(outcome.usage?.cost_usd) || 0;
            if (!options.deferred) ctx.commitObjectiveFrom({ ctx: turnContext });
        }
    } catch (err) {
        if (err instanceof BudgetExceededError) session._reaBudgetObserved = true;
        // A thrown turn still spent tokens: step.mjs attaches the run-level
        // usage to the error (the SM and the DAG charge theirs; this one did not).
        // The whole attempt (`runUsage`), else whatever the error carried.
        // E-2: a budget refusal carries the GROUP total in `err.usage`; charging
        // it adds the spend to itself (60 -> 120 -> 240 ...). A refusal spends
        // nothing, so it is never charged.
        // A pre-call refusal carries the group total in `usage` and no attempt
        // usage; a post-charge failure carries `runUsage` and did spend.
        const errObj = /** @type {{runUsage?: {total_tokens?: number, cost_usd?: number}, usage?: {total_tokens?: number, cost_usd?: number}}|null} */ (err && typeof err === 'object' ? err : null);
        const refused = err instanceof BudgetExceededError && !errObj?.runUsage;
        const charged = refused ? null : (errObj?.runUsage ?? errObj?.usage);
        session._usageTokens += Number(charged?.total_tokens) || 0;
        session._usageUsd += Number(charged?.cost_usd) || 0;
        return recordAgentError({ session, state, name: agent.name, type, err, signal, deferred: options.deferred });
    }
    if (isSdkFallbackOutput({ text: content })) {
        return recordAgentError({ session, state, name: agent.name, type, err: new Error(fallbackCause({ content })), signal, deferred: options.deferred });
    }
    if (!String(content ?? '').trim()) {
        return recordAgentError({ session, state, name: agent.name, type, err: new Error('agent produced no text'), signal, deferred: options.deferred });
    }

    // ponytail: opt-in `stateSchema` validates a content-bearing turn and
    // re-runs it with the violation as feedback, bounded by maxRetries.
    // Judge verdicts (type 'verdict') shape their own JSON and are exempt.
    if (session._stateSchema && type !== 'verdict') {
        const parsed = extractAndParseJson({ input: content });
        const value = parsed.success ? parsed.data : content;
        const { stateSchemaViolation } = await import('./planning/graph-utils.mjs');
        const schemaErr = stateSchemaViolation({ schema: session._stateSchema, value, label: `Agent "${agent.name}"` });
        if (schemaErr) {
            const prior = options._schemaAttempt;
            const attempt = typeof prior === 'number' && Number.isInteger(prior) ? prior : 0;
            const schemaRetries = typeof maxRetries === 'number' && Number.isFinite(maxRetries) && maxRetries > 0
                ? Math.floor(maxRetries)
                : LIMITS.default_retry_limit;
            if (attempt < schemaRetries) {
                const feedback = schemaCorrection({ detail: schemaErr.message });
                session._runCtx.emit({ emitter: session, name: EVENTS.DISCUSSION.VERIFY_RETRY, payload: { agent: agent.name, type, attempt, evidence: feedback } });
                return runAgentTurnInner({
                    session,
                    state,
                    ctx,
                    agent,
                    instruction: `${instruction}\n\nCorrection required: ${feedback}`,
                    type,
                    options: { ...options, _schemaAttempt: attempt + 1, _reaRecordActions: false },
                });
            }
            return recordAgentError({
                session,
                state,
                name: agent.name,
                type,
                err: new VerificationError({ message: `Agent "${agent.name}" output failed stateSchema: ${schemaErr.message}`, options: { evidence: schemaErr.message } }),
                signal,
                deferred: options.deferred,
            });
        }
    }

    if (String(content).trim().toUpperCase() === 'PASS') {
        if (type === 'verdict' || type === 'aggregation') {
            return recordAgentError({ session, state, name: agent.name, type, err: new Error('PASS is not allowed for a ' + type + ' turn'), signal, deferred: options.deferred });
        }
        if (!options.allowPass) {
            return recordAgentError({ session, state, name: agent.name, type, err: new Error('agent passed the turn without allowPass'), signal, deferred: options.deferred });
        }
        /** @type {LedgerEntry} */
        const passEntry = { author: agent.name, content: '[pass]', type, thoughtSignature: null, pass: true };
        return options.deferred ? passEntry : commitEntry({ session, state, entry: passEntry });
    }
    /** @type {LedgerEntry} */
    const entry = { author: agent.name, content, type, thoughtSignature: contentSignature };
    return options.deferred ? entry : commitEntry({ session, state, entry });
}

/**
 * Runs all registered agents concurrently for one discussion round, then
 * commits their entries in registration order and merges parallel objectives.
 * @param {{session: DiscussionSession, state: DiscussionState, ctx: DiscussionContext, instruction: string, opts: TurnOptions}} arg0
 * @returns {Promise<void>}
 */
export async function runParallelTurn({ session, state, ctx, instruction, opts }) {
    /** @type {Array<AgentContext|null|undefined>} */
    const contexts = [];
    const outcomes = await runDueSteps({
        steps: state.agents.map((a) => ({
            key: a.name,
            run: () => runAgentTurn({
                session,
                state,
                ctx,
                agent: a,
                instruction,
                type: 'discussion',
                options: { ...opts, verify: a.verify, deferred: true, onContext: (childCtx) => contexts.push(childCtx) },
            }),
        })),
    });
    const aborted = outcomes.find((r) => r.status === 'rejected' && isAbortError({ err: r.reason, signal: opts.signal }));
    if (aborted) throw aborted.reason;
    for (const r of outcomes) {
        if (r.status === 'fulfilled' && r.value) commitEntry({ session, state, entry: /** @type {LedgerEntry} */ (r.value) });
    }
    ctx.commitParallelObjective({ contexts });
}

/**
 * Synthesizes the discussion (and any verdict) into a final aggregation ledger entry.
 * @param {{session: DiscussionSession, state: DiscussionState, ctx: DiscussionContext, instruction?: string, options?: AggregateOptions}} arg0
 * @returns {Promise<LedgerEntry>}
 */
export async function aggregate({ session, state, ctx, instruction, options = {} }) {
    return ctx.runInContext({
        fn: async () => {
            if (state.agents.length === 0) throw new ConfigurationError({ message: 'No agents in discussion' });
            const aggregatorName = assertAuthorName({ name: options.name, agents: state.agents, fallback: 'Aggregator' });
            const activeLedger = state.ledgerView ?? state.ledger;
            if (!activeLedger.some(isSubstantiveEntry)) {
                const name = aggregatorName;
                const reason = 'No substantive discussion to aggregate.';
                session._runCtx.emit({ emitter: session, name: EVENTS.DISCUSSION.AGENT_ERROR, payload: { agent: name, type: 'aggregation', error: reason, turn: state.turn } });
                return { author: name, content: `[error: ${reason}]`, type: 'aggregation', thoughtSignature: null, error: true };
            }
            const ref = state.agents[0];
            return runAgentTurn({
                session,
                state,
                ctx,
                agent: {
                    name: aggregatorName,
                    persona: options.persona || 'You synthesize diverse inputs into a definitive, comprehensive answer.',
                    model: options.model || ref.model,
                    provider: options.provider || ref.provider,
                    client: options.client ?? ref.client ?? null,
                    tools: options.tools || [],
                    execute: options.execute,
                },
                instruction: `Synthesize the entire discussion and any verdict below into a single final answer.\n\n${instruction || ''}`,
                type: 'aggregation',
                options: { signal: options.signal, followUp: options.followUp, tail: options.tail, summarize: options.summarize },
            });
        },
    });
}

/**
 * Runs a minor revision turn per agent or triggers full per-agent DAG replanning,
 * emitting `discussion:replan`.
 * @param {{session: DiscussionSession, state: DiscussionState, ctx: DiscussionContext, instruction: string, mode?: string, round?: number, tail?: number, signal?: AbortSignal, followUp?: Function, summarize?: SummarizeOption, context?: Object}} arg0
 * @returns {Promise<void>}
 */
export async function replan({ session, state, ctx, instruction, mode = 'minor', round, tail, signal, followUp, summarize, context }) {
    return ctx.runInContext({
        fn: async () => {
            session._runCtx.emit({ emitter: session, name: EVENTS.DISCUSSION.REPLAN, payload: { mode, ...(round != null ? { round } : {}) } });
            if (mode === 'full') {
                await session.planForEach({ instruction, options: { signal, followUp, context } });
                return;
            }
            for (const agent of state.agents) {
                await runAgentTurn({ session, state, ctx, agent, instruction, type: 'revision', options: { tail, signal, followUp, summarize, verify: agent.verify } });
            }
        },
    });
}

/**
 * Full conclude pipeline: optional plan -> discuss -> judge -> (replan -> rediscuss -> judge)* -> aggregate.
 * @param {{session: DiscussionSession, state: DiscussionState, ctx: DiscussionContext, instruction: string, options?: ConcludeOptions}} arg0
 * @returns {Promise<Object>}
 */
export async function conclude({ session, state, ctx, instruction, options = {} }) {
    assertNotInFlight({ flag: state.inFlight, label: 'DiscussionSession.conclude() is already in flight; concurrent runs on one session are not supported.' });
    state.inFlight = true;
    try {
        return await ctx.runInContext({
            fn: async () => {
                if (state.agents.length === 0) throw new ConfigurationError({ message: 'No agents in discussion' });
                const { plan, discuss = {}, judge = {}, aggregate: aggregatePhase = {}, tail, summarize } = options;
                const signal = options.signal;
                const followUp = options.followUp;
                const discussTail = discuss.tail ?? tail;
                const judgeTail = judge.tail ?? tail;
                const aggTail = aggregatePhase.tail ?? tail;
                const discussSummarize = discuss.summarize ?? summarize;
                const judgeSummarize = judge.summarize ?? summarize;
                const aggSummarize = aggregatePhase.summarize ?? summarize;
                const rawRounds = options.maxRounds ?? LIMITS.discuss_max_rounds;
                const maxRounds = Number.isFinite(rawRounds) ? Math.max(1, Math.floor(rawRounds)) : LIMITS.discuss_max_rounds;
                if (rawRounds !== maxRounds) {
                    session._runCtx.emit({
                        emitter: session,
                        name: EVENTS.DISCUSSION.AGENT_ERROR,
                        payload: {
                            agent: 'conclude',
                            type: 'config',
                            error: `maxRounds ${rawRounds} is not a finite integer >= 1 — using ${maxRounds}.`,
                        },
                    });
                }
                const judgeOpts = {
                    asVerdict: true,
                    tail: judgeTail,
                    signal,
                    followUp,
                    summarize: judgeSummarize,
                    model: judge.model,
                    provider: judge.provider,
                    client: judge.client,
                    persona: judge.persona,
                    execute: judge.execute,
                    tools: judge.tools,
                };
                const aggregateOpts = {
                    tail: aggTail,
                    signal,
                    followUp,
                    summarize: aggSummarize,
                    model: aggregatePhase.model,
                    provider: aggregatePhase.provider,
                    client: aggregatePhase.client,
                    persona: aggregatePhase.persona,
                    execute: aggregatePhase.execute,
                    tools: aggregatePhase.tools,
                };
                const sequential = discuss.sequential ?? true;
                const discussAllowPass = discuss.allowPass ?? options.allowPass ?? false;
                const planAllowPass = plan?.allowPass ?? options.allowPass ?? false;

                return await session._reaWithRoot({
                    instruction,
                    objective: instruction,
                    signal: signal ?? null,
                    limits: {
                        maxTurns: discuss.turns ?? LIMITS.discussion_turns,
                        maxRounds
                    },
                    fn: async ({ reaRun, owned }) => {
                        if (owned) {
                            await session._reaSetPlan({
                                plan: {
                                    agents: session._reaPlanAgents(),
                                    maxRounds,
                                    objective: instruction
                                },
                                reason: 'initial'
                            });
                        }
                        /** @type {{score: number, ledger: LedgerEntry[]|null}} */
                        let best = { score: -Infinity, ledger: null };
                        /** @type {VerdictEntry|null} */
                        let verdict = null;

                        /** @param {{v: VerdictEntry}} arg0 */
                        const trackBest = ({ v }) => {
                            if (!state.ledger.some(isSubstantiveEntry)) return;
                            if (Number.isFinite(v.score) && v.score > best.score) best = { score: v.score, ledger: state.ledger.slice() };
                        };

                        try {
                            if (plan?.tasks) {
                                await session.runTasks({ tasks: plan.tasks, signal, followUp, allowPass: planAllowPass, sequential: plan.sequential });
                            } else if (plan) {
                                await session.planForEach({ instruction, options: { context: plan.context, allowPass: planAllowPass, signal, followUp } });
                            }

                            const crossExamine = discuss.instruction
                                ?? 'All arguments are on the table. Rebut the strongest point of each opposing argument and defend your own.';
                            const opened = await ctx.discussLoop({
                                instruction: crossExamine,
                                turns: discuss.turns ?? LIMITS.discussion_turns,
                                sequential,
                                signal,
                                followUp,
                                tail: discussTail,
                                summarize: discussSummarize,
                                termination: discuss.termination,
                                allowPass: discussAllowPass,
                            });
                            if (opened.stopped) {
                                const entry = await session.aggregate({ instruction: aggregatePhase.instruction, options: aggregateOpts });
                                const substantive = isSubstantiveEntry(entry);
                                if (substantive) await persistConclusion({ session, entry });
                                if (owned) {
                                    if (session._reaRequestedStop) {
                                        await session._reaDecide({
                                            signals: { humanStopped: true },
                                            proposal: { kind: 'stop', reason: 'human_stop', verified: false, deliverable: entry?.content ?? '' }
                                        });
                                    } else if (session._reaBudgetObserved) {
                                        await session._reaDecide({
                                            signals: { budgetExceeded: true },
                                            proposal: { kind: 'stop', reason: 'budget', verified: false, deliverable: entry?.content ?? '' }
                                        });
                                    } else if (substantive) {
                                        await session._reaDecide({
                                            signals: { verificationFailed: true },
                                            proposal: { kind: 'stop', reason: 'verification', verified: false, deliverable: entry?.content ?? '' }
                                        });
                                    } else {
                                        await session._reaDecide({
                                            signals: { unrecoverableError: true },
                                            proposal: { kind: 'stop', reason: 'error', verified: false, deliverable: entry?.content ?? '' }
                                        });
                                    }
                                }
                                return {
                                    ...entry,
                                    accepted: false,
                                    error: !substantive,
                                    stopped: true,
                                    stopReason: opened.reason,
                                    verdict: null,
                                };
                            }

                            const minScore = judge.minScore ?? 0;
                            const firstVerdict = /** @type {VerdictEntry} */ (await session.judge({ instruction: judge.instruction, options: judgeOpts }));
                            verdict = firstVerdict;
                            trackBest({ v: firstVerdict });
                            /** @param {{v: VerdictEntry}} arg0 */
                            const accepted = ({ v }) => v.passed === true && Number.isFinite(v.score) && v.score >= minScore;
                            let acceptedState = accepted({ v: firstVerdict });
                            session._runCtx.emit({
                                emitter: session,
                                name: EVENTS.DISCUSSION.JUDGED,
                                payload: { passed: acceptedState, score: firstVerdict.score, revision: firstVerdict.revision, round: 0, reason: firstVerdict.reason },
                            });

                            for (let round = 1; round <= maxRounds && !acceptedState; round++) {
                                if (state.stopRequested) {
                                    session._reaRequestedStop = true;
                                    session._runCtx.emit({ emitter: session, name: EVENTS.DISCUSSION.TERMINATED, payload: { reason: 'operator stop requested', turn: 0 } });
                                    break;
                                }
                                const currentVerdict = /** @type {VerdictEntry} */ (verdict);
                                const mode = currentVerdict.revision === 'full' ? 'full' : 'minor';
                                const feedback = `The judge rejected the current state (score ${currentVerdict.score ?? '?'}/100): ${currentVerdict.reason}\n${mode === 'full' ? 'Re-plan your entire case from scratch' : 'Revise your argument'}, incorporating this feedback.`;
                                await session.replan({ instruction: feedback, mode, round, tail: judgeTail, signal, followUp, summarize: judgeSummarize });
                                let rediscussed;
                                session._reaSuppressActions = true;
                                try {
                                    rediscussed = await ctx.discussLoop({
                                        instruction: 'Re-examine the revised arguments. Press any remaining weaknesses or concede them.',
                                        turns: discuss.turns ?? LIMITS.discussion_turns,
                                        sequential,
                                        signal,
                                        followUp,
                                        tail: discussTail,
                                        summarize: discussSummarize,
                                        termination: discuss.termination,
                                        allowPass: discussAllowPass,
                                    });
                                } finally {
                                    session._reaSuppressActions = false;
                                }
                                if (rediscussed.stopped) break;
                                const nextVerdict = /** @type {VerdictEntry} */ (await session.judge({ instruction: judge.instruction, options: judgeOpts }));
                                verdict = nextVerdict;
                                trackBest({ v: nextVerdict });
                                acceptedState = accepted({ v: nextVerdict });
                                session._runCtx.emit({
                                    emitter: session,
                                    name: EVENTS.DISCUSSION.JUDGED,
                                    payload: { passed: acceptedState, score: nextVerdict.score, revision: nextVerdict.revision, round, reason: nextVerdict.reason },
                                });
                            }

                            const snapshot = best.ledger && best.ledger.length < state.ledger.length ? best.ledger : null;
                            /** @type {LedgerEntry} */
                            let entry;
                            if (snapshot) state.ledgerView = snapshot;
                            try {
                                entry = await session.aggregate({ instruction: aggregatePhase.instruction, options: aggregateOpts });
                            } finally {
                                state.ledgerView = null;
                            }
                            const substantive = isSubstantiveEntry(entry);
                            if (substantive) await persistConclusion({ session, entry });
                            if (owned) {
                                if (session._reaRequestedStop) {
                                    await session._reaDecide({
                                        signals: { humanStopped: true },
                                        proposal: { kind: 'stop', reason: 'human_stop', verified: false, deliverable: entry?.content ?? '' }
                                    });
                                } else if (acceptedState && substantive) {
                                    await session._reaCompleteRun({
                                        reaRun,
                                        deliverable: entry.content,
                                        reason: 'discussion_complete',
                                        verificationContext: { output: entry.content, entry, ledger: state.ledger, session }
                                    });
                                } else if (session._reaBudgetObserved) {
                                    await session._reaDecide({
                                        signals: { budgetExceeded: true },
                                        proposal: { kind: 'stop', reason: 'budget', verified: false, deliverable: entry?.content ?? '' }
                                    });
                                } else if (!substantive || entry.error === true) {
                                    await session._reaDecide({
                                        signals: { unrecoverableError: true },
                                        proposal: { kind: 'stop', reason: 'error', verified: false, deliverable: entry?.content ?? '' }
                                    });
                                } else {
                                    await session._reaDecide({
                                        signals: { verificationFailed: true },
                                        proposal: { kind: 'stop', reason: 'verification', verified: false, deliverable: entry?.content ?? '' }
                                    });
                                }
                            }
                            const finalVerdict = /** @type {VerdictEntry} */ (verdict);
                            return {
                                ...entry,
                                accepted: acceptedState && substantive,
                                error: !substantive,
                                verdict: {
                                    passed: finalVerdict.passed,
                                    score: finalVerdict.score,
                                    revision: finalVerdict.revision,
                                    reason: finalVerdict.reason,
                                },
                            };
                        } catch (err) {
                            if (isAbortError({ err, signal })) throw err;
                            state.ledgerView = null;
                            const message = err instanceof Error
                                ? err.message
                                : /** @type {{message?: string}|null} */ (err && typeof err === 'object' ? err : null)?.message;
                            session._runCtx.emit({ emitter: session, name: EVENTS.DISCUSSION.AGENT_ERROR, payload: { agent: 'conclude', type: 'pipeline', error: message, turn: state.turn } });
                            if (owned) {
                                if (err instanceof BudgetExceededError) session._reaBudgetObserved = true;
                                await session._reaFailRun({ reaRun, error: err, classification: 'discussion_error' });
                            }
                            return {
                                author: 'Aggregator',
                                content: `[error: ${message}]`,
                                type: 'aggregation',
                                thoughtSignature: null,
                                error: true,
                                accepted: false,
                                verdict: verdict ? {
                                    passed: verdict.passed,
                                    score: verdict.score,
                                    revision: verdict.revision,
                                    reason: verdict.reason,
                                } : null,
                            };
                        }
                    }
                });
            },
        });
    } finally {
        state.inFlight = false;
    }
}
