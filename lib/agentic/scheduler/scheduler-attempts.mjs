// @ts-check

/**
 * @file Attempt persistence, claim release, workspace cleanup, and startup hydration for `WorkScheduler`.
 * @version 0.12.0
 */
import { EVENTS, runWithRunContext } from '../../core/events.mjs';
import { LIMITS } from '../../core/limit-config.mjs';
import { isRecordObject } from '../../support/validation.mjs';
import { FailureClass } from '../loops/index.mjs';
import { ATTEMPT_RECORD_VERSION } from './attempt-store.mjs';
import { retryDelayMs } from './retry.mjs';
import { projectUsage } from './state.mjs';

/** @typedef {import('../../core/events.mjs').RunContext} RunContext */
/** @typedef {import('./attempt-store.mjs').AttemptRecord} AttemptRecord */
/** @typedef {import('./normalize.mjs').WorkItem} WorkItem */
/** @typedef {import('./scheduler.mjs').ParkedEntry} ParkedEntry */
/** @typedef {import('./scheduler.mjs').SchedulerContext} SchedulerContext */
/** @typedef {import('./scheduler.mjs').SchedulerState} SchedulerState */

/** @type {ReadonlyArray<string>} */
export const BOUND_KEYS = Object.freeze([
    'workSource',
    'workflow',
    'workspace',
    'claims',
    'attemptStore',
    'clock',
    'eventEmitter',
    'signal'
]);

/** Failure classes the scheduler never retries: they park on the first failure. @type {Set<string>} */
export const NON_RETRYABLE_FAILURE_CLASSES = new Set([
    FailureClass.PERMISSION_BLOCK,
    FailureClass.ENVIRONMENT_MISMATCH,
    FailureClass.INVALID_WORKFLOW
]);

/**
 * The `category` of a work-source failure, or null when the throw is not a
 * typed source error. Only the category string is diagnostic.
 * @param {{error: unknown}} arg0 -
 * @returns {string|null}
 */
export function workSourceCategory({ error }) {
    if (!isRecordObject(error)) return null;
    const record = /** @type {Record<string, unknown>} */ (error);
    try {
        return typeof record.category === 'string' ? record.category : null;
    } catch {
        return null;
    }
}

/**
 * Project usage to its numeric fields through the one usage reader, so an event
 * payload and the totals agree on both spellings. Event payloads carry numbers
 * only, and a hostile getter is skipped instead of rejecting the settle.
 * @param {{usage: unknown}} arg0 -
 * @returns {Record<string, number>|null}
 */
export function numericUsage({ usage }) {
    const projected = projectUsage({ usage });
    if (projected === null) return null;
    /** @type {Record<string, number>} */
    const out = {};
    if (projected.tokensReported) out.total_tokens = projected.totalTokens;
    if (projected.inputTokens !== null) out.input_tokens = projected.inputTokens;
    if (projected.outputTokens !== null) out.output_tokens = projected.outputTokens;
    if (projected.costUsd !== null) out.cost_usd = projected.costUsd;
    return Object.keys(out).length > 0 ? out : null;
}

/**
 * Persist the counters, park row, and crash marker for one identifier. A
 * store failure is diagnostic: the in-memory scheduler keeps running on its
 * own state. `inFlight` is written as given and defaults to null, so any
 * persist without a marker also clears one a crash could leave behind.
 * @param {{
 *   state: SchedulerState,
 *   ctx: SchedulerContext,
 *   identifier: string,
 *   id: string,
 *   inFlight?: {attemptId: string, startedAt: number}|null
 * }} arg0 -
 * @returns {Promise<void>}
 */
export async function persistAttempt({ state, ctx, identifier, id, inFlight = null }) {
    const store = state.config.attemptStore;
    if (store === null) return;
    const parked = state.parked.get(identifier);
    await enqueueAttemptWrite({
        state,
        ctx,
        identifier,
        op: 'persist_attempt',
        run: () => store.save({
            record: {
                version: ATTEMPT_RECORD_VERSION,
                identifier,
                id,
                attempts: state.attempts.get(identifier) ?? 0,
                continuations: state.continuations.get(identifier) ?? 0,
                parked: parked === undefined
                    ? null
                    : { reason: parked.reason, at: parked.since, nextCheckAt: parked.nextCheckAt },
                inFlight: inFlight ?? null,
                // Taxonomy only; the retry prompt reads it as `last_failure`.
                lastFailure: state.lastFailures.get(identifier) ?? null,
                updatedAt: ctx.now()
            }
        })
    });
}

/**
 * Drop one identifier's persisted state. Same failure policy as
 * `persistAttempt`: diagnostics never fail the lifecycle step.
 * @param {{state: SchedulerState, ctx: SchedulerContext, identifier: string}} arg0 -
 * @returns {Promise<void>}
 */
export async function clearAttempt({ state, ctx, identifier }) {
    const store = state.config.attemptStore;
    if (store === null) return;
    // Chained after any in-flight save for this identifier, so a clear can
    // never be overtaken and resurrect a park.
    await enqueueAttemptWrite({
        state,
        ctx,
        identifier,
        op: 'clear_attempt',
        run: () => store.clear({ identifier })
    });
}

/**
 * The per-identifier write chain. `stop()` flushes every tail, and a
 * `resetItem` clear is ordered behind a save that is still in flight.
 * A write error is an event, never a thrown tick.
 * @param {{
 *   state: SchedulerState,
 *   ctx: SchedulerContext,
 *   identifier: string,
 *   op: string,
 *   run: () => Promise<void>
 * }} arg0 -
 * @returns {Promise<void>}
 */
export async function enqueueAttemptWrite({ state, ctx, identifier, op, run }) {
    const previous = state.pendingWrites.get(identifier) ?? Promise.resolve();
    const current = previous
        .then(run, run)
        .catch((error) => {
            try {
                ctx.emitInternalError({ op, error });
            } catch {
                // A hostile emitter must not reject the write chain.
            }
        })
        .finally(() => {
            if (state.pendingWrites.get(identifier) === current) state.pendingWrites.delete(identifier);
        });
    state.pendingWrites.set(identifier, current);
    await current;
}

/**
 * Wait for every in-flight attempt-store write. Stop calls this after the
 * attempt drain, so a caller may safely exit the process once `stop()`
 * resolves.
 * @param {{state: SchedulerState}} arg0 -
 * @returns {Promise<void>}
 */
export async function flushAttemptWrites({ state }) {
    while (state.pendingWrites.size > 0) {
        await Promise.allSettled([...state.pendingWrites.values()]);
    }
}

/**
 * Recent completed-item bookkeeping only; `completed` never gates dispatch
 * (Q3). Bounded so a long-lived process cannot grow the set without limit:
 * the oldest identifier by insertion order is dropped.
 * @param {{state: SchedulerState, identifier: string}} arg0 -
 * @returns {void}
 */
export function rememberCompleted({ state, identifier }) {
    // A completed item has no failure to carry into a later attempt.
    state.lastFailures.delete(identifier);
    state.completed.add(identifier);
    while (state.completed.size > LIMITS.scheduler_completed_history_limit) {
        const oldest = state.completed.values().next().value;
        if (oldest === undefined) break;
        state.completed.delete(oldest);
    }
}

/**
 * The one refusal rule shared by settle cleanup and startup cleanup: only
 * `removed === false` with a string reason other than `missing` counts; an
 * absent path is not a refusal (§3.9).
 * @param {{
 *   ctx: SchedulerContext,
 *   result: {removed?: boolean, reason?: string}|null|undefined,
 *   workItemId: string,
 *   identifier: string,
 *   runContext?: RunContext
 * }} arg0 -
 * @returns {void}
 */
export function emitCleanupRefusal({ ctx, result, workItemId, identifier, runContext }) {
    const reason = result?.reason;
    if (result?.removed !== false || typeof reason !== 'string' || reason === 'missing') return;
    ctx.emit({
        name: EVENTS.WORK_ITEM.WORKSPACE_CLEANUP_REFUSED,
        runContext,
        payload: { workItemId, identifier, reason }
    });
}

/**
 * Best-effort terminal cleanup (§3.9): `force: false`, never retried. A
 * refusal other than `missing` is reported; an absent path is not a refusal.
 * `workspace` is the running entry's handle when one exists; `handleFor` is
 * the pure fallback for an item this process never ensured (a retry fire, a
 * parked check, or startup cleanup).
 * @param {{
 *   state: SchedulerState,
 *   ctx: SchedulerContext,
 *   identifier: string,
 *   item: WorkItem,
 *   workspace?: Record<string, unknown>|null,
 *   runContext?: RunContext
 * }} arg0 -
 * @returns {Promise<void>}
 */
export async function cleanupWorkspace({ state, ctx, identifier, item, workspace = null, runContext = undefined }) {
    const manager = state.config.workspace;
    if (manager === null || manager === undefined) return;
    /** @type {Record<string, unknown>} */
    let handle;
    try {
        handle = workspace ?? manager.handleFor({ workItemId: identifier, identifier });
    } catch (error) {
        ctx.emitInternalError({ op: 'cleanup', error });
        return;
    }
    /** @type {{removed?: boolean, reason?: string}|null|undefined} */
    let result;
    try {
        result = await runWithRunContext({
            runContext: runContext ?? state.runCtx,
            fn: () => manager.remove({ workspace: handle, force: false })
        });
    } catch (error) {
        ctx.emitInternalError({ op: 'cleanup', error });
        return;
    }
    emitCleanupRefusal({
        ctx,
        result,
        workItemId: item.id,
        identifier,
        runContext
    });
}

/**
 * Release one claim exactly once, ignoring the store's boolean. The
 * identifier is removed from the in-process set before the claim-store
 * await, so a `stop()` racing a settle cannot release the same claim twice.
 * A release for an identifier this scheduler does not own is a no-op unless
 * `forceClear` names a lifetime end with no claim (a hydrated parked row or
 * `resetItem`). `keepAttempt` is for a stop, which releases the claim but
 * must leave the persisted counters and park row for the next process.
 * @param {{
 *   state: SchedulerState,
 *   ctx: SchedulerContext,
 *   identifier: string,
 *   reason: string,
 *   runContext?: RunContext,
 *   keepAttempt?: boolean,
 *   forceClear?: boolean
 * }} arg0 -
 * @returns {Promise<void>}
 */
export async function releaseClaim({ state, ctx, identifier, reason, runContext = state.runCtx, keepAttempt = false, forceClear = false }) {
    if (!state.claimed.delete(identifier)) {
        if (forceClear && !keepAttempt) await clearAttempt({ state, ctx, identifier });
        return;
    }
    const item = state.claimItems.get(identifier);
    state.claimItems.delete(identifier);
    // A release ends the claim lifetime: the counters and any queued retry
    // or parked row cannot outlive the claim (Q6).
    state.attempts.delete(identifier);
    state.continuations.delete(identifier);
    state.lastFailures.delete(identifier);
    state.retries.delete(identifier);
    state.parked.delete(identifier);
    if (!keepAttempt) await clearAttempt({ state, ctx, identifier });
    try {
        await state.claims.release({ workItemId: identifier, owner: state.owner });
    } catch {
        // A claim-store failure at release is diagnostic; the attempt has
        // already settled and must not be retried from here.
    }
    ctx.emit({
        name: EVENTS.WORK_ITEM.RELEASED,
        runContext,
        payload: { workItemId: item?.id ?? identifier, identifier, reason }
    });
}

/**
 * End one item's claim lifetime outside a running attempt: remove its
 * workspace, then clear the claim and the persisted counters.
 * @param {{
 *   state: SchedulerState,
 *   ctx: SchedulerContext,
 *   identifier: string,
 *   item: WorkItem,
 *   reason: string
 * }} arg0 -
 * @returns {Promise<void>}
 */
export async function retireEntry({ state, ctx, identifier, item, reason }) {
    await cleanupWorkspace({ state, ctx, identifier, item });
    await releaseClaim({ state, ctx, identifier, reason, forceClear: true });
}

/**
 * Bump one parked entry's re-check time without releasing it (AC20).
 * @param {{state: SchedulerState, ctx: SchedulerContext, entry: ParkedEntry, now: number}} arg0 -
 * @returns {Promise<void>}
 */
export async function extendParked({ state, ctx, entry, now }) {
    entry.checks += 1;
    // The capped parked re-check delay: `min(retry.maxMs * 2^checks, 6h)`.
    entry.nextCheckAt = now + retryDelayMs({
        attempt: entry.checks + 1,
        baseMs: state.config.retry.maxMs,
        maxMs: LIMITS.scheduler_park_backoff_cap_ms
    });
    await persistAttempt({ state, ctx, identifier: entry.identifier, id: entry.item.id });
}

/**
 * Startup terminal cleanup (§3.8/AC13): one fetch of the terminal states,
 * then `handleFor` + `remove({ force: false })` per item. No claims, no
 * dispatch, no `reconciled` events, no retries. A failure is contained so
 * `start()` never rejects for cleanup.
 * @param {{state: SchedulerState, ctx: SchedulerContext}} arg0 -
 * @returns {Promise<void>}
 */
export async function startupCleanup({ state, ctx }) {
    if (state.config.startupCleanup !== true) return;
    const workspace = state.config.workspace;
    if (workspace === null || workspace === undefined) return;
    const states = state.config.terminalStates;
    if (states.length === 0) return;
    /** @type {WorkItem[]} */
    let items;
    try {
        const result = await state.config.workSource.fetchByStates({
            states: [...states],
            signal: state.config.signal ?? undefined
        });
        items = Array.isArray(result) ? [...result] : [];
    } catch (error) {
        try {
            ctx.emitInternalError({ op: 'startup_cleanup', error });
        } catch {
            // A hostile emitter must not reject start() for cleanup.
        }
        return;
    }
    for (const item of items) {
        try {
            const handle = workspace.handleFor({ workItemId: item.identifier, identifier: item.identifier });
            const result = await runWithRunContext({
                runContext: state.runCtx,
                fn: () => workspace.remove({ workspace: handle, force: false })
            });
            emitCleanupRefusal({ ctx, result, workItemId: item.id, identifier: item.identifier });
        } catch (error) {
            try {
                ctx.emitInternalError({ op: 'startup_cleanup', error });
            } catch {
                // A hostile emitter must not reject start() for cleanup.
            }
        }
    }
}

/**
 * Hydrate the counters and park rows a previous process persisted. Only
 * active items are adopted, and a record for a re-created item (a different
 * source `id`) is cleared. A source failure skips hydration rather than
 * failing `start()`: the next tick reports the board error. Records for
 * items that are no longer active are left for an existing release path;
 * hydration itself never deletes them.
 * @param {{state: SchedulerState, ctx: SchedulerContext}} arg0 -
 * @returns {Promise<void>}
 */
export async function hydrateAttempts({ state, ctx }) {
    const store = state.config.attemptStore;
    if (store === null) return;
    /** @type {AttemptRecord[]} */
    let records = [];
    try {
        records = await store.list();
    } catch {
        // A store that cannot be listed leaves its files for the next
        // start; dispatch is unaffected.
    }
    // Nothing to resume: skip the extra source read on a fresh process.
    if (records.length === 0) return;
    /** @type {WorkItem[]} */
    let items;
    try {
        const result = await state.config.workSource.fetchByStates({
            states: [...state.config.activeStates],
            signal: state.config.signal ?? undefined
        });
        items = Array.isArray(result) ? [...result] : [];
    } catch {
        return;
    }
    state.hydrationPasses += 1;
    try {
        for (const item of items) {
            const identifier = item.identifier;
            if (typeof identifier !== 'string' || identifier === '') continue;
            const hydration = hydrateAttempt({ state, ctx, item });
            state.hydrating.set(identifier, hydration);
            try {
                await hydration;
            } finally {
                state.hydrating.delete(identifier);
                state.hostTouched.delete(identifier);
            }
        }
    } finally {
        state.hydrationPasses -= 1;
        // No hydration can observe a touched marker after the last pass.
        if (state.hydrationPasses === 0) state.hostTouched.clear();
    }
}

/**
 * Adopt one persisted record, or do nothing. A host reset that ran during
 * the load wins: the record is cleared and never adopted, so a slow load
 * cannot save a park back over `resetItem`.
 * @param {{state: SchedulerState, ctx: SchedulerContext, item: WorkItem}} arg0 -
 * @returns {Promise<void>}
 */
export async function hydrateAttempt({ state, ctx, item }) {
    const store = state.config.attemptStore;
    const identifier = item.identifier;
    if (store === null) return;
    /** @type {AttemptRecord|null} */
    let record = null;
    try {
        record = await store.load({ identifier });
    } catch {
        // A custom store that throws on load is skipped silently: the store
        // owns its own diagnostics, and start() must not fail over it.
    }
    if (record === null) return;
    if (state.hostTouched.has(identifier)) {
        await clearAttempt({ state, ctx, identifier });
        return;
    }
    // A re-created item under the same identifier is different work:
    // its old counters must not bound the new item.
    if (record.id !== item.id) {
        await clearAttempt({ state, ctx, identifier });
        return;
    }
    // A leftover in-flight marker is an attempt whose process died. It is
    // one `unknown` failure — counted, never emitted — so a crash consumes
    // the same budget a failed attempt does (F2-2).
    const crashed = record.inFlight !== null && record.inFlight !== undefined;
    const attempts = crashed ? record.attempts + 1 : record.attempts;
    state.attempts.set(identifier, attempts);
    state.continuations.set(identifier, record.continuations);
    if (record.lastFailure) state.lastFailures.set(identifier, { ...record.lastFailure });
    else state.lastFailures.delete(identifier);
    if (record.parked !== null) {
        state.parked.set(identifier, {
            identifier,
            item,
            reason: record.parked.reason,
            since: record.parked.at,
            nextCheckAt: record.parked.nextCheckAt,
            // The re-check counter is not persisted; the due time is
            // what a restart honors, and the first extension starts over.
            checks: 0,
            attempts,
            continuations: record.continuations
        });
        // A counted crash is persisted here too, so the marker cannot be
        // counted again on the next restart (W2D-11).
        if (crashed) await persistAttempt({ state, ctx, identifier, id: item.id });
    } else if (attempts >= state.config.limits.maxAttemptsPerItem) {
        // A crash can land between the count write and the park write.
        // Park at hydration so the exhausted item is visible, not
        // silently skipped by the dispatch cap.
        const now = ctx.now();
        state.parked.set(identifier, {
            identifier,
            item,
            reason: 'attempts_exhausted',
            since: now,
            nextCheckAt: now + retryDelayMs({
                attempt: 1,
                baseMs: state.config.retry.maxMs,
                maxMs: LIMITS.scheduler_park_backoff_cap_ms
            }),
            checks: 0,
            attempts,
            continuations: record.continuations
        });
        await persistAttempt({ state, ctx, identifier, id: item.id });
    } else if (crashed) {
        // The crash is counted; drop the marker so no restart counts it again.
        await persistAttempt({ state, ctx, identifier, id: item.id });
    }
}
