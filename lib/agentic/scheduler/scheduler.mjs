// @ts-check


/**
 * @file `WorkScheduler`: single-flight tick, dispatch, caps, settle, snapshot.
 * @version 0.12.0
 *
 * @description
 * The scheduler holds one claim for the whole continuous active life of an
 * item: retries, continuations, and parking never release it (AC7). The tick
 * is single-flight, reserves a slot synchronously before the awaited claim
 * (SCH-09), skips a full lane but stops the scan on a full global pool
 * (SCH-11), fails duplicate identifiers closed for the tick (AC19), and emits
 * `scheduler:tick` on every path with live `retrying`/`parked` counts (AC8).
 *
 * Stage 5 adds the settle dispositions: failure retries with capped backoff
 * (AC9), bounded continuation retries (AC10), reconciliation and the stall
 * watchdog (AC11/AC12), and parking (AC20). Stage 6 adds the duck-typed
 * workspace lifecycle: `ensure`/`beforeRun`/`afterRun` around one attempt,
 * terminal cleanup under the release disposition, and startup terminal
 * cleanup. Stage 8 adds the aggregate budget guard (§3.11/AC14).
 *
 * The budget is a **stop-new-work threshold**, not a reservation: an attempt
 * that was already running when the limit was crossed keeps running and its
 * spend still lands in the totals, so the aggregate can overshoot by that
 * attempt's own usage. `maxTotalUsd` is enforced only while every settled
 * attempt reported a finite cost (`costComplete`); `maxTotalTokens` is the
 * reliable guard because the runner always reports tokens. The guard is
 * checked only after an item is otherwise dispatchable and a slot is free, so
 * a full pool or an ineligible item never trips it. `scheduler:budget_exhausted`
 * is emitted **once per scheduler lifetime**: raising a limit later resumes
 * dispatch without a second event, because the operator already has the fact.
 * The scheduler never imports `lib/agentic/workspace/*`.
 *
 * Stage P3b adds the attempt store: `start()` hydrates `attempts`,
 * `continuations`, and `parked` from it, and every state change that matters
 * persists the record. A queued retry is never persisted (it is transient by
 * design), so a crash mid-retry re-queues the item with its failure count
 * intact. An attempt writes an `inFlight` marker before it starts, and a marker
 * left behind at hydration counts as one consumed `unknown` failure, so a
 * process that dies mid-attempt cannot reset the retry budget (F2-2). Each tick
 * also heartbeats every claim this scheduler holds — running, retrying, or
 * parked — so a claim outlives `claim_stale_ms` only when its owner stopped
 * (F2-7).
 */
import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';

import { ConfigurationError, SchedulerError } from '../../core/errors.mjs';
import { EVENTS, RunContext, emitEvent } from '../../core/events.mjs';
import { LIMITS } from '../../core/limit-config.mjs';
import { isRecordObject } from '../../support/validation.mjs';
import { createMemoryAttemptStore } from './attempt-store.mjs';
import { activateClaimOwner, createMemoryClaimStore, deactivateClaimOwner } from './claims.mjs';
import {
    MANAGED_KEYS,
    changedSchedulerKeys,
    hasGlobalSlot,
    hasLaneSlot,
    isSchedulerItemRoutable,
    mergeSchedulerConfig,
    schedulerBudgetLimit,
    schedulerBudgetTotals,
    shouldDispatchSchedulerItem
} from './policy.mjs';
import { errorFields, retryDelayMs } from './retry.mjs';
import {
    BOUND_KEYS,
    flushAttemptWrites,
    hydrateAttempts,
    releaseClaim,
    startupCleanup
} from './scheduler-attempts.mjs';
import { park } from './scheduler-settle.mjs';
import { emitTick, preflightErrors, tickInternal } from './scheduler-tick.mjs';
import { SCHEDULER_DEFAULTS, buildSnapshot, createTotals } from './state.mjs';
import { validateSchedulerConfig } from './validate.mjs';

export { MANAGED_KEYS } from './policy.mjs';

/** @typedef {import('./normalize.mjs').WorkItem} WorkItem */
/** @typedef {import('./claims.mjs').ClaimStore} ClaimStore */
/** @typedef {import('./attempt-store.mjs').AttemptStore} AttemptStore */
/** @typedef {import('./state.mjs').Totals} Totals */
/** @typedef {import('./retry.mjs').NormalizedRunResult} NormalizedRunResult */

/**
 * @typedef {Object} SchedulerClock
 * @property {() => number} now
 * @property {(fn: () => void, ms: number) => unknown} setTimeout
 * @property {(handle: unknown) => void} clearTimeout
 */

/**
 * A minimal emitter shape `emitEvent` accepts (it only needs `emit`).
 * @typedef {Object} SchedulerEmitter
 * @property {(name: string, payload: Record<string, unknown>) => void} emit
 */

/**
 * The read-only work-source contract (§3.4). The adapters may return
 * synchronously or as a promise; the scheduler awaits both.
 * @typedef {Object} SchedulerWorkSource
 * @property {(arg0: {states: string[], signal?: AbortSignal}) => ReadonlyArray<WorkItem>|Promise<ReadonlyArray<WorkItem>>} fetchByStates
 * @property {(arg0: {ids: string[], signal?: AbortSignal}) => ReadonlyArray<WorkItem>|Promise<ReadonlyArray<WorkItem>>} fetchByIds
 */

/**
 * The one-attempt workflow runner.
 * @typedef {Object} SchedulerWorkflow
 * @property {(arg0: {
 *   item: WorkItem,
 *   attempt: number,
 *   continuation?: boolean,
 *   workspace: Record<string, unknown>|null,
 *   signal: AbortSignal,
 *   runContext: RunContext,
 *   reportProgress: () => void,
 *   threadId: string,
 *   lastFailure?: {failureClass: string, errorCode: string|null, errorName: string|null, attempt: number, at: number}|null
 * }) => unknown} run
 */

/**
 * The duck-typed workspace contract (§3.9). The scheduler never imports the
 * workspace module; a test or a host passes the real manager. `ownerId` is the
 * real item id: the key derives from the identifier, which a tracker can
 * recycle, so the workspace marker needs the provider id to tell two items
 * apart (W1-2).
 * @typedef {Object} SchedulerWorkspaceManager
 * @property {(arg0: {workItemId: string, identifier?: string, ownerId?: string|number, signal?: AbortSignal}) => Promise<Record<string, unknown>>} ensure
 * @property {(arg0: {workspace: Record<string, unknown>, signal?: AbortSignal}) => Promise<unknown>} beforeRun
 * @property {(arg0: {workspace: Record<string, unknown>, outcome: string, signal?: AbortSignal}) => Promise<unknown>} afterRun
 * @property {(arg0: {workspace: Record<string, unknown>, force?: boolean}) => Promise<{removed?: boolean, reason?: string}|null|undefined>} remove
 * @property {(arg0: {workItemId: string, identifier?: string}) => Record<string, unknown>} handleFor
 */

/**
 * @typedef {Object} SchedulerConfig
 * @property {SchedulerWorkSource} workSource
 * @property {SchedulerWorkflow} workflow
 * @property {SchedulerWorkspaceManager|null} workspace
 * @property {ClaimStore} claims
 * @property {AttemptStore|null} attemptStore
 * @property {SchedulerClock} clock
 * @property {SchedulerEmitter|null} eventEmitter
 * @property {AbortSignal|null} signal
 * @property {string[]} activeStates
 * @property {string[]} terminalStates
 * @property {string[]} requiredLabels
 * @property {Function|null} filter
 * @property {Function|null} preflight
 * @property {{global: number, byLane?: Record<string, number>}} concurrency
 * @property {{baseMs: number, maxMs: number}} retry
 * @property {{delayMs: number, max: number}} continuation
 * @property {{maxAttemptsPerItem: number, maxDispatches?: number|null, maxTotalTokens?: number|null, maxTotalUsd?: number|null}} limits
 * @property {number} pollIntervalMs
 * @property {number} stallTimeoutMs
 * @property {boolean} startupCleanup
 * @property {boolean} allowSharedWorkspace
 * @property {string} hostId
 */

/**
 * One running attempt. The scheduler keys its running map by `identifier`, the
 * stable external key, while events also carry the provider's `item.id`.
 * @typedef {Object} SchedulerEntry
 * @property {string} id
 * @property {string} identifier
 * @property {WorkItem} item
 * @property {number} attempt
 * @property {'failure'|'continuation'|null} kind
 * @property {string} lane
 * @property {number} startedAt
 * @property {number} lastProgressAt
 * @property {AbortController} controller
 * @property {RunContext} runContext
 * @property {Disposition|null} disposition
 * @property {Record<string, unknown>|null} workspace
 * @property {boolean} prepared
 * @property {string} threadId
 * @property {Promise<void>|null} promise
 */

/**
 * The settle decision written before an abort so `onSettled` honors it: a
 * stall retries, a reconciliation releases, and a stop never retries.
 * @typedef {{type: 'retry', reason: string}|{type: 'release', reason: string, cleanup: boolean}|{type: 'park', reason: string}|{type: 'stop'}} Disposition
 */

/**
 * One queued retry, keyed by `identifier`. `attempt` is the attempt number the
 * retried run receives; `kind` distinguishes a failure retry from a
 * continuation. A source-error or no-slot re-queue keeps the same `attempt`.
 * @typedef {Object} RetryEntry
 * @property {string} identifier
 * @property {WorkItem} item
 * @property {number} attempt
 * @property {number} dueAtMs
 * @property {number} delayMs
 * @property {'failure'|'continuation'} kind
 * @property {string|null} errorName
 * @property {string|null} errorCode
 */

/**
 * One parked item. It keeps its claim until reconciliation, `resetItem()`, or
 * `stop()`; each due check extends `nextCheckAt`.
 * @typedef {Object} ParkedEntry
 * @property {string} identifier
 * @property {WorkItem} item
 * @property {string} reason
 * @property {number} since
 * @property {number} nextCheckAt
 * @property {number} checks
 * @property {number} attempts
 * @property {number} continuations
 */

/**
 * The construction options from §3.1. Every field is optional except the two
 * bound collaborators; validation happens in `start()`, not here.
 * @typedef {Object} SchedulerOptions
 * @property {SchedulerWorkSource} [workSource]
 * @property {SchedulerWorkflow} [workflow]
 * @property {SchedulerWorkspaceManager|null} [workspace]
 * @property {ClaimStore|'memory'|null} [claims]
 * @property {AttemptStore|'memory'|null} [attemptStore]
 * @property {SchedulerClock|null} [clock]
 * @property {SchedulerEmitter|null} [eventEmitter]
 * @property {AbortSignal|null} [signal]
 * @property {string[]} [activeStates]
 * @property {string[]} [terminalStates]
 * @property {string[]} [requiredLabels]
 * @property {Function|null} [filter]
 * @property {Function|null} [preflight]
 * @property {{global?: number, byLane?: Record<string, number>}|null} [concurrency]
 * @property {{baseMs?: number, maxMs?: number}|null} [retry]
 * @property {{delayMs?: number, max?: number}|null} [continuation]
 * @property {{maxAttemptsPerItem?: number, maxDispatches?: number|null, maxTotalTokens?: number|null, maxTotalUsd?: number|null}|null} [limits]
 * @property {number} [pollIntervalMs]
 * @property {number} [stallTimeoutMs]
 * @property {boolean} [startupCleanup]
 * @property {boolean} [allowSharedWorkspace]
 * @property {string} [hostId]
 */

/**
 * Consolidated private mutable state of one `WorkScheduler` instance, passed
 * only to internal scheduler helper modules.
 * @typedef {Object} SchedulerState
 * @property {SchedulerConfig} config
 * @property {ClaimStore} claims
 * @property {string} owner
 * @property {RunContext} runCtx
 * @property {string|null} lastOutcome
 * @property {Map<string, SchedulerEntry>} running
 * @property {Map<string, string>} claiming
 * @property {Set<string>} claimed
 * @property {Set<string>} cancelRequested
 * @property {Set<string>} refreshing
 * @property {Map<string, WorkItem>} claimItems
 * @property {Map<string, RetryEntry>} retries
 * @property {Map<string, number>} attempts
 * @property {Map<string, number>} continuations
 * @property {Map<string, {failureClass: string, errorCode: string|null, errorName: string|null, attempt: number, at: number}>} lastFailures
 * @property {Map<string, ParkedEntry>} parked
 * @property {Map<string, Promise<void>>} pendingWrites
 * @property {Map<string, Promise<void>>} hydrating
 * @property {Set<string>} hostTouched
 * @property {number} hydrationPasses
 * @property {Set<string>} completed
 * @property {Totals} totals
 * @property {unknown} tickTimer
 * @property {boolean} ticking
 * @property {boolean} starting
 * @property {boolean} started
 * @property {boolean} stopped
 * @property {boolean} stopCompleted
 * @property {string} stopReason
 * @property {boolean} budgetEmitted
 * @property {number} tickCount
 * @property {number|null} lastTickAt
 * @property {Record<string, unknown>|null} pendingConfig
 */

/**
 * Private callback adapter binding scheduler facade helpers for the extracted
 * attempt, settle, and tick modules.
 * @typedef {Object} SchedulerContext
 * @property {(arg0: {name: string, payload: Record<string, unknown>, runContext?: RunContext}) => void} emit
 * @property {(arg0: {op: string, error: unknown}) => void} emitInternalError
 * @property {() => number} now
 * @property {() => void} applyPendingConfig
 * @property {() => boolean} globalSlot
 * @property {(arg0: {lane: string}) => boolean} laneSlot
 * @property {() => boolean} budgetExhausted
 * @property {() => number} baseRetryDelay
 * @property {(arg0: {item: WorkItem}) => boolean} isRoutable
 * @property {(arg0: {item: WorkItem}) => boolean} shouldDispatch
 * @property {() => string[]} preflightErrors
 */

/**
 * The work-item scheduler: claims, dispatch, retries, parking, and a
 * single-flight tick. One claim is held for an item's continuous active life;
 * construction stores the options and `start()` validates and arms the loop.
 */
export class WorkScheduler {
    /** @type {SchedulerState} */
    #s;
    /** @type {SchedulerContext} */
    #ctx;
    /** @type {Set<Promise<void>>} */
    #pendingReleases = new Set();

    /**
     * Construct only; `start()` validates and arms the loop. Construction never
     * touches the work source, the claim store, or a timer.
     * @param {SchedulerOptions} [arg0] -
     */
    constructor({
        workSource,
        workflow,
        workspace = null,
        claims = null,
        attemptStore = createMemoryAttemptStore(),
        clock = null,
        eventEmitter = null,
        signal = null,
        activeStates = [],
        terminalStates = [],
        requiredLabels = [],
        filter = null,
        preflight = null,
        concurrency = null,
        retry = null,
        continuation = null,
        limits = null,
        pollIntervalMs = SCHEDULER_DEFAULTS.pollIntervalMs,
        stallTimeoutMs = SCHEDULER_DEFAULTS.stallTimeoutMs,
        startupCleanup = true,
        allowSharedWorkspace = false,
        hostId = hostname()
    } = {}) {
        const resolvedClaims = claims === null || claims === undefined || claims === 'memory' ? createMemoryClaimStore() : claims;
        const trackedClaims = isRecordObject(resolvedClaims) && typeof resolvedClaims.release === 'function'
            ? /** @type {ClaimStore} */ ({
                acquire: (arg0) => resolvedClaims.acquire(arg0),
                release: (arg0) => {
                    /** @type {Promise<boolean>} */
                    let pending;
                    try {
                        pending = Promise.resolve(resolvedClaims.release(arg0));
                    } catch (err) {
                        pending = Promise.reject(err);
                    }
                    const settled = pending.then(() => undefined, () => undefined);
                    this.#pendingReleases.add(settled);
                    void settled.finally(() => { this.#pendingReleases.delete(settled); });
                    return pending;
                },
                isClaimed: (arg0) => resolvedClaims.isClaimed(arg0),
                list: () => resolvedClaims.list(),
                ...(typeof resolvedClaims.refresh === 'function'
                    ? { refresh: (arg0) => /** @type {(arg0: {workItemId: string, owner: string, now?: number}) => Promise<boolean>} */ (resolvedClaims.refresh)(arg0) }
                    : {})
            })
            : resolvedClaims;
        const resolvedClock = clock ?? /** @type {SchedulerClock} */ ({
            now: () => Date.now(),
            setTimeout: (/** @type {[() => void, number]} */ ...args) => setTimeout(...args),
            clearTimeout: (handle) => clearTimeout(/** @type {NodeJS.Timeout} */ (handle))
        });
        /** @type {SchedulerConfig} */
        const config = {
            workSource: /** @type {SchedulerWorkSource} */ (workSource),
            workflow: /** @type {SchedulerWorkflow} */ (workflow),
            workspace,
            claims: resolvedClaims,
            attemptStore: attemptStore === 'memory' ? createMemoryAttemptStore() : attemptStore,
            clock: resolvedClock,
            eventEmitter,
            signal,
            activeStates,
            terminalStates,
            requiredLabels,
            filter,
            preflight,
            concurrency: {
                global: SCHEDULER_DEFAULTS.concurrency.global,
                ...(concurrency ?? {})
            },
            retry: { ...SCHEDULER_DEFAULTS.retry, ...(retry ?? {}) },
            continuation: { ...SCHEDULER_DEFAULTS.continuation, ...(continuation ?? {}) },
            limits: { ...SCHEDULER_DEFAULTS.limits, ...(limits ?? {}) },
            pollIntervalMs,
            stallTimeoutMs,
            startupCleanup,
            allowSharedWorkspace,
            hostId
        };
        this.#s = {
            config,
            claims: trackedClaims,
            owner: `${hostId}:${process.pid}:${randomUUID()}`,
            runCtx: new RunContext(),
            lastOutcome: null,
            running: new Map(),
            claiming: new Map(),
            claimed: new Set(),
            cancelRequested: new Set(),
            refreshing: new Set(),
            claimItems: new Map(),
            retries: new Map(),
            attempts: new Map(),
            continuations: new Map(),
            lastFailures: new Map(),
            parked: new Map(),
            pendingWrites: new Map(),
            hydrating: new Map(),
            hostTouched: new Set(),
            hydrationPasses: 0,
            completed: new Set(),
            totals: createTotals(),
            tickTimer: null,
            ticking: false,
            starting: false,
            started: false,
            stopped: false,
            stopCompleted: false,
            stopReason: 'stopped',
            budgetEmitted: false,
            tickCount: 0,
            lastTickAt: null,
            pendingConfig: null
        };
        this.#ctx = {
            emit: ({ name, payload, runContext }) => this.#emit({ name, payload, runContext }),
            emitInternalError: ({ op, error }) => this.#emitInternalError({ op, error }),
            now: () => this.#now(),
            applyPendingConfig: () => this.#applyPendingConfig(),
            globalSlot: () => this.#globalSlot(),
            laneSlot: ({ lane }) => this.#laneSlot({ lane }),
            budgetExhausted: () => this.#budgetExhausted(),
            baseRetryDelay: () => this.#baseRetryDelay(),
            isRoutable: ({ item }) => this.#isRoutable({ item }),
            shouldDispatch: ({ item }) => this.#shouldDispatch({ item }),
            preflightErrors: () => preflightErrors({ state: this.#s })
        };
    }

    /**
     * Emit one scheduler/domain event through the configured emitter.
     * @param {{name: string, payload: Record<string, unknown>, runContext?: RunContext}} arg0 -
     * @returns {void}
     */
    #emit({ name, payload, runContext = this.#s.runCtx }) {
        if (this.#s.stopCompleted && name !== EVENTS.SCHEDULER.TICK) return;
        emitEvent({
            emitter: /** @type {import('node:events').EventEmitter|null} */ (/** @type {unknown} */ (this.#s.config.eventEmitter)),
            name,
            payload,
            runContext
        });
    }

    /**
     * @param {{op: string, error: unknown}} arg0 -
     * @returns {void}
     */
    #emitInternalError({ op, error }) {
        const { errorName, errorCode } = errorFields({ error });
        this.#emit({ name: EVENTS.SCHEDULER.INTERNAL_ERROR, payload: { op, errorName, errorCode } });
    }

    /** @returns {number} */
    #now() {
        return this.#s.config.clock.now();
    }

    /**
     * The merged `applyConfig` patch is applied at the start of a tick, never
     * mid-tick (AC23). A patch that no longer validates is dropped with a typed
     * event instead of poisoning the loop.
     * @returns {void}
     */
    #applyPendingConfig() {
        if (this.#s.pendingConfig === null) return;
        const patch = this.#s.pendingConfig;
        this.#s.pendingConfig = null;
        const merged = this.#mergeConfig({ current: this.#s.config, patch });
        const errors = validateSchedulerConfig({ options: /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (merged)) });
        if (errors.length > 0) {
            this.#emitInternalError({ op: 'apply_config', error: { name: 'ConfigurationError' } });
            return;
        }
        const changed = this.#changedKeys({ current: this.#s.config, patch, merged });
        this.#s.config = merged;
        if (changed.length > 0) {
            this.#emit({ name: EVENTS.SCHEDULER.CONFIGURED, payload: { source: 'reload', changed } });
        }
    }

    /**
     * @param {{current: SchedulerConfig, patch: Record<string, unknown>}} arg0 -
     * @returns {SchedulerConfig}
     */
    #mergeConfig({ current, patch }) {
        return /** @type {SchedulerConfig} */ (mergeSchedulerConfig({ current: /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (current)), patch }));
    }

    /**
     * @param {{current: SchedulerConfig, patch: Record<string, unknown>, merged: SchedulerConfig}} arg0 -
     * @returns {string[]}
     */
    #changedKeys({ current, patch, merged }) {
        return changedSchedulerKeys({
            current: /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (current)),
            patch,
            merged: /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (merged))
        });
    }

    /**
     * Clear and re-arm the poll timer. Only the tick `finally` and `applyConfig`
     * call this; a stopped scheduler is a no-op.
     * @returns {void}
     */
    #scheduleNext() {
        if (this.#s.tickTimer !== null) {
            this.#s.config.clock.clearTimeout(this.#s.tickTimer);
            this.#s.tickTimer = null;
        }
        if (this.#s.stopped) return;
        const handle = this.#s.config.clock.setTimeout(() => {
            this.tick().catch(() => {});
        }, this.#s.config.pollIntervalMs);
        if (isRecordObject(handle) && typeof (/** @type {Record<string, unknown>} */ (handle)).unref === 'function') {
            (/** @type {{unref: () => void}} */ (handle)).unref();
        }
        this.#s.tickTimer = handle;
    }

    /**
     * @param {{timeoutMs: number, promise: Promise<boolean>}} arg0 -
     * @returns {Promise<boolean>}
     */
    async #raceTimeout({ timeoutMs, promise }) {
        /** @type {unknown} */
        let handle = null;
        const timeout = new Promise((resolve) => {
            handle = this.#s.config.clock.setTimeout(() => resolve(false), timeoutMs);
        });
        try {
            return await Promise.race([promise, timeout]);
        } finally {
            if (handle !== null) this.#s.config.clock.clearTimeout(handle);
        }
    }

    /**
     * Whether the global pool has a free slot. `claiming` is reserved before
     * the claim await, so no concurrent item can overshoot.
     * @returns {boolean}
     */
    #globalSlot() {
        return hasGlobalSlot({ running: this.#s.running.size, claiming: this.#s.claiming.size, limit: this.#s.config.concurrency.global });
    }

    /**
     * Whether the lane has a free slot. An unlisted lane is governed by the
     * global pool only.
     * @param {{lane: string}} arg0 -
     * @returns {boolean}
     */
    #laneSlot({ lane }) {
        return hasLaneSlot({ lane, running: this.#s.running, claiming: this.#s.claiming, byLane: this.#s.config.concurrency.byLane });
    }

    /**
     * The budget limit that blocks a new dispatch, or null (§3.11). `dispatches`
     * counts every successful start, retries and continuations included.
     * `maxTotalTokens` is the reliable guard and does not depend on
     * `usageComplete`; `maxTotalUsd` is inert until every settled attempt
     * reported a finite cost, because a partial sum cannot prove the limit.
     * @returns {'maxDispatches'|'maxTotalTokens'|'maxTotalUsd'|null}
     */
    #budgetLimit() {
        return schedulerBudgetLimit({ limits: this.#s.config.limits, totals: this.#s.totals });
    }

    /** The budget payload's totals: a plain copy without `secondsRunning`. */
    #budgetTotals() {
        return schedulerBudgetTotals({ totals: this.#s.totals });
    }

    /**
     * Whether the aggregate budget blocks a dispatch that would otherwise
     * happen. Emits `scheduler:budget_exhausted` at most once per scheduler
     * lifetime; never aborts a running attempt and never stops reconciliation,
     * parked re-checks, or retry fetching, because reaping spends nothing.
     * @returns {boolean} True when new dispatch must stop.
     */
    #budgetExhausted() {
        const limit = this.#budgetLimit();
        if (limit === null) return false;
        if (!this.#s.budgetEmitted) {
            this.#s.budgetEmitted = true;
            this.#emit({
                name: EVENTS.SCHEDULER.BUDGET_EXHAUSTED,
                payload: { limit, totals: this.#budgetTotals() }
            });
        }
        return true;
    }

    /**
     * The base queue delay, used wherever a retry is re-queued without
     * consuming the item's attempt budget (a source error, a full pool, or the
     * budget guard). Keeping one function is what makes those paths agree.
     * @returns {number}
     */
    #baseRetryDelay() {
        return retryDelayMs({ attempt: 1, baseMs: this.#s.config.retry.baseMs, maxMs: this.#s.config.retry.maxMs });
    }

    /**
     * Whether the item passes the dispatch-facing guards: `dispatchable`,
     * required labels, and the host filter. Deliberately ignores claims, caps,
     * running state, and the item's state so reconciliation can ask "would the
     * scan dispatch this if a slot were free?" (§3.8).
     * @param {{item: WorkItem}} arg0 -
     * @returns {boolean}
     */
    #isRoutable({ item }) {
        return isSchedulerItemRoutable({
            item,
            requiredLabels: this.#s.config.requiredLabels,
            filter: this.#s.config.filter,
            filterReceiver: this.#s.config
        });
    }

    /**
     * The eligibility matrix from AC5. Caps are checked here as well as in the
     * scan, because a caller-side item could otherwise bypass them.
     * @param {{item: WorkItem}} arg0 -
     * @returns {boolean}
     */
    #shouldDispatch({ item }) {
        return shouldDispatchSchedulerItem({
            item,
            activeStates: this.#s.config.activeStates,
            terminalStates: this.#s.config.terminalStates,
            requiredLabels: this.#s.config.requiredLabels,
            filter: this.#s.config.filter,
            filterReceiver: this.#s.config,
            running: this.#s.running,
            claiming: this.#s.claiming,
            claimed: this.#s.claimed,
            parked: this.#s.parked,
            attempts: this.#s.attempts,
            maxAttemptsPerItem: this.#s.config.limits.maxAttemptsPerItem,
            concurrency: this.#s.config.concurrency
        });
    }

    /**
     * Validate, set `started` before the first await, hydrate the persisted
     * attempt state, run the startup workspace cleanup, emit `scheduler:start`,
     * and run the immediate tick.
     * The tick's `finally` arms the loop. Calling it after `stop()` resumes the
     * same instance; calling it on a running one throws `already_started`.
     * @returns {Promise<void>}
     */
    async start() {
        const restartAfterStop = this.#s.started && this.#s.stopped;
        if ((this.#s.started && !restartAfterStop) || this.#s.starting) {
            throw new SchedulerError({ message: 'scheduler is already started', options: { reason: 'already_started' } });
        }
        this.#s.starting = true;
        try {
            const errors = validateSchedulerConfig({
                options: /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (this.#s.config))
            });
            if (this.#s.config.preflight !== null) {
                try {
                    const extra = this.#s.config.preflight();
                    if (Array.isArray(extra)) {
                        for (const entry of extra) {
                            if (typeof entry === 'string') errors.push(entry);
                        }
                    } else {
                        errors.push('preflight must return an array of strings');
                    }
                } catch (error) {
                    const { errorName } = errorFields({ error });
                    errors.push(`preflight failed: ${errorName ?? 'unknown'}`);
                }
            }
            if (errors.length > 0) {
                throw new ConfigurationError({
                    message: `invalid scheduler configuration: ${errors.join('; ')}`,
                    options: { option: 'config' }
                });
            }
            this.#s.runCtx = new RunContext();
            // `stop()` ends the attempts, not the instance: clearing the flag
            // here (only after validation passed) lets a host resume, and a
            // failed resume leaves the instance stopped, not wedged.
            if (restartAfterStop) this.#s.stopped = false;
            this.#s.stopCompleted = false;
            this.#s.started = true;
            // The token is a live owner again: a claim file it still names must
            // not be reclaimed while this instance runs (W2D-2).
            activateClaimOwner({ owner: this.#s.owner });
            await hydrateAttempts({ state: this.#s, ctx: this.#ctx });
            if (this.#s.stopped) {
                this.#s.starting = false;
                return;
            }
            await startupCleanup({ state: this.#s, ctx: this.#ctx });
            // A stop during startup cleanup wins: no start event, no first tick.
            if (this.#s.stopped) {
                this.#s.starting = false;
                return;
            }
            this.#emit({
                name: EVENTS.SCHEDULER.START,
                payload: {
                    pollIntervalMs: this.#s.config.pollIntervalMs,
                    concurrency: { ...this.#s.config.concurrency },
                    activeStates: [...this.#s.config.activeStates],
                    terminalStates: [...this.#s.config.terminalStates]
                }
            });
            // Startup is done; only now may a host tick. The outer `finally`
            // still resets the flag when validation or cleanup throws.
            this.#s.starting = false;
            await this.tick();
        } finally {
            this.#s.starting = false;
        }
    }

    /**
     * Stop dispatching, abort running attempts, drain within `timeoutMs`, release
     * queued retries, parked items, and claims that have no running attempt, then
     * report the counts. `retrying` and `parked` are the queued entries this
     * stop released (so they describe what was abandoned, not the post-stop
     * maps, which are empty); `running` is the count that remains after the
     * drain, which is non-zero only for an attempt that ignored the abort.
     * @param {{reason?: string, timeoutMs?: number}} [arg0] -
     * @returns {Promise<{drained: boolean, running: number, retrying: number, parked: number}>}
     */
    async stop({ reason = 'stopped', timeoutMs = LIMITS.scheduler_stop_drain_ms } = {}) {
        if (!this.#s.started) {
            return { drained: true, running: 0, retrying: 0, parked: 0 };
        }
        if (this.#s.stopCompleted) {
            return { drained: this.#s.running.size === 0, running: this.#s.running.size, retrying: 0, parked: 0 };
        }
        this.#s.stopped = true;
        this.#s.stopReason = reason;
        this.#s.cancelRequested.clear();
        this.#s.refreshing.clear();
        if (this.#s.tickTimer !== null) {
            this.#s.config.clock.clearTimeout(this.#s.tickTimer);
            this.#s.tickTimer = null;
        }
        // Step 3: a queued retry or a parked item has no running attempt, so
        // its claim is free to release now. Capture the sizes so the reported
        // counts say how many of each this stop actually released.
        const retryingBefore = this.#s.retries.size;
        const parkedBefore = this.#s.parked.size;
        const queued = new Set([...this.#s.retries.keys(), ...this.#s.parked.keys()]);
        for (const identifier of queued) {
            // The stop ends the process, not the item's lifetime: the persisted
            // attempt count and park row are what the next start resumes from.
            await releaseClaim({ state: this.#s, ctx: this.#ctx, identifier, reason, keepAttempt: true });
        }
        const entries = [...this.#s.running.values()];
        for (const entry of entries) {
            entry.disposition = { type: 'stop' };
            entry.controller.abort();
        }
        let drained = true;
        const promises = entries
            .map((entry) => entry.promise)
            .filter((promise) => promise !== null);
        if (promises.length > 0) {
            drained = await this.#raceTimeout({
                timeoutMs,
                promise: Promise.allSettled(promises).then(() => true)
            });
        }
        // Step 6: release only claims with no running attempt (SCH-08). A claim
        // for a still-running attempt is left; its later settle releases it.
        for (const identifier of [...this.#s.claimed]) {
            if (this.#s.running.has(identifier)) continue;
            await releaseClaim({ state: this.#s, ctx: this.#ctx, identifier, reason, keepAttempt: true });
        }
        // A park or attempt-count write can still be in flight for an item
        // whose settle resolved before this stop; flushing here is what makes
        // `await stop()` a safe point to exit the process.
        await flushAttemptWrites({ state: this.#s });
        // A pre-stop settle may still be awaiting its claim-store release; drain
        // it within `timeoutMs` so its release event lands before `scheduler:stop`.
        if (this.#pendingReleases.size > 0) {
            await this.#raceTimeout({
                timeoutMs,
                promise: Promise.allSettled([...this.#pendingReleases]).then(() => true)
            });
        }
        // The instance is done: its token is no longer a live owner, so a claim
        // file it left behind (a stuck attempt keeps one, SCH-08) is reclaimable
        // at once instead of after `claim_stale_ms` (W2D-2), and the token set
        // stays bounded by live instances (W2D-10).
        deactivateClaimOwner({ owner: this.#s.owner });
        const counts = {
            drained,
            running: this.#s.running.size,
            retrying: retryingBefore - this.#s.retries.size,
            parked: parkedBefore - this.#s.parked.size
        };
        this.#emit({ name: EVENTS.SCHEDULER.STOP, payload: { reason, ...counts } });
        this.#s.stopCompleted = true;
        return counts;
    }

    /**
     * Revalidate and tick immediately.
     * @returns {Promise<void>}
     */
    async refresh() {
        const errors = validateSchedulerConfig({
            options: /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (this.#s.config))
        });
        if (errors.length > 0) {
            throw new ConfigurationError({
                message: `invalid scheduler configuration: ${errors.join('; ')}`,
                options: { option: 'config' }
            });
        }
        await this.tick();
    }

    /**
     * Cancel one active item without stopping the scheduler. A running attempt
     * is aborted and parked under reason `canceled`; a queued retry is parked;
     * an already parked item keeps its reason. The claim is kept, so an active
     * tracker item is not redispatched on the next scan — `resetItem()` un-parks
     * it, and `stop()` remains the only way to abort every attempt.
     * @param {{identifier?: string}} [arg0] -
     * @returns {Promise<{canceled: true, status: 'running'|'retrying'|'parked'|'pending'}>}
     */
    async cancelItem({ identifier } = {}) {
        if (!this.#s.started) {
            throw new SchedulerError({ message: 'scheduler is not started', options: { reason: 'not_started' } });
        }
        if (this.#s.stopped) {
            throw new SchedulerError({ message: 'scheduler is stopped', options: { reason: 'stopped' } });
        }
        if (typeof identifier !== 'string' || identifier.trim() === '') {
            throw new SchedulerError({ message: 'cancelItem requires an identifier', options: { reason: 'invalid_identifier' } });
        }
        const entry = this.#s.running.get(identifier);
        if (entry) {
            entry.disposition = { type: 'park', reason: 'canceled' };
            entry.controller.abort(new Error('canceled'));
            return { canceled: true, status: 'running' };
        }
        const retry = this.#s.retries.get(identifier);
        if (retry) {
            this.#s.retries.delete(identifier);
            await park({ state: this.#s, ctx: this.#ctx, entry: { identifier, item: retry.item }, reason: 'canceled' });
            return { canceled: true, status: 'retrying' };
        }
        if (this.#s.parked.has(identifier)) {
            return { canceled: true, status: 'parked' };
        }
        if (this.#s.claiming.has(identifier) || this.#s.refreshing.has(identifier)) {
            // The item is between the queue and a running attempt: record the
            // request and park it before it starts. A refusal here would let
            // work the operator cancelled run anyway.
            this.#s.cancelRequested.add(identifier);
            return { canceled: true, status: 'pending' };
        }
        throw new SchedulerError({
            message: 'no running, retrying or parked item to cancel',
            options: { reason: 'not_active' }
        });
    }

    /**
     * Clear an item's counters, queued retry, and parking, then release its
     * claim so a host can retry after fixing the item (AC20). Requires
     * `start()` and refuses a running attempt (`invalid_attempt`); it is a
     * cleanup operation, so it remains available after `stop()`. A reset that
     * races `start()`'s hydration is serialized behind that identifier's load,
     * so a slow load cannot adopt and save the record back over the reset.
     * @param {{identifier: string}} arg0 -
     * @returns {Promise<void>}
     */
    async resetItem({ identifier }) {
        if (!this.#s.started) {
            throw new SchedulerError({ message: 'scheduler is not started', options: { reason: 'not_started' } });
        }
        if (this.#s.running.has(identifier)) {
            throw new SchedulerError({
                message: 'a running work item cannot be reset',
                options: { reason: 'invalid_attempt' }
            });
        }
        // Set the host intent before any await: hydration re-checks it after
        // its load and must adopt nothing once it is set.
        this.#s.hostTouched.add(identifier);
        const hydrating = this.#s.hydrating.get(identifier);
        if (hydrating !== undefined) await hydrating;
        this.#s.attempts.delete(identifier);
        this.#s.continuations.delete(identifier);
        this.#s.lastFailures.delete(identifier);
        this.#s.parked.delete(identifier);
        this.#s.retries.delete(identifier);
        this.#s.cancelRequested.delete(identifier);
        await releaseClaim({ state: this.#s, ctx: this.#ctx, identifier, reason: 'reset', forceClear: true });
        if (this.#s.hydrationPasses === 0) this.#s.hostTouched.delete(identifier);
    }

    /**
     * Apply a partial dispatch-facing patch. A patch during a tick is deferred
     * to the next tick's start and emits when it is applied (AC23).
     * @param {{options?: Record<string, unknown>}} [arg0] -
     * @returns {Promise<{applied: boolean, deferred: boolean, changed: string[]}>}
     */
    async applyConfig({ options = {} } = {}) {
        if (!this.#s.started) {
            throw new SchedulerError({ message: 'scheduler is not started', options: { reason: 'not_started' } });
        }
        if (this.#s.stopped) {
            throw new SchedulerError({ message: 'scheduler is stopped', options: { reason: 'stopped' } });
        }
        const patch = isRecordObject(options) ? options : {};
        if (BOUND_KEYS.some((key) => Object.hasOwn(patch, key))) {
            throw new SchedulerError({
                message: 'a bound scheduler option cannot be changed by applyConfig',
                options: { reason: 'bound_option' }
            });
        }
        /** @type {Record<string, unknown>} */
        const managedPatch = {};
        for (const key of MANAGED_KEYS) {
            if (Object.hasOwn(patch, key)) managedPatch[key] = patch[key];
        }
        const merged = this.#mergeConfig({ current: this.#s.config, patch: managedPatch });
        const errors = validateSchedulerConfig({ options: /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (merged)) });
        if (errors.length > 0) {
            throw new ConfigurationError({
                message: `invalid scheduler configuration: ${errors.join('; ')}`,
                options: { option: 'config' }
            });
        }
        const changed = this.#changedKeys({ current: this.#s.config, patch: managedPatch, merged });
        if (changed.length === 0) {
            return { applied: false, deferred: false, changed: [] };
        }
        if (this.#s.ticking) {
            // Two individually valid patches must not merge into one that the
            // next tick silently drops: validate the queued merge now.
            const pending = { ...(this.#s.pendingConfig ?? {}), ...managedPatch };
            const deferredMerged = this.#mergeConfig({ current: this.#s.config, patch: pending });
            const deferredErrors = validateSchedulerConfig({
                options: /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (deferredMerged))
            });
            if (deferredErrors.length > 0) {
                throw new ConfigurationError({
                    message: `invalid scheduler configuration: ${deferredErrors.join('; ')}`,
                    options: { option: 'config' }
                });
            }
            this.#s.pendingConfig = pending;
            return { applied: false, deferred: true, changed };
        }
        this.#s.config = merged;
        this.#scheduleNext();
        this.#emit({ name: EVENTS.SCHEDULER.CONFIGURED, payload: { source: 'reload', changed } });
        return { applied: true, deferred: false, changed };
    }

    /**
     * Run one tick. Requires `start()`; single-flight; the only path that arms
     * the next poll timer.
     * @returns {Promise<void>}
     */
    async tick() {
        if (this.#s.starting) {
            throw new SchedulerError({ message: 'scheduler is not started', options: { reason: 'not_started' } });
        }
        if (!this.#s.started) {
            throw new SchedulerError({ message: 'scheduler is not started', options: { reason: 'not_started' } });
        }
        if (this.#s.stopped) {
            emitTick({ state: this.#s, ctx: this.#ctx, outcome: 'stopped' });
            return;
        }
        if (this.#s.ticking) {
            emitTick({ state: this.#s, ctx: this.#ctx, outcome: 'in_flight' });
            return;
        }
        this.#s.ticking = true;
        try {
            await tickInternal({ state: this.#s, ctx: this.#ctx });
        } catch (error) {
            // AC8: every path emits a tick. A hostile work source can make the
            // tick body throw; contain it as a typed internal error instead of
            // rejecting the public method.
            try {
                this.#emitInternalError({ op: 'tick', error });
                emitTick({ state: this.#s, ctx: this.#ctx, outcome: 'internal_error' });
            } catch {
                // A host emitter that throws must not reject tick() either.
            }
        } finally {
            this.#s.ticking = false;
            this.#scheduleNext();
        }
    }

    /**
     * The synchronous operator view (§3.13). No description, no provider
     * payload; `url` is the tracker URL or null.
     * @returns {ReturnType<typeof buildSnapshot>}
     */
    snapshot() {
        return buildSnapshot({
            started: this.#s.started,
            stopped: this.#s.stopped,
            tickCount: this.#s.tickCount,
            lastTickAt: this.#s.lastTickAt,
            lastOutcome: this.#s.lastOutcome,
            pollIntervalMs: this.#s.config.pollIntervalMs,
            running: this.#s.running,
            retrying: [...this.#s.retries.values()].map((entry) => ({
                workItemId: entry.item.id,
                identifier: entry.identifier,
                url: entry.item.url ?? null,
                attempt: entry.attempt,
                kind: entry.kind,
                dueAtMs: entry.dueAtMs,
                delayMs: entry.delayMs,
                errorName: entry.errorName,
                errorCode: entry.errorCode
            })),
            parked: [...this.#s.parked.values()].map((entry) => ({
                workItemId: entry.item.id,
                identifier: entry.identifier,
                url: entry.item.url ?? null,
                reason: entry.reason,
                since: entry.since,
                nextCheckAt: entry.nextCheckAt,
                attempts: entry.attempts,
                continuations: entry.continuations
            })),
            claimed: [...this.#s.claimed],
            completed: [...this.#s.completed],
            totals: this.#s.totals,
            limits: this.#s.config.limits,
            activeStates: this.#s.config.activeStates,
            terminalStates: this.#s.config.terminalStates,
            now: this.#now()
        });
    }
}
