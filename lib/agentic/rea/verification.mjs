// @ts-check
/**
 * @file Verifier interface and contract/deliverable adapters.
 * @version 1.0.0
 *
 * @description
 * Wraps existing criteria checks and deliverable validation behind the small
 * `{ name, verify }` verifier contract. Verifier failures are collected as
 * results; `runVerifiers` never lets a thrown verifier crash the run.
 */

import { runCriteriaChecks, validateDeliverable } from '../agentic-step-utils.mjs';

/**
 * @typedef {{ name: string, verify: (ctx: { run: object, context?: unknown, signal?: AbortSignal|null }) => Promise<{ passed: boolean, failed?: string[], evidence?: unknown, tokens?: number }>|{ passed: boolean, failed?: string[], evidence?: unknown, tokens?: number } }} Verifier
 * @typedef {{ name: string, passed: boolean, failed: string[], evidence: unknown, tokens: number }} VerifierResult
 */

/**
 * Runs verifiers sequentially and normalizes their verdicts. Thrown verifiers
 * become failed results with the error message as evidence.
 * @param {{ verifiers?: Array<Verifier>, run?: object, context?: unknown, signal?: AbortSignal|null }} [arg0]
 * @returns {Promise<{ passed: boolean, results: Array<VerifierResult> }>}
 */
export async function runVerifiers({ verifiers = [], run = {}, context = null, signal = null } = {}) {
    const list = Array.isArray(verifiers) ? verifiers : [];
    /** @type {Array<VerifierResult>} */
    const results = [];
    for (let i = 0; i < list.length; i += 1) {
        const verifier = list[i];
        const name = verifier && typeof verifier.name === 'string' && verifier.name !== ''
            ? verifier.name
            : `verifier-${i + 1}`;
        try {
            if (!verifier || typeof verifier.verify !== 'function') {
                throw new Error(`Verifier '${name}' has no verify() function.`);
            }
            const raw = await verifier.verify({ run, context, signal });
            if (!raw || typeof raw !== 'object' || typeof raw.passed !== 'boolean') {
                throw new Error(`Verifier '${name}' must return { passed: boolean }.`);
            }
            const passed = raw.passed === true;
            const failed = Array.isArray(raw.failed)
                ? raw.failed.map((entry) => String(entry))
                : (passed ? [] : [name]);
            const tokens = typeof raw.tokens === 'number' && Number.isFinite(raw.tokens) ? raw.tokens : 0;
            results.push({
                name,
                passed,
                failed,
                evidence: raw.evidence === undefined ? null : raw.evidence,
                tokens
            });
        } catch (error) {
            results.push({
                name,
                passed: false,
                failed: [name],
                evidence: error instanceof Error ? error.message : String(error),
                tokens: 0
            });
        }
    }
    return { passed: results.every((result) => result.passed), results };
}

/**
 * Wraps a completion contract (`{ criteria, judge }`) around runCriteriaChecks.
 * @param {{ contract?: { criteria?: Array<{name: string, check: Function}>, judge?: Function|null }|null, name?: string }} [arg0]
 * @returns {Verifier}
 */
export function createContractVerifier({ contract = {}, name = 'contract' } = {}) {
    const cfg = contract && typeof contract === 'object' ? contract : {};
    const criteria = Array.isArray(cfg.criteria) ? cfg.criteria : [];
    const judge = typeof cfg.judge === 'function' ? cfg.judge : null;
    return {
        name,
        /** @param {{ run?: object, context?: unknown, signal?: AbortSignal|null }} [arg0] */
        async verify(arg0 = {}) {
            const { context = null, signal = null } = arg0;
            const ctxIn = context && typeof context === 'object'
                ? /** @type {Record<string, unknown>} */ (context)
                : {};
            const rawOutput = ctxIn.output ?? ctxIn.text ?? '';
            const output = typeof rawOutput === 'string' ? rawOutput : String(rawOutput ?? '');
            const text = typeof ctxIn.text === 'string' ? ctxIn.text : output;
            const ctx = {
                ...ctxIn,
                output,
                text,
                messages: Array.isArray(ctxIn.messages) ? ctxIn.messages : [],
                session: ctxIn.session ?? null
            };
            const checks = await runCriteriaChecks({
                ctx,
                criteria,
                judge,
                judgeOnPass: true,
                signal
            });
            const failed = checks.filter((check) => !check.passed).map((check) => check.name);
            return {
                passed: failed.length === 0,
                failed,
                evidence: checks,
                tokens: 0
            };
        }
    };
}

/**
 * Wraps validateDeliverable for the session's `_outputSchema`.
 * @param {{ session?: import('../agentic-core.mjs').Session|null, name?: string, correctionPrefix?: string }} [arg0]
 * @returns {Verifier}
 */
export function createDeliverableVerifier({ session = null, name = 'deliverable', correctionPrefix = undefined } = {}) {
    return {
        name,
        /** @param {{ run?: object, context?: unknown, signal?: AbortSignal|null }} [arg0] */
        async verify(arg0 = {}) {
            const { context = null } = arg0;
            const ctx = context && typeof context === 'object'
                ? /** @type {Record<string, unknown>} */ (context)
                : {};
            const rawOutput = ctx.output ?? ctx.text ?? '';
            const content = typeof rawOutput === 'string' ? rawOutput : String(rawOutput ?? '');
            const validation = await validateDeliverable({
                session,
                content,
                correctionPrefix
            });
            if (validation.ok) {
                return { passed: true, failed: [], evidence: '', tokens: 0 };
            }
            return {
                passed: false,
                failed: [name],
                evidence: validation.correction ?? validation.content,
                tokens: 0
            };
        }
    };
}
