// @ts-check
/**
 * @file Budget handle adapter over an existing loop budget controller.
 * @version 1.0.0
 *
 * @description
 * Keeps the existing `createLoopBudgetController` as the single ledger owner
 * while presenting the flatter kernel budget-handle surface.
 */

import { BudgetExceededError, ConfigurationError } from '../../core/errors.mjs';

/**
 * @typedef {{
 *   maxOutputTokens: number|null,
 *   settleUsage: (arg0: { usage?: unknown, content?: string, streamedChars?: number }) => void,
 *   chargeFailure: (arg0: { reason?: unknown, streamedChars?: number|null }) => void,
 *   release: () => void
 * }} StepBudgetHandle
 */

/**
 * @typedef {{
 *   admitStep: Function,
 *   enforcePostStepCaps?: Function,
 *   assertCompactionBudget?: Function,
 *   recordCompactionUsage?: Function,
 *   invalidatePromptFloor?: Function
 * }} LoopBudgetController
 */

/**
 * @typedef {{
 *   snapshot?: Function
 * }} BudgetRun
 */

/** @param {unknown} value @returns {unknown} */
function cloneValue(value) {
    if (value === undefined || value === null) return value ?? null;
    try {
        return structuredClone(value);
    } catch {
        return typeof value === 'object' ? { .../** @type {object} */ (value) } : value;
    }
}

/**
 * Wraps a loop budget controller.
 * @param {{
 *   controller?: LoopBudgetController,
 *   run?: BudgetRun|null,
 *   onStop?: ((arg0: { reason: string, error: unknown, run: BudgetRun|null }) => void)|null
 * }} [arg0]
 * @returns {{
 *   admitStep: (arg0?: { messages?: Array<unknown>, signal?: AbortSignal|null }) => Promise<StepBudgetHandle>,
 *   settle: (arg0?: { usage?: unknown, content?: string, streamedChars?: number }) => void,
 *   release: () => void,
 *   chargeFailure: (arg0?: { reason?: unknown, streamedChars?: number|null }) => void,
 *   enforcePostStepCaps: () => void,
 *   assertCompactionBudget: () => void,
 *   recordCompactionUsage: (arg0?: { usage?: unknown }) => void,
 *   invalidatePromptFloor: () => void,
 *   snapshot: () => Record<string, unknown>
 * }}
 */
export function createLoopBudgetHandle({ controller, run = null, onStop = null } = {}) {
    if (!controller || typeof controller !== 'object') {
        throw new ConfigurationError({
            message: 'createLoopBudgetHandle requires a budget controller.',
            options: { option: 'controller' }
        });
    }
    const ctl = /** @type {LoopBudgetController} */ (controller);
    /** @type {StepBudgetHandle|null} */
    let activeStep = null;
    let released = false;
    const stopHook = typeof onStop === 'function' ? onStop : null;

    /**
     * @template T
     * @param {() => T} fn -
     * @returns {T}
     */
    const guardBudget = (fn) => {
        try {
            return fn();
        } catch (error) {
            if (error instanceof BudgetExceededError && stopHook) {
                stopHook({ reason: 'budget', error, run });
            }
            throw error;
        }
    };

    /** @returns {StepBudgetHandle} */
    const requireStep = () => {
        if (!activeStep) {
            throw new ConfigurationError({
                message: 'createLoopBudgetHandle: no step admitted; call admitStep() first.',
                options: { option: 'step' }
            });
        }
        return activeStep;
    };

    return {
        async admitStep({ messages = [], signal = null } = {}) {
            const step = /** @type {StepBudgetHandle} */ (await ctl.admitStep({ messages, signal }));
            activeStep = step;
            released = false;
            return step;
        },
        settle({ usage = null, content = '', streamedChars = 0 } = {}) {
            const step = requireStep();
            if (typeof step.settleUsage === 'function') {
                step.settleUsage({ usage, content, streamedChars });
            }
        },
        release() {
            if (!activeStep || released) return;
            released = true;
            if (typeof activeStep.release === 'function') activeStep.release();
        },
        chargeFailure({ reason = null, streamedChars = null } = {}) {
            const step = requireStep();
            if (typeof step.chargeFailure === 'function') {
                step.chargeFailure({ reason, streamedChars });
            }
        },
        enforcePostStepCaps() {
            guardBudget(() => {
                if (typeof ctl.enforcePostStepCaps === 'function') ctl.enforcePostStepCaps();
            });
        },
        assertCompactionBudget() {
            guardBudget(() => {
                if (typeof ctl.assertCompactionBudget === 'function') ctl.assertCompactionBudget();
            });
        },
        recordCompactionUsage({ usage = null } = {}) {
            guardBudget(() => {
                if (typeof ctl.recordCompactionUsage === 'function') ctl.recordCompactionUsage({ usage });
            });
        },
        invalidatePromptFloor() {
            if (typeof ctl.invalidatePromptFloor === 'function') ctl.invalidatePromptFloor();
        },
        snapshot() {
            const snap = run && typeof run === 'object' && typeof run.snapshot === 'function'
                ? run.snapshot()
                : null;
            const state = snap && typeof snap === 'object' && 'state' in snap
                ? /** @type {{ state?: Record<string, unknown> }} */ (snap).state ?? null
                : null;
            return {
                runId: state?.runId ?? null,
                active: activeStep !== null,
                released,
                maxOutputTokens: activeStep?.maxOutputTokens ?? null,
                usage: cloneValue(state?.usage ?? null),
                budget: cloneValue(state?.budget ?? null)
            };
        }
    };
}
