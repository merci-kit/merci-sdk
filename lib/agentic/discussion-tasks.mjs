// @ts-check

/**
 * @file Discussion task DAG execution, per-agent planning, and subagent task/step runners.
 * @version 0.12.0
 */
import { extractAndParseJson } from '../support/json.mjs';
import {
    forwardToolEvents,
    normalizeAgentOutput,
    runDueSteps,
    isSdkFallbackOutput,
    assertUsableOutput,
    assertVerifyVerdict,
} from './agentic-core.mjs';
import { getSpawnRegistry } from './spawn-registry.mjs';
import { applySessionPolicy } from './session-policy.mjs';
import { runTaskChild } from './task.mjs';
import { ensureBudgetPool } from './budget-pool.mjs';
import { CLIENT_VIEW_BASE } from '../support/utils.mjs';
import { isAbortError, ConfigurationError, VerificationError } from '../core/errors.mjs';
import { LIMITS } from '../core/limit-config.mjs';
import { EVENTS } from '../core/events.mjs';
import { commitEntry, pushEntry, fallbackCause, recordAgentError } from './discussion-ledger.mjs';
import { runAgentTurn } from './discussion-turns.mjs';

/** @typedef {import('./discussion-session.mjs').DiscussionSession} DiscussionSession */
/** @typedef {import('./discussion-session.mjs').DiscussionState} DiscussionState */
/** @typedef {import('./discussion-session.mjs').DiscussionContext} DiscussionContext */
/** @typedef {import('./discussion-session.mjs').DiscussionAgent} DiscussionAgent */
/** @typedef {import('./discussion-session.mjs').DiscussionTask} DiscussionTask */
/** @typedef {import('./discussion-session.mjs').PlannedStep} PlannedStep */
/** @typedef {import('./discussion-session.mjs').LedgerEntry} LedgerEntry */
/** @typedef {import('./task.mjs').TaskSession} TaskSession */
/** @typedef {import('./task.mjs').TaskAgent} TaskAgent */
/** @typedef {import('./task.mjs').TaskRunOptions} TaskRunOptions */

/**
 * Executes a dependency-ordered task list (either sequentially or in parallel
 * ready-waves), committing each task's result to the shared ledger.
 * @param {{session: DiscussionSession, state: DiscussionState, ctx: DiscussionContext, tasks: Array<Object>, signal?: AbortSignal, followUp?: Function, allowPass?: boolean, sequential?: boolean}} arg0
 * @returns {Promise<void>}
 */
export async function runTasks({ session, state, ctx, tasks, signal, followUp, allowPass = false, sequential = false }) {
    return ctx.runInContext({
        fn: async () => {
            if (!tasks || tasks.length === 0) return;
            const taskList = /** @type {Array<DiscussionTask>} */ (tasks);
            /** @type {Set<string>} */
            const seen = new Set();
            for (const t of taskList) {
                if (seen.has(t.title)) {
                    throw new ConfigurationError({ message: `runTasks: duplicate task title "${t.title}"` });
                }
                seen.add(t.title);
            }
            const titles = new Set(taskList.map((t) => t.title));
            for (const t of taskList) {
                for (const dep of t.dependsOn ?? []) {
                    if (!titles.has(dep)) {
                        session._runCtx.emit({
                            emitter: session,
                            name: EVENTS.DISCUSSION.AGENT_ERROR,
                            payload: {
                                agent: t.title,
                                type: 'task',
                                error: `Task "${t.title}" depends on unknown task "${dep}" — dependency ignored.`,
                            },
                        });
                    }
                }
            }
            const byTitle = new Map(taskList.map((t) => [t.title, t]));
            const steps = taskList.map((t) => ({ id: t.title, dependencies: t.dependsOn || [] }));
            const { sortDagNodes } = await import('./planning/graph-utils.mjs');
            const order = sortDagNodes({ steps });
            session._runCtx.emit({ emitter: session, name: EVENTS.DISCUSSION.DAG_ORDER, payload: { order, taskCount: taskList.length } });

            /** @type {Set<string>} */
            const failed = new Set();

            /**
             * @param {{task: DiscussionTask}} arg0
             * @returns {boolean}
             */
            const skipIfDepFailed = ({ task }) => {
                const failedDep = (task.dependsOn ?? []).find((d) => failed.has(d));
                if (!failedDep) return false;
                const author = task.assignee ?? task.subagent_type ?? task.title;
                session._runCtx.emit({
                    emitter: session,
                    name: EVENTS.DISCUSSION.AGENT_ERROR,
                    payload: {
                        agent: author,
                        type: 'task',
                        error: `Task "${task.title}" skipped: dependency "${failedDep}" failed.`,
                        turn: state.turn,
                    },
                });
                pushEntry({ session, state, entry: { author, content: `[error: dependency "${failedDep}" failed]`, type: 'task', thoughtSignature: null } });
                failed.add(task.title);
                return true;
            };

            /**
             * @param {{task: DiscussionTask, deferred: boolean}} arg0
             * @returns {Promise<LedgerEntry|undefined>}
             */
            const runOne = ({ task, deferred }) => (task.subagent_type
                ? runSubagentTask({ session, state, task, signal, followUp, allowPass, deferred })
                : runAgentTurnForTask({ session, state, ctx, task, signal, followUp, allowPass, deferred }));

            /**
             * @param {{title: string, entry: LedgerEntry|undefined}} arg0
             * @returns {void}
             */
            const markFailed = ({ title, entry }) => {
                if (!entry || String(entry.content ?? '').startsWith('[error:')) failed.add(title);
            };

            if (sequential) {
                for (const title of order) {
                    const task = byTitle.get(title);
                    if (!task || skipIfDepFailed({ task })) continue;
                    const [taskOutcome] = await runDueSteps({ steps: [{ key: task.title, run: () => runOne({ task, deferred: false }) }] });
                    if (taskOutcome.status === 'rejected') throw taskOutcome.reason;
                    markFailed({ title: task.title, entry: /** @type {LedgerEntry|undefined} */ (taskOutcome.value) });
                }
                return;
            }

            const remaining = new Set(taskList.map((t) => t.title));
            while (remaining.size > 0) {
                const due = taskList.filter((t) => remaining.has(t.title)
                    && (t.dependsOn ?? []).every((d) => !remaining.has(d) || !byTitle.has(d)));
                if (due.length === 0) break;

                /** @type {DiscussionTask[]} */
                const runnable = [];
                for (const task of due) {
                    remaining.delete(task.title);
                    if (!skipIfDepFailed({ task })) runnable.push(task);
                }
                if (runnable.length === 0) continue;
                const outcomes = await runDueSteps({
                    steps: runnable.map((task) => ({
                        key: task.title,
                        run: () => runOne({ task, deferred: true }),
                    })),
                });
                const aborted = outcomes.find((r) => r.status === 'rejected' && isAbortError({ err: r.reason, signal }));
                if (aborted) throw aborted.reason;
                for (let i = 0; i < outcomes.length; i++) {
                    const r = outcomes[i];
                    if (r.status === 'rejected') throw r.reason;
                    const entry = /** @type {LedgerEntry|undefined} */ (r.value);
                    if (entry) commitEntry({ session, state, entry });
                    markFailed({ title: runnable[i].title, entry });
                }
            }
        },
    });
}

/**
 * Resolves the task's assignee (explicit or via `ctx.decideAssignee`) and runs
 * the assigned discussion agent's turn.
 * @param {{session: DiscussionSession, state: DiscussionState, ctx: DiscussionContext, task: DiscussionTask, signal?: AbortSignal, followUp?: Function, allowPass?: boolean, deferred?: boolean}} arg0
 * @returns {Promise<LedgerEntry>}
 */
export async function runAgentTurnForTask({ session, state, ctx, task, signal, followUp, allowPass = false, deferred = false }) {
    const assignee = task.assignee ?? await ctx.decideAssignee({ task, signal });
    if (!assignee) {
        const error = `Task "${task.title}" has no assignee or subagent_type.`;
        session._runCtx.emit({ emitter: session, name: EVENTS.DISCUSSION.AGENT_ERROR, payload: { agent: task.title, type: 'task', error, turn: state.turn } });
        /** @type {LedgerEntry} */
        const entry = { author: task.title, content: `[error: ${error}]`, type: 'task', thoughtSignature: null };
        return deferred ? entry : pushEntry({ session, state, entry });
    }
    const agent = state.agents.find((a) => a.name === assignee);
    if (!agent) {
        const error = `No agent named "${assignee}"`;
        session._runCtx.emit({ emitter: session, name: EVENTS.DISCUSSION.AGENT_ERROR, payload: { agent: assignee, type: 'task', error, turn: state.turn } });
        /** @type {LedgerEntry} */
        const entry = { author: assignee, content: `[error: ${error}]`, type: 'task', thoughtSignature: null };
        return deferred ? entry : pushEntry({ session, state, entry });
    }
    return await runAgentTurn({
        session,
        state,
        ctx,
        agent,
        instruction: task.description,
        type: 'task',
        options: {
            signal,
            followUp,
            verify: task.verify ?? agent.verify,
            maxRetries: task.maxRetries,
            allowPass,
            deferred,
        },
    });
}

/**
 * Plans and validates a DAG for every registered agent before executing each
 * agent's steps on isolated subagent contexts.
 * @param {{session: DiscussionSession, state: DiscussionState, ctx: DiscussionContext, instruction: string, options?: {model?: string, context?: Object, allowPass?: boolean, signal?: AbortSignal, followUp?: Function}}} arg0
 * @returns {Promise<void>}
 */
export async function planForEach({ session, state, ctx, instruction, options = {} }) {
    return ctx.runInContext({
        fn: async () => {
            if (state.agents.length === 0) throw new ConfigurationError({ message: 'No agents in discussion' });
            const [{ WorkflowPlanner }, { Plan }, { sortDagNodes, validateTemplateRefs, interpolateTemplate }] = await Promise.all([
                import('./planning/planner.mjs'),
                import('./planning/plan.mjs'),
                import('./planning/graph-utils.mjs'),
            ]);
            const allowPass = options.allowPass === true;
            const planner = new WorkflowPlanner({ options: { client: session.client, model: options.model ?? state.agents[0].model } });
            // C8: every agent's plan is planned and validated BEFORE any step runs. The old
            // loop warned on an unknown dependency and carried on, so a dependent ran with
            // an `[UNRESOLVED: …]` reference — and in a multi-agent group the first agent
            // had already spent its turns when the second agent's plan turned out invalid.
            /** @type {Array<{agent: DiscussionAgent, steps: Array<PlannedStep>, order: string[]}>} */
            const prepared = [];
            for (const agent of state.agents) {
                const plan = await planner.plan({
                    objective: `${instruction}\n\nAssignment for "${agent.name}": ${agent.persona ?? ''}`.trim(),
                    availableTools: [],
                    signal: options.signal ?? null,
                });
                const steps = plan.steps ?? [];
                /** @type {Array<PlannedStep>} */
                let validated;
                try {
                    validated = /** @type {Array<PlannedStep>} */ (/** @type {unknown} */ (Plan.fromDag({ steps, objective: instruction }).toDag().steps));
                    const { unknown } = validateTemplateRefs({ steps: validated, contextRoots: ['context', ...Object.keys(options.context ?? {})] });
                    if (unknown.length > 0) {
                        throw new ConfigurationError({ message: `Unknown template reference(s): ${unknown.map((u) => `'{{${u.expr}}}' in step '${u.stepId}'`).join(', ')}` });
                    }
                } catch (error) {
                    throw new ConfigurationError({ message: `planForEach: agent "${agent.name}" planned an invalid DAG — ${/** @type {Error} */ (error).message}` });
                }
                const order = sortDagNodes({ steps: validated.map((s) => ({ id: s.id, dependencies: s.dependencies ?? [] })) });
                prepared.push({ agent, steps: validated, order });
            }

            for (const { agent, steps, order } of prepared) {
                session._runCtx.emit({ emitter: session, name: EVENTS.DISCUSSION.DAG_ORDER, payload: { order, taskCount: steps.length, agent: agent.name } });

                /** @type {Record<string, {output: string}>} */
                const outputs = {};
                /** @type {Set<string>} */
                const failedSteps = new Set();
                for (const id of order) {
                    const step = steps.find((s) => s.id === id);
                    if (!step) continue;
                    const failedDep = (step.dependencies ?? []).find((d) => failedSteps.has(d));
                    if (failedDep) {
                        session._runCtx.emit({
                            emitter: session,
                            name: EVENTS.DISCUSSION.AGENT_ERROR,
                            payload: {
                                agent: agent.name,
                                type: 'task',
                                error: `Planned step "${id}" skipped: dependency "${failedDep}" failed.`,
                                turn: state.turn,
                            },
                        });
                        pushEntry({ session, state, entry: { author: agent.name, content: `[error: dependency "${failedDep}" failed]`, type: 'task', thoughtSignature: null } });
                        failedSteps.add(id);
                        continue;
                    }
                    const prompt = interpolateTemplate({
                        template: step.userPromptTemplate ?? '',
                        outputs,
                        stepId: step.id,
                        emitter: session,
                        context: /** @type {Record<string, unknown>} */ (options.context ?? {}),
                    });
                    const [stepOutcome] = await runDueSteps({
                        steps: [{
                            key: step.id,
                            run: () => runSubagentStep({ session, state, agent, step, prompt, signal: options.signal, followUp: options.followUp, allowPass }),
                        }],
                    });
                    if (stepOutcome.status === 'rejected') throw stepOutcome.reason;
                    const { content, failed } = /** @type {{content?: string|null, failed?: boolean}} */ (stepOutcome.value);
                    if (failed) {
                        failedSteps.add(id);
                    } else if (content !== null && content !== undefined) {
                        outputs[step.id] = { output: content };
                    }
                }
            }
        },
    });
}

/**
 * Builds the synthetic parent session object passed to `runTaskChild`, sharing
 * one spawn tree and linking the child budget pool to the group's ledger.
 * @param {{session: DiscussionSession, state: DiscussionState}} arg0
 * @returns {TaskSession}
 */
export function taskParentSession({ session, state }) {
    const ref = state.agents[0];
    const baseClient = (/** @type {Record<symbol, Object|null|undefined>} */ (/** @type {unknown} */ (session.client)))?.[CLIENT_VIEW_BASE] ?? session.client;
    const parent = {
        // The base client, never the runner's view: a task child then gets a
        // capped pool from `_budget` below, not the attempt's report ledger.
        client: baseClient,
        model: ref?.model ?? null,
        provider: ref?.provider ?? null,
        sessionId: session._runCtx?.runId ?? null,
        _sessionRunCtx: session._runCtx,
        _taskDepth: 0,
        // Every task in this discussion counts against the same tree (D9).
        _spawnTree: (state.spawnTree ??= { root: session._runCtx?.runId ?? null, count: 0 }),
        _agentContext: session._agentContext,
        _retryPolicy: session._retryPolicy,
        _headerTimeoutMs: null,
        _maxElapsedMs: null,
        _approvalPolicy: session._approvalPolicy,
        _budget: /** @type {{maxTotalTokens?: number, maxBudgetUsd?: number}|null} */ (null),
        _streamTimeoutPolicy: session._streamTimeoutPolicy,
        _lastStepMessages: null,
        _journal: session._journal,
        _journalScope: session._journalScope,
    };
    applySessionPolicy({ session: parent, policy: session._sessionPolicy });
    // The policy carries what the group has left, not the cap again. The
    // child pool is parented to the group ledger, so its spend is enforced
    // once and reported once (E-1).
    parent._budget = session._remainingBudget();
    ensureBudgetPool({ session: parent, parent: session._budgetPool });
    return /** @type {TaskSession} */ (/** @type {unknown} */ (parent));
}

/**
 * Runs a task backed by a registered subagent profile (`task.subagent_type`),
 * applying output guards, stateSchema, and task.verify with bounded retries.
 * @param {{session: DiscussionSession, state: DiscussionState, task: DiscussionTask, signal?: AbortSignal, followUp?: Function, allowPass?: boolean, deferred?: boolean}} arg0
 * @returns {Promise<LedgerEntry|undefined>}
 */
export async function runSubagentTask({ session, state, task, signal, followUp, allowPass = false, deferred = false }) {
    const subagentType = String(task.subagent_type ?? '');
    const profile = session.client ? getSpawnRegistry({ client: session.client }).agents?.get(subagentType) : undefined;
    if (!profile) {
        session._runCtx.emit({ emitter: session, name: EVENTS.DISCUSSION.AGENT_ERROR, payload: { agent: subagentType, type: 'task', error: `No subagent profile "${subagentType}"`, turn: state.turn } });
        /** @type {LedgerEntry} */
        const entry = { author: subagentType, content: `[error: No subagent profile "${subagentType}"]`, type: 'task', thoughtSignature: null };
        return deferred ? entry : pushEntry({ session, state, entry });
    }
    session._runCtx.emit({ emitter: session, name: EVENTS.DISCUSSION.AGENT_START, payload: { agent: subagentType, type: 'task', turn: state.turn } });
    const desc = task.description ?? '';
    const args = { description: desc, prompt: desc, subagent_type: subagentType };
    const parent = taskParentSession({ session, state });
    /** @param {Object} result */
    const guardOutput = (result) => {
        const text = /** @type {string|null|undefined} */ (/** @type {unknown} */ (result));
        return /** @type {Object} */ (/** @type {unknown} */ (assertUsableOutput({
            text,
            what: isSdkFallbackOutput({ text: text ?? '' }) ? fallbackCause({ content: text ?? '' }) : 'subagent produced no text',
        })));
    };
    const attempts = typeof task.maxRetries === 'number' && Number.isFinite(task.maxRetries) && task.maxRetries > 0
        ? Math.floor(task.maxRetries) + 1
        : (profile.execute
            ? 1
            : (session._stateSchema || typeof task.verify === 'function' ? LIMITS.default_retry_limit + 1 : 1));
    let schemaFeedback = '';
    for (let attempt = 0; attempt < attempts; attempt++) {
        /** @type {string} */
        let content;
        try {
            const raw = await runTaskChild({
                session: parent,
                profile,
                args: { ...args, prompt: `${args.prompt}${schemaFeedback}` },
                signal,
                eventEmitter: session,
                stepRun: session._runCtx,
                guardOutput,
                runOptions: /** @type {TaskRunOptions} */ (/** @type {unknown} */ ({ followUp, ...session._exhaustionOpts({ agent: profile }) })),
                onChildEvent: forwardToolEvents({
                    emit: /** @param {{name: string, payload: Record<string, unknown>}} ev */ ({ name, payload }) => session._runCtx.emit({ emitter: session, name, payload }),
                    textEvent: EVENTS.DISCUSSION.AGENT_TEXT,
                    thoughtEvent: EVENTS.DISCUSSION.AGENT_THOUGHT,
                    toolStartEvent: EVENTS.DISCUSSION.TOOL_CALL_START,
                    toolEndEvent: EVENTS.DISCUSSION.TOOL_CALL_END,
                    thoughtSignatureEvent: EVENTS.DISCUSSION.AGENT_THOUGHT_SIGNATURE,
                    makePayload: ({ content: payloadContent }) => ({ agent: subagentType, type: 'task', content: payloadContent, turn: state.turn }),
                }),
            });
            content = normalizeAgentOutput({ raw });
        } catch (err) {
            return recordAgentError({ session, state, name: subagentType, type: 'task', err, signal, deferred });
        }
        if (String(content).trim().toUpperCase() === 'PASS') {
            if (!allowPass) {
                return recordAgentError({ session, state, name: subagentType, type: 'task', err: new Error('subagent passed the stage without allowPass'), signal, deferred });
            }
            /** @type {LedgerEntry} */
            const passEntry = { author: subagentType, content: '[pass]', type: 'task', thoughtSignature: null, pass: true };
            return deferred ? passEntry : commitEntry({ session, state, entry: passEntry });
        }
        /** @type {Error|null} */
        let schemaErr = null;
        if (session._stateSchema) {
            const parsed = extractAndParseJson({ input: content });
            const { stateSchemaViolation } = await import('./planning/graph-utils.mjs');
            schemaErr = stateSchemaViolation({ schema: session._stateSchema, value: parsed.success ? parsed.data : content, label: `Task "${subagentType}"` });
        }
        if (task.verify || schemaErr) {
            /** @type {{passed?: boolean, evidence?: string}} */
            let verdict;
            if (task.verify) {
                try {
                    verdict = await task.verify(content);
                } catch (verifyErr) {
                    if (isAbortError({ err: verifyErr, signal })) throw verifyErr;
                    const msg = verifyErr instanceof Error
                        ? verifyErr.message
                        : String(/** @type {{message?: unknown}|null} */ (verifyErr && typeof verifyErr === 'object' ? verifyErr : null)?.message ?? verifyErr);
                    verdict = { passed: false, evidence: msg };
                }
            } else {
                verdict = { passed: true };
            }
            assertVerifyVerdict({ verdict, label: `Task "${subagentType}"` });
            if (schemaErr || !verdict?.passed) {
                if (attempt < attempts - 1) {
                    if (schemaErr) schemaFeedback = `\n\nCorrection required: your previous output did not match the required stateSchema: ${schemaErr.message}. Return output matching the schema.`;
                    else schemaFeedback = `\n\nCorrection required: your previous output failed verification: ${verdict?.evidence ?? 'no evidence'}. Revise it and return a corrected result.`;
                    continue;
                }
                const evidence = schemaErr ? schemaErr.message : (verdict?.evidence ?? 'no evidence');
                return recordAgentError({
                    session,
                    state,
                    name: subagentType,
                    type: 'task',
                    err: new VerificationError({
                        message: schemaErr ? `subagent stage failed stateSchema: ${schemaErr.message}` : `subagent stage failed verification: ${evidence}`,
                        options: { evidence },
                    }),
                    signal,
                    deferred,
                });
            }
        }
        /** @type {LedgerEntry} */
        const entry = { author: subagentType, content, type: 'task', thoughtSignature: null };
        return deferred ? entry : commitEntry({ session, state, entry });
    }
    return undefined;
}

/**
 * Runs a single planned DAG step for an agent in an isolated subagent child session.
 * @param {{session: DiscussionSession, state: DiscussionState, agent: DiscussionAgent, step: PlannedStep, prompt: string, signal?: AbortSignal, followUp?: Function, allowPass?: boolean}} arg0
 * @returns {Promise<{content: string|null, failed: boolean}>}
 */
export async function runSubagentStep({ session, state, agent, step, prompt, signal, followUp, allowPass = false }) {
    session._runCtx.emit({ emitter: session, name: EVENTS.DISCUSSION.AGENT_START, payload: { agent: agent.name, type: 'task', turn: state.turn } });
    const profile = /** @type {TaskAgent} */ (/** @type {unknown} */ ({
        name: agent.name,
        model: agent.model,
        provider: agent.provider ?? null,
        client: agent.client ?? null,
        systemPrompt: step.systemPrompt ?? agent.persona ?? null,
        tools: [...(agent.tools ?? []), ...(step.tools ?? [])],
        maxIterations: step.maxIterations ?? agent.maxIterations,
        execute: agent.execute,
        handoff: agent.handoff ?? session._handoff,
        fallbackModel: step.fallbackModel ?? agent.fallbackModel,
        hedgeAfterMs: step.hedgeAfterMs ?? agent.hedgeAfterMs,
        timeoutMs: step.timeoutMs ?? agent.timeoutMs,
        maxElapsedMs: step.maxElapsedMs ?? agent.maxElapsedMs,
        circuitBreaker: step.circuitBreaker ?? agent.circuitBreaker,
        retryPolicy: step.retryPolicy ?? agent.retryPolicy,
    }));
    const parent = taskParentSession({ session, state });
    /** @param {Object} result */
    const guardOutput = (result) => {
        const text = /** @type {string|null|undefined} */ (/** @type {unknown} */ (result));
        return /** @type {Object} */ (/** @type {unknown} */ (assertUsableOutput({
            text,
            what: isSdkFallbackOutput({ text: text ?? '' }) ? fallbackCause({ content: text ?? '' }) : 'planned step produced no text',
        })));
    };
    /** @type {string} */
    let content;
    try {
        const raw = await runTaskChild({
            session: parent,
            profile,
            args: { description: prompt, prompt, subagent_type: agent.name },
            signal,
            eventEmitter: session,
            stepRun: session._runCtx,
            guardOutput,
            onChildEvent: forwardToolEvents({
                emit: /** @param {{name: string, payload: Record<string, unknown>}} ev */ ({ name, payload }) => session._runCtx.emit({ emitter: session, name, payload }),
                textEvent: EVENTS.DISCUSSION.AGENT_TEXT,
                thoughtEvent: EVENTS.DISCUSSION.AGENT_THOUGHT,
                toolStartEvent: EVENTS.DISCUSSION.TOOL_CALL_START,
                toolEndEvent: EVENTS.DISCUSSION.TOOL_CALL_END,
                thoughtSignatureEvent: EVENTS.DISCUSSION.AGENT_THOUGHT_SIGNATURE,
                makePayload: ({ content: payloadContent }) => ({ agent: agent.name, type: 'task', content: payloadContent, turn: state.turn }),
            }),
            runOptions: /** @type {TaskRunOptions} */ (/** @type {unknown} */ ({
                followUp,
                ...session._exhaustionOpts({
                    agent: {
                        autoExtend: step.autoExtend ?? agent.autoExtend,
                        errorHandlers: step.errorHandlers ?? agent.errorHandlers,
                    },
                }),
            })),
        });
        content = normalizeAgentOutput({ raw });
    } catch (err) {
        recordAgentError({ session, state, name: agent.name, type: 'task', err, signal });
        return { content: null, failed: true };
    }
    if (String(content).trim().toUpperCase() === 'PASS') {
        if (!allowPass) {
            recordAgentError({ session, state, name: agent.name, type: 'task', err: new Error('planned step passed without allowPass'), signal });
            return { content: null, failed: true };
        }
        commitEntry({ session, state, entry: { author: agent.name, content: '[pass]', type: 'task', thoughtSignature: null, pass: true } });
        return { content: null, failed: false };
    }
    commitEntry({ session, state, entry: { author: agent.name, content, type: 'task', thoughtSignature: null } });
    return { content, failed: false };
}
