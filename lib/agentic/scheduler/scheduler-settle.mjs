// @ts-check

/**
 * @file Dispatch claim/run and attempt settle transitions for `WorkScheduler`.
 * @version 0.12.0
 */
import { randomUUID } from 'node:crypto';

import { EVENTS, RunContext, runWithRunContext } from '../../core/events.mjs';
import { LIMITS } from '../../core/limit-config.mjs';
import { FailureClass, classifyFailure } from '../loops/index.mjs';
import { failureEvidence, normalizeRunResult, retryDelayMs } from './retry.mjs';
import {
    NON_RETRYABLE_FAILURE_CLASSES,
    cleanupWorkspace,
    numericUsage,
    persistAttempt,
    releaseClaim,
    rememberCompleted
} from './scheduler-attempts.mjs';
import { accumulateUsage, workThreadId } from './state.mjs';

/** @typedef {import('./normalize.mjs').WorkItem} WorkItem */
/** @typedef {import('./retry.mjs').NormalizedRunResult} NormalizedRunResult */
/** @typedef {import('./scheduler.mjs').ParkedEntry} ParkedEntry */
/** @typedef {import('./scheduler.mjs').RetryEntry} RetryEntry */
/** @typedef {import('./scheduler.mjs').SchedulerContext} SchedulerContext */
/** @typedef {import('./scheduler.mjs').SchedulerEntry} SchedulerEntry */
/** @typedef {import('./scheduler.mjs').SchedulerState} SchedulerState */

/**
 * Claim the item and start one attempt. The slot is reserved synchronously;
 * a failed or throwing claim skips the item for this tick. Policy health is
 * re-read here, not only at the top of the tick: an edit that breaks
 * `preflight()` mid-tick must not dispatch an attempt that renders the new
 * prompt under the old config (F1-3).
 *
 * The three outcomes are distinct on purpose: a retry that is refused must
 * not be mistaken for a lost claim (W1-9) — no claim was taken, so nothing
 * is released and the attempt keeps its number.
 * @param {{
 *   state: SchedulerState,
 *   ctx: SchedulerContext,
 *   item: WorkItem,
 *   attempt: number|null,
 *   lane: string,
 *   kind?: 'failure'|'continuation'|null
 * }} arg0 -
 * @returns {Promise<'started'|'preflight'|'failed'>} How the claim ended.
 */
export async function claimAndStart({ state, ctx, item, attempt, lane, kind = null }) {
    const identifier = item.identifier;
    /** @type {string[]} */
    let preflightErrors;
    try {
        preflightErrors = ctx.preflightErrors();
    } catch (error) {
        ctx.emitInternalError({ op: 'preflight', error });
        ctx.emit({
            name: EVENTS.WORK_ITEM.CLAIM_FAILED,
            payload: { workItemId: item.id, identifier, reason: 'preflight' }
        });
        return 'preflight';
    }
    if (preflightErrors.length > 0) {
        ctx.emit({
            name: EVENTS.WORK_ITEM.CLAIM_FAILED,
            payload: { workItemId: item.id, identifier, reason: 'preflight' }
        });
        return 'preflight';
    }
    state.claiming.set(identifier, lane);
    let acquired = false;
    try {
        acquired = await state.claims.acquire({
            workItemId: identifier,
            owner: state.owner,
            now: ctx.now()
        });
    } catch {
        state.claiming.delete(identifier);
        ctx.emit({
            name: EVENTS.WORK_ITEM.CLAIM_FAILED,
            payload: { workItemId: item.id, identifier, reason: 'error' }
        });
        return 'failed';
    }
    if (acquired !== true) {
        state.claiming.delete(identifier);
        ctx.emit({
            name: EVENTS.WORK_ITEM.CLAIM_FAILED,
            payload: { workItemId: item.id, identifier, reason: 'not_acquired' }
        });
        return 'failed';
    }
    state.claiming.delete(identifier);
    // Register before the stop check so the acquired claim has exactly one
    // owner for its release; nothing awaits between here and the stop test.
    const newlyClaimed = !state.claimed.has(identifier);
    if (newlyClaimed) {
        state.claimed.add(identifier);
        state.claimItems.set(identifier, item);
    }
    if (state.stopped) {
        await releaseClaim({ state, ctx, identifier, reason: state.stopReason, keepAttempt: true });
        return 'failed';
    }
    if (state.cancelRequested.delete(identifier)) {
        await park({ state, ctx, entry: { identifier, item }, reason: 'canceled' });
        return 'failed';
    }
    const now = ctx.now();
    // The marker is durable before the effect: a process that dies mid-attempt
    // leaves it behind, and the next start counts it as one failure (F2-2).
    await persistAttempt({
        state,
        ctx,
        identifier,
        id: item.id,
        inFlight: { attemptId: randomUUID(), startedAt: now }
    });
    /** @type {SchedulerEntry} */
    const entry = {
        id: identifier,
        identifier,
        item,
        attempt: attempt ?? 1,
        kind,
        lane,
        startedAt: now,
        lastProgressAt: now,
        controller: new AbortController(),
        runContext: RunContext.child(state.runCtx),
        disposition: null,
        workspace: null,
        prepared: false,
        threadId: workThreadId({ identifier }),
        promise: null
    };
    state.running.set(identifier, entry);
    // Start the attempt before the dispatch events: a host emitter that
    // throws can then never leave a claimed, running entry with no promise
    // to settle it. The settle runs in a later microtask, so the events
    // still precede it.
    entry.promise = Promise.resolve(runAttempt({ state, ctx, entry })).then(
        (result) => onSettled({ state, ctx, entry, result }),
        (error) => onSettled({ state, ctx, entry, result: normalizeRunResult({ error, signal: entry.controller.signal }) })
    );
    if (newlyClaimed) {
        ctx.emit({
            name: EVENTS.WORK_ITEM.CLAIMED,
            payload: { workItemId: item.id, identifier, attempt: entry.attempt, owner: state.owner }
        });
    }
    state.totals.dispatches += 1;
    ctx.emit({
        name: EVENTS.WORK_ITEM.DISPATCHED,
        runContext: entry.runContext,
        payload: {
            workItemId: item.id,
            identifier,
            attempt: entry.attempt,
            lane,
            state: item.state,
            priority: item.priority,
            runId: entry.runContext.runId
        }
    });
    return 'started';
}

/**
 * One attempt (§3.7/§3.9). `ensure` and `beforeRun` precede the workflow;
 * `afterRun` runs only when `beforeRun` succeeded, always after the
 * workflow, and its failure never fails the attempt (SCH-24). An `ensure`
 * or `beforeRun` throw is an ordinary attempt failure, so it retries.
 * @param {{state: SchedulerState, ctx: SchedulerContext, entry: SchedulerEntry}} arg0 -
 * @returns {Promise<NormalizedRunResult>}
 */
export async function runAttempt({ state, ctx, entry }) {
    const reportProgress = () => {
        entry.lastProgressAt = ctx.now();
    };
    const workspace = state.config.workspace;
    const signal = entry.controller.signal;
    /** @type {string} */
    let outcome = 'failed';
    try {
        if (workspace !== null && workspace !== undefined) {
            // The workspace emits its own events; running them under this
            // attempt's context is what joins `workspace:*` to the
            // `work_item:dispatched` that caused it.
            entry.workspace = /** @type {Record<string, unknown>} */ (await runWithRunContext({
                runContext: entry.runContext,
                // The key is the identifier, but the owner is the item: a
                // recycled identifier must not inherit the old workspace.
                fn: () => workspace.ensure({
                    workItemId: entry.identifier,
                    identifier: entry.identifier,
                    ownerId: entry.item.id,
                    signal
                })
            }));
            // Bind the ensured workspace to this attempt's checkpoint thread
            // before `beforeRun` acquires its claim. A binding failure propagates
            // as an ordinary attempt failure: `entry.prepared` stays false so
            // `afterRun` is skipped, `beforeRun` never ran so no registry claim
            // was taken, and the ensured workspace stays reusable on retry. A
            // successful binding persists until the host unbinds/moves it.
            const bindCapable = /** @type {{bindSession?: (arg0: {workspace: Record<string, unknown>, sessionId: string}) => Promise<unknown>}} */ (/** @type {unknown} */ (workspace));
            if (typeof bindCapable.bindSession === 'function'
                && typeof entry.threadId === 'string' && entry.threadId.trim() !== '') {
                const threadId = entry.threadId;
                await runWithRunContext({
                    runContext: entry.runContext,
                    // Method call keeps the registry as `this`.
                    fn: () => bindCapable.bindSession?.({
                        workspace: /** @type {Record<string, unknown>} */ (entry.workspace),
                        sessionId: threadId
                    })
                });
            }
            await runWithRunContext({
                runContext: entry.runContext,
                fn: () => workspace.beforeRun({
                    workspace: /** @type {Record<string, unknown>} */ (entry.workspace),
                    signal
                })
            });
            entry.prepared = true;
        }
        const result = normalizeRunResult({
            result: /** @type {Record<string, unknown>|null} */ (await state.config.workflow.run({
                item: entry.item,
                attempt: entry.attempt,
                // The prompt maps this to its retry index: a continuation runs
                // as attempt 1 but is not a first run (F1-5/F2-8).
                continuation: entry.kind === 'continuation',
                workspace: entry.workspace,
                signal,
                runContext: entry.runContext,
                reportProgress,
                // Taxonomy from the previous failure, so a retry prompt can
                // name what already failed.
                lastFailure: state.lastFailures.get(entry.identifier) ?? null,
                threadId: /** @type {string} */ (entry.threadId)
            })),
            signal
        });
        outcome = result.status;
        return result;
    } catch (error) {
        const result = normalizeRunResult({ error, signal });
        outcome = result.status;
        return result;
    } finally {
        if (workspace !== null && workspace !== undefined && entry.prepared) {
            try {
                await runWithRunContext({
                    runContext: entry.runContext,
                    fn: () => workspace.afterRun({
                        workspace: /** @type {Record<string, unknown>} */ (entry.workspace),
                        outcome,
                        signal
                    })
                });
            } catch {
                // SCH-24: afterRun failures never fail the attempt.
            }
        }
    }
}

/**
 * Queue a failure or stall retry. `attempt` is the number the retried run
 * receives, so the first failure retries as attempt 2; the delay exponent is
 * the failure ordinal (`attempt - 1`), which keeps the documented
 * `10s/20s/40s` backoff. A continuation is not scheduled here: it always
 * runs as attempt 1, so the dispatched ordinals of one claim lifetime can
 * read `[1, 2, 1]` (initial attempt, failure retry, continuation), per §3.7.
 * @param {{
 *   state: SchedulerState,
 *   ctx: SchedulerContext,
 *   entry: SchedulerEntry,
 *   item: WorkItem,
 *   attempt: number,
 *   failureClass: string,
 *   errorName: string|null,
 *   errorCode: string|null
 * }} arg0 -
 * @returns {void}
 */
export function scheduleFailureRetry({ state, ctx, entry, item, attempt, failureClass, errorName, errorCode }) {
    const delayMs = retryDelayMs({
        attempt: Math.max(1, attempt - 1),
        baseMs: state.config.retry.baseMs,
        maxMs: state.config.retry.maxMs
    });
    const dueAtMs = ctx.now() + delayMs;
    state.retries.set(entry.identifier, {
        identifier: entry.identifier,
        item,
        attempt,
        dueAtMs,
        delayMs,
        kind: 'failure',
        errorName,
        errorCode
    });
    ctx.emit({
        name: EVENTS.WORK_ITEM.RETRY_SCHEDULED,
        runContext: entry.runContext,
        payload: {
            workItemId: item.id,
            identifier: entry.identifier,
            attempt,
            delayMs,
            dueAtMs,
            failureClass
        }
    });
}

/**
 * The one failure decision shared by an ordinary failed attempt and a stall
 * retry disposition. `attempts` is incremented here, so `nextAttempt`
 * counts this failure: a non-retryable class parks immediately, reaching
 * `maxAttemptsPerItem` parks, and anything else gets one queued retry.
 *
 * A stall disposition forces `timedOut` for the retry decision, but only
 * after the base evidence is classified: a permission, environment, or
 * workflow code still parks on the first attempt (a stall while `ENOENT`
 * is an unreachable workspace, not a transient timeout). A plain canceled
 * attempt with no disposition and no evidence classifies as `unknown`; a
 * canceled result that still carries an error code keeps it, so a
 * permission block delivered as `canceled` parks instead of retrying.
 * A result flagged `nonRetryable` parks on its first failure, whatever the
 * taxonomy says.
 * @param {{
 *   state: SchedulerState,
 *   ctx: SchedulerContext,
 *   entry: SchedulerEntry,
 *   item: WorkItem,
 *   result: NormalizedRunResult,
 *   extraEvidence?: Record<string, unknown>|null
 * }} arg0 -
 * @returns {Promise<void>}
 */
export async function settleFailure({ state, ctx, entry, item, result, extraEvidence = null }) {
    const identifier = entry.identifier;
    const nextAttempt = (state.attempts.get(identifier) ?? 0) + 1;
    state.attempts.set(identifier, nextAttempt);
    const evidence = {
        ...failureEvidence({ result }),
        errorCode: result.errorCode ?? undefined
    };
    let failureClass = result.status === 'canceled' && extraEvidence === null
        && result.errorCode === null && result.errorName === null && result.timedOut !== true
        ? FailureClass.UNKNOWN
        : classifyFailure({ evidence });
    if (extraEvidence !== null && !NON_RETRYABLE_FAILURE_CLASSES.has(failureClass)) {
        failureClass = classifyFailure({ evidence: { ...evidence, ...extraEvidence } });
    }
    // The next attempt's prompt may read this as `last_failure`; it holds the
    // class and codes only, never the error message.
    state.lastFailures.set(identifier, {
        failureClass,
        errorCode: typeof result.errorCode === 'string' ? result.errorCode.slice(0, LIMITS.max_error_message_chars) : null,
        errorName: typeof result.errorName === 'string' ? result.errorName.slice(0, LIMITS.max_error_message_chars) : null,
        attempt: entry.attempt,
        at: ctx.now()
    });
    // The count and the last failure are persisted before any retry can
    // dispatch, so a crash mid-retry re-queues at the same failure count.
    await persistAttempt({ state, ctx, identifier, id: item.id });
    if (result.nonRetryable === true || NON_RETRYABLE_FAILURE_CLASSES.has(failureClass)) {
        ctx.emit({
            name: EVENTS.WORK_ITEM.FAILED,
            runContext: entry.runContext,
            payload: {
                workItemId: item.id,
                identifier,
                attempt: entry.attempt,
                failureClass,
                errorName: result.errorName,
                errorCode: result.errorCode
            }
        });
        await park({ state, ctx, entry, reason: 'non_retryable' });
        return;
    }
    if (nextAttempt >= state.config.limits.maxAttemptsPerItem) {
        ctx.emit({
            name: EVENTS.WORK_ITEM.FAILED,
            runContext: entry.runContext,
            payload: {
                workItemId: item.id,
                identifier,
                attempt: entry.attempt,
                failureClass,
                errorName: result.errorName,
                errorCode: result.errorCode
            }
        });
        await park({ state, ctx, entry, reason: 'attempts_exhausted' });
        return;
    }
    scheduleFailureRetry({
        state,
        ctx,
        entry,
        item,
        attempt: nextAttempt + 1,
        failureClass,
        errorName: result.errorName,
        errorCode: result.errorCode
    });
}

/**
 * Re-queue a due retry at the same attempt after a source error or a full
 * pool. The attempt budget does not move (AC9).
 * @param {{
 *   state: SchedulerState,
 *   ctx: SchedulerContext,
 *   entry: RetryEntry,
 *   now: number,
 *   delayMs: number,
 *   failureClass: string|null
 * }} arg0 -
 * @returns {void}
 */
export function requeueRetry({ state, ctx, entry, now, delayMs, failureClass }) {
    const dueAtMs = now + delayMs;
    state.retries.set(entry.identifier, { ...entry, dueAtMs, delayMs });
    ctx.emit({
        name: EVENTS.WORK_ITEM.RETRY_SCHEDULED,
        payload: {
            workItemId: entry.item.id,
            identifier: entry.identifier,
            attempt: entry.attempt,
            delayMs,
            dueAtMs,
            failureClass
        }
    });
}

/**
 * Park an item and keep its claim. Parking is what prevents a bound from
 * resetting into an unbounded re-dispatch loop (SCH-01).
 * @param {{
 *   state: SchedulerState,
 *   ctx: SchedulerContext,
 *   entry: {identifier: string, item: WorkItem, runContext?: RunContext},
 *   reason: string
 * }} arg0 -
 * @returns {Promise<void>}
 */
export async function park({ state, ctx, entry, reason }) {
    const identifier = entry.identifier;
    const now = ctx.now();
    const checks = 0;
    /** @type {ParkedEntry} */
    const parked = {
        identifier,
        item: entry.item,
        reason,
        since: now,
        nextCheckAt: now + retryDelayMs({
            attempt: checks + 1,
            baseMs: state.config.retry.maxMs,
            maxMs: LIMITS.scheduler_park_backoff_cap_ms
        }),
        checks,
        attempts: state.attempts.get(identifier) ?? 0,
        continuations: state.continuations.get(identifier) ?? 0
    };
    state.retries.delete(identifier);
    state.parked.set(identifier, parked);
    // Persist before the event: a throwing host emitter must not leave a
    // parked item unrecorded after it was reported as parked.
    await persistAttempt({ state, ctx, identifier, id: entry.item.id });
    ctx.emit({
        name: EVENTS.WORK_ITEM.PARKED,
        runContext: entry.runContext,
        payload: {
            workItemId: entry.item.id,
            identifier,
            reason,
            attempts: parked.attempts,
            continuations: parked.continuations,
            nextCheckAt: parked.nextCheckAt
        }
    });
}

/**
 * Write the release disposition BEFORE the abort so `onSettled` can never
 * schedule a retry for a reconciled item (AC11, §5.9 mutation 1). `cleanup`
 * is the terminal-workspace intent; `onSettled` performs the actual
 * `remove({ force: false })` under the release branch.
 * @param {{ctx: SchedulerContext, entry: SchedulerEntry, reason: string, cleanup: boolean}} arg0 -
 * @returns {void}
 */
export function terminate({ ctx, entry, reason, cleanup }) {
    const current = entry.disposition;
    // A stop is final, and so is a terminal release: a later inactive or
    // unroutable tick must not downgrade it and lose `cleanup`. Otherwise
    // the release is idempotent per reason, so a repeated tick emits once,
    // while a genuinely new fact (inactive -> terminal) upgrades and emits.
    if (current?.type === 'stop') return;
    if (current?.type === 'release'
        && (current.reason === 'terminal' || current.reason === reason)) return;
    entry.disposition = { type: 'release', reason, cleanup };
    entry.controller.abort(reason);
    ctx.emit({
        name: EVENTS.WORK_ITEM.RECONCILED,
        runContext: entry.runContext,
        payload: { workItemId: entry.item.id, identifier: entry.identifier, reason, cleanup }
    });
}

/**
 * Settle one attempt under its disposition. Never rejects (SCH-10). The
 * claim is released only for a stop, a reconciliation, or a throw before a
 * terminal decision; a deliberate retry/continuation/park keeps it (AC7).
 * @param {{
 *   state: SchedulerState,
 *   ctx: SchedulerContext,
 *   entry: SchedulerEntry,
 *   result: NormalizedRunResult
 * }} arg0 -
 * @returns {Promise<void>}
 */
export async function onSettled({ state, ctx, entry, result }) {
    /** @type {string|null} */
    let releaseReason = null;
    let finished = false;
    try {
        // The attempt settled, so its crash marker must not outlive it; this
        // write is ordered ahead of every branch's own persist (F2-2).
        await persistAttempt({ state, ctx, identifier: entry.identifier, id: entry.item.id });
        state.running.delete(entry.identifier);
        const endedAt = ctx.now();
        const durationMs = Math.max(0, endedAt - entry.startedAt);
        state.totals.secondsRunning += durationMs / 1000;
        state.totals.attempts += 1;
        accumulateUsage({ totals: state.totals, usage: result.usage });
        const disposition = entry.disposition;
        // A canceled attempt with error evidence is a failure the host sees,
        // but a host stop or cancel is not a failure.
        const hostCanceled = disposition?.type === 'park' && disposition.reason === 'canceled';
        const hostEnded = state.stopped || disposition?.type === 'stop' || hostCanceled;
        if (result.status === 'failed'
            || (result.status === 'canceled' && !hostEnded && (result.errorCode !== null || result.errorName !== null))) {
            state.totals.failures += 1;
        }

        const identifier = entry.identifier;
        const item = entry.item;

        if (state.stopped || disposition?.type === 'stop') {
            releaseReason = 'stopped';
            finished = true;
            return;
        }
        if (disposition?.type === 'release') {
            if (disposition.cleanup === true) {
                try {
                    await cleanupWorkspace({
                        state,
                        ctx,
                        identifier: entry.identifier,
                        item: entry.item,
                        workspace: entry.workspace,
                        runContext: entry.runContext
                    });
                } catch {
                    // SCH-10: a cleanup failure (including a throwing host
                    // emitter) must never reject the settle or change the
                    // release that follows.
                }
            }
            releaseReason = disposition.reason;
            finished = true;
            return;
        }
        if (disposition?.type === 'retry') {
            // A stall is a watchdog timeout: classify it (a permission or
            // policy code still parks) and honor the per-item attempt cap.
            await settleFailure({ state, ctx, entry, item, result, extraEvidence: { timedOut: true } });
            finished = true;
            return;
        }
        if (disposition?.type === 'park') {
            // A host cancel: keep the claim and do not redispatch an active
            // tracker item on the next scan. `resetItem()` releases it.
            await park({ state, ctx, entry, reason: disposition.reason });
            finished = true;
            return;
        }
        if (result.status === 'completed') {
            // A success ends the failure lineage, continuation or not.
            state.lastFailures.delete(identifier);
            const scheduled = state.continuations.get(identifier) ?? 0;
            const continuation = state.config.continuation;
            // `continuation.max` counts continuation retries, so max 3 runs
            // three more attempts after the first one; max 0 disables them.
            // Only a scheduled continuation increments the counter, so a
            // parked row reports the number of continuations that actually
            // ran, not the number of completions.
            if (continuation.max > 0 && scheduled + 1 <= continuation.max && result.progress !== false) {
                state.continuations.set(identifier, scheduled + 1);
                // The continuation budget is part of what survives: persist
                // it before the retry can be lost.
                await persistAttempt({ state, ctx, identifier, id: item.id });
                const delayMs = continuation.delayMs;
                const dueAtMs = ctx.now() + delayMs;
                state.retries.set(identifier, {
                    identifier,
                    item,
                    // A continuation always runs as attempt 1, so the
                    // dispatched ordinals of one claim lifetime can read
                    // `[1, 2, 1]` (an initial attempt, one failure retry,
                    // then a continuation), per §3.7.
                    attempt: 1,
                    dueAtMs,
                    delayMs,
                    kind: 'continuation',
                    errorName: null,
                    errorCode: null
                });
                ctx.emit({
                    name: EVENTS.WORK_ITEM.CONTINUED,
                    runContext: entry.runContext,
                    payload: { workItemId: item.id, identifier, attempt: 1, delayMs }
                });
                finished = true;
                return;
            }
            rememberCompleted({ state, identifier });
            ctx.emit({
                name: EVENTS.WORK_ITEM.COMPLETED,
                runContext: entry.runContext,
                payload: {
                    workItemId: item.id,
                    identifier,
                    attempt: entry.attempt,
                    durationMs,
                    usage: numericUsage({ usage: result.usage })
                }
            });
            const reason = result.progress === false
                ? 'no_progress'
                : continuation.max === 0 ? 'continuations_disabled' : 'continuations_exhausted';
            await park({ state, ctx, entry, reason });
            finished = true;
            return;
        }
        await settleFailure({ state, ctx, entry, item, result });
        finished = true;
    } catch (error) {
        try {
            ctx.emitInternalError({ op: 'settle', error });
        } catch {
            // A host emitter that throws on every event must not reject the
            // settle promise (SCH-10).
        }
        if (!finished && releaseReason === null) releaseReason = 'settle_error';
    } finally {
        // Runs even when a branch above returned, so a stop/release
        // disposition or a throw-before-decision always frees the claim.
        if (releaseReason !== null) {
            try {
                await releaseClaim({
                    state,
                    ctx,
                    identifier: entry.identifier,
                    reason: releaseReason,
                    runContext: entry.runContext,
                    keepAttempt: releaseReason === 'stopped'
                });
            } catch (error) {
                try {
                    ctx.emitInternalError({ op: 'settle', error });
                } catch {
                    // The claim was already removed from the in-process set.
                }
            }
        }
    }
}
