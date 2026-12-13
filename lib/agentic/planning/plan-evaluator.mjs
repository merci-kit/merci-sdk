// @ts-check
import { structuredLlmCall } from './planner-utils.mjs';
import { getDagPlanEvalSchema, DAG_PLAN_EVAL_PROMPT } from '../../core/prompts.mjs';
import { noulQuestion } from '../../messaging/decision.mjs';
import { LIMITS } from '../../core/limit-config.mjs';

/**
 * @file PlanEvaluator — the plan-level plan → evaluate → replan gate.
 * @version 0.12.0
 *
 * @description
 * Answers `continue` / `replan` / `done` / `abort` for the whole plan at a
 * wave boundary. `WorkflowExecutor` already applies the verdict and patches
 * the plan (`evaluatePlan` / `applyEvaluatorPatch`); this class supplies the
 * evaluator the executor asks for. The `replan` patch is limited to the op
 * names the patch engine accepts, and a decisive System One pass can skip the
 * LLM call entirely. An outage throws — the executor owns the fallback, so a
 * failure must not read as "continue".
 */

/**
 * @typedef {Object} PlanEvaluatorOptions
 * @property {import('./planner-utils.mjs').StructuredClient} [client]
 * @property {string} [model]
 * @property {string} [structuredOutput] - 'tool' selects tool-capture mode.
 * @property {number} [timeoutMs] - Total deadline per evaluation attempt (ms).
 * @property {import('../decision-gate.mjs').DecisionGate|null} [decisionGate] - Optional System One pre-check.
 * @property {((usage: Record<string, unknown>) => void)|null} [onUsage] - Reports each evaluation call's usage.
 */

export class PlanEvaluator {
    /**
     * @param {{options?: PlanEvaluatorOptions}} arg0 -
     */
    constructor({ options = {} } = {}) {
        this.client = options.client;
        this.model = options.model;
        this._useToolCapture = options.structuredOutput === 'tool';
        this._timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : undefined;
        this.decisionGate = options.decisionGate ?? null;
        this.onUsage = options.onUsage ?? null;
    }

    /**
     * @param {{plan: unknown, progress: unknown, objective?: string|null, context?: unknown, signal?: AbortSignal|null}} arg0 -
     * @returns {Promise<{verdict: 'continue'|'replan'|'done'|'abort', reason: string, patch?: {ops: Array<Record<string, unknown>>}}>}
     */
    async evaluate({ plan, progress, objective = null, context = null, signal = null }) {
        // A state small enough to judge deterministically may skip the LLM when
        // the gate is certain; an escalation or a large state keeps the LLM path.
        const gateState = { objective, progress };
        if (this.decisionGate?.available && JSON.stringify(gateState).length <= LIMITS.decision_state_max_chars) {
            const result = await this.decisionGate.gate({
                state: gateState,
                question: noulQuestion({
                    instructions: 'Does the current plan still reach the objective with the progress so far?',
                    criteria: {
                        true: 'The pending steps still reach the objective.',
                        false: 'The plan no longer reaches the objective and needs an edit.',
                    },
                }),
                signal,
            });
            if (!result.escalated && result.verdict === true && result.certainty !== null && result.certainty >= LIMITS.decision_skip_certainty) {
                return { verdict: 'continue', reason: 'decision_gate_pass' };
            }
        }
        return /** @type {{verdict: 'continue'|'replan'|'done'|'abort', reason: string, patch?: {ops: Array<Record<string, unknown>>}}} */ (
            await structuredLlmCall({
                client: /** @type {import('./planner-utils.mjs').StructuredClient} */ (this.client),
                model: this.model,
                systemMessage: 'You are an expert Plan-Level Workflow Auditor.',
                schema: getDagPlanEvalSchema(),
                prompt: DAG_PLAN_EVAL_PROMPT({ plan, progress, objective, context }),
                label: 'Evaluating the workflow plan against its progress',
                schemaName: 'plan_evaluation',
                useToolCapture: this._useToolCapture,
                signal,
                timeoutMs: this._timeoutMs,
                onUsage: this.onUsage,
            })
        );
    }
}
