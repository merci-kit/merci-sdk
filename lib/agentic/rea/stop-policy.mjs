// @ts-check
/**
 * @file Pure REA stop-precedence policy.
 * @version 1.0.0
 *
 * @description
 * First matching rule wins in the documented 1..10 order. The function is
 * pure and has no I/O, so every engine can share one stop contract.
 */

import { ConfigurationError } from '../../core/errors.mjs';
import {
    REA_DECISION_KIND,
    REA_RUN_STATUS,
    REA_STOP_REASON
} from './records.mjs';

/** @type {Set<string>} */
const ALLOWED_CAP_REASONS = new Set([
    REA_STOP_REASON.MAX_TURNS,
    REA_STOP_REASON.MAX_STEPS,
    REA_STOP_REASON.MAX_REPLANS,
    REA_STOP_REASON.MAX_FOLLOW_UPS,
    REA_STOP_REASON.MAX_INBOX_TURNS
]);

/** @type {Set<string>} */
const NON_STOP_DECISION_KINDS = new Set([
    REA_DECISION_KIND.CONTINUE,
    REA_DECISION_KIND.RETRY,
    REA_DECISION_KIND.REPLAN,
    REA_DECISION_KIND.COMPACT,
    REA_DECISION_KIND.REGROUND,
    REA_DECISION_KIND.AWAIT_APPROVAL
]);

/**
 * Evaluates the ordered REA stop policy. First match wins.
 * @param {{
 *   run?: Record<string, unknown>,
 *   signals?: {
 *     aborted?: boolean, humanStopped?: boolean, safetyBlocked?: boolean,
 *     budgetExceeded?: boolean, deadlineExceeded?: boolean,
 *     structuralCap?: { reason: string, detail?: string }|null,
 *     verificationFailed?: boolean, noProgress?: boolean,
 *     unrecoverableError?: boolean, degradedCompletion?: boolean,
 *     proposal?: { kind: string, verified?: boolean, reason?: string,
 *                  deliverable?: unknown, detail?: string, [k: string]: unknown }|null
 *   },
 *   verification?: { passed: boolean, results?: Array<{ name: string, passed: boolean }> }|null
 * }} [arg0]
 * @returns {{ stop: true, status: string, stopReason: string, detail?: string } | { stop: false, decisionKind: string }}
 */
export function evaluateStop({ run = {}, signals = {}, verification = null } = {}) {
    // 1. explicit human stop / abort wins even during verification.
    if (signals.humanStopped || signals.aborted) {
        return {
            stop: true,
            status: REA_RUN_STATUS.ABORTED,
            stopReason: signals.humanStopped ? REA_STOP_REASON.HUMAN_STOP : REA_STOP_REASON.ABORTED
        };
    }
    // 2. safety / guardrail block.
    if (signals.safetyBlocked) {
        return { stop: true, status: REA_RUN_STATUS.FAILED, stopReason: REA_STOP_REASON.SAFETY_BLOCK };
    }
    // 3. budget before deadline.
    if (signals.budgetExceeded) {
        return { stop: true, status: REA_RUN_STATUS.FAILED, stopReason: REA_STOP_REASON.BUDGET };
    }
    if (signals.deadlineExceeded) {
        return { stop: true, status: REA_RUN_STATUS.FAILED, stopReason: REA_STOP_REASON.TIMEOUT };
    }
    // 4. structural caps; unknown reasons map to max_turns with detail.
    if (signals.structuralCap) {
        const rawReason = typeof signals.structuralCap.reason === 'string' ? signals.structuralCap.reason : '';
        const known = ALLOWED_CAP_REASONS.has(rawReason);
        const stopReason = known ? rawReason : REA_STOP_REASON.MAX_TURNS;
        const detail = typeof signals.structuralCap.detail === 'string'
            ? signals.structuralCap.detail
            : (known ? undefined : rawReason);
        return detail === undefined
            ? { stop: true, status: REA_RUN_STATUS.FAILED, stopReason }
            : { stop: true, status: REA_RUN_STATUS.FAILED, stopReason, detail };
    }
    // 5. verification failure.
    if (signals.verificationFailed) {
        return { stop: true, status: REA_RUN_STATUS.FAILED, stopReason: REA_STOP_REASON.VERIFICATION };
    }
    // 6. no-progress detection.
    if (signals.noProgress) {
        return { stop: true, status: REA_RUN_STATUS.FAILED, stopReason: REA_STOP_REASON.NO_PROGRESS };
    }
    // 7. completion proposal, unless an unrecoverable error takes precedence (8).
    const proposal = signals.proposal ?? null;
    if (proposal?.kind === REA_DECISION_KIND.STOP && !signals.unrecoverableError) {
        const verified = proposal.verified === true || verification?.passed === true;
        if (verified && !signals.degradedCompletion) {
            return { stop: true, status: REA_RUN_STATUS.DONE, stopReason: REA_STOP_REASON.COMPLETED };
        }
        if (signals.degradedCompletion) {
            return {
                stop: true,
                status: REA_RUN_STATUS.UNVERIFIED,
                stopReason: REA_STOP_REASON.DEGRADED_COMPLETION,
                detail: proposal.detail ?? proposal.reason
            };
        }
        if (run?.completionPolicy === 'allow_unverified') {
            return {
                stop: true,
                status: REA_RUN_STATUS.UNVERIFIED,
                stopReason: REA_STOP_REASON.UNVERIFIED_COMPLETION,
                detail: proposal.detail ?? proposal.reason
            };
        }
        return {
            stop: true,
            status: REA_RUN_STATUS.FAILED,
            stopReason: REA_STOP_REASON.VERIFICATION,
            detail: 'completion requires external verification'
        };
    }
    // 8. unrecoverable runtime error.
    if (signals.unrecoverableError) {
        return { stop: true, status: REA_RUN_STATUS.FAILED, stopReason: REA_STOP_REASON.ERROR };
    }
    // 9. non-stop proposal, validated.
    if (proposal !== null) {
        const kind = proposal?.kind;
        if (!NON_STOP_DECISION_KINDS.has(kind)) {
            throw new ConfigurationError({
                message: `evaluateStop: invalid proposal.kind '${String(kind)}'.`,
                options: { option: 'proposal.kind' }
            });
        }
        return { stop: false, decisionKind: kind };
    }
    // 10. no proposal means continue.
    return { stop: false, decisionKind: REA_DECISION_KIND.CONTINUE };
}
