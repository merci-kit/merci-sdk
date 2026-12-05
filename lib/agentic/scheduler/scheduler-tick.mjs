// @ts-check

/**
 * @file Tick pipeline, reconciliation, parked checks, and retry processing for `WorkScheduler`.
 * @version 0.12.0
 */
import { EVENTS } from '../../core/events.mjs';
import { sortForDispatch } from './normalize.mjs';
import { classifyRefresh } from './reconcile.mjs';
import { extendParked, releaseClaim, retireEntry, workSourceCategory } from './scheduler-attempts.mjs';
import { claimAndStart, park, requeueRetry, terminate } from './scheduler-settle.mjs';
import { collectDuplicateIdentifiers, validateSchedulerConfig } from './validate.mjs';

/** @typedef {import('./normalize.mjs').WorkItem} WorkItem */
/** @typedef {import('./scheduler.mjs').SchedulerContext} SchedulerContext */
/** @typedef {import('./scheduler.mjs').SchedulerState} SchedulerState */

/**
 * Emit one tick event. Every path carries live counts: `fetched` and
 * `dispatched` belong to this tick, while `running`, `retrying`, `parked`,
 * and `claimed` are current at emission time.
 * @param {{
 *   state: SchedulerState,
 *   ctx: SchedulerContext,
 *   outcome: string,
 *   fetched?: number,
 *   dispatched?: number
 * }} arg0 -
 * @returns {void}
 */
export function emitTick({ state, ctx, outcome, fetched = 0, dispatched = 0 }) {
    state.lastOutcome = outcome;
    ctx.emit({
        name: EVENTS.SCHEDULER.TICK,
        payload: {
            outcome,
            fetched,
            dispatched,
            running: state.running.size,
            retrying: state.retries.size,
            parked: state.parked.size,
            claimed: state.claimed.size
        }
    });
}

/**
 * Refresh the claim of every item this scheduler still owns — a running
 * attempt, a queued retry or continuation, and a parked row — so it never
 * ages past `claim_stale_ms` on a directory another host shares (F2-7,
 * W2D-1). `refresh` never creates or steals a claim, so a release that
 * raced the heartbeat wins (W2D-3). A store without `refresh` cannot be
 * heartbeated; a failed heartbeat is diagnostic and the next tick retries.
 * @param {{state: SchedulerState, ctx: SchedulerContext}} arg0 -
 * @returns {Promise<void>}
 */
export async function heartbeatClaims({ state, ctx }) {
    if (state.claimed.size === 0) return;
    const refresh = state.claims.refresh;
    if (typeof refresh !== 'function') return;
    const now = ctx.now();
    for (const identifier of [...state.claimed]) {
        try {
            await refresh.call(state.claims, { workItemId: identifier, owner: state.owner, now });
        } catch {
            // The claim stays ours in memory; a failed heartbeat is not a
            // lost claim, and the item is not released from here.
        }
    }
}

/**
 * The stall pass then the tracker refresh pass (§3.8). A stall retries; a
 * refresh decides terminal/inactive/unroutable/missing or updates the item.
 * A refresh throw keeps every worker running.
 * @param {{state: SchedulerState, ctx: SchedulerContext}} arg0 -
 * @returns {Promise<void>}
 */
export async function reconcile({ state, ctx }) {
    // Before the early return: a parked item holds its claim with no worker.
    await heartbeatClaims({ state, ctx });
    const now = ctx.now();
    if (state.config.stallTimeoutMs > 0) {
        for (const entry of [...state.running.values()]) {
            if (entry.disposition !== null) continue;
            const idleMs = now - entry.lastProgressAt;
            if (idleMs > state.config.stallTimeoutMs) {
                ctx.emit({
                    name: EVENTS.WORK_ITEM.STALLED,
                    runContext: entry.runContext,
                    payload: {
                        workItemId: entry.item.id,
                        identifier: entry.identifier,
                        attempt: entry.attempt,
                        idleMs
                    }
                });
                entry.disposition = { type: 'retry', reason: 'stalled' };
                entry.controller.abort('stalled');
            }
        }
    }
    if (state.running.size === 0) return;
    /** @type {WorkItem[]} */
    let fresh;
    try {
        const result = await state.config.workSource.fetchByIds({
            ids: [...state.running.values()].map((entry) => entry.item.id),
            signal: state.config.signal ?? undefined
        });
        fresh = Array.isArray(result) ? [...result] : [];
    } catch (error) {
        ctx.emit({
            name: EVENTS.SCHEDULER.WORK_SOURCE_ERROR,
            payload: { op: 'fetchByIds', category: workSourceCategory({ error }) }
        });
        return;
    }
    if (state.stopped) return;
    /** @type {Map<string, WorkItem>} */
    const freshById = new Map();
    for (const item of fresh) freshById.set(item.id, item);
    for (const entry of [...state.running.values()]) {
        const item = freshById.get(entry.item.id);
        const outcome = classifyRefresh({
            item,
            terminalStates: state.config.terminalStates,
            activeStates: state.config.activeStates
        });
        if (outcome === 'missing') {
            terminate({ ctx, entry, reason: 'missing', cleanup: false });
            continue;
        }
        // `missing` is the only outcome without a refreshed record.
        const liveItem = /** @type {WorkItem} */ (item);
        if (outcome === 'terminal') {
            terminate({ ctx, entry, reason: 'terminal', cleanup: true });
            continue;
        }
        if (outcome === 'inactive') {
            terminate({ ctx, entry, reason: 'inactive', cleanup: false });
            continue;
        }
        if (ctx.isRoutable({ item: liveItem })) {
            entry.item = liveItem;
            continue;
        }
        terminate({ ctx, entry, reason: 'unroutable', cleanup: false });
    }
}

/**
 * Re-check due parked items in one batch. Still active extends the backoff
 * and keeps the claim; anything else releases it (AC20).
 * @param {{state: SchedulerState, ctx: SchedulerContext}} arg0 -
 * @returns {Promise<void>}
 */
export async function checkParked({ state, ctx }) {
    const now = ctx.now();
    const due = [...state.parked.values()].filter((entry) => now >= entry.nextCheckAt);
    if (due.length === 0) return;
    /** @type {WorkItem[]} */
    let fresh;
    try {
        const result = await state.config.workSource.fetchByIds({
            ids: due.map((entry) => entry.item.id),
            signal: state.config.signal ?? undefined
        });
        fresh = Array.isArray(result) ? [...result] : [];
    } catch (error) {
        ctx.emit({
            name: EVENTS.SCHEDULER.WORK_SOURCE_ERROR,
            payload: { op: 'checkParked', category: workSourceCategory({ error }) }
        });
        const retryNow = ctx.now();
        for (const entry of due) await extendParked({ state, ctx, entry, now: retryNow });
        return;
    }
    if (state.stopped) return;
    /** @type {Map<string, WorkItem>} */
    const freshById = new Map();
    for (const item of fresh) freshById.set(item.id, item);
    for (const entry of due) {
        const item = freshById.get(entry.item.id);
        const outcome = classifyRefresh({
            item,
            terminalStates: state.config.terminalStates,
            activeStates: state.config.activeStates
        });
        if (outcome === 'missing') {
            await releaseClaim({ state, ctx, identifier: entry.identifier, reason: 'missing', forceClear: true });
            continue;
        }
        // `missing` is the only outcome without a refreshed record.
        const liveItem = /** @type {WorkItem} */ (item);
        if (outcome === 'terminal') {
            await retireEntry({ state, ctx, identifier: entry.identifier, item: liveItem, reason: 'terminal' });
            continue;
        }
        if (outcome === 'inactive') {
            await releaseClaim({ state, ctx, identifier: entry.identifier, reason: 'inactive', forceClear: true });
            continue;
        }
        entry.item = liveItem;
        await extendParked({ state, ctx, entry, now });
    }
}

/**
 * Dispatch every due retry after one batched refresh. A source failure or a
 * full pool re-queues the same attempt; a state change releases the claim.
 * @param {{state: SchedulerState, ctx: SchedulerContext}} arg0 -
 * @returns {Promise<number>} The number of retry dispatches.
 */
export async function processDueRetries({ state, ctx }) {
    const now = ctx.now();
    const due = [...state.retries.values()].filter((entry) => entry.dueAtMs <= now);
    if (due.length === 0) return 0;
    for (const entry of due) state.retries.delete(entry.identifier);
    for (const entry of due) state.refreshing.add(entry.identifier);
    /** @type {WorkItem[]} */
    let fresh;
    try {
        const result = await state.config.workSource.fetchByIds({
            ids: due.map((entry) => entry.item.id),
            signal: state.config.signal ?? undefined
        });
        fresh = Array.isArray(result) ? [...result] : [];
    } catch (error) {
        for (const entry of due) state.refreshing.delete(entry.identifier);
        ctx.emit({
            name: EVENTS.SCHEDULER.WORK_SOURCE_ERROR,
            payload: { op: 'processRetries', category: workSourceCategory({ error }) }
        });
        const requeueAt = ctx.now();
        const delayMs = ctx.baseRetryDelay();
        for (const entry of due) {
            requeueRetry({ state, ctx, entry, now: requeueAt, delayMs, failureClass: null });
        }
        return 0;
    }
    for (const entry of due) state.refreshing.delete(entry.identifier);
    if (state.stopped) {
        for (const entry of due) {
            await releaseClaim({ state, ctx, identifier: entry.identifier, reason: state.stopReason, keepAttempt: true });
        }
        return 0;
    }
    /** @type {Map<string, WorkItem>} */
    const freshById = new Map();
    for (const item of fresh) freshById.set(item.id, item);
    let dispatched = 0;
    for (let index = 0; index < due.length; index += 1) {
        const entry = due[index];
        if (state.cancelRequested.delete(entry.identifier)) {
            await park({ state, ctx, entry: { identifier: entry.identifier, item: entry.item }, reason: 'canceled' });
            continue;
        }
        const item = freshById.get(entry.item.id);
        const outcome = classifyRefresh({
            item,
            terminalStates: state.config.terminalStates,
            activeStates: state.config.activeStates
        });
        if (outcome === 'missing') {
            await releaseClaim({ state, ctx, identifier: entry.identifier, reason: 'missing', forceClear: true });
            continue;
        }
        // `missing` is the only outcome without a refreshed record.
        const liveItem = /** @type {WorkItem} */ (item);
        if (outcome === 'terminal') {
            await retireEntry({ state, ctx, identifier: entry.identifier, item: liveItem, reason: 'terminal' });
            continue;
        }
        if (outcome === 'inactive') {
            await releaseClaim({ state, ctx, identifier: entry.identifier, reason: 'inactive', forceClear: true });
            continue;
        }
        if (!ctx.isRoutable({ item: liveItem })) {
            await releaseClaim({ state, ctx, identifier: entry.identifier, reason: 'unroutable', forceClear: true });
            continue;
        }
        if (!ctx.globalSlot() || !ctx.laneSlot({ lane: liveItem.lane })) {
            requeueRetry({ state, ctx, entry, now: ctx.now(), delayMs: ctx.baseRetryDelay(), failureClass: null });
            continue;
        }
        // AC14: a budget hit at a retry fire re-queues this attempt and every
        // due entry after it at the same attempt number, with the base delay
        // and no failure class, so raising the limit through `applyConfig`
        // resumes them on a later tick without consuming the attempt budget.
        if (ctx.budgetExhausted()) {
            const requeueAt = ctx.now();
            const delayMs = ctx.baseRetryDelay();
            for (const pending of due.slice(index)) {
                requeueRetry({ state, ctx, entry: pending, now: requeueAt, delayMs, failureClass: null });
            }
            break;
        }
        const started = await claimAndStart({
            state,
            ctx,
            item: liveItem,
            attempt: entry.attempt,
            lane: liveItem.lane,
            kind: entry.kind
        });
        if (started === 'started') {
            dispatched += 1;
            continue;
        }
        if (started === 'preflight') {
            // No claim was taken, so nothing is released and the attempt
            // keeps its number: the item is refused, not refunded. It is
            // re-queued like a busy slot, and the next tick tries again
            // once the contract is healthy (W1-9).
            requeueRetry({ state, ctx, entry, now: ctx.now(), delayMs: ctx.baseRetryDelay(), failureClass: null });
            continue;
        }
        // The claim is provably lost, so drop the lifetime bookkeeping and
        // let the next list fetch re-claim it. A stop during the fire has
        // already released it, so this call is a no-op there.
        await releaseClaim({ state, ctx, identifier: entry.identifier, reason: 'claim_failed', forceClear: true });
    }
    return dispatched;
}

/**
 * One preflight read: the config validation plus the host closure. Throws
 * when the closure throws, so each caller can report that as its own
 * `internal_error` instead of as a validation failure.
 * @param {{state: SchedulerState}} arg0 -
 * @returns {string[]} Reasons that block new work; `[]` means healthy.
 */
export function preflightErrors({ state }) {
    const errors = validateSchedulerConfig({
        options: /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (state.config))
    });
    if (state.config.preflight !== null) {
        const extra = state.config.preflight();
        if (Array.isArray(extra)) {
            for (const entry of extra) {
                if (typeof entry === 'string') errors.push(entry);
            }
        } else {
            errors.push('preflight must return an array of strings');
        }
    }
    return errors;
}

/**
 * Run one tick body. The caller owns `ticking` and the next timer.
 * @param {{state: SchedulerState, ctx: SchedulerContext}} arg0 -
 * @returns {Promise<void>}
 */
export async function tickInternal({ state, ctx }) {
    state.tickCount += 1;
    state.lastTickAt = ctx.now();
    // AC23: a queued patch is applied before reconcile (§3.15 rule 4).
    ctx.applyPendingConfig();
    if (state.stopped) {
        emitTick({ state, ctx, outcome: 'stopped' });
        return;
    }

    // AC21: reconciliation and parked re-checks run even when validation
    // will fail. Budget enforcement never stops those passes: they reap
    // claims and workspaces, they do not spend.
    await reconcile({ state, ctx });
    await checkParked({ state, ctx });
    if (state.stopped) {
        emitTick({ state, ctx, outcome: 'stopped' });
        return;
    }

    /** @type {string[]} */
    let errors;
    try {
        errors = preflightErrors({ state });
    } catch (error) {
        ctx.emitInternalError({ op: 'preflight', error });
        emitTick({ state, ctx, outcome: 'validation_error' });
        return;
    }
    if (errors.length > 0) {
        ctx.emit({ name: EVENTS.SCHEDULER.VALIDATION_ERROR, payload: { errors } });
        emitTick({ state, ctx, outcome: 'validation_error' });
        return;
    }

    // Due retries are dispatched before the scan; their dispatches count
    // toward this tick's `dispatched`. The budget guard sits at each fire,
    // so a blocked retry is re-queued instead of dropped.
    const retryDispatches = await processDueRetries({ state, ctx });
    if (state.stopped) {
        emitTick({ state, ctx, outcome: 'stopped' });
        return;
    }

    let items;
    try {
        items = await state.config.workSource.fetchByStates({
            states: state.config.activeStates,
            signal: state.config.signal ?? undefined
        });
    } catch (error) {
        ctx.emit({
            name: EVENTS.SCHEDULER.WORK_SOURCE_ERROR,
            payload: { op: 'fetchByStates', category: workSourceCategory({ error }) }
        });
        emitTick({ state, ctx, outcome: 'source_error' });
        return;
    }
    if (state.stopped) {
        emitTick({ state, ctx, outcome: 'stopped' });
        return;
    }

    const fetched = Array.isArray(items) ? items : [];
    const duplicates = collectDuplicateIdentifiers({ items: fetched });
    let dispatchable = fetched;
    if (duplicates.length > 0) {
        const duplicateKeys = new Set(duplicates.map((identifier) => identifier.trim().toLowerCase()));
        dispatchable = fetched.filter((item) => !duplicateKeys.has(item.identifier.trim().toLowerCase()));
        ctx.emit({
            name: EVENTS.SCHEDULER.VALIDATION_ERROR,
            payload: { errors: duplicates.map((identifier) => `duplicate_identifier: ${identifier}`) }
        });
    }

    let dispatched = retryDispatches;
    for (const item of sortForDispatch({ items: dispatchable })) {
        if (state.stopped) break;
        if (!ctx.globalSlot()) break;
        if (!ctx.laneSlot({ lane: item.lane })) continue;
        if (!ctx.shouldDispatch({ item })) continue;
        // AC14: the guard runs only once the item is otherwise dispatchable
        // and a slot exists; a hit ends the scan, because no further item
        // can dispatch under the same aggregate limit.
        if (ctx.budgetExhausted()) break;
        if (await claimAndStart({ state, ctx, item, attempt: null, lane: item.lane }) === 'started') dispatched += 1;
        if (state.stopped) {
            emitTick({ state, ctx, outcome: 'stopped' });
            return;
        }
    }
    if (state.stopped) {
        emitTick({ state, ctx, outcome: 'stopped' });
        return;
    }

    emitTick({ state, ctx, outcome: 'ok', fetched: fetched.length, dispatched });
}
