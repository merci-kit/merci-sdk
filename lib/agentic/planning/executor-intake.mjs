// @ts-check
/**
 * @file Intake, prompt preparation, HITL gate, verification, and replan-claim helpers for WorkflowExecutor.
 * @version 0.12.0
 *
 * @description
 * Builds per-step upstream intake (context blocks, artifact spillover, and
 * ledger transfer rows), resolves templates and objective passes, manages
 * serializable HITL approval gates, builds contract-based step verifiers, and
 * claims replan budget slots. Executor state lives on `host`.
 */
import { sdkLog, sdkWarn, truncateForPrompt } from '../../support/utils.mjs';
import { LIMITS } from '../../core/limit-config.mjs';
import { interpolateTemplate, stringifyTemplateValue, ancestorIds } from './graph-utils.mjs';
import { ApprovalCoordinator } from './approval.mjs';
import { normalizeHandoff, goalBlockForHandoff, HANDOFF_MODERATED_MARKER, OBJECTIVE_TAG } from '../agent-context.mjs';
import { runObjectivePass, objectiveProgressDigest } from '../objective.mjs';
import { runCriteriaChecks } from '../agentic-core.mjs';
import { normalizeTransfer, renderTransfer } from '../transfer.mjs';
import { claimReplan as claimReplanPolicy } from '../loops/policy.mjs';
import { ConfigurationError, OrchestrationError } from '../../core/errors.mjs';
import { EVENTS, emitEvent } from '../../core/events.mjs';
import { createSaveArtifactTool } from '../artifacts.mjs';
import { lostStepFunctions } from './executor-session.mjs';

/** @typedef {import('./executor.mjs').WorkflowExecutor} WorkflowExecutor */
/** @typedef {import('./executor.mjs').WorkflowStep} WorkflowStep */
/** @typedef {import('./executor.mjs').WorkflowOutput} WorkflowOutput */
/** @typedef {import('./executor.mjs').StepVerifyContract} StepVerifyContract */
/** @typedef {import('../../core/events.mjs').RunContext} RunContext */
/** @typedef {import('../chat-session.mjs').ChatRow} ChatRow */

/**
 * Completed steps whose outputs feed this node's intake, per `intakeMode`
 * ('all' | 'dependencies' | 'some' | 'none'). Shared by the stringified
 * context block and the ledger row builder so both select the same set.
 * @param {{host: WorkflowExecutor, node: WorkflowStep}} arg0
 * @returns {Array<WorkflowStep>}
 */
export function selectIntakeTargets({ host, node }) {
    const mode = node.intakeMode || 'dependencies';
    if (mode === 'none') return [];
    // C-2: a dropped (rejected) step is never an intake target, whatever its status.
    const completedNodeArray = Array.from(host.steps.values()).filter((s) => s.status === 'completed' && s.rejected !== true);
    if (mode === 'dependencies') {
        const depSet = new Set((node.dependencies ?? []).map(String));
        return completedNodeArray.filter((s) => depSet.has(s.id));
    }
    // C1: 'all' and 'some' are bounded by the step's ANCESTORS. A parallel
    // branch that happens to finish first is not this step's input; without
    // this, a retry absorbed whatever completed while it was waiting, and the
    // same step saw different inputs depending on timing.
    const ancestors = ancestorIds({ nodes: host.steps, dependencies: node.dependencies });
    if (mode === 'all') {
        if (ancestors.size === 0 && completedNodeArray.length > 0) warnEmptyAllIntake({ host, node });
        return completedNodeArray.filter((s) => ancestors.has(s.id));
    }
    if (mode === 'some') {
        const requested = (node.intakeSteps || []).map(String);
        const dropped = requested.filter((id) => !ancestors.has(id));
        if (dropped.length > 0) warnDroppedIntake({ host, node, dropped });
        const targetSet = new Set(requested.filter((id) => ancestors.has(id)));
        return completedNodeArray.filter((s) => targetSet.has(s.id));
    }
    return [];
}

/**
 * The outputs a step may read: its ancestors only, never the live completed
 * set (C1).
 * @param {{host: WorkflowExecutor, node: WorkflowStep}} arg0
 * @returns {Record<string, WorkflowOutput>}
 */
export function outputsForNode({ host, node }) {
    const ancestors = ancestorIds({ nodes: host.steps, dependencies: node.dependencies });
    /** @type {Record<string, WorkflowOutput>} */
    const view = {};
    for (const id of ancestors) {
        if (Object.hasOwn(host.outputs, id)) view[id] = host.outputs[id];
    }
    return view;
}

/**
 * C-3: a gate the checkpoint could not carry is missing, not optional. A
 * resumed step that would run without its `verify` gate stops the run here,
 * with a `ConfigurationError` naming the step: a one-time warning is how the
 * next checkpoint forgot the gate and the unverified output shipped.
 * `allowLostStepFunctions: true` is the documented opt-out.
 * @param {{host: WorkflowExecutor}} arg0
 * @returns {void}
 */
export function assertRestorableGates({ host }) {
    if (host.allowLostStepFunctions) return;
    // A settled plan runs nothing: its skipped nodes are not a resume hazard.
    if (host._planSettled) return;
    for (const node of host.steps.values()) {
        // A completed step is not re-run by the restore; a historical one is
        // no longer part of the plan. Only a step the resume will run needs
        // the gate it was defined with.
        if (node.historical || node.status === 'completed') continue;
        if (!lostStepFunctions({ node }).includes('verify gate')) continue;
        const err = new ConfigurationError({ message: `Step '${node.id}' was checkpointed with a verify gate, but a checkpoint cannot carry functions: the restored step has none. Call setSteps({ stepsList }) with the same plan before resuming to re-attach it, or pass allowLostStepFunctions: true to continue without the gate.` });
        host._runCtx?.emit({ emitter: host, name: EVENTS.WORKFLOW.FAILED, payload: { failedSteps: [node.id], reason: err.message } });
        throw err;
    }
}

/**
 * Warns once when `intakeMode:'all'` selects nothing because the step has no
 * ancestors (a root step) — silent emptiness hides a plan mistake.
 * @param {{host: WorkflowExecutor, node: WorkflowStep}} arg0
 * @returns {void}
 */
export function warnEmptyAllIntake({ host, node }) {
    host._intakeWarned ??= new Set();
    const key = `${node.id}:all-empty`;
    if (host._intakeWarned.has(key)) return;
    host._intakeWarned.add(key);
    const message = `Step '${node.id}' uses intakeMode 'all' but has no ancestors; its intake is empty.`;
    sdkWarn({ prefix: 'WORKFLOW-INTAKE', args: [message] });
    emitEvent({ emitter: host, name: EVENTS.WORKFLOW.TEMPLATE_WARNING, payload: {
        stepId: node.id,
        path: 'intakeMode',
        message,
    }, runContext: host._runCtx ?? null });
}

/**
 * Warns once per step about declared intake steps that are not ancestors.
 * @param {{host: WorkflowExecutor, node: WorkflowStep, dropped: string[]}} arg0
 * @returns {void}
 */
export function warnDroppedIntake({ host, node, dropped }) {
    host._intakeWarned ??= new Set();
    const key = `${node.id}:${dropped.join(',')}`;
    if (host._intakeWarned.has(key)) return;
    host._intakeWarned.add(key);
    const message = `Step '${node.id}' declares intakeSteps that are not its ancestors (${dropped.join(', ')}); their outputs are not part of its intake.`;
    sdkWarn({ prefix: 'WORKFLOW-INTAKE', args: [message] });
    emitEvent({ emitter: host, name: EVENTS.WORKFLOW.TEMPLATE_WARNING, payload: {
        stepId: node.id,
        path: 'intakeSteps',
        dropped,
        message,
    }, runContext: host._runCtx ?? null });
}

/**
 * Builds the stringified upstream context appendix for a step, spilling
 * oversized outputs to artifacts when above `intakeArtifactThreshold`.
 * @param {{host: WorkflowExecutor, node: WorkflowStep, compact?: boolean}} arg0
 * @returns {Promise<string>}
 */
export async function buildIntakeContextBlock({ host, node, compact = false }) {
    const targets = selectIntakeTargets({ host, node });
    // D2: the transfer window is a policy decision, not a handoff-mode one.
    // This path renders text, so it honours `select`/`tail` and marks the drop
    // (a summary needs rows — that is the ledger path's job).
    const policy = normalizeTransfer({ transfer: node.transfer ?? host.transfer ?? null });
    const tailLimit = policy.select === 'tail' ? policy.tail : null;
    // An explicit `tail` wins over the moderated default; `moderated` without one
    // keeps the handoff's own window.
    const effectiveTail = compact ? (tailLimit ?? LIMITS.transfer_tail_rows) : tailLimit;
    const chosen = effectiveTail != null ? targets.slice(-effectiveTail) : targets;
    const maxChars = compact ? LIMITS.upstream_inline_min_chars : LIMITS.max_intake_output_chars;
    let contextBlock = '';
    if (compact && chosen.length < targets.length) {
        contextBlock += `\n[Handoff: context compacted; showing the last ${chosen.length} of ${targets.length} upstream steps]`;
    } else if (chosen.length < targets.length) {
        // Never drop silently, whichever mode asked for the window.
        contextBlock += `\n[${policy.markerLabel}]: ${targets.length - chosen.length} earlier upstream steps omitted (not selected).`;
    }

    if (chosen.length > 0) {
        contextBlock += '\n\n=== Upstream Step Context ===';
        for (const s of chosen) {
            const full = stringifyTemplateValue({ value: s.output });
            if (host.intakeArtifactThreshold > 0 && full.length > host.intakeArtifactThreshold) {
                try {
                    const path = await saveIntakeArtifact({ host, node, sourceId: s.id, content: full });
                    contextBlock += `\n[Output from Step "${s.id}"]: too large to inline (${full.length} chars) — read artifact ${path}\n`;
                    continue;
                } catch (err) {
                    const reason = err instanceof Error ? err.message : String(err);
                    sdkWarn({ prefix: 'WORKFLOW-EXECUTOR', args: [`Artifact intake failed for step "${s.id}": ${reason} — inlining truncated text.`] });
                }
            }
            contextBlock += `\n[Output from Step "${s.id}"]: \n${truncateForPrompt({ text: full, maxChars })}\n`;
        }
    }
    return contextBlock;
}

/**
 * Ledger-mode intake: real message rows from the selected upstream steps,
 * rendered through the shared transfer primitive. Same-backend rows replay
 * verbatim (roles + tool pairing preserved); a foreign backend — or a step
 * whose rows were never shaped for a known backend — degrades to a digest row.
 * @param {{host: WorkflowExecutor, node: WorkflowStep, provider: string}} arg0
 * @returns {Promise<Array<ChatRow>>}
 */
export async function buildIntakeRows({ host, node, provider }) {
    const targets = selectIntakeTargets({ host, node });
    if (targets.length === 0) return [];
    const units = targets.map((s) => ({
        id: s.id,
        output: s.output,
        ...(s._backend ? { messages: s.deltaMessages ?? s.messages, provider: s._backend } : {}),
    }));
    const rendered = await renderTransfer({
        units,
        transfer: node.transfer ?? host.transfer ?? null,
        targetProvider: provider,
        maxChars: LIMITS.max_intake_output_chars,
    });
    return rendered.rows;
}

/**
 * Persists an oversized upstream output and returns its path. Reuses the
 * SDK artifacts tool so the intake reference and the `save_artifact` tool
 * share one directory/manifest.
 * @param {{host: WorkflowExecutor, node: WorkflowStep, sourceId: string, content: string}} arg0
 * @returns {Promise<string>}
 */
export async function saveIntakeArtifact({ host, node, sourceId, content }) {
    if (!host._artifactTool) {
        host._artifactTool = createSaveArtifactTool({ dir: host.artifactDir, eventEmitter: host });
    }
    return host._artifactTool.execute({ args: { name: `${node.id}__${sourceId}.txt`, content } });
}

/**
 * Resolves a step's system/user prompts, optional pre-step objective pass,
 * template interpolations, goal handoff block, and ledger/text intake.
 * @param {{host: WorkflowExecutor, node: WorkflowStep, preStep?: boolean, stepCtx?: RunContext|null, model?: string|null, provider?: string|null}} arg0
 * @returns {Promise<{resolvedSystem: string, resolvedUser: string, transferRows: Array<ChatRow>}>}
 */
export async function prepareStepPrompts({ host, node, preStep = false, stepCtx = null, model = null, provider = null }) {
    if (preStep) {
        await runObjectivePass({ p: {
            ctx: host._agentContext,
            client: host.client,
            model: model ?? await host._stepModel(node),
            progress: objectiveProgressDigest({ messages: node.messages ?? [] }),
            // G5: the restatement is its own session, but it announces a
            // run-scoped id instead of an auto uuid (it used to announce one).
            sessionId: host._runCtx?.runId ? `${host._runCtx.runId}:objective` : null,
            signal: node._stepSignal ?? host.signal ?? null,
            approval: host._approvalPolicy ?? null,
            emit: ({ outcome }) => (stepCtx ?? host._runCtx)?.emit({ emitter: host, name: EVENTS.CLIENT.OBJECTIVE_UPDATED, payload: outcome }),
        } });
    }
    // C1: interpolate against the step's ANCESTORS, not the live completed set.
    const stepOutputs = outputsForNode({ host, node });
    const knownStepIds = new Set(host.steps.keys());
    const baseSystem = interpolateTemplate({ template: node.systemPrompt ?? '', outputs: stepOutputs, stepId: node.id, emitter: host, context: host.context, known: knownStepIds });
    let resolvedUser = interpolateTemplate({ template: node.userPromptTemplate ?? '', outputs: stepOutputs, stepId: node.id, emitter: host, context: host.context, known: knownStepIds });
    const alreadyInjected = (node.messages ?? []).some((m) =>
        typeof m?.content === 'string' && m.content.includes(OBJECTIVE_TAG))
        || baseSystem.includes(OBJECTIVE_TAG);
    const handoff = normalizeHandoff({ handoff: node.handoff });
    const _ob = alreadyInjected ? '' : goalBlockForHandoff({ ctx: host._agentContext, handoff });
    // Ledger mode replaces the stringified appendix with real rows, but only
    // when the target backend is known (Phase 1: the naive engine). Other
    // engines stay on stringify until wired.
    const policy = normalizeTransfer({ transfer: node.transfer ?? host.transfer ?? null });
    const useLedger = policy.mode === 'ledger' && !!provider && handoff.context !== 'clean';
    const transferRows = useLedger ? await buildIntakeRows({ host, node, provider }) : [];
    const contextAppendix = (handoff.context === 'clean' || useLedger) ? '' : await buildIntakeContextBlock({ host, node, compact: handoff.context === 'moderated' });
    const moderatedNote = handoff.context === 'moderated' && _ob && !_ob.includes(HANDOFF_MODERATED_MARKER)
        ? `\n${HANDOFF_MODERATED_MARKER}` : '';
    const resolvedSystem = [baseSystem, _ob + moderatedNote].filter(Boolean).join('\n\n');
    resolvedUser = [resolvedUser, contextAppendix].filter(Boolean).join('\n\n');
    return { resolvedSystem, resolvedUser, transferRows };
}

/**
 * Opens one serializable HITL approval gate and persists its pending metadata
 * on `node` so a mid-gate checkpoint re-opens the same gate (D16).
 * @param {{host: WorkflowExecutor, stepCtx: RunContext, gateEvent: string, payload: {systemPrompt?: string|null, userPrompt?: string|null, extensionRound?: number|null, [key: string]: unknown}, onTimeout?: Function|null, node?: WorkflowStep|null, restoredId?: string|null}} arg0
 * @returns {Promise<{approved: boolean, systemPrompt?: string, userPrompt?: string, timedOut?: boolean}>}
 */
export async function openApprovalGate({ host, stepCtx, gateEvent, payload, onTimeout = null, node = null, restoredId = null }) {
    const approvalId = restoredId ?? `${host._approvalIdPrefix}approval_${host._approvalSeq++}`;
    const coordinator = new ApprovalCoordinator({ timeoutMs: host.hitlTimeoutMs });
    host._pendingApprovals.set(approvalId, coordinator);
    if (onTimeout) coordinator.onTimeout({ cb: onTimeout });
    if (node) {
        node._hitlGate = {
            approvalId,
            gateEvent,
            systemPrompt: payload.systemPrompt ?? null,
            userPrompt: payload.userPrompt ?? null,
            extensionRound: payload.extensionRound ?? null,
        };
    }
    stepCtx.emit({ emitter: host, name: gateEvent, payload: { approvalId, timeoutMs: host.hitlTimeoutMs, ...payload } });
    const kernelRequest = await host._reaCall({ method: 'requestApproval', payload: {
        kind: gateEvent,
        payload: {
            approvalId,
            stepId: node?.id ?? null,
            ...(payload.systemPrompt !== undefined ? { systemPrompt: payload.systemPrompt } : {}),
            ...(payload.userPrompt !== undefined ? { userPrompt: payload.userPrompt } : {}),
            ...(payload.extensionRound !== undefined ? { extensionRound: payload.extensionRound } : {}),
        },
        timeoutMs: host.hitlTimeoutMs,
    } });
    const kernelApprovalId = kernelRequest && typeof kernelRequest === 'object'
        && typeof /** @type {{id?: unknown}} */ (kernelRequest).id === 'string'
        ? /** @type {string} */ (/** @type {{id: string}} */ (kernelRequest).id)
        : null;
    try {
        const res = await coordinator.wait({ signal: node?._stepSignal ?? host.signal });
        if (kernelApprovalId !== null) {
            await host._reaCall({ method: 'resolveApproval', payload: {
                id: kernelApprovalId,
                approved: res?.approved === true,
                resolution: {
                    approvalId,
                    gateEvent,
                    approved: res?.approved === true,
                    ...(coordinator.timedOut ? { timedOut: true } : {}),
                },
            } });
        }
        return coordinator.timedOut ? { ...res, timedOut: true } : res;
    } finally {
        host._pendingApprovals.delete(approvalId);
        if (node && node._hitlGate?.approvalId === approvalId) delete node._hitlGate;
    }
}

/**
 * Intercepts a `hitl`-flagged step for operator verification, replaying a
 * checkpointed decision once on resume or opening a durable approval gate.
 * @param {{host: WorkflowExecutor, node: WorkflowStep, resolvedSystem: string, resolvedUser: string, stepCtx?: RunContext}} arg0
 * @returns {Promise<{system: string, user: string}|null>}
 */
export async function resolveHitl({ host, node, resolvedSystem, resolvedUser, stepCtx = host._runCtx }) {
    if (!node.hitl) return { system: resolvedSystem, user: resolvedUser };
    sdkLog({ prefix: 'WORKFLOW-EXECUTOR', args: [`Step [${node.id}] requires manual verification. Intercepting.`] });
    const restored = node._hitlGate?.gateEvent === EVENTS.WORKFLOW.HITL_PENDING ? node._hitlGate : null;
    /** @type {{approved: boolean, systemPrompt?: string|null, userPrompt?: string|null, timedOut?: boolean}|null} */
    let approval = null;
    if (node._hitlDecision && host._resumingRun && !host._replayedStepDecisions.has(node.id)) {
        host._replayedStepDecisions.add(node.id);
        approval = node._hitlDecision;
        sdkLog({ prefix: 'WORKFLOW-EXECUTOR', args: [`Step [${node.id}] HITL decision replayed from the checkpoint (approved=${approval.approved}).`] });
    }
    if (!approval) {
        // Intentional divergence (A6): kept separate from the iteration-limit
        // no-listener check — different event, error handling and return value.
        if (host.listenerCount(EVENTS.WORKFLOW.HITL_PENDING) === 0) {
            const err = new OrchestrationError({ message: `Step [${node.id}] opened a HITL gate but no listener is registered on '${EVENTS.WORKFLOW.HITL_PENDING}' — failing the step.` });
            sdkWarn({ prefix: 'WORKFLOW-EXECUTOR', args: [err.message] });
            (/** @type {RunContext} */ (stepCtx)).emit({ emitter: host, name: EVENTS.WORKFLOW.STEP_GATE_REJECTED, payload: { stepId: node.id, reason: 'no_listener' } });
            host._markHitlGated({ node });
            host._recordStepError({ node, err, stepCtx });
            return null;
        }
        approval = await openApprovalGate({ host, stepCtx: /** @type {RunContext} */ (stepCtx), gateEvent: EVENTS.WORKFLOW.HITL_PENDING, payload: {
            stepId: node.id,
            systemPrompt: restored?.systemPrompt ?? resolvedSystem,
            userPrompt: restored?.userPrompt ?? resolvedUser,
        }, onTimeout: () => {
            (/** @type {RunContext} */ (stepCtx)).emit({ emitter: host, name: EVENTS.WORKFLOW.HITL_TIMEOUT, payload: { stepId: node.id } });
            (/** @type {RunContext} */ (stepCtx)).emit({ emitter: host, name: EVENTS.WORKFLOW.STEP_GATE_REJECTED, payload: { stepId: node.id, reason: 'timeout' } });
        }, node, restoredId: restored?.approvalId ?? null });
    }
    const resolved = {
        system: approval.systemPrompt || restored?.systemPrompt || resolvedSystem,
        user: approval.userPrompt || restored?.userPrompt || resolvedUser,
    };
    node._hitlDecision = {
        approved: !!approval.approved,
        systemPrompt: resolved.system,
        userPrompt: resolved.user,
    };
    if (!approval.approved) {
        if (!approval.timedOut) {
            sdkWarn({ prefix: 'WORKFLOW-EXECUTOR', args: [`Step [${node.id}] rejected by human operator.`] });
            (/** @type {RunContext} */ (stepCtx)).emit({ emitter: host, name: EVENTS.WORKFLOW.HITL_DECLINED, payload: { stepId: node.id, reason: 'declined' } });
            (/** @type {RunContext} */ (stepCtx)).emit({ emitter: host, name: EVENTS.WORKFLOW.STEP_GATE_REJECTED, payload: { stepId: node.id, reason: 'declined' } });
        }
        host._markHitlGated({ node });
        host._recordStepError({ node, err: new OrchestrationError({ message: `Step [${node.id}] was rejected by the human operator.` }), stepCtx });
        return null;
    }
    return resolved;
}

/**
 * Resolves a pending HITL gate by its serializable approvalId, routing nested
 * DAG ids to the owning child executor.
 * @param {{host: WorkflowExecutor, approvalId: string, approved: boolean, details?: Record<string, unknown>}} arg0
 * @returns {boolean}
 */
export function resolveApproval({ host, approvalId, approved, details = {} }) {
    // C-4: a decision is a boolean or it is a bug. The old default (`true`)
    // turned a missing field into an approval; a string "false" was coerced
    // by truthiness. Both now fail loudly before any gate is touched.
    if (typeof approved !== 'boolean') {
        throw new ConfigurationError({ message: 'WorkflowExecutor.resolveApproval requires { approved: boolean }', options: { option: 'approved' } });
    }
    const coordinator = host._pendingApprovals.get(approvalId);
    if (coordinator) {
        return coordinator.resolve({ approved, details });
    }
    for (const [prefix, child] of host._nestedApprovals) {
        const fullPrefix = `${host._approvalIdPrefix || ''}${prefix}:`;
        if (approvalId.startsWith(fullPrefix) || approvalId.startsWith(`${prefix}:`)) {
            return child.resolveApproval({ approvalId, approved, details });
        }
    }
    return false;
}

/**
 * Builds a step-verification function from an executor contract's criteria and
 * optional judge, or returns `undefined` when the contract declares neither.
 * @param {{host: WorkflowExecutor, contract: StepVerifyContract|null}} arg0
 * @returns {((output: unknown, ctx: Object) => Promise<{passed: boolean, evidence: string, fingerprint: string|null}>)|undefined}
 */
export function buildStepVerify({ host, contract }) {
    if (!contract || (!contract.criteria?.length && !contract.judge)) return undefined;
    return async (output, ctx) => {
        const text = typeof output === 'string' ? output : (output == null ? '' : JSON.stringify(output));
        const isPlain = ctx !== null && typeof ctx === 'object' && Object.getPrototypeOf(ctx) === Object.prototype;
        const checkCtx = isPlain ? { ...ctx, output, text, outputs: ctx } : (ctx ?? { output, text });
        const checks = await runCriteriaChecks({ ctx: checkCtx, criteria: contract.criteria, judge: contract.judge, signal: host.signal });
        const failed = checks.filter((x) => !x.passed);
        return {
            passed: failed.length === 0,
            evidence: failed.length ? `criteria_failed: ${failed.map((x) => x.name).join(', ')}` : 'criteria_passed',
            fingerprint: failed.length ? failed.map((x) => `${x.name}:${x.evidence ?? ''}`).join('|') : null,
        };
    };
}

/**
 * Claims one slot from the executor's replan budget, emitting either
 * `REPLAN_TRIGGERED` or `REPLAN_LIMIT` + `FAILED` when exhausted.
 * @param {{host: WorkflowExecutor, stepId: string, reason: string|undefined}} arg0
 * @returns {string}
 */
export function claimReplan({ host, stepId, reason }) {
    return claimReplanPolicy({
        used: host._replanCount,
        max: host.maxReplanCount,
        onExhausted: () => {
            const err = new Error(
                `Replan limit (${host.maxReplanCount}) reached — the evaluator still rejects step [${stepId}]. Shipping the unverified output is not allowed.`
            );
            (/** @type {RunContext} */ (host._runCtx)).emit({ emitter: host, name: EVENTS.WORKFLOW.REPLAN_LIMIT, payload: { stepId } });
            (/** @type {RunContext} */ (host._runCtx)).emit({ emitter: host, name: EVENTS.WORKFLOW.FAILED, payload: { failedSteps: [stepId], reason: err.message } });
            throw err;
        },
        onClaim: ({ next, label }) => {
            host._replanCount = next;
            (/** @type {RunContext} */ (host._runCtx)).emit({ emitter: host, name: EVENTS.WORKFLOW.REPLAN_TRIGGERED, payload: { failedStepId: stepId, reason: `${label} ${reason}` } });
            return label;
        },
    });
}
