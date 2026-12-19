// @ts-check
/**
 * @file Execution-loop cluster of WorkflowExecutor.
 * @version 0.12.0
 *
 * @description
 * Runs the DAG wave scheduler (`executeUnlocked`), bounded concurrency worker
 * pool, per-step timeout wrapper, deferred evaluation draining, todo store
 * mirroring, opt-in knowledge write-back, and step output/error recording.
 * Executor state lives on `host`.
 */
import { extractAndParseJson } from '../../support/json.mjs';
import { sdkLog, sdkWarn, sdkError, safeStringify } from '../../support/utils.mjs';
import { LIMITS } from '../../core/limit-config.mjs';
import { stringifyTemplateValue, assertStateSchema } from './graph-utils.mjs';
import { TodoComponent } from '../todos/component.mjs';
import { AgentContext } from '../agent-context.mjs';
import { normalizeObjectivePolicy } from '../objective.mjs';
import { runDueSteps, fallbackKind, throwIfAborted } from '../agentic-core.mjs';
import { RetryLedger, failureFingerprint, classifyFailure } from '../loops/policy.mjs';
import { ExecutionJournal } from '../journal.mjs';
import { BudgetExceededError, ConfigurationError, isAbortError, GraphError, OrchestrationFailedError, OrchestrationExhaustedError, VerificationError } from '../../core/errors.mjs';
import { EVENTS, RunContext, emitEvent, runWithRunContext } from '../../core/events.mjs';
import { danglingDependencies, decisionStepVerdict, decisionTokensOf } from './executor-helpers.mjs';
import { rememberSessionRows, warnLostStepFunctions } from './executor-session.mjs';
import { validateStepTemplates, cleanOutputs, evaluatePlan, applyReplan, requeueStep, planProgress, planSnapshot } from './executor-plan.mjs';
import { resolveEngineReaRunOptions, recordEngineReaFailure } from '../rea/chat-adapter.mjs';
import { createReaRun } from '../rea/controller.mjs';
import { assertRestorableGates, claimReplan } from './executor-intake.mjs';

/** @typedef {import('./executor.mjs').WorkflowExecutor} WorkflowExecutor */
/** @typedef {import('./executor.mjs').WorkflowStep} WorkflowStep */
/** @typedef {import('./executor.mjs').WorkflowOutput} WorkflowOutput */
/** @typedef {import('./executor.mjs').ExecutorPlanner} ExecutorPlanner */
/** @typedef {import('./executor.mjs').StepEvaluator} StepEvaluator */
/** @typedef {import('./executor.mjs').StepVerdict} StepVerdict */
/** @typedef {import('../agentic-core.mjs').DueStep} DueStep */
/** @typedef {import('../agentic-core.mjs').StepOutcome} StepOutcome */
/** @typedef {(arg0: {instance: unknown, host: WorkflowExecutor}) => void} UsageBinder */
/** @typedef {(arg0: {host: WorkflowExecutor, tokens: number}) => void} TokenRecorder */

/**
 * Runs due steps with an optional concurrency cap, preserving input order in
 * the settled results.
 * @param {{steps: Array<DueStep>, limit: number|null}} arg0
 * @returns {Promise<Array<StepOutcome>>}
 */
export async function runDueStepsBounded({ steps, limit }) {
    if (!limit || limit <= 0 || steps.length <= limit) return runDueSteps({ steps });
    /** @type {Array<StepOutcome>} */
    const results = new Array(steps.length);
    let next = 0;
    const worker = async () => {
        while (next < steps.length) {
            const i = next++;
            try {
                results[i] = { step: steps[i], status: 'fulfilled', value: await steps[i].run() };
            } catch (reason) {
                results[i] = { step: steps[i], status: 'rejected', reason };
            }
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, steps.length) }, worker));
    return results;
}

/**
 * Binds usage accounting, invokes `applyReplan`, and charges any decision-gate
 * tokens to the workflow cap.
 * @param {{host: WorkflowExecutor, node: WorkflowStep, reason: string|undefined, planner: {replan: Function}, bindUsage?: UsageBinder|null, recordTokens?: TokenRecorder|null}} arg0
 * @returns {Promise<{retried?: boolean, decision: import('../decision-gate.mjs').GateChoice|null}>}
 */
async function applyReplanWithUsage({ host, node, reason, planner, bindUsage = null, recordTokens = null }) {
    // C-7/W2-9: the executor that asks for the plan owns the charge. A
    // planner shared with a nested DAG child (which binds it to its own
    // ledger while it runs) is re-bound here, so a late replan is charged to
    // the run that asked for it instead of the first or the last host.
    if (bindUsage) bindUsage({ instance: planner, host });
    const outcome = await applyReplan({ host, node, reason, planner });
    // The replan classifier is a decision call too: charge it to the run cap.
    const tokens = decisionTokensOf({ result: outcome?.decision ?? null });
    if (tokens > 0 && recordTokens) recordTokens({ host, tokens });
    return outcome;
}

/**
 * C-8: settles the step verdicts a failed evaluator call left deferred. In
 * `retry` mode the verdict is retried while the outage budget allows; `settled`
 * and `ended` name what will never be evaluated instead — each with its own
 * reason, so a run that never settled does not claim it did (W4-3).
 * @param {{host: WorkflowExecutor, evaluator: StepEvaluator|null, planner: ExecutorPlanner|null, mode?: 'retry'|'settled'|'ended', bindUsage?: UsageBinder|null, recordTokens?: TokenRecorder|null}} arg0
 * @returns {Promise<boolean>} true when a replan was applied (the caller continues)
 */
export async function drainDeferredEvaluations({ host, evaluator, planner, mode = 'retry', bindUsage = null, recordTokens = null }) {
    for (const [stepId, attempts] of host._pendingEvaluations) {
        throwIfAborted({ signal: host.signal, message: 'Workflow aborted.' });
        const node = host.steps.get(stepId);
        // W4-11: a step a replan dropped is history — no verdict can land on it.
        if (!node || node.status !== 'completed' || node.historical) { host._pendingEvaluations.delete(stepId); continue; }

        if (mode !== 'retry') {
            host._pendingEvaluations.delete(stepId);
            host._verifiedIds.add(stepId);
            const reason = mode === 'settled'
                ? 'plan settled before step evaluation'
                : `Evaluator unavailable after ${attempts} attempt(s); the run ended before the verdict`;
            (/** @type {RunContext} */ (host._runCtx)).emit({ emitter: host, name: EVENTS.WORKFLOW.VERIFICATION_SKIPPED, payload: { stepId, reason } });
            continue;
        }

        const stepOutputs = cleanOutputs({ host });
        /** @type {StepVerdict} */
        let evalResult;
        try {
            evalResult = /** @type {StepVerdict} */ (await (/** @type {StepEvaluator} */ (evaluator)).evaluate({ node, outputs: stepOutputs, objective: host.globalObjective, signal: host.signal, sessionId: host._runCtx?.runId ?? null }));
        } catch (err) {
            const next = attempts + 1;
            if (next >= LIMITS.evaluator_outage_attempts) {
                const dm = await decisionStepVerdict({ gate: host.decisionGate, node, outputs: stepOutputs, objective: host.globalObjective, signal: host.signal });
                const dmTokens = decisionTokensOf({ result: dm });
                if (dmTokens > 0 && recordTokens) recordTokens({ host, tokens: dmTokens });
                host._pendingEvaluations.delete(stepId);
                host._verifiedIds.add(stepId);
                if (dm && dm.verdict === true && dm.certainty !== null && dm.certainty >= LIMITS.decision_skip_certainty) {
                    (/** @type {RunContext} */ (host._runCtx)).emit({ emitter: host, name: EVENTS.WORKFLOW.VERIFICATION_SKIPPED, payload: {
                        stepId, reason: `decision_gate_pass after evaluator outage (${next} attempts): ${/** @type {Error} */ (err).message}`,
                    } });
                } else {
                    (/** @type {RunContext} */ (host._runCtx)).emit({ emitter: host, name: EVENTS.WORKFLOW.VERIFICATION_SKIPPED, payload: {
                        stepId, reason: `Evaluator still unavailable after ${next} attempts: ${/** @type {Error} */ (err).message}`,
                    } });
                    sdkWarn({ prefix: 'WORKFLOW-EXECUTOR', args: [`Evaluator still down for step [${node.id}] after ${next} attempts — shipping output unverified.`] });
                }
            } else {
                host._pendingEvaluations.set(stepId, next);
            }
            continue;
        }
        host._pendingEvaluations.delete(stepId);
        if (evalResult.replanRequired) {
            await host._reaCall({ method: 'reflect', payload: { reflection: { kind: 'evaluation', passed: false, stepId: node.id, reason: evalResult.reason ?? null } } });
            await host._reaCall({ method: 'decide', payload: { proposal: { kind: 'replan', reason: evalResult.reason ?? 'replan' } } });
            try {
                claimReplan({ host, stepId: node.id, reason: evalResult.reason });
            } catch (err) {
                await host._reaCall({ method: 'decide', payload: { signals: { structuralCap: { reason: 'max_replans', detail: 'maxReplanCount' } }, proposal: { kind: 'stop', reason: 'max_replans' }, error: err } });
                throw err;
            }
            await applyReplanWithUsage({ host, node, reason: evalResult.reason, planner: /** @type {{replan: Function}} */ (planner), bindUsage, recordTokens });
            delete host.outputs[node.id];
            requeueStep({ host, stepId: node.id, status: 'completed' });
            return true;
        }
        host._verifiedIds.add(node.id);
        await host._reaCall({ method: 'reflect', payload: { reflection: { kind: 'evaluation', passed: true, stepId: node.id, reason: evalResult.reason ?? null } } });
        await host._reaCall({ method: 'decide', payload: { proposal: { kind: 'continue', reason: 'evaluator_continue' } } });
        await recordStepKnowledge({ host, node });
    }
    return false;
}

/**
 * Runs one step callback under its effective per-step deadline, wiring a child
 * AbortController that cancels on either timeout or parent abort.
 * @template T
 * @param {{host: WorkflowExecutor, node: WorkflowStep, stepCtx: RunContext, run: () => Promise<T>}} arg0
 * @returns {Promise<T>}
 */
export async function runWithTimeout({ host, node, stepCtx, run }) {
    const timeoutMs = node.stepTimeoutMs ?? host.stepTimeoutMs;
    if (!timeoutMs || timeoutMs <= 0) return run();
    /** @type {ReturnType<typeof setTimeout>|undefined} */
    let timer;
    const stepController = new AbortController();
    const onParentAbort = () => stepController.abort(host.signal?.reason);
    if (host.signal) {
        if (host.signal.aborted) onParentAbort();
        else host.signal.addEventListener('abort', onParentAbort, { once: true });
    }
    node._stepSignal = stepController.signal;
    const timeoutError = new Error(`Step [${node.id}] timed out after ${timeoutMs}ms.`);
    try {
        return await Promise.race([
            run(),
            new Promise((_resolve, reject) => {
                timer = setTimeout(() => {
                    if (node.status === 'running') {
                        host._recordStepError({ node, err: timeoutError, stepCtx });
                        node._timedOut = true;
                    }
                    stepController.abort(timeoutError);
                    reject(timeoutError);
                }, timeoutMs);
            }),
        ]);
    } catch (error) {
        if (error === timeoutError && node.status === 'running') {
            host._recordStepError({ node, err: timeoutError, stepCtx });
            node._timedOut = true;
        }
        throw error;
    } finally {
        clearTimeout(timer);
        if (host.signal) host.signal.removeEventListener('abort', onParentAbort);
        delete node._stepSignal;
    }
}

/**
 * Mirrors one step into the host's todo store, serialized so statuses land in
 * order. The mirror is one-way — existing rows are the host's on resume — and
 * a failed write is a `warning` event, never a step failure. The returned
 * chain is awaited on the settle seam.
 * @param {{host: WorkflowExecutor, node: WorkflowStep|undefined, status: string}} arg0
 * @returns {void}
 */
export function mirrorStepTodo({ host, node, status }) {
    const store = host.todoStore;
    if (!store || !node || node.historical) return;
    const comp = host._todoMirrorComp ??= new TodoComponent({ store });
    const id = `dag:${node.id}`;
    const title = node.name ?? node.id;
    // The action is decided inside the chain: the previous write decides
    // whether the row exists, not the enqueue order.
    host._todoMirror = (host._todoMirror ?? Promise.resolve())
        .then(() => comp.save({ args: { action: store.has(id) ? 'update' : 'add', id, title, status } }))
        .then((outcome) => {
            if (outcome && outcome.success === false) throw new Error(String(outcome.error ?? 'todo mirror refused'));
        })
        .catch((error) => {
            // A projection of the plan is not the plan: the step still settles.
            emitEvent({
                emitter: host,
                name: EVENTS.CLIENT.WARNING,
                payload: {
                    source: 'todo_mirror',
                    stepId: node.id,
                    reason: /** @type {Error} */ (error).message,
                },
                runContext: host._runCtx ?? null,
            });
        });
}

/**
 * Records one cleanly completed, verified step outcome into an opt-in
 * `knowledgePort`. Non-fatal by default so a knowledge write failure never
 * fails an already-succeeded DAG step; `strictWriteBack: true` rethrows.
 * @param {{host: WorkflowExecutor, node: WorkflowStep}} arg0
 * @returns {Promise<void>}
 */
export async function recordStepKnowledge({ host, node }) {
    const port = host.knowledgePort;
    if (!port || typeof port.recordOutcome !== 'function') return;
    if (!node || node.historical || node.rejected === true || node.status !== 'completed') return;
    if (host._knowledgeRecordedIds.has(node.id)) return;
    const raw = typeof node.output === 'string' ? node.output : stringifyTemplateValue({ value: node.output });
    if (fallbackKind({ text: raw }) !== null) return;
    const text = raw.trim();
    if (!text) return;
    const title = (typeof node.title === 'string' && node.title.trim())
        ? node.title.trim()
        : ((typeof node.name === 'string' && node.name.trim()) ? node.name.trim() : `Step ${node.id}`);
    try {
        await port.recordOutcome({
            stepId: node.id,
            title,
            text,
            runId: host._runCtx?.runId ?? undefined,
            status: 'completed',
            signal: host.signal ?? undefined,
        });
        host._knowledgeRecordedIds.add(node.id);
    } catch (error) {
        if (host.strictWriteBack) throw error;
        const reason = error instanceof Error ? error.message : String(error);
        sdkWarn({ prefix: 'WORKFLOW-EXECUTOR', args: [`Knowledge write-back failed for step [${node.id}]: ${reason}`] });
        emitEvent({
            emitter: host,
            name: EVENTS.CLIENT.WARNING,
            payload: {
                source: 'knowledge_writeback',
                stepId: node.id,
                reason,
            },
            runContext: host._runCtx ?? null,
        });
    }
}

/**
 * Records a verified step output, updates shared session history, mirrors todo
 * status, and emits `WORKFLOW.STEP_COMPLETE`.
 * @param {{host: WorkflowExecutor, node: WorkflowStep, result: Object, stepCtx?: RunContext}} arg0
 * @returns {void}
 */
export function recordStepOutput({ host, node, result, stepCtx = host._runCtx }) {
    if (node._timedOut) return;
    host._reaStepFailures?.delete(node.id);
    // Intentional divergence (A6): parses like #schemaViolation; extracting a
    // shared 2-line parse would add a method, so it is not shorter.
    const parsedResult = extractAndParseJson({ input: /** @type {import('../../support/json.mjs').JsonSchema} */ (result) });
    const outcomeValue = parsedResult.success ? /** @type {Object|null} */ (parsedResult.data) : result;
    assertStateSchema({ schema: host.stateSchema, value: outcomeValue, label: `Step [${node.id}]` });
    delete node._hitlGate;
    delete node._hitlDecision;
    delete node._iterDecisions;
    delete node._childState;
    host._mirrorStepTodo({ node, status: 'completed' });
    node.output = result;
    node.status = 'completed';
    // Only an accepted output joins the shared conversation. A rejected or
    // failed attempt contributes nothing, so a later member can never inherit
    // an answer the verifier refused.
    const group = node._sessionGroupKey ? host._sessionGroups.get(node._sessionGroupKey) : undefined;
    if (group && Array.isArray(node.deltaMessages) && node.deltaMessages.length > 0) {
        rememberSessionRows({ group, stepId: node.id, rows: node.deltaMessages });
        group.completed.add(node.id);
    }
    // ponytail: outputs are keyed by unique step id (setSteps rejects duplicates).
    host.outputs[node.id] = {
        output: result,
        data: outcomeValue,
    };
    (/** @type {RunContext} */ (stepCtx)).emit({ emitter: host, name: EVENTS.WORKFLOW.STEP_COMPLETE, payload: {
        stepId: node.id,
        output: result,
        durationMs: node._stepStartedAt ? Date.now() - node._stepStartedAt : undefined,
    } });
}

/**
 * Records a step failure, preserves any last assistant artifact (D14), mirrors
 * todo status, and emits `WORKFLOW.STEP_ERROR`.
 * @param {{host: WorkflowExecutor, node: WorkflowStep, err: unknown, stepCtx?: RunContext}} arg0
 * @returns {void}
 */
export function recordStepError({ host, node, err, stepCtx = host._runCtx }) {
    const failure = /** @type {Error & {details?: Object}} */ (err);
    if (node._timedOut) return;
    host._reaStepFailures?.set(node.id, {
        kind: err instanceof VerificationError ? 'verification' : 'error',
        message: failure.message,
    });
    delete node._hitlGate;
    delete node._hitlDecision;
    delete node._iterDecisions;
    delete node._childState;
    // `_decomposedSteps` stays: the next attempt reuses the sub-plan instead of
    // planning the same node again (cleared only when the definition changes).
    host._mirrorStepTodo({ node, status: 'failed' });
    // Serializing a circular / BigInt `details` must not throw from inside the
    // engine's catch: that is exactly the path C4 turns into a step failure.
    const detail = failure.details ? safeStringify({ value: failure.details }) : '';
    sdkError({ prefix: 'WORKFLOW-EXECUTOR', args: [`Step [${node.id}] failed: ${failure.message}${detail ? ` — ${detail}` : ''}`] });
    const priorOutput = typeof node.output === 'string' && !node.output.startsWith('Error:') ? node.output : null;
    const artifact = priorOutput ?? lastArtifact({ node });
    node.status = 'failed';
    node.output = `Error: ${failure.message}`;
    if (artifact != null) node.lastArtifact = artifact;
    host.outputs[node.id] = {
        output: node.output,
        data: { error: failure.message, ...(artifact != null ? { artifact } : {}) },
    };
    (/** @type {RunContext} */ (stepCtx)).emit({ emitter: host, name: EVENTS.WORKFLOW.STEP_ERROR, payload: {
        stepId: node.id,
        error: failure.message,
        errorDetails: failure.details || null,
        durationMs: node._stepStartedAt ? Date.now() - node._stepStartedAt : undefined,
    } });
}

/**
 * Extracts the last non-empty assistant text from a step's message history
 * so a failed attempt retains its partial artifact (D14).
 * @param {{node: WorkflowStep}} arg0
 * @returns {string|null}
 */
export function lastArtifact({ node }) {
    const messages = node.messages ?? [];
    for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        if (m?.role === 'assistant' && typeof m.content === 'string' && m.content.length > 0) return m.content;
    }
    return null;
}

/**
 * Collects the recorded output entries for a list of failed step nodes.
 * @param {{host: WorkflowExecutor, nodes: Array<WorkflowStep>}} arg0
 * @returns {Record<string, WorkflowOutput>}
 */
export function failedOutputs({ host, nodes }) {
    return Object.fromEntries(nodes.map((n) => [n.id, host.outputs[n.id] ?? { output: /** @type {Object|null} */ (n.output), data: { error: String(n.output ?? '') } }]));
}

/**
 * Marks a step as rejected at a HITL gate so the self-healing replanner does
 * not override an operator rejection.
 * @param {{node: WorkflowStep}} arg0
 * @returns {WorkflowStep}
 */
export function markHitlGated({ node }) {
    node._hitlGated = true;
    return node;
}

/**
 * Whether a step carries a verification gate (own verify or executor contract).
 * @param {{host: WorkflowExecutor, node: WorkflowStep}} arg0
 * @returns {boolean}
 */
function stepHasVerifyGate({ host, node }) {
    if (typeof node.verify === 'function') return true;
    const contract = host.contract;
    if (!contract) return false;
    return Boolean((Array.isArray(contract.criteria) && contract.criteria.length > 0) || typeof contract.judge === 'function');
}

/**
 * @param {{host: WorkflowExecutor, userGoal: string, runCtx: RunContext}} arg0
 * @returns {Promise<void>}
 */
async function startWorkflowReaRun({ host, userGoal, runCtx }) {
    const intent = { goal: userGoal, origin: 'dag' };
    const hostRecord = /** @type {{ _reaSession?: import('../rea/chat-adapter.mjs').ChatSessionLike|null, session?: import('../rea/chat-adapter.mjs').ChatSessionLike|null }} */ (/** @type {unknown} */ (host));
    const hostSession = hostRecord._reaSession ?? hostRecord.session ?? null;
    try {
        const reaRun = createReaRun(resolveEngineReaRunOptions({
            rea: host._rea,
            contract: host.contract,
            objective: userGoal,
            intent,
            limits: {
                maxIterations: host.maxIterations,
                maxReplanCount: host.maxReplanCount,
                maxPlanReplans: host.maxPlanReplans,
            },
            signal: host.signal,
            runContext: runCtx,
            emitter: host,
            lease: host._reaLease ?? null,
            session: hostSession,
        }));
        host._reaRun = reaRun;
        host._reaRunId = reaRun.runId;
        await reaRun.start({ input: { objective: userGoal }, intent });
    } catch {
        // Additive kernel run: a failure here must never break the legacy workflow.
    }
}

/**
 * @param {{host: WorkflowExecutor, outputs: Record<string, WorkflowOutput>}} arg0
 * @returns {Promise<void>}
 */
async function completeWorkflowReaRun({ host, outputs }) {
    const run = host._reaRun;
    if (!run || run.isEnded) return;
    /** @type {{passed: boolean, results?: Array<{name: string, passed: boolean}>}|null} */
    let verification = null;
    try {
        if (run.hasVerifiers()) {
            verification = await run.runVerifiers({ context: { output: outputs, objective: host.globalObjective } });
        }
    } catch {
        verification = null;
    }
    if (verification && verification.passed === false) {
        await recordEngineReaFailure({
            reaRun: run,
            error: new Error('Workflow deliverable failed the configured REA verifiers.'),
            verificationFailed: true,
            classification: 'verification',
        });
        return;
    }
    await host._reaCall({ method: 'decide', payload: {
        verification,
        proposal: { kind: 'stop', reason: 'dag_complete', verified: true, deliverable: outputs },
    } });
}

/**
 * @param {{host: WorkflowExecutor, error: unknown}} arg0
 * @returns {boolean}
 */
function workflowFailureIsVerification({ host, error }) {
    if (!(error instanceof OrchestrationFailedError)) return false;
    const ids = Array.isArray(error.failedSteps) ? error.failedSteps : [];
    return ids.some((id) => host._reaStepFailures?.get(String(id))?.kind === 'verification');
}

/**
 * @param {{host: WorkflowExecutor, error: unknown}} arg0
 * @returns {Promise<void>}
 */
async function failWorkflowReaRun({ host, error }) {
    const run = host._reaRun;
    if (!run || run.isEnded) return;
    if (isAbortError({ err: error, signal: host.signal ?? undefined })) {
        await recordEngineReaFailure({ reaRun: run, error, classification: 'aborted', humanStopped: false });
        return;
    }
    if (error instanceof BudgetExceededError) {
        await recordEngineReaFailure({ reaRun: run, error, classification: 'budget' });
        return;
    }
    if (error instanceof VerificationError || workflowFailureIsVerification({ host, error })) {
        await recordEngineReaFailure({ reaRun: run, error, verificationFailed: true, classification: 'verification' });
        return;
    }
    if (error instanceof OrchestrationExhaustedError) {
        await host._reaCall({ method: 'decide', payload: { signals: { noProgress: true }, proposal: { kind: 'stop', reason: 'no_progress' }, error } });
        return;
    }
    await recordEngineReaFailure({ reaRun: run, error });
}

/**
 * Core DAG execution loop invoked under the executor's in-flight lock and
 * RunContext phase wrapper.
 * @param {{host: WorkflowExecutor, userGoal: string, planner?: ExecutorPlanner|null, evaluator?: StepEvaluator|null, context?: Record<string, unknown>, objectiveOptions?: import('../objective.mjs').ObjectivePolicyOptions, bindUsage?: UsageBinder|null, recordTokens?: TokenRecorder|null}} args
 * @returns {Promise<Record<string, WorkflowOutput>>}
 */
export async function executeUnlocked(args) {
    const { host, userGoal } = args;
    host._runCtx ??= new RunContext();
    await startWorkflowReaRun({ host, userGoal, runCtx: host._runCtx });
    try {
        const outputs = await executeWorkflowBody(args);
        await completeWorkflowReaRun({ host, outputs });
        return outputs;
    } catch (error) {
        await failWorkflowReaRun({ host, error });
        throw error;
    } finally {
        host._reaRun = null;
    }
}

/**
 * @param {{host: WorkflowExecutor, userGoal: string, planner?: ExecutorPlanner|null, evaluator?: StepEvaluator|null, context?: Record<string, unknown>, objectiveOptions?: import('../objective.mjs').ObjectivePolicyOptions, bindUsage?: UsageBinder|null, recordTokens?: TokenRecorder|null}} arg0
 * @returns {Promise<Record<string, WorkflowOutput>>}
 */
async function executeWorkflowBody({ host, userGoal, planner = null, evaluator = null, context = {}, objectiveOptions = {}, bindUsage = null, recordTokens = null }) {
    host._runCtx ??= new RunContext();
    const runCtx = host._runCtx;
    const startedAt = Date.now();
    host._planner = planner;
    // C-7: planning and evaluation are model calls too, so their reported
    // usage is charged to the workflow cap.
    if (bindUsage) {
        bindUsage({ instance: planner, host });
        bindUsage({ instance: evaluator, host });
    }
    host._nestedApprovals = new Map();
    const resuming = host._taskResume === true;
    host._resumingRun = resuming;
    // `applyTo` restores the settled flag; a fresh run below clears it.
    host._replayedStepDecisions = new Set();
    host._iterReplayQueue = new Map();
    if (resuming) {
        if (!host.globalObjective) host.globalObjective = userGoal;
        if (!host._agentContext) host._agentContext = host._seedAgentContext ?? AgentContext.fromObjective({ objective: host.globalObjective });
        host._agentContext.objectivePolicy ??= normalizeObjectivePolicy({ opts: objectiveOptions });
        runCtx.emit({ emitter: host, name: EVENTS.WORKFLOW.RUN_RESUMED, payload: {
            globalObjective: host.globalObjective ?? null,
            steps: host.steps.size,
            replanCount: host._replanCount ?? 0,
        } });
    } else {
        host.globalObjective = userGoal;
        host.context = context;
        host._journal = host._journalInjected ? host._journal : new ExecutionJournal();
        host._agentContext = host._seedAgentContext ?? AgentContext.fromObjective({ objective: userGoal });
        host._agentContext.objectivePolicy ??= normalizeObjectivePolicy({ opts: objectiveOptions });
        host._replanCount = 0;
        host._planReplans = 0;
        host._planEvalNoops = 0;
        host._planEvalStopped = false;
        host._planSettled = false;
        host._completedSincePlanEval = 0;
        host._workflowTokensSpent = 0;
        host._workflowUsdSpent = 0;
        for (const s of host.steps.values()) {
            if (s.historical) continue;
            s.status = 'pending';
            s.output = null;
            s.messages = [];
            s._timedOut = false;
            delete s.rejected;
            delete s.lastArtifact;
            delete s._hitlGate;
            delete s._hitlDecision;
            delete s._iterDecisions;
            delete s._childState;
            // A fresh run must plan a decompose node again: its sub-plan was written
            // against the previous run's context.
            delete s._decomposedSteps;
        }
        host.outputs = {};
        host._intakeWarned = new Set();
        host._reaStepFailures = new Map();
        host._sessionGroups = new Map();
        host._sessionGroupChains = new Map();
        host._stepVisits = new Map();
        host._sessionBoundaryWarned = new Set();
        host._sessionOrder = null;
    }
    host._journal ??= new ExecutionJournal();
    host._pendingApprovals = new Map();
    if (!resuming) host._approvalSeq = 0;
    host._verifiedIds = new Set();
    if (!resuming) {
        host._knowledgeRecordedIds = new Set();
        host._pendingEvaluations = new Map();
        host._failureLedger = new RetryLedger({ perFingerprintLimit: LIMITS.plan_fingerprint_replans });
    }

    if (host.steps.size === 0) {
        const err = new ConfigurationError({ message: 'WorkflowExecutor.execute() called with an empty plan — no steps to run.' });
        runCtx.emit({ emitter: host, name: EVENTS.WORKFLOW.FAILED, payload: { failedSteps: [], reason: err.message } });
        throw err;
    }

    validateStepTemplates({ host, steps: Array.from(host.steps.values()) });
    if (resuming) {
        warnLostStepFunctions({ host });
        assertRestorableGates({ host });
    }

    runCtx.emit({ emitter: host, name: EVENTS.WORKFLOW.START, payload: { totalSteps: host.steps.size } });
    await host._reaCall({ method: 'setPlan', payload: { plan: planSnapshot({ host }), reason: 'initial' } });

    // A resumed run whose plan was settled must not re-run the nodes the evaluator
    // decided to skip; the flag rides the checkpoint.
    while (!host._planSettled) {
        throwIfAborted({ signal: host.signal, message: 'Workflow aborted.' });
        const allNodes = Array.from(host.steps.values());
        const pendingNodes = allNodes.filter((n) => n.status === 'pending');
        const runningNodes = allNodes.filter((n) => n.status === 'running');
        const failedNodes = allNodes.filter((n) => n.status === 'failed' && !n.historical);

        if (failedNodes.length > 0) {
            const ids = failedNodes.map((n) => n.id);
            const firstFailure = failedNodes[0]?.output ? ` (${String(failedNodes[0].output)})` : '';
            const reason = `Workflow execution halted due to failures on steps: ${ids.join(', ')}${firstFailure}`;
            const failedMap = failedOutputs({ host, nodes: failedNodes });
            runCtx.emit({ emitter: host, name: EVENTS.WORKFLOW.FAILED, payload: { failedSteps: ids, reason, failedOutputs: failedMap } });
            throw new OrchestrationFailedError({ message: reason, options: { failedSteps: ids, failedOutputs: failedMap, context: { failedSteps: ids, failedOutputs: failedMap } } });
        }

        if (pendingNodes.length === 0 && runningNodes.length === 0 && host._pendingEvaluations.size > 0) {
            if (await drainDeferredEvaluations({ host, evaluator, planner, bindUsage, recordTokens })) continue;
            // W4-3: a verdict still deferred has retries left, so the loop gives
            // it another pass instead of leaving it behind as if the plan settled.
            if (host._pendingEvaluations.size > 0) continue;
        }

        const hasUnverified = !!(evaluator && planner) && Array.from(host.steps.values()).some((n) =>
            n.status === 'completed' && !n.historical && !host._verifiedIds.has(n.id) && !host._pendingEvaluations.has(n.id));
        if (pendingNodes.length === 0 && runningNodes.length === 0 && !hasUnverified) {
            break;
        }

        const runnable = pendingNodes.filter((node) => (node.dependencies ?? []).every((depId) => {
            const depNode = host.steps.get(depId);
            // C-2: a step the replanner dropped keeps its history but is
            // `rejected` — it satisfies nothing, so its dependents stop
            // here instead of reading (or shipping) refused evidence.
            return depNode && depNode.status === 'completed' && depNode.rejected !== true;
        }));
        /** @type {Array<{node: WorkflowStep, stepCtx: RunContext}>} */
        const stepPromises = [];

        if (runnable.length === 0 && runningNodes.length === 0 && pendingNodes.length > 0) {
            // Membership, not completion: this backstop names the edges that
            // point outside the plan at all. A dep that exists but is stuck
            // (a cycle) stays a stuck step, not a dangling one.
            const dangling = danglingDependencies({ steps: pendingNodes, knownSteps: new Set(host.steps.keys()) });
            const stuck = pendingNodes.map((n) => n.id).join(', ');
            throw new GraphError({ message: `Deadlock in DAG structure: Unresolved prerequisite steps exist.`
                + (dangling.length ? ` Dangling dependencies (not in the plan): ${dangling.join(', ')}.` : '')
                + ` Stuck steps: ${stuck}.` });
        }

        for (const node of runnable) {
            node.status = 'running';
            host._mirrorStepTodo({ node, status: 'in_progress' });
            node._stepStartedAt = Date.now();
            const stepCtx = RunContext.child(runCtx);
            stepCtx.emit({ emitter: host, name: EVENTS.WORKFLOW.STEP_START, payload: { stepId: node.id } });
            (/** @type {RunContext & {_stepId?: string}} */ (stepCtx))._stepId = node.id;
            const action = {
                type: 'step',
                stepId: node.id,
                engine: node.engine ?? host.engine,
                attempt: (host._stepVisits.get(node.id) ?? 0) + 1,
            };
            await host._reaCall({ method: 'selectAction', payload: { action } });
            await host._reaCall({ method: 'startAction', payload: { action } });
            stepPromises.push({ node, stepCtx });
        }

        // The wave will run `runnable.length` steps: split the remaining token cap
        // between them so a parallel wave cannot overspend the workflow
        // budget (C2). The divisor is the wave's step count, not
        // maxConcurrency — a bounded pool starts a step later, on a
        // `remaining` that no longer covers the steps still running.
        host._waveSize = Math.max(1, runnable.length);
        const outcomes = await runDueStepsBounded({ steps: stepPromises.map(({ node, stepCtx }) => ({
            key: node.id,
            run: () => runWithRunContext({
                runContext: stepCtx,
                fn: () => runWithTimeout({ host, node, stepCtx, run: () => host._executeStepNode({ node, stepCtx }) }),
            }),
        })), limit: host.maxConcurrency });
        host._waveSize = 1;
        const aborted = outcomes.find((r) => r.status === 'rejected' && isAbortError({ err: r.reason, signal: host.signal }));
        if (aborted) throw aborted.reason;
        const budgetExceeded = outcomes.find((r) => r.status === 'rejected' && r.reason instanceof BudgetExceededError);
        if (budgetExceeded) throw budgetExceeded.reason;
        // C4: every other rejection is an engine bug that escaped its own
        // catch. It used to be discarded, leaving the node 'running' forever —
        // the scheduler's terminal check needs running === 0, so it spun.
        // Record it as a step failure so the normal failure path reports it
        // (with the step named) and the run ends. A node its engine already
        // recorded is skipped, so a failure is never recorded twice.
        for (const outcome of outcomes) {
            if (outcome.status !== 'rejected') continue;
            const node = host.steps.get(String(outcome.step?.key));
            if (!node || node.status !== 'running') continue;
            const entry = stepPromises.find((p) => p.node === node);
            host._recordStepError({ node, err: outcome.reason, stepCtx: entry?.stepCtx });
        }

        for (const { node } of stepPromises) {
            const failure = host._reaStepFailures?.get(node.id) ?? null;
            const durationMs = node._stepStartedAt ? Date.now() - node._stepStartedAt : 0;
            await host._reaCall({ method: 'observe', payload: { observation: {
                actionType: 'step',
                stepId: node.id,
                engine: node.engine ?? host.engine,
                status: node.status,
                outputPresent: node.status === 'completed' && node.output !== null && node.output !== undefined,
                error: node.status === 'failed' ? (failure?.message ?? String(node.output ?? '')) : null,
                usage: node.usage ?? null,
                durationMs,
            } } });
            if (node.status === 'failed' && failure?.kind === 'verification') {
                await host._reaCall({ method: 'reflect', payload: { reflection: {
                    kind: 'verification',
                    passed: false,
                    stepId: node.id,
                    evidence: failure.message,
                } } });
                await host._reaCall({ method: 'decide', payload: { proposal: { kind: 'retry', reason: 'step_verify_retry' } } });
            } else if (node.status === 'completed' && stepHasVerifyGate({ host, node })) {
                await host._reaCall({ method: 'reflect', payload: { reflection: {
                    kind: 'verification',
                    passed: true,
                    stepId: node.id,
                } } });
            }
        }

        // The todo mirror is a projection: awaiting it here means the next
        // wave (and the post-run store) sees every settled row, while a
        // failed write has already become a warning, never a step failure.
        if (host._todoMirror !== null) await host._todoMirror;

        // Durability seam: this wave's settled steps are checkpointed before the
        // next wave starts, so a kill mid-plan keeps their outputs. Only steps
        // this wave ran are reported — a restored one is already durable.
        if (host.onStepSettled) {
            for (const { node } of stepPromises) {
                if (node.status !== 'completed' && node.status !== 'failed') continue;
                await host.onStepSettled({ executor: host, step: node });
            }
        }

        if (!(evaluator && planner) && typeof host.knowledgePort?.recordOutcome === 'function') {
            for (const { node } of stepPromises) {
                if (node.status !== 'completed') continue;
                await recordStepKnowledge({ host, node });
            }
        }

        let replanOccurred = false;
        if (evaluator && planner) {
            const unverified = Array.from(host.steps.values()).filter((n) =>
                n.status === 'completed' && !n.historical
                && !host._verifiedIds.has(n.id) && !host._pendingEvaluations.has(n.id));
            for (const node of unverified) {
                if (node.status !== 'completed') continue;

                if (fallbackKind({ text: typeof node.output === 'string' ? node.output : '' }) !== null) {
                    sdkLog({ prefix: 'WORKFLOW-EXECUTOR', args: [`Step [${node.id}] output is an iteration-limit error — skipping evaluator replan (handled by HITL).`] });
                    host._verifiedIds.add(node.id);
                    continue;
                }

                const stepOutputs = cleanOutputs({ host });
                /** @type {StepVerdict} */
                let evalResult;
                try {
                    evalResult = /** @type {StepVerdict} */ (await evaluator.evaluate({ node, outputs: stepOutputs, objective: host.globalObjective, signal: host.signal, sessionId: host._runCtx?.runId ?? null }));
                } catch (err) {
                    const attempts = (host._pendingEvaluations.get(node.id) ?? 0) + 1;
                    host._pendingEvaluations.set(node.id, attempts);
                    runCtx.emit({ emitter: host, name: EVENTS.WORKFLOW.VERIFICATION_DEFERRED, payload: {
                        stepId: node.id,
                        attempts,
                        reason: /** @type {Error} */ (err).message,
                    } });
                    sdkWarn({ prefix: 'WORKFLOW-EXECUTOR', args: [`Evaluator failed for step [${node.id}] — verdict deferred (attempt ${attempts}): ${/** @type {Error} */ (err).message}`] });
                    continue;
                }
                if (evalResult.replanRequired) {
                    await host._reaCall({ method: 'reflect', payload: { reflection: { kind: 'evaluation', passed: false, stepId: node.id, reason: evalResult.reason ?? null } } });
                    await host._reaCall({ method: 'decide', payload: { proposal: { kind: 'replan', reason: evalResult.reason ?? 'replan' } } });
                    try {
                        claimReplan({ host, stepId: node.id, reason: evalResult.reason });
                    } catch (err) {
                        await host._reaCall({ method: 'decide', payload: { signals: { structuralCap: { reason: 'max_replans', detail: 'maxReplanCount' } }, proposal: { kind: 'stop', reason: 'max_replans' }, error: err } });
                        throw err;
                    }
                    await applyReplanWithUsage({ host, node, reason: evalResult.reason, planner: /** @type {{replan: Function}} */ (planner), bindUsage, recordTokens });
                    delete host.outputs[node.id];
                    requeueStep({ host, stepId: node.id, status: 'completed' });
                    replanOccurred = true;
                    break;
                }
                host._verifiedIds.add(node.id);
                await host._reaCall({ method: 'reflect', payload: { reflection: { kind: 'evaluation', passed: true, stepId: node.id, reason: evalResult.reason ?? null } } });
                await host._reaCall({ method: 'decide', payload: { proposal: { kind: 'continue', reason: 'evaluator_continue' } } });
                await recordStepKnowledge({ host, node });
            }
        }
        if (replanOccurred) continue;

        const unrecovered = runnable.filter((n) => n.status === 'failed');
        if (unrecovered.length > 0) {
            const ids = unrecovered.map((n) => n.id).join(', ');
            const first = unrecovered[0];
            const reason = first?.output ? String(first.output) : '';

            if (planner) {
                let replannedAny = false;
                for (const node of unrecovered) {
                    if (node._hitlGated) continue;
                    const failureReason = node.output ? String(node.output) : 'step failed';
                    const fingerprint = failureFingerprint({ action: node.id, signature: failureReason });
                    const count = host._failureLedger.record({ fingerprint });
                    if (!host._failureLedger.canRetry({ fingerprint })) {
                        const classification = classifyFailure({ evidence: { source: 'verification', verificationFailed: true, sameFingerprint: count > 1 } });
                        sdkWarn({ prefix: 'WORKFLOW-EXECUTOR', args: [`Step [${node.id}] repeated the same ${classification} failure ${count}x — fingerprint replan budget spent, not replanning again.`] });
                        await host._reaCall({ method: 'decide', payload: { signals: { noProgress: true }, proposal: { kind: 'stop', reason: 'no_progress' }, error: new Error(failureReason) } });
                        continue;
                    }
                    if (host._replanCount >= host.maxReplanCount) {
                        runCtx.emit({ emitter: host, name: EVENTS.WORKFLOW.REPLAN_LIMIT, payload: { stepId: node.id } });
                        sdkWarn({ prefix: 'WORKFLOW-EXECUTOR', args: [`Replan limit (${host.maxReplanCount}) reached — step [${node.id}] cannot be replanned.`] });
                        await host._reaCall({ method: 'decide', payload: { signals: { structuralCap: { reason: 'max_replans', detail: 'maxReplanCount' } }, proposal: { kind: 'stop', reason: 'max_replans' } } });
                        continue;
                    }
                    await host._reaCall({ method: 'reflect', payload: { reflection: { kind: 'verification', passed: false, stepId: node.id, evidence: failureReason } } });
                    await host._reaCall({ method: 'decide', payload: { proposal: { kind: 'replan', reason: failureReason } } });
                    try {
                        claimReplan({ host, stepId: node.id, reason: failureReason });
                    } catch (err) {
                        await host._reaCall({ method: 'decide', payload: { signals: { structuralCap: { reason: 'max_replans', detail: 'maxReplanCount' } }, proposal: { kind: 'stop', reason: 'max_replans' }, error: err } });
                        throw err;
                    }
                    await applyReplanWithUsage({ host, node, reason: failureReason, planner: /** @type {{replan: Function}} */ (planner), bindUsage, recordTokens });
                    delete host.outputs[node.id];
                    requeueStep({ host, stepId: node.id, status: 'failed' });
                    replannedAny = true;
                }
                if (replannedAny) continue;
            }

            const failMessage = reason
                ? `Step(s) execution failed and could not be self-healed: ${ids} — ${reason}`
                : `Step(s) execution failed and could not be self-healed: ${ids}`;
            const failedMap = failedOutputs({ host, nodes: unrecovered });
            runCtx.emit({ emitter: host, name: EVENTS.WORKFLOW.FAILED, payload: {
                failedSteps: unrecovered.map((n) => n.id),
                reason: reason || `Step(s) execution failed and could not be self-healed: ${ids}`,
                failedOutputs: failedMap,
            } });
            throw new OrchestrationFailedError({ message: failMessage, options: {
                failedSteps: unrecovered.map((n) => n.id),
                failedOutputs: failedMap,
                context: { failedSteps: unrecovered.map((n) => n.id), failedOutputs: failedMap },
            } });
        }

        // PL2b — the plan gate: after a wave, evaluate where the run is and, on a
        // `replan` verdict, patch the guiding plan instead of discarding the wave.
        if (host.planEvaluator && !host._planSettled) {
            const completedNow = stepPromises.filter((p) => p.node.status === 'completed').length;
            host._completedSincePlanEval += completedNow;
            const gateHit = stepPromises.some((p) => p.node.status === 'completed' && p.node.kind === 'gate');
            if (gateHit || host._completedSincePlanEval >= host.planEvaluateEvery) {
                host._completedSincePlanEval = 0;
                // C-7: the plan evaluator's call is charged to the same cap.
                if (bindUsage) bindUsage({ instance: host.planEvaluator, host });
                const planOutcome = await evaluatePlan({ host, trigger: gateHit ? 'gate' : 'wave' });
                if (planOutcome === 'settled') {
                    // C-8: the settle ends the loop, so a deferred verdict is named
                    // here rather than left behind in the pending map.
                    await drainDeferredEvaluations({ host, evaluator, planner, mode: 'settled', bindUsage, recordTokens });
                    break;
                }
                if (planOutcome === 'patched') continue;
            }
        }
    }

    // C-8/W4-3: a verdict still deferred when the loop ends is named, and the
    // reason tells the truth — a run whose plan never settled does not claim it.
    await drainDeferredEvaluations({ host, evaluator, planner, mode: host._planSettled ? 'settled' : 'ended', bindUsage, recordTokens });

    const stepsCompleted = Array.from(host.steps.values()).filter((s) => s.status === 'completed').length;
    const stepsFailed = Array.from(host.steps.values()).filter((s) => s.status === 'failed' && !s.historical).length;
    runCtx.emit({ emitter: host, name: EVENTS.WORKFLOW.END, payload: {
        stepsCompleted,
        stepsFailed,
        replans: host._replanCount,
        planReplans: host._planReplans,
        planSettled: host._planSettled,
        pendingSteps: host._planSettled ? planProgress({ host }).pending : [],
        durationMs: Date.now() - startedAt,
    } });

    // The resume flag is consumed only by a run that finishes: any failure —
    // including the failed-step abort that fires before scheduling — leaves the
    // instance resumable, so retryFailedSteps() followed by execute() continues
    // the restored run instead of silently starting over and discarding the
    // restored journal/replan budget (C5/F1).
    host._taskResume = false;
    return host.outputs;
}
