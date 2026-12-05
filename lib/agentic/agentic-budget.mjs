// @ts-check

/**
 * @file Usage accounting, token/USD budget enforcement, pool admission control, and blocked-output transcript trimming.
 * @version 0.12.0
 *
 * @description
 * Encapsulates per-run and pool-chain token/USD accounting, concurrent sibling
 * admission fairness, reservation lifecycle, pre-call projection, post-step
 * enforcement, provenance deduplication, and blocked-output row cleanup.
 */
import { LIMITS } from '../core/limit-config.mjs';
import { BudgetExceededError } from '../core/errors.mjs';
import { EVENTS, RunContext } from '../core/events.mjs';
import { sleepAbortable } from '../support/retry-policy.mjs';
import { estimateMessageTokens, estimateTokens, sdkWarn } from '../support/utils.mjs';
import { ensureBudgetPool, absorbPoolUsage, getPoolParent, poolUsageSnapshot } from './budget-pool.mjs';
import { isToolCallMessage, sessionEmitter } from './agentic-step-utils.mjs';
import { isToolResultMessage } from './agentic-compaction.mjs';

/** @typedef {import('./budget-pool.mjs').BudgetPool} BudgetPool */
/** @typedef {import('./agentic-core.mjs').LoopOptions} LoopOptions */
/** @typedef {import('./agentic-core.mjs').MessageRow} MessageRow */
/** @typedef {import('./agentic-core.mjs').Session} Session */
/** @typedef {import('./agentic-core.mjs').UsageState} UsageState */

/**
 * @typedef {Object} ProvenanceItem
 * @property {string} [uri]
 * @property {string} [url]
 * @property {string} [title]
 */

/**
 * @typedef {Object} UsageFrame
 * @property {number} [prompt_tokens]
 * @property {number} [completion_tokens]
 * @property {number} [total_tokens]
 * @property {number} [cache_creation_input_tokens]
 * @property {number} [cache_read_input_tokens]
 * @property {number} [reasoning_tokens]
 * @property {Record<string, unknown>} [credits]
 * @property {number} [cost_usd]
 */

/**
 * @typedef {Object} UsageSnapshotRecord
 * @property {number} prompt_tokens
 * @property {number} completion_tokens
 * @property {number} total_tokens
 * @property {number} [cache_creation_input_tokens]
 * @property {number} [cache_read_input_tokens]
 * @property {number} [reasoning_tokens]
 * @property {number|null} cost_usd
 * @property {number} cost_unreported_calls
 * @property {Record<string, unknown>} [credits]
 * @property {number} [estimated_tokens]
 * @property {boolean} [estimated]
 * @property {number} [projected_tokens]
 * @property {number} [spent_tokens]
 */

/**
 * @typedef {Object} ProvenanceRunState
 * @property {Array<ProvenanceItem>} citations
 * @property {Array<ProvenanceItem>} sources
 * @property {Set<string>} _provenanceKeys
 */

/**
 * @typedef {Session & {
 *   getSystemMessage?: () => string,
 *   _requestTools?: () => unknown,
 * }} BudgetSession
 */

/**
 * @typedef {Object} StepBudgetHandle
 * @property {number|null} maxOutputTokens
 * @property {(arg0?: {usage?: UsageFrame|null, content?: string, streamedChars?: number}) => void} settleUsage
 * @property {(arg0: {reason: unknown, streamedChars: number|null}) => void} chargeFailure
 * @property {() => void} release
 */

/**
 * @typedef {Object} LoopBudgetController
 * @property {(arg0: {messages: Array<MessageRow>, signal?: AbortSignal|null}) => Promise<StepBudgetHandle>} admitStep
 * @property {() => void} enforcePostStepCaps
 * @property {() => void} assertCompactionBudget
 * @property {(arg0: {usage: UsageFrame}) => void} recordCompactionUsage
 * @property {() => void} invalidatePromptFloor
 */

/**
 * Builds the canonical usage snapshot from a run accumulator. `total_tokens` is
 * derived (prompt + completion), matching the vendor convention; cache and
 * reasoning are reported for diagnostics only.
 *
 * `cost_usd` is the cost **the backend reported** for the run (USD). The SDK
 * never estimates a price: an unknown cost is `null` — unknown, never zero.
 * @param {{runState: UsageState}} arg0
 * @returns {UsageSnapshotRecord}
 */
export function usageSnapshot({ runState }) {
    return {
        prompt_tokens: runState.promptTokens,
        completion_tokens: runState.completionTokens,
        total_tokens: runState.promptTokens + runState.completionTokens,
        cache_creation_input_tokens: runState.cacheCreationTokens,
        cache_read_input_tokens: runState.cacheReadTokens,
        reasoning_tokens: runState.reasoningTokens,
        cost_usd: runState.costUsd ?? null,
        cost_unreported_calls: runState.costUnreportedCalls ?? 0,
        ...(runState.credits ? { credits: runState.credits } : {})
    };
}

/**
 * Adds one usage frame to an accumulator (step snapshot or run-level budget
 * total spanning retries).
 * @param {{acc: UsageState, usage?: UsageFrame|null, estimated?: number}} arg0 -
 *   `estimated` is the tokens charged for the same call when the backend
 *   reported none; the unreported-cost count uses the same rule as the pool.
 * @returns {void}
 */
export function addUsage({ acc, usage, estimated = 0 }) {
    if (!usage) return;
    acc.promptTokens += usage.prompt_tokens ?? 0;
    acc.completionTokens += usage.completion_tokens ?? 0;
    acc.cacheCreationTokens += usage.cache_creation_input_tokens ?? 0;
    acc.cacheReadTokens += usage.cache_read_input_tokens ?? 0;
    acc.reasoningTokens += usage.reasoning_tokens ?? 0;
    if (usage.credits) acc.credits = usage.credits;
    // The cost the BACKEND reported (USD). The SDK never computes one.
    if (typeof usage.cost_usd === 'number' && Number.isFinite(usage.cost_usd)) {
        acc.costUsd = (acc.costUsd ?? 0) + usage.cost_usd;
    } else if ((usage.prompt_tokens ?? 0) + (usage.completion_tokens ?? 0) + estimated > 0) {
        // B-9: the same rule `absorbPoolUsage` charges with — a call that spent
        // tokens (reported or estimated) and reported no price is counted, not
        // read as free. W2-8: the estimate must be passed in, or a silent run
        // counts at the pool and reads 0 at the run.
        acc.costUnreportedCalls = (acc.costUnreportedCalls ?? 0) + 1;
    }
}

/**
 * Adds one citation or source to the run's provenance, deduped by uri/url and
 * title, in first-seen order.
 * @param {{runState?: ProvenanceRunState|null, list: 'citations'|'sources', item?: ProvenanceItem|null}} arg0
 * @returns {void}
 */
export function addProvenance({ runState, list, item }) {
    if (!item || !runState) return;
    const key = `${String(item.uri ?? item.url ?? '')}|${String(item.title ?? '')}`;
    if (runState._provenanceKeys.has(key)) return;
    runState._provenanceKeys.add(key);
    runState[list].push(item);
}

/**
 * The usage snapshot for the run-level budget total (which spans retries).
 * @param {{runUsage: UsageState}} arg0
 * @returns {UsageSnapshotRecord}
 */
export function budgetUsage({ runUsage }) {
    const estimated = runUsage.estTokens ?? 0;
    if (runUsage.promptTokens + runUsage.completionTokens > 0) {
        const snapshot = usageSnapshot({ runState: runUsage });
        if (estimated <= 0) return snapshot;
        return {
            ...snapshot,
            total_tokens: snapshot.total_tokens + estimated,
            estimated_tokens: estimated,
        };
    }
    return {
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: estimated,
        cost_usd: runUsage.costUsd ?? null,
        cost_unreported_calls: runUsage.costUnreportedCalls ?? 0,
        estimated: true,
    };
}

/**
 * The usage a PRE-CALL refusal reports. The projection is what decided it, so
 * that is the number, with the spend beside it — reporting spend alone read as
 * "901 > 1500", which is not the comparison that fired (W2-5). Once the spend
 * alone reached the cap the projection adds nothing and the spend is reported.
 * @param {{runUsage: UsageState, projected: number, maxTotalTokens: number}} arg0
 * @returns {UsageSnapshotRecord}
 */
export function projectedBudgetUsage({ runUsage, projected, maxTotalTokens }) {
    const usage = budgetUsage({ runUsage });
    const spent = Number(usage.total_tokens ?? 0);
    if (spent >= maxTotalTokens) return usage;
    return { ...usage, total_tokens: projected, projected_tokens: projected, spent_tokens: spent };
}

/**
 * Emits `run:budget_exceeded` then throws `BudgetExceededError` for a token cap.
 * @param {{runCtx: RunContext, session?: Session|null, maxTotalTokens: number, usage: UsageSnapshotRecord|import('./budget-pool.mjs').PoolUsage}} arg0
 * @returns {never}
 */
export function failBudget({ runCtx, session, maxTotalTokens, usage }) {
    runCtx.emit({ emitter: sessionEmitter({ session }), name: EVENTS.CLIENT.BUDGET_EXCEEDED, payload: { usage, maxTotalTokens } });
    const record = /** @type {UsageSnapshotRecord} */ (usage);
    const projected = typeof record.projected_tokens === 'number';
    const message = `Token budget exceeded: ${record.total_tokens} > ${maxTotalTokens}${projected ? ` (projected; spent ${record.spent_tokens})` : ''}.`;
    throw new BudgetExceededError({ message, options: { maxTotalTokens, usage: /** @type {Record<string, number>} */ (/** @type {unknown} */ (usage)) } });
}

/**
 * The admission timeout of a shared pool (B-3): a waiting turn whose would-be
 * share never reached the minimum is refused before its call starts, instead
 * of running a starved one. `failBudget`'s event and typed error, with the
 * three numbers the decision used.
 * @param {{runCtx: RunContext, session?: Session|null, max: number, remaining: number, min: number, usage: UsageSnapshotRecord|import('./budget-pool.mjs').PoolUsage}} arg0
 * @returns {never}
 */
export function failAdmission({ runCtx, session, max, remaining, min, usage }) {
    runCtx.emit({ emitter: sessionEmitter({ session }), name: EVENTS.CLIENT.BUDGET_EXCEEDED, payload: { usage, maxTotalTokens: max, remainingTokens: remaining, minOutputTokens: min } });
    throw new BudgetExceededError({
        message: `Token budget exceeded: the shared ${max}-token pool has ${remaining} output tokens left, below the ${min}-token minimum.`,
        options: { maxTotalTokens: max, usage: /** @type {Record<string, number>} */ (/** @type {unknown} */ (usage)) },
    });
}

/**
 * Per-pool in-flight USD admission state kept outside `BudgetPool` so the
 * ledger stays serializable. `inFlight` maps runId -> reserved USD amount so
 * descendants can ignore an ancestor's hold while concurrent siblings wait
 * instead of N× overshooting `maxBudgetUsd`.
 * @type {WeakMap<BudgetPool, { inFlight: Map<string, number>, maxStepCost: number, pricedCalls: number }>}
 */
export const usdAdmissionByPool = new WeakMap();

/**
 * Returns (or initializes) the in-flight USD admission state for `pool`.
 * @param {{pool: BudgetPool}} arg0
 * @returns {{ inFlight: Map<string, number>, maxStepCost: number, pricedCalls: number }}
 */
export function usdAdmissionState({ pool }) {
    let state = usdAdmissionByPool.get(pool);
    if (!state) {
        state = { inFlight: new Map(), maxStepCost: 0, pricedCalls: 0 };
        usdAdmissionByPool.set(pool, state);
    }
    return state;
}

/**
 * The USD counterpart of `failBudget`: the same event, the same typed error,
 * the money in the payload.
 * @param {{runCtx: RunContext, session?: Session|null, maxBudgetUsd: number, costUsd: number, usage: UsageSnapshotRecord|import('./budget-pool.mjs').PoolUsage, message?: string}} arg0
 * @returns {never}
 */
export function failBudgetUsd({ runCtx, session, maxBudgetUsd, costUsd, usage, message }) {
    runCtx.emit({ emitter: sessionEmitter({ session }), name: EVENTS.CLIENT.BUDGET_EXCEEDED, payload: { usage, maxBudgetUsd, costUsd } });
    throw new BudgetExceededError({
        message: message ?? `USD budget exceeded: $${costUsd.toFixed(6)} > $${maxBudgetUsd}.`,
        options: { maxBudgetUsd, costUsd, usage: /** @type {Record<string, number>} */ (/** @type {unknown} */ (usage)) },
    });
}

/**
 * Drops the trailing rows a blocked output phase refused, keeping the run's
 * tool rows. Restoring the whole pre-run snapshot would erase tool calls whose
 * side effects already happened, so a resumed session would no longer match
 * the journal.
 * @param {{session: Session, before: Array<MessageRow>|undefined}} arg0
 * @returns {void}
 */
export function dropBlockedOutput({ session, before }) {
    const rows = Array.isArray(session._lastStepMessages) ? session._lastStepMessages : null;
    if (!rows) {
        session._lastStepMessages = before;
        return;
    }
    let keep = rows.length;
    while (keep > 0 && !isToolCallMessage({ m: rows[keep - 1] }) && !isToolResultMessage({ m: rows[keep - 1] })) keep -= 1;
    session._lastStepMessages = keep === 0 ? before : rows.slice(0, keep);
}

/**
 * Creates the per-run token/USD budget & pool-chain admission controller used
 * by `runAgenticLoopInner`. Encapsulates chain traversal, sibling fairness
 * waits, synchronous reservation claiming/release, step usage settlement,
 * failed-step charging, and post-step cap verification.
 * @param {{session: BudgetSession, opts?: LoopOptions, runCtx: RunContext, runState: UsageState, runUsage: UsageState & {estTokens: number, budgetNoticeEmitted: boolean}}} arg0
 * @returns {LoopBudgetController}
 */
export function createLoopBudgetController({ session, opts = {}, runCtx, runState, runUsage }) {
    // B-7: the prompt size the backend reported for the last step of this run
    // (the same `prompt_tokens` the ledger charges — W2-6). A row estimate
    // cannot see the system prompt or the tool schemas, so this is the only
    // honest floor once a call has run; compaction drops it (W2-5).
    /** @type {number|null} */
    let lastPromptTokens = null;

    const maxTotalTokens = (opts.budget ?? session._budget ?? null)?.maxTotalTokens ?? null;
    const maxBudgetUsd = (opts.budget ?? session._budget ?? null)?.maxBudgetUsd ?? null;
    // D12: a session with a budget shares ONE pool with its children, so the cap
    // binds the tree, not each session (E2). A per-run budget stays local.
    const pool = ensureBudgetPool({ session });
    // B-1: enforce every capped ledger on the chain `pool -> parent -> ...`, not
    // just this session's own. A delegated child with its own budget used to be
    // bounded by that local cap alone while the tree's remaining budget was never
    // consulted, so a cap of 100 could be spent to 200. `absorbPoolUsage` already
    // reports upward; this is the matching downward read.
    /** @type {Array<BudgetPool>} */
    const poolChain = [];
    {
        const seen = new Set();
        let link = pool;
        while (link && !seen.has(link)) {
            seen.add(link);
            poolChain.push(link);
            link = getPoolParent({ pool: link });
        }
    }
    // Budget admission ignores a reservation held by one of this run's own
    // ancestors: that caller is already blocked on this run (it is inside the
    // step that started it), so waiting for it could only deadlock. Sibling
    // reservations stay visible and are waited for.
    const ancestorRunIds = new Set(/** @type {Array<string>} */ (runCtx._ancestorRunIds ?? []));

    /**
     * @param {{link: BudgetPool}} arg0
     * @returns {number}
     */
    const siblingReserved = ({ link }) => {
        const by = link.reservedBy;
        if (!by) return link.reservedTokens ?? 0;
        let total = 0;
        for (const [runId, amount] of by) {
            if (!ancestorRunIds.has(runId)) total += amount;
        }
        return total;
    };

    /**
     * The tightest token cap left on the chain (or null when no ancestor caps).
     * `shared` is true when that ledger is attached by more than one session, the
     * only case where a call has to leave room for a concurrent sibling (B-3).
     * `remaining` excludes reservations held by an ancestor of this run.
     * @returns {{remaining: number, max: number, spent: number, shared: boolean, pool: BudgetPool}|null}
     */
    const chainTokenLimit = () => {
        let best = null;
        for (const link of poolChain) {
            const max = Number(link.maxTotalTokens);
            if (!Number.isFinite(max) || max <= 0) continue;
            // B-3: a call in flight reserves what it may spend, so a sibling that
            // passes the pre-check at the same time cannot authorise the same
            // remainder a second time.
            const remaining = max - link.usage.total_tokens - siblingReserved({ link });
            if (best === null || remaining < best.remaining) {
                best = { remaining, max, spent: link.usage.total_tokens, shared: Array.isArray(link.attached) && link.attached.length > 1, pool: link };
            }
        }
        return best;
    };

    /**
     * Reserves a call's projected spend on every ledger that caps tokens.
     * @param {{amount: number, runId?: string}} arg0
     * @returns {number}
     */
    const reserveChainTokens = ({ amount, runId = runCtx.runId }) => {
        const n = Math.max(0, Math.floor(amount));
        if (n <= 0) return 0;
        for (const link of poolChain) {
            if (!Number.isFinite(Number(link.maxTotalTokens))) continue;
            link.reservedTokens = (link.reservedTokens ?? 0) + n;
            if (runId) {
                const by = (link.reservedBy ??= new Map());
                by.set(runId, (by.get(runId) ?? 0) + n);
            }
        }
        return n;
    };

    /** Claims one in-flight caller slot on every capped ledger (B-3 fairness). */
    const beginChainCall = () => {
        for (const link of poolChain) {
            if (!Number.isFinite(Number(link.maxTotalTokens))) continue;
            link.reservedCallers = (link.reservedCallers ?? 0) + 1;
        }
    };

    /** Releases one in-flight caller slot claimed by `beginChainCall`. */
    const endChainCall = () => {
        for (const link of poolChain) {
            if (!Number.isFinite(Number(link.maxTotalTokens))) continue;
            link.reservedCallers = Math.max(0, (link.reservedCallers ?? 0) - 1);
        }
    };

    /** @param {{amount: number, runId?: string}} arg0 */
    const releaseChainTokens = ({ amount, runId = runCtx.runId }) => {
        if (!(amount > 0)) return;
        for (const link of poolChain) {
            if (link.reservedTokens === undefined) continue;
            link.reservedTokens = Math.max(0, link.reservedTokens - amount);
            const by = link.reservedBy;
            if (runId && by) {
                const left = (by.get(runId) ?? 0) - amount;
                if (left > 0) by.set(runId, left);
                else by.delete(runId);
            }
        }
    };

    /** @param {{link: BudgetPool}} arg0 @returns {number} */
    const siblingReservedUsd = ({ link }) => {
        const state = usdAdmissionByPool.get(link);
        if (!state) return 0;
        let total = 0;
        for (const [runId, amount] of state.inFlight) {
            if (!ancestorRunIds.has(runId)) total += amount;
        }
        return total;
    };

    /** @param {{link: BudgetPool}} arg0 @returns {boolean} */
    const siblingInFlightUsd = ({ link }) => {
        const state = usdAdmissionByPool.get(link);
        if (!state) return false;
        for (const runId of state.inFlight.keys()) {
            if (!ancestorRunIds.has(runId)) return true;
        }
        return false;
    };

    /**
     * Per-link USD snapshots for every USD-capped pool in `poolChain`.
     * @returns {Array<{remaining: number, max: number, spent: number, stepCost: number, pricedCalls: number, unpriced: boolean, pool: BudgetPool}>}
     */
    const chainUsdLinks = () => {
        const out = [];
        for (const link of poolChain) {
            const max = Number(link.maxBudgetUsd);
            if (!Number.isFinite(max) || max <= 0) continue;
            const state = usdAdmissionState({ pool: link });
            const spent = link.usage.cost_usd ?? 0;
            const remaining = max - spent - siblingReservedUsd({ link });
            const unpriced = link.usage.cost_usd == null && (link.usage.cost_unreported_calls ?? 0) > 0;
            out.push({ remaining, max, spent, stepCost: state.maxStepCost, pricedCalls: state.pricedCalls, unpriced, pool: link });
        }
        return out;
    };

    /**
     * Tightest USD cap left on the chain (or null when no ancestor caps USD).
     * An already-exhausted ancestor always wins over a merely reserved child.
     * @returns {{remaining: number, max: number, spent: number, stepCost: number, pricedCalls: number, unpriced: boolean, pool: BudgetPool}|null}
     */
    const chainUsdLimit = () => {
        let best = null;
        for (const entry of chainUsdLinks()) {
            if (entry.spent >= entry.max) return entry;
            if (best === null || entry.remaining < best.remaining) best = entry;
        }
        return best;
    };

    /** @param {{runId?: string}} [arg0] */
    const reserveChainUsd = ({ runId = runCtx.runId } = {}) => {
        let claimed = false;
        for (const link of poolChain) {
            const max = Number(link.maxBudgetUsd);
            if (!Number.isFinite(max) || max <= 0) continue;
            const state = usdAdmissionState({ pool: link });
            state.inFlight.set(runId, state.maxStepCost);
            claimed = true;
        }
        return claimed;
    };

    /** @param {{runId?: string}} [arg0] */
    const releaseChainUsd = ({ runId = runCtx.runId } = {}) => {
        for (const link of poolChain) {
            const state = usdAdmissionByPool.get(link);
            if (state) state.inFlight.delete(runId);
        }
    };

    /** @param {{costUsd: number}} arg0 */
    const recordChainUsdCost = ({ costUsd }) => {
        for (const link of poolChain) {
            const max = Number(link.maxBudgetUsd);
            if (!Number.isFinite(max) || max <= 0) continue;
            const state = usdAdmissionState({ pool: link });
            state.pricedCalls += 1;
            if (costUsd > state.maxStepCost) state.maxStepCost = costUsd;
        }
    };

    /** @returns {number} */
    const spentTotal = () => {
        const reported = runUsage.promptTokens + runUsage.completionTokens;
        // Estimates cover steps that reported no usage. Once any step reports
        // tokens, charge both so estimated steps are never silently dropped.
        return reported + runUsage.estTokens;
    };

    /**
     * Checks hard caps, waits for shared-pool admission when needed, then
     * synchronously claims token/USD reservations and returns a per-step handle.
     * @param {{messages: Array<MessageRow>, signal?: AbortSignal|null}} arg0
     * @returns {Promise<StepBudgetHandle>}
     */
    const admitStep = async ({ messages, signal = null }) => {
        /** @type {number|null} */
        let stepMaxOutputTokens = null;
        let stepPromptEst = 0;
        let callerSlot = false;
        let reservedTokens = 0;
        let usdSlot = false;
        let stepUsageSettled = false;

        let treeNow = chainTokenLimit();
        let usdNow = chainUsdLimit();
        const hasTokenCap = maxTotalTokens != null || treeNow !== null;
        const hasUsdCap = maxBudgetUsd != null || usdNow !== null;

        if (hasTokenCap || hasUsdCap) {
            /** @param {{tree: ReturnType<typeof chainTokenLimit>, usd: ReturnType<typeof chainUsdLimit>}} arg0 */
            const checkHardCaps = ({ tree, usd }) => {
                if (maxTotalTokens != null && spentTotal() >= maxTotalTokens) {
                    failBudget({ runCtx, session, maxTotalTokens, usage: budgetUsage({ runUsage }) });
                }
                // Only a chain whose SPEND has already reached the cap fails here.
                // A remainder consumed by in-flight reservations is waited for
                // (admission, below) or clamped.
                if (tree !== null && tree.spent >= tree.max) {
                    failBudget({ runCtx, session, maxTotalTokens: tree.max, usage: poolUsageSnapshot({ pool: tree.pool }) });
                }
                if (maxBudgetUsd != null && runUsage.costUsd != null && runUsage.costUsd >= maxBudgetUsd) {
                    failBudgetUsd({ runCtx, session, maxBudgetUsd, costUsd: runUsage.costUsd, usage: budgetUsage({ runUsage }) });
                }
                if (usd !== null && usd.spent >= usd.max) {
                    failBudgetUsd({ runCtx, session, maxBudgetUsd: usd.max, costUsd: usd.spent, usage: poolUsageSnapshot({ pool: usd.pool }) });
                }
            };
            checkHardCaps({ tree: treeNow, usd: usdNow });

            /** @type {number|null} */
            let remaining = null;
            /** @returns {number|null} */
            const localRemaining = () => {
                if (maxTotalTokens == null) return null;
                const projected = spentTotal() + stepPromptEst;
                if (projected >= maxTotalTokens) {
                    failBudget({ runCtx, session, maxTotalTokens, usage: projectedBudgetUsage({ runUsage, projected, maxTotalTokens }) });
                }
                return maxTotalTokens - projected;
            };
            if (hasTokenCap) {
                stepPromptEst = Math.max(estimateMessageTokens({ messages }), lastPromptTokens ?? 0);
                if (lastPromptTokens === null) {
                    // B-7: no call has reported a size yet, so the first capped
                    // call is projected from the rows AND the parts the rows
                    // cannot show — the system prompt and the tool schemas.
                    stepPromptEst += estimateTokens({ text: session.getSystemMessage?.() ?? '' })
                        + estimateTokens({ text: session._requestTools?.() ?? [] });
                }
                remaining = localRemaining();
            }

            /** @param {{remaining: number, pool: BudgetPool}} chain */
            const admissionShare = (chain) => {
                const by = chain.pool.reservedBy;
                let callers = chain.pool.reservedCallers ?? 0;
                if (by) {
                    callers = 0;
                    for (const [runId, amount] of by) {
                        if (amount > 0 && !ancestorRunIds.has(runId)) callers += 1;
                    }
                }
                return Math.floor(Math.max(0, chain.remaining - stepPromptEst) / (callers + 1));
            };

            /** @param {ReturnType<typeof chainTokenLimit>} chain */
            const siblingInFlightToken = (chain) => {
                if (!chain) return false;
                const by = chain.pool.reservedBy;
                if (!by) return (chain.pool.reservedCallers ?? 0) > 0;
                for (const [runId, amount] of by) {
                    if (amount > 0 && !ancestorRunIds.has(runId)) return true;
                }
                return false;
            };

            /**
             * First USD-capped link on the chain that requires waiting
             * (cold-start probe or insufficient remaining capacity while
             * a sibling is in flight), or `null` when every link admits.
             * @returns {ReturnType<typeof chainUsdLimit>}
             */
            const usdWaitingLink = () => {
                for (const entry of chainUsdLinks()) {
                    if (entry.unpriced) continue;
                    if (!siblingInFlightUsd({ link: entry.pool })) continue;
                    // Cold start: wait for the first in-flight sibling to report real cost
                    // so N parallel callers cannot all dispatch blind and overshoot by Nx.
                    if (entry.pricedCalls === 0 || entry.remaining < entry.stepCost) return entry;
                }
                return null;
            };

            const minOutput = LIMITS.step_min_output_tokens;
            // Finite safety ceiling: when budget_admission_wait_ms is 0 (default),
            // bound by LIMITS.stream_timeout_ms so an unrelated stuck reservation
            // can never hang forever while slow siblings still complete normally.
            const waitMs = LIMITS.budget_admission_wait_ms > 0 ? LIMITS.budget_admission_wait_ms : LIMITS.stream_timeout_ms;
            const waitStart = Date.now();
            let waitedToken = false;
            let share = treeNow !== null ? admissionShare(treeNow) : 0;

            for (;;) {
                const waitToken = treeNow !== null && treeNow.shared && siblingInFlightToken(treeNow) && share < minOutput;
                const waitUsdLink = usdWaitingLink();
                const waitUsd = waitUsdLink !== null;
                if (!waitToken && !waitUsd) break;
                if (waitToken) waitedToken = true;
                if (Date.now() - waitStart >= waitMs) {
                    if (waitToken && treeNow !== null) {
                        failAdmission({
                            runCtx, session,
                            max: treeNow.max,
                            remaining: Math.max(0, treeNow.remaining - stepPromptEst),
                            min: minOutput,
                            usage: poolUsageSnapshot({ pool: treeNow.pool }),
                        });
                    }
                    const failUsd = waitUsdLink ?? usdNow;
                    if (failUsd !== null) {
                        failBudgetUsd({
                            runCtx, session,
                            maxBudgetUsd: failUsd.max,
                            costUsd: failUsd.spent,
                            usage: poolUsageSnapshot({ pool: failUsd.pool }),
                            message: `USD budget exceeded: timed out waiting for shared $${failUsd.max} pool capacity (spent $${failUsd.spent.toFixed(6)}).`,
                        });
                    }
                }
                await sleepAbortable({ ms: 10, signal });
                treeNow = chainTokenLimit();
                usdNow = chainUsdLimit();
                checkHardCaps({ tree: treeNow, usd: usdNow });
                if (hasTokenCap) {
                    remaining = localRemaining();
                    share = treeNow !== null ? admissionShare(treeNow) : 0;
                }
            }

            if (hasTokenCap) {
                if (treeNow !== null) {
                    remaining = remaining == null ? share : Math.min(remaining, share);
                    if (waitedToken && Math.max(1, Math.floor(remaining ?? 1)) < minOutput) {
                        failAdmission({
                            runCtx, session,
                            max: treeNow.max,
                            remaining: Math.max(0, Math.floor(remaining ?? 0)),
                            min: minOutput,
                            usage: poolUsageSnapshot({ pool: treeNow.pool }),
                        });
                    }
                }
                stepMaxOutputTokens = Math.max(1, Math.floor(remaining ?? 1));
                if (treeNow !== null && stepMaxOutputTokens <= LIMITS.step_min_output_tokens) {
                    runCtx.emit({ emitter: sessionEmitter({ session }), name: EVENTS.CLIENT.BUDGET_STARVED, payload: {
                        maxTotalTokens: treeNow.max,
                        remainingTokens: stepMaxOutputTokens,
                        minOutputTokens: LIMITS.step_min_output_tokens
                    } });
                }
            }
        }

        // B-3: the caller slots and reservations (tokens + USD) are claimed in
        // one synchronous block, so no sibling can authorise the same remainder.
        if (treeNow !== null) { beginChainCall(); callerSlot = true; }
        reservedTokens = reserveChainTokens({ amount: stepPromptEst + (stepMaxOutputTokens ?? 0), runId: runCtx.runId });
        if (usdNow !== null) usdSlot = reserveChainUsd({ runId: runCtx.runId });

        const release = () => {
            if (reservedTokens > 0) {
                releaseChainTokens({ amount: reservedTokens, runId: runCtx.runId });
                reservedTokens = 0;
            }
            if (callerSlot) {
                endChainCall();
                callerSlot = false;
            }
            if (usdSlot) {
                releaseChainUsd({ runId: runCtx.runId });
                usdSlot = false;
            }
        };

        /**
         * Charges this step's LLM usage (reported or estimated) once.
         * @param {{usage?: UsageFrame|null, content?: string, streamedChars?: number}} [arg0]
         */
        const settleUsage = ({ usage = null, content = '', streamedChars = 0 } = {}) => {
            if (stepUsageSettled) return;
            stepUsageSettled = true;
            const reported = (usage?.prompt_tokens ?? 0) + (usage?.completion_tokens ?? 0);
            // W2-6: the floor of the next call's projection is `prompt_tokens`
            // alone — the quantity the ledger charges.
            const billedPrompt = usage?.prompt_tokens ?? 0;
            if (billedPrompt > 0) lastPromptTokens = billedPrompt;
            // An unreported step is charged as an estimate both locally and to
            // the tree, so a silent backend cannot hide spend from the cap.
            const stepEstimate = reported === 0
                ? stepPromptEst + (content ? estimateTokens({ text: content }) : estimateTokens({ text: 'x'.repeat(Math.max(0, streamedChars)) }))
                : 0;
            // W2-8: the estimate rides along, so the run counts an uncosted call
            // exactly as the pool does.
            addUsage({ acc: runState, usage: usage ?? undefined, estimated: stepEstimate });
            addUsage({ acc: runUsage, usage: usage ?? undefined, estimated: stepEstimate });
            if (reported === 0 && (maxTotalTokens != null || pool)) {
                runUsage.estTokens += stepEstimate;
            }
            absorbPoolUsage({ pool, usage, estTokens: stepEstimate });
            if (typeof usage?.cost_usd === 'number' && Number.isFinite(usage.cost_usd)) {
                recordChainUsdCost({ costUsd: usage.cost_usd });
            }
        };

        /**
         * Charges partial or estimated usage for a step whose generator threw
         * before settlement (excluding `BudgetExceededError` to avoid
         * double-counting a delegated subtree).
         * @param {{reason: unknown, streamedChars: number|null}} arg0
         */
        const chargeFailure = ({ reason, streamedChars }) => {
            if (stepUsageSettled || reason instanceof BudgetExceededError) return;
            const rawUsage = reason && typeof reason === 'object' && 'usage' in reason
                ? /** @type {{usage?: unknown}} */ (reason).usage
                : null;
            const usageKnown = Boolean(rawUsage && typeof rawUsage === 'object');
            if (!usageKnown && streamedChars === null) return;
            const charged = /** @type {UsageFrame} */ (usageKnown ? rawUsage : {});
            const failedReported = (charged.prompt_tokens ?? 0) + (charged.completion_tokens ?? 0);
            // B-8: a step that dies before its usage frame still sent the prompt
            // and usually part of the answer. Charge the same estimate the
            // success branch charges for a silent step.
            const failedEstimate = failedReported === 0
                ? stepPromptEst + estimateTokens({ text: 'x'.repeat(Math.max(0, streamedChars ?? 0)) })
                : 0;
            if (failedEstimate > 0 && (maxTotalTokens != null || pool)) {
                runUsage.estTokens += failedEstimate;
            }
            addUsage({ acc: runState, usage: charged, estimated: failedEstimate });
            addUsage({ acc: runUsage, usage: charged, estimated: failedEstimate });
            absorbPoolUsage({ pool, usage: charged, estTokens: failedEstimate });
            if (typeof charged.cost_usd === 'number' && Number.isFinite(charged.cost_usd)) {
                recordChainUsdCost({ costUsd: charged.cost_usd });
            }
        };

        return { maxOutputTokens: stepMaxOutputTokens, settleUsage, chargeFailure, release };
    };

    /** Enforces local + ancestor token/USD caps and emits the once-per-run unpriced notice. */
    const enforcePostStepCaps = () => {
        if (maxTotalTokens != null && spentTotal() > maxTotalTokens) {
            failBudget({ runCtx, session, maxTotalTokens, usage: budgetUsage({ runUsage }) });
        }
        // Every capped ancestor fails closed, not just this session's pool (B-1).
        for (const link of poolChain) {
            const cap = Number(link.maxTotalTokens);
            if (Number.isFinite(cap) && cap > 0 && link.usage.total_tokens > cap) {
                failBudget({ runCtx, session, maxTotalTokens: cap, usage: poolUsageSnapshot({ pool: link }) });
            }
            const usdCap = Number(link.maxBudgetUsd);
            // W2-7: a null cost against a USD cap is unreported spend, not $0 —
            // it cannot be compared, so it is announced below rather than
            // passing the cap silently.
            if (Number.isFinite(usdCap) && usdCap > 0 && link.usage.cost_usd != null && link.usage.cost_usd >= usdCap) {
                failBudgetUsd({
                    runCtx,
                    session,
                    maxBudgetUsd: usdCap,
                    costUsd: link.usage.cost_usd,
                    usage: poolUsageSnapshot({ pool: link }),
                });
            }
        }
        // The money budget follows the amount the BACKEND reported. The SDK
        // never estimates a price, so a cap whose ledger is unpriced (or only
        // partly priced) cannot be enforced: announce once and let the token
        // budget govern.
        /** @type {BudgetPool|null} */
        const unpricedUsdLink = poolChain.find((link) => {
            const usdCap = Number(link.maxBudgetUsd);
            if (!(Number.isFinite(usdCap) && usdCap > 0)) return false;
            return link.usage.cost_usd == null || (link.usage.cost_unreported_calls ?? 0) > 0;
        }) ?? null;
        const ownUsdUnpriced = maxBudgetUsd != null && (runUsage.costUsd == null || (runUsage.costUnreportedCalls ?? 0) > 0);
        if ((ownUsdUnpriced || unpricedUsdLink !== null) && !runUsage.budgetNoticeEmitted) {
            // Once per RUN: the flag lives on the run-level usage state,
            // which spans retry attempts.
            runUsage.budgetNoticeEmitted = true;
            const cap = unpricedUsdLink !== null ? Number(unpricedUsdLink.maxBudgetUsd) : Number(maxBudgetUsd);
            const ledgerCost = unpricedUsdLink !== null ? unpricedUsdLink.usage.cost_usd : runUsage.costUsd;
            const unreportedCalls = unpricedUsdLink !== null
                ? (unpricedUsdLink.usage.cost_unreported_calls ?? 0)
                : (runUsage.costUnreportedCalls ?? 0);
            runCtx.emit({ emitter: sessionEmitter({ session }), name: EVENTS.CLIENT.BUDGET_UNREPORTED, payload: { maxBudgetUsd: cap, model: session.model, unreportedCalls } });
            sdkWarn({ prefix: 'BUDGET', args: [ledgerCost == null
                ? `The USD budget ($${cap}) cannot be enforced: the backend reported no cost for this run. The token budget governs.`
                : `${unreportedCalls} model call(s) reported tokens but no cost for this run: the reported USD spend ($${ledgerCost.toFixed(6)}) is a lower bound.`] });
        }
        if (maxBudgetUsd != null && runUsage.costUsd != null && runUsage.costUsd >= maxBudgetUsd) {
            failBudgetUsd({ runCtx, session, maxBudgetUsd, costUsd: runUsage.costUsd, usage: budgetUsage({ runUsage }) });
        }
    };

    /** Refuses a compaction LLM call once any local or ancestor token/USD cap is reached. */
    const assertCompactionBudget = () => {
        if (maxTotalTokens != null && spentTotal() >= maxTotalTokens) {
            failBudget({ runCtx, session, maxTotalTokens, usage: budgetUsage({ runUsage }) });
        }
        if (maxBudgetUsd != null && runUsage.costUsd != null && runUsage.costUsd >= maxBudgetUsd) {
            failBudgetUsd({ runCtx, session, maxBudgetUsd, costUsd: runUsage.costUsd, usage: budgetUsage({ runUsage }) });
        }
        for (const link of poolChain) {
            const cap = Number(link.maxTotalTokens);
            if (Number.isFinite(cap) && cap > 0 && link.usage.total_tokens >= cap) {
                failBudget({ runCtx, session, maxTotalTokens: cap, usage: poolUsageSnapshot({ pool: link }) });
            }
            const usdCap = Number(link.maxBudgetUsd);
            if (Number.isFinite(usdCap) && usdCap > 0 && link.usage.cost_usd != null && link.usage.cost_usd >= usdCap) {
                failBudgetUsd({
                    runCtx,
                    session,
                    maxBudgetUsd: usdCap,
                    costUsd: link.usage.cost_usd,
                    usage: poolUsageSnapshot({ pool: link }),
                });
            }
        }
    };

    /**
     * Charges LLM usage incurred by history compaction to both run and pool.
     * @param {{usage: UsageFrame}} arg0
     */
    const recordCompactionUsage = ({ usage }) => {
        addUsage({ acc: runUsage, usage });
        absorbPoolUsage({ pool, usage, estTokens: 0 });
        enforcePostStepCaps();
    };

    /** Drops the cached prompt-token floor after compaction rewrites history (W2-5). */
    const invalidatePromptFloor = () => {
        lastPromptTokens = null;
    };

    return { admitStep, enforcePostStepCaps, assertCompactionBudget, recordCompactionUsage, invalidatePromptFloor };
}
