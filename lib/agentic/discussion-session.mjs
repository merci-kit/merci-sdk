// @ts-check

/**
 * @file Standalone multi-agent discussion session.
 * @version 0.12.0
 *
 * @description
 * Zero required coupling to workflows, planning, or memory (all optional).
 * Interoperates with the
 * rest of the library via:
 *   - ChatSession  (for agent execution via session.run)
 *   - EventEmitter (for events — same pattern as WorkflowExecutor)
 *   - Text strings (returned as agent output, consumed by any caller)
 *   - Tool calls   (agents can use any tool, including WorkflowExecutor / A2A)
 *
 * Plug into a DAG: give a step agent a "run_discussion" tool → tool.create(DiscussionSession) → tool returns text.
 * Plug into a discussion: give an agent a "plan_workflow" tool → tool.calls(WorkflowExecutor) → text back to ledger.
 * Both directions work through the existing tool system. Zero bridge code.
 *
 * Agents are STATELESS per turn: each LLM turn runs in a fresh session rebuilt
 * from the shared ledger (own entries become assistant rows, peers become
 * `[author]: …` user rows). For a memorizer/verifier-style agent that needs the
 * full prior conversation, delegate via the `task` tool with
 * `handoff.context:'fork'` (which seeds the child with real rows) rather than
 * widening the ledger.
 */
import { EventEmitter } from 'node:events';
import {
    throwIfAborted,
    runDueSteps,
    resolveExhaustionOpts,
    EMPTY_FALLBACK_CAUSE,
    assertNotInFlight,
} from './agentic-core.mjs';
import { AgentContext, contextChainJSON, normalizeHandoff } from './agent-context.mjs';
import { resolveAgentClient } from './task.mjs';
import { pooledClient } from './pooled-client.mjs';
import { ensureBudgetPool } from './budget-pool.mjs';
import { remainingBudget } from './budget-accounting.mjs';
import { CLIENT_VIEW_BASE } from '../support/utils.mjs';
import { isPlainObject } from '../support/validation.mjs';
import { ConfigurationError } from '../core/errors.mjs';
import { LIMITS } from '../core/limit-config.mjs';
import { getCircuitBreaker, circuitKey } from '../support/retry-policy.mjs';
import { EVENTS, RunContext, currentRunContext, runWithRunContext } from '../core/events.mjs';
import { noulQuestion, choiceQuestion } from '../messaging/decision.mjs';
import { ExecutionJournal } from './journal.mjs';
import { createReaRun } from './rea/controller.mjs';
import {
    normalizeEngineReaOptions,
    resolveEngineReaRunOptions,
    recordEngineReaFailure,
} from './rea/chat-adapter.mjs';
import {
    isSubstantiveEntry,
    extractVerdictJson,
    assertAuthorName,
    normalizeTermination,
    appendLedger as appendLedgerRows,
    summarizeLedger as summarizeLedgerRows,
} from './discussion-ledger.mjs';
import {
    runAgentTurn,
    runParallelTurn,
    aggregate as aggregateDiscussion,
    replan as replanDiscussion,
    conclude as concludeDiscussion,
} from './discussion-turns.mjs';
import {
    runTasks as runDiscussionTasks,
    planForEach as planDiscussionForEach,
} from './discussion-tasks.mjs';

/** @typedef {import('./rea/controller.mjs').ReaRun} ReaRun */
/** @typedef {{ ownerRunId?: string|null, rootRunId?: string|null, leaseId?: string|null, sessionId?: string|null, threadId?: string|null, handle?: { owner?: string } }} DiscussionReaLeaseLike */

/**
 * @param {string} message
 * @returns {ConfigurationError}
 */
function discussionCheckpointError(message) {
    return new ConfigurationError({ message, options: { option: 'discussion_checkpoint' } });
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isFiniteNonNegativeNumber(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isStringOrNull(value) {
    return value === null || typeof value === 'string';
}

/**
 * @typedef {Object} DiscussionCheckpointPayload
 * @property {number} version
 * @property {Array<string>} agentNames
 * @property {string|null} objective
 * @property {number} turn
 * @property {number} round
 * @property {number} lastTurn
 * @property {Array<LedgerEntry>} ledger
 * @property {Array<unknown>} summaryCache
 * @property {number} prunedCount
 * @property {number|null} prunedCap
 * @property {string|null} prunedSummary
 * @property {'marker'|'summarize'} ledgerPruneMode
 * @property {boolean|string} stopRequested
 * @property {number} usageTokens
 * @property {number} usageUsd
 * @property {Record<string, unknown>|null} agentContext
 * @property {Record<string, unknown>|null} journal
 * @property {string|null} reaRunId
 */

/** @type {Set<string>} */
const DISCUSSION_CHECKPOINT_KEYS = new Set([
    'version',
    'agentNames',
    'objective',
    'turn',
    'round',
    'lastTurn',
    'ledger',
    'summaryCache',
    'prunedCount',
    'prunedCap',
    'prunedSummary',
    'ledgerPruneMode',
    'stopRequested',
    'usageTokens',
    'usageUsd',
    'agentContext',
    'journal',
    'reaRunId'
]);

/** @type {Set<string>} */
const DISCUSSION_LEDGER_KEYS = new Set([
    'author',
    'content',
    'type',
    'thoughtSignature',
    'pass',
    'error',
    'turn'
]);

/**
 * Strict parse of a v1 discussion checkpoint JSON string.
 * @param {{json?: unknown}} arg0
 * @returns {DiscussionCheckpointPayload}
 */
function parseDiscussionCheckpointPayload({ json }) {
    if (typeof json !== 'string') throw discussionCheckpointError('Discussion checkpoint: json must be a JSON string.');
    /** @type {unknown} */
    let parsed;
    try {
        parsed = JSON.parse(json);
    } catch (error) {
        const detail = error instanceof Error ? ` (${error.message})` : '';
        throw discussionCheckpointError(`Discussion checkpoint: invalid JSON${detail}.`);
    }
    if (!isPlainObject(parsed)) throw discussionCheckpointError('Discussion checkpoint: payload must be a plain object.');
    const source = /** @type {Record<string, unknown>} */ (parsed);
    for (const key of Object.keys(source)) {
        if (!DISCUSSION_CHECKPOINT_KEYS.has(key)) throw discussionCheckpointError(`Discussion checkpoint: unknown field '${key}'.`);
    }
    for (const key of DISCUSSION_CHECKPOINT_KEYS) {
        if (!Object.hasOwn(source, key)) throw discussionCheckpointError(`Discussion checkpoint: missing field '${key}'.`);
    }
    if (source.version !== 1) throw discussionCheckpointError(`Discussion checkpoint: unsupported version ${String(source.version)} (expected 1).`);
    if (!Array.isArray(source.agentNames) || source.agentNames.some((name) => typeof name !== 'string')) {
        throw discussionCheckpointError('Discussion checkpoint: agentNames must be an array of strings.');
    }
    if (!isStringOrNull(source.objective)) throw discussionCheckpointError('Discussion checkpoint: objective must be a string or null.');
    for (const key of ['turn', 'round', 'lastTurn', 'prunedCount', 'usageTokens', 'usageUsd']) {
        if (!isFiniteNonNegativeNumber(source[key])) {
            throw discussionCheckpointError(`Discussion checkpoint: ${key} must be a finite non-negative number.`);
        }
    }
    if (!Array.isArray(source.ledger)) throw discussionCheckpointError('Discussion checkpoint: ledger must be an array.');
    /** @type {Array<LedgerEntry>} */
    const ledger = [];
    for (const rawRow of source.ledger) {
        if (!isPlainObject(rawRow)) throw discussionCheckpointError('Discussion checkpoint: ledger row must be a plain object.');
        const row = /** @type {Record<string, unknown>} */ (rawRow);
        for (const key of Object.keys(row)) {
            if (!DISCUSSION_LEDGER_KEYS.has(key)) throw discussionCheckpointError(`Discussion checkpoint: unknown ledger row field '${key}'.`);
        }
        if (typeof row.author !== 'string' || typeof row.content !== 'string' || !Object.hasOwn(row, 'thoughtSignature')) {
            throw discussionCheckpointError('Discussion checkpoint: ledger row requires author, content and thoughtSignature.');
        }
        if (!isStringOrNull(row.thoughtSignature)) throw discussionCheckpointError('Discussion checkpoint: ledger row thoughtSignature must be a string or null.');
        if (Object.hasOwn(row, 'type') && typeof row.type !== 'string') throw discussionCheckpointError('Discussion checkpoint: ledger row type must be a string.');
        if (Object.hasOwn(row, 'pass') && typeof row.pass !== 'boolean') throw discussionCheckpointError('Discussion checkpoint: ledger row pass must be a boolean.');
        if (Object.hasOwn(row, 'error') && typeof row.error !== 'boolean') throw discussionCheckpointError('Discussion checkpoint: ledger row error must be a boolean.');
        if (Object.hasOwn(row, 'turn') && !isFiniteNonNegativeNumber(row.turn)) throw discussionCheckpointError('Discussion checkpoint: ledger row turn must be a finite non-negative number.');
        /** @type {LedgerEntry} */
        const entry = {
            author: row.author,
            content: row.content,
            thoughtSignature: typeof row.thoughtSignature === 'string' ? row.thoughtSignature : null
        };
        if (typeof row.type === 'string') entry.type = row.type;
        if (typeof row.pass === 'boolean') entry.pass = row.pass;
        if (typeof row.error === 'boolean') entry.error = row.error;
        if (typeof row.turn === 'number') entry.turn = row.turn;
        ledger.push(entry);
    }
    if (!Array.isArray(source.summaryCache)) throw discussionCheckpointError('Discussion checkpoint: summaryCache must be an array.');
    if (source.summaryCache.length !== 0) throw discussionCheckpointError('Discussion checkpoint: summaryCache must be empty for version 1.');
    if (!isFiniteNonNegativeNumber(source.prunedCount)) throw discussionCheckpointError('Discussion checkpoint: prunedCount must be a finite non-negative number.');
    if (source.prunedCap !== null && !isFiniteNonNegativeNumber(source.prunedCap)) {
        throw discussionCheckpointError('Discussion checkpoint: prunedCap must be a finite non-negative number or null.');
    }
    if (!isStringOrNull(source.prunedSummary)) throw discussionCheckpointError('Discussion checkpoint: prunedSummary must be a string or null.');
    if (source.ledgerPruneMode !== 'marker' && source.ledgerPruneMode !== 'summarize') {
        throw discussionCheckpointError("Discussion checkpoint: ledgerPruneMode must be 'marker' or 'summarize'.");
    }
    if (typeof source.stopRequested !== 'boolean' && typeof source.stopRequested !== 'string') {
        throw discussionCheckpointError('Discussion checkpoint: stopRequested must be a boolean or string.');
    }
    if (source.agentContext !== null && !isPlainObject(source.agentContext)) {
        throw discussionCheckpointError('Discussion checkpoint: agentContext must be a plain object or null.');
    }
    if (source.journal !== null && !isPlainObject(source.journal)) {
        throw discussionCheckpointError('Discussion checkpoint: journal must be a plain object or null.');
    }
    if (!isStringOrNull(source.reaRunId)) throw discussionCheckpointError('Discussion checkpoint: reaRunId must be a string or null.');
    return {
        version: 1,
        agentNames: source.agentNames.map((name) => String(name)),
        objective: /** @type {string|null} */ (source.objective),
        turn: /** @type {number} */ (source.turn),
        round: /** @type {number} */ (source.round),
        lastTurn: /** @type {number} */ (source.lastTurn),
        ledger,
        summaryCache: [],
        prunedCount: /** @type {number} */ (source.prunedCount),
        prunedCap: /** @type {number|null} */ (source.prunedCap),
        prunedSummary: /** @type {string|null} */ (source.prunedSummary),
        ledgerPruneMode: source.ledgerPruneMode,
        stopRequested: /** @type {boolean|string} */ (source.stopRequested),
        usageTokens: /** @type {number} */ (source.usageTokens),
        usageUsd: /** @type {number} */ (source.usageUsd),
        agentContext: /** @type {Record<string, unknown>|null} */ (source.agentContext),
        journal: /** @type {Record<string, unknown>|null} */ (source.journal),
        reaRunId: /** @type {string|null} */ (source.reaRunId)
    };
}

/**
 * @typedef {Object} DiscussionAgent
 * @property {string} name
 * @property {string} [persona]
 * @property {string} [model]
 * @property {string} [provider]
 * @property {Object|null} [client] - A ready backend client for this agent's turns; wins over `provider`. Its `provider` must match when both are set.
 * @property {Array<Object>} [tools]
 * @property {number} [maxIterations]
 * @property {boolean|Object} [autoExtend]
 * @property {Object|null} [errorHandlers]
 * @property {Object|null} [handoff]
 * @property {string|Object|null} [transfer] - Per-agent transfer policy (preset name or { mode, select, compact, tail }). Defaults to the session's; unset keeps the native ledger rendering.
 * @property {Function} [execute]
 * @property {Function} [verify] - Per-agent verify for discussion/task turns.
 * @property {string} [fallbackModel] - Task-ladder degrade model for planForEach steps (fresh session on transient/empty failure or open breaker).
 * @property {number} [hedgeAfterMs] - Race a second identical planForEach attempt after this delay (stall protection).
 * @property {number} [timeoutMs] - Per-step header (time-to-first-byte) budget.
 * @property {number} [maxElapsedMs] - Total retry budget for a planForEach step.
 * @property {import('../support/retry-policy.mjs').CircuitBreaker|null} [circuitBreaker] - Shared breaker for a planForEach step (defaults to the client registry).
 * @property {Object} [retryPolicy] - Per-agent retry policy for planForEach steps (wins over the group's).
 */

/**
 * @typedef {Object} LedgerEntry
 * @property {string} author
 * @property {string} content
 * @property {string} [type]
 * @property {string|null} [thoughtSignature]
 * @property {boolean} [pass]
 * @property {boolean} [error]
 * @property {number} [turn] - The discussion round that committed the entry; 0 for a row committed outside `discuss`.
 */

/**
 * Summarizer option accepted by discussion context folding and ledger pruning.
 * @typedef {Function|boolean|{model?: string}|null|undefined} SummarizeOption
 */

/**
 * Termination option accepted by `discuss()` and `conclude()`.
 * @typedef {string|string[]|((arg0: {ledger: Array<LedgerEntry>}) => boolean)|null|undefined} TerminationOption
 */

/**
 * @typedef {Object} TurnOptions
 * @property {AbortSignal} [signal]
 * @property {Function} [followUp]
 * @property {Function} [verify]
 * @property {number} [maxRetries]
 * @property {number} [tail]
 * @property {SummarizeOption} [summarize]
 * @property {boolean} [allowPass]
 * @property {boolean} [deferred]
 */

/**
 * @typedef {Object} VerdictEntry
 * @property {boolean} passed
 * @property {number} score
 * @property {string} revision
 * @property {string} reason
 * @property {string} content
 */

/**
 * @typedef {Object} DiscussionTask
 * @property {string} title
 * @property {string} [description]
 * @property {string} [assignee]
 * @property {string} [subagent_type]
 * @property {string[]} [dependsOn]
 * @property {Function} [verify]
 * @property {number} [maxRetries]
 */

/**
 * @typedef {Object} PlannedStep
 * @property {string} id
 * @property {string} [systemPrompt]
 * @property {string} [userPromptTemplate]
 * @property {string[]} [dependencies]
 * @property {Array<Object>} [tools]
 * @property {number} [maxIterations]
 * @property {boolean} [autoExtend]
 * @property {Object} [errorHandlers]
 * @property {string} [fallbackModel] - Per-step override of the agent's degrade model.
 * @property {number} [hedgeAfterMs] - Per-step override of the agent's hedge delay.
 * @property {number} [timeoutMs] - Per-step override of the agent's header budget.
 * @property {number} [maxElapsedMs] - Per-step override of the agent's retry budget.
 * @property {import('../support/retry-policy.mjs').CircuitBreaker|null} [circuitBreaker] - Per-step breaker override.
 * @property {Object} [retryPolicy] - Per-step retry-policy override.
 */

/**
 * @typedef {Object} PhaseOptions
 * @property {number} [turns]
 * @property {boolean} [sequential]
 * @property {number} [tail]
 * @property {SummarizeOption} [summarize]
 * @property {TerminationOption} [termination]
 * @property {string} [instruction]
 * @property {number} [minScore]
 * @property {string} [model]
 * @property {string} [provider]
 * @property {DiscussionClient|null} [client]
 * @property {string} [persona]
 * @property {Function} [execute]
 * @property {Array<Object>} [tools]
 * @property {boolean} [allowPass]
 */

/**
 * @typedef {Object} ConcludeOptions
 * @property {{tasks?: Array<DiscussionTask>, context?: Object, sequential?: boolean, allowPass?: boolean}} [plan]
 * @property {PhaseOptions} [discuss]
 * @property {PhaseOptions} [judge]
 * @property {PhaseOptions} [aggregate]
 * @property {number} [maxRounds]
 * @property {number} [tail]
 * @property {SummarizeOption} [summarize]
 * @property {AbortSignal} [signal]
 * @property {Function} [followUp]
 * @property {boolean} [allowPass]
 */

/**
 * Arguments accepted by `discuss()`.
 * @typedef {Object} DiscussArgs
 * @property {string} instruction
 * @property {number} [turns]
 * @property {boolean} [sequential]
 * @property {AbortSignal} [signal]
 * @property {Function} [followUp]
 * @property {number} [tail]
 * @property {SummarizeOption} [summarize]
 * @property {TerminationOption} [termination]
 * @property {boolean} [allowPass]
 */

/**
 * The client handle a discussion group runs its agents on. Structural: the group
 * reads the backend label, hands the handle to delegation, and builds sessions.
 * @typedef {Object} DiscussionClient
 * @property {string} [provider]
 * @property {Object|null} [client]
 * @property {Function} [session]
 * @property {Object} [tasks]
 */

/**
 * A child session the group configures (a backend ChatSession).
 * @typedef {Object} GroupSession
 * @property {string} [provider]
 * @property {string} [model]
 * @property {Function} [withRetryPolicy]
 * @property {Function} [withStreamTimeout]
 * @property {Function} [withCircuitBreaker]
 * @property {Object|null} [_circuitBreaker]
 */

/**
 * Options accepted by `new DiscussionSession(...)`.
 * @typedef {Object} DiscussionSessionOptions
 * @property {Map<string, Object>|null} [todosStore]
 * @property {Object} [todosOptions]
 * @property {Object|null} [memoryProvider]
 * @property {Object} [memoryOptions]
 * @property {Array<Object>|null} [skills]
 * @property {boolean} [skillsPreload]
 * @property {string|null} [objective]
 * @property {Object|null} [handoff]
 * @property {string|Object|null} [transfer]
 * @property {import('./agent-context.mjs').AgentContext|null} [agentContext]
 * @property {import('./chat-session.mjs').RetryPolicyLike|null} [retryPolicy]
 * @property {import('./chat-session.mjs').StreamTimeoutPolicyLike|null} [streamTimeoutPolicy]
 * @property {Object|null} [approval]
 * @property {Partial<import('./session-policy.mjs').SessionPolicy>|null} [sessionPolicy]
 * @property {{maxTotalTokens?: number, maxBudgetUsd?: number}|null} [budget]
 * @property {Object|null} [budgetPool] - The runner's attempt ledger, so every delegated task charges the same tree.
 * @property {import('../core/events.mjs').RunContext|null} [runContext]
 * @property {boolean|Object} [autoExtend]
 * @property {Object|null} [errorHandlers]
 * @property {import('./journal.mjs').ExecutionJournal|null} [journal]
 * @property {string} [journalScope]
 * @property {Array<Object>|null} [contextProcessors]
 * @property {Object|null} [stateSchema]
 * @property {number|null} [maxLedgerEntries]
 * @property {'marker'|'summarize'} [ledgerPruneMode]
 * @property {SummarizeOption} [ledgerSummarize]
 * @property {import('./decision-gate.mjs').DecisionGate|null} [decisionGate] - Optional System One gate: a confident consensus skips the judge turn and a confident choice assigns an unassigned task.
 * @property {{trajectoryStore?: import('./rea/trajectory.mjs').RunTrajectoryStore|null, trajectoryDir?: string|null, completionPolicy?: 'verified_required'|'allow_unverified'|null, verifiers?: Array<import('./rea/verification.mjs').Verifier>|null}|null} [rea] - Optional kernel run config (persistence, completion policy, verifiers); the run itself is always created.
 * @property {DiscussionReaLeaseLike|null} [reaLease] - Optional borrowed attempt lease correlation (sessionId/threadId/ownerRunId/leaseId) for kernel runs.
 * @property {DiscussionReaLeaseLike|null} [lease] - Alias for `reaLease`.
 */

/**
 * Options accepted by `DiscussionSession.load(...)`.
 * @typedef {DiscussionSessionOptions & {client?: DiscussionClient|null, allowAgentMismatch?: boolean}} DiscussionLoadOptions
 */

/**
 * Encapsulated mutable private state of a DiscussionSession, shared with internal
 * helper modules without exposing any public properties on the instance.
 * @typedef {Object} DiscussionState
 * @property {DiscussionAgent[]} agents
 * @property {LedgerEntry[]} ledger
 * @property {Map<unknown, {lastEntry: LedgerEntry, value: Promise<string|null>}>} summaryCache
 * @property {boolean|string} stopRequested
 * @property {boolean} inFlight
 * @property {number} turn
 * @property {number} round
 * @property {number} lastTurn
 * @property {{root: string|null, count: number}|null} spawnTree
 * @property {LedgerEntry[]|null} ledgerView
 * @property {number} maxLedgerEntries
 * @property {number} prunedCount
 * @property {number|null} prunedCap
 * @property {string|null} prunedSummary
 * @property {'marker'|'summarize'} ledgerPruneMode
 * @property {SummarizeOption} ledgerSummarize
 * @property {Promise<void>} summaryChain
 */

/**
 * Private callback adapter passed into helper modules so helpers can invoke
 * session-owned hooks without statically importing `discussion-session.mjs`.
 * @typedef {Object} DiscussionContext
 * @property {(arg0: {agent: DiscussionAgent}) => DiscussionClient|null} agentOwner
 * @property {(arg0: {ctx: AgentContext|null|undefined}) => void} commitObjectiveFrom
 * @property {(arg0: {contexts?: Array<AgentContext|null|undefined>}) => void} commitParallelObjective
 * @property {<T>(arg0: {fn: () => Promise<T>}) => Promise<T>} runInContext
 * @property {(arg0: DiscussArgs, internal?: {recordActions?: boolean}) => Promise<{stopped: boolean, reason: string|null, turns: number}>} discussLoop
 * @property {(arg0: {task: DiscussionTask, signal?: AbortSignal}) => Promise<string|null>} decideAssignee
 */

export { EMPTY_FALLBACK_CAUSE, isSubstantiveEntry };

/**
 * A multi-agent debate group: agents converse on a shared ledger, optionally
 * judged/aggregated into a conclusion. Emits `discussion:*` events on its own
 * EventEmitter; the ledger is the single source of truth between turns.
 * @extends {EventEmitter}
 */
export class DiscussionSession extends EventEmitter {
    /** @type {DiscussionState} */
    #s;

    /** @type {DiscussionContext} */
    #ctx;

    /**
     * @param {{client: DiscussionClient|null, options?: DiscussionSessionOptions}} arg0
     */
    constructor({ client, options = {} }) {
        super();
        const ledgerMax = options.maxLedgerEntries === undefined ? LIMITS.discussion_ledger_max : options.maxLedgerEntries;
        const maxLedgerEntries = typeof ledgerMax === 'number' && Number.isFinite(ledgerMax) && ledgerMax > 0
            ? Math.floor(ledgerMax)
            : Infinity;
        const pruneMode = options.ledgerPruneMode ?? 'marker';
        if (pruneMode !== 'marker' && pruneMode !== 'summarize') {
            throw new ConfigurationError({ message: `DiscussionSession: ledgerPruneMode must be 'marker' or 'summarize' (got ${JSON.stringify(pruneMode)})` });
        }

        // Consolidated private state (zero public property exposure).
        this.#s = {
            agents: [],
            ledger: [],
            summaryCache: new Map(),
            stopRequested: false,
            inFlight: false,
            turn: 0,
            // W2E-1: monotonic round id stamped on ledger rows for the session's lifetime.
            round: 0,
            lastTurn: 0,
            // D9: one spawn tree for the whole discussion.
            spawnTree: null,
            ledgerView: null,
            maxLedgerEntries,
            prunedCount: 0,
            prunedCap: 0,
            prunedSummary: null,
            ledgerPruneMode: pruneMode,
            ledgerSummarize: options.ledgerSummarize ?? true,
            summaryChain: Promise.resolve(),
        };

        this.#ctx = {
            agentOwner: ({ agent }) => this.#agentOwner({ agent }),
            commitObjectiveFrom: ({ ctx }) => this.#commitObjectiveFrom(ctx),
            commitParallelObjective: ({ contexts }) => this.#commitParallelObjective({ contexts }),
            runInContext: ({ fn }) => this.#runInContext({ fn }),
            discussLoop: (args) => this.#discussLoop(args),
            decideAssignee: ({ task, signal }) => this.#decideAssignee({ task, signal }),
        };

        this.client = client;
        this._todosStore = /** @type {Map<string, Object>|null} */ (options.todosStore || null);
        this._todosOptions = /** @type {Object} */ (options.todosOptions || {});
        this._memoryProvider = /** @type {Object|null} */ (options.memoryProvider || null);
        this._memoryOptions = /** @type {Object} */ (options.memoryOptions || {});
        this._skills = /** @type {Array<Object>|null} */ (options.skills || null);
        this._skillsPreload = options.skillsPreload === true;
        this._objective = /** @type {string|null} */ (options.objective ?? null);
        this._handoff = /** @type {Object|null} */ (options.handoff ?? null);
        this._transfer = /** @type {string|Object|null} */ (options.transfer ?? null);
        const groupGoalClean = normalizeHandoff({ handoff: this._handoff }).goal === 'clean';
        this._agentContext = /** @type {AgentContext|null} */ (options.agentContext ?? (!groupGoalClean && this._objective ? AgentContext.fromObjective({ objective: this._objective }) : null));
        this._retryPolicy = /** @type {import('./chat-session.mjs').RetryPolicyLike|null} */ (options.retryPolicy || null);
        this._streamTimeoutPolicy = /** @type {import('./chat-session.mjs').StreamTimeoutPolicyLike|null} */ (options.streamTimeoutPolicy || null);
        this._approvalPolicy = /** @type {Object|null} */ (options.approval || null);
        this._sessionPolicy = /** @type {import('./session-policy.mjs').SessionPolicy|null} */ (/** @type {unknown} */ (options.sessionPolicy || null));
        this._budget = /** @type {{maxTotalTokens?: number, maxBudgetUsd?: number}|null} */ (options.budget || null);
        // E-1: ONE ledger for the whole group. A per-turn snapshot let every
        // parallel agent (and every delegated task) spend the same remainder.
        // The pool caps the group; each turn's session joins it by reference.
        const providedPool = /** @type {import('./budget-pool.mjs').BudgetPool|null} */ (options.budgetPool || null);
        // A client view is already attached to a ledger (the scheduler attempt).
        // A group pool of our own cannot be joined by those sessions, and creating
        // one made every budgeted DAG discussion turn fail with
        // `session_reused_across_attempts` (A-3). Keep the per-unit budget there.
        const clientViewBase = (/** @type {Record<symbol, Object|null|undefined>} */ (/** @type {unknown} */ (this.client)))?.[CLIENT_VIEW_BASE];
        const clientIsView = Boolean(clientViewBase && clientViewBase !== this.client);
        // A standalone group creates ONE pool from its budget (E-1); a scheduler
        // attempt already hands in a cap-less ledger that reports to the attempt,
        // and keeps the documented per-unit budget behaviour.
        this._budgetPool = providedPool
            ?? (this._budget && !clientIsView ? ensureBudgetPool({ session: { _budget: this._budget } }) : null);
        this._ownBudgetPool = this._budgetPool !== null && this._budgetPool !== providedPool;
        this._usageTokens = 0;
        this._usageUsd = 0;
        this._runCtx = RunContext.child(options?.runContext ?? null);
        this._autoExtend = /** @type {boolean|Object} */ (options.autoExtend ?? false);
        this._errorHandlers = /** @type {Object|null} */ (options.errorHandlers ?? null);
        this._decisionGate = /** @type {import('./decision-gate.mjs').DecisionGate|null} */ (options.decisionGate ?? null);
        this._journal = /** @type {import('./journal.mjs').ExecutionJournal|null} */ (options.journal ?? null);
        this._journalScope = /** @type {string} */ (options.journalScope ?? '');
        this._contextProcessors = /** @type {Array<Object>|null} */ (options.contextProcessors ?? null);
        this._stateSchema = /** @type {Object|null} */ (options.stateSchema ?? null);
        this._reaOptions = normalizeEngineReaOptions({ rea: options.rea ?? null });
        const leaseSource = options.reaLease ?? options.lease ?? null;
        /** @type {DiscussionReaLeaseLike|null} */
        this._reaLease = isPlainObject(leaseSource)
            ? /** @type {DiscussionReaLeaseLike} */ (leaseSource)
            : null;
        /** @type {ReaRun|null} */
        this._reaRun = null;
        /** @type {string|null} */
        this._reaRunId = null;
        this._reaRootStarted = false;
        /** @type {string|null} */
        this._reaLastSessionId = null;
        /** @type {Record<string, unknown>|null} */
        this._lastReaRun = null;
        this._reaRequestedStop = false;
        this._reaBudgetObserved = false;
        this._reaSuppressActions = false;
    }

    /**
     * @param {{agent: Object}} arg0
     * @returns {{autoExtend?: boolean|Object, errorHandlers?: Object|null}}
     */
    _exhaustionOpts({ agent }) {
        const source = /** @type {{autoExtend?: boolean|Object, errorHandlers?: Object|null}} */ (agent);
        return resolveExhaustionOpts({ source, autoExtend: this._autoExtend, errorHandlers: this._errorHandlers });
    }

    /** @returns {ReaRun|null} */
    _reaActiveRun() {
        const run = this._reaRun;
        if (!run || run.isEnded === true) return null;
        return run;
    }

    /**
     * @param {{instruction?: string, objective?: string|null, signal?: AbortSignal|null, limits?: Record<string, unknown>|null}} [arg0]
     * @returns {Promise<ReaRun>}
     */
    async _reaStartRoot({ instruction = '', objective = null, signal = null, limits = null } = {}) {
        const active = this._reaActiveRun();
        if (active) return active;
        const goal = String(instruction ?? objective ?? this._objective ?? '');
        const intent = { goal, origin: 'discussion' };
        const sessionId = this._runCtx.sessionId ?? this._reaLastSessionId ?? null;
        const collidesWithSaved = this._reaRunId !== null && this._runCtx.runId === this._reaRunId;
        let runContext = this._runCtx;
        if (this._reaRootStarted || collidesWithSaved) {
            const previousRunId = this._reaRunId ?? this._runCtx.runId;
            let fresh = new RunContext({ parentRunId: previousRunId, sessionId });
            while (fresh.runId === previousRunId || fresh.runId === this._runCtx.runId) {
                fresh = new RunContext({ parentRunId: previousRunId, sessionId });
            }
            runContext = fresh;
        }
        const runOptions = resolveEngineReaRunOptions({
            rea: this._reaOptions,
            objective: String(objective ?? this._objective ?? instruction ?? ''),
            intent,
            limits,
            signal,
            runContext,
            emitter: this,
            session: this,
            lease: this._reaLease ?? null,
        });
        const reaRun = createReaRun(runOptions);
        this._reaRun = reaRun;
        this._reaRunId = reaRun.runId;
        this._reaRootStarted = true;
        this._reaLastSessionId = runContext.sessionId ?? sessionId;
        this._reaRequestedStop = false;
        this._reaBudgetObserved = false;
        this._reaSuppressActions = false;
        try {
            await reaRun.start({ input: null, intent });
        } catch {
            // Record failures are additive; the legacy pipeline keeps running.
        }
        return reaRun;
    }

    /**
     * @template T
     * @param {{instruction?: string, objective?: string|null, signal?: AbortSignal|null, limits?: Record<string, unknown>|null, fn: (arg0: {reaRun: ReaRun, owned: boolean}) => Promise<T>}} arg0
     * @returns {Promise<T>}
     */
    async _reaWithRoot({ instruction = '', objective = null, signal = null, limits = null, fn }) {
        const active = this._reaActiveRun();
        if (active) return await fn({ reaRun: active, owned: false });
        const reaRun = await this._reaStartRoot({ instruction, objective, signal, limits });
        try {
            return await fn({ reaRun, owned: true });
        } catch (err) {
            if (!reaRun.isEnded) await recordEngineReaFailure({ reaRun, error: err });
            throw err;
        } finally {
            if (!reaRun.isEnded) {
                await recordEngineReaFailure({
                    reaRun,
                    error: new Error('Discussion run ended without a terminal decision.'),
                    classification: 'error'
                });
            }
            try {
                this._lastReaRun = /** @type {Record<string, unknown>} */ (reaRun.snapshot());
            } catch {
                this._lastReaRun = null;
            }
            if (this._reaRun === reaRun) this._reaRun = null;
        }
    }

    /**
     * @param {{plan?: unknown, reason?: string|null}} arg0
     * @returns {Promise<void>}
     */
    async _reaSetPlan({ plan, reason = null }) {
        const run = this._reaActiveRun();
        if (!run) return;
        try {
            await run.setPlan({ plan, reason });
        } catch {
            // Record failures are additive.
        }
    }

    /**
     * @param {{action?: Record<string, unknown>}} arg0
     * @returns {Promise<void>}
     */
    async _reaBeginAction({ action }) {
        const run = this._reaActiveRun();
        if (!run) return;
        try {
            await run.selectAction({ action });
            await run.startAction({ action });
        } catch {
            // Record failures are additive.
        }
    }

    /**
     * @param {{observation?: Record<string, unknown>}} arg0
     * @returns {Promise<void>}
     */
    async _reaObserve({ observation }) {
        const run = this._reaActiveRun();
        if (!run) return;
        try {
            await run.observe({ observation });
        } catch {
            // Record failures are additive.
        }
    }

    /**
     * @param {{reflection?: Record<string, unknown>}} arg0
     * @returns {Promise<void>}
     */
    async _reaReflect({ reflection }) {
        const run = this._reaActiveRun();
        if (!run) return;
        try {
            await run.reflect({ reflection });
        } catch {
            // Record failures are additive.
        }
    }

    /**
     * @param {Parameters<ReaRun['decide']>[0]} [args]
     * @returns {Promise<Record<string, unknown>|null>}
     */
    async _reaDecide(args = {}) {
        const run = this._reaActiveRun();
        if (!run) return null;
        try {
            return /** @type {Record<string, unknown>} */ (await run.decide(args));
        } catch {
            return null;
        }
    }

    /**
     * @param {{reaRun?: ReaRun|null, error?: unknown, classification?: string|null, verificationFailed?: boolean, humanStopped?: boolean}} [arg0]
     * @returns {Promise<Record<string, unknown>|null>}
     */
    async _reaFailRun({ reaRun = this._reaActiveRun(), error, classification = null, verificationFailed = false, humanStopped = false } = {}) {
        if (!reaRun) return null;
        return await recordEngineReaFailure({ reaRun, error, classification, verificationFailed, humanStopped });
    }

    /**
     * @param {{reaRun?: ReaRun|null, deliverable?: unknown, reason?: string, verificationContext?: Record<string, unknown>|null}} [arg0]
     * @returns {Promise<Record<string, unknown>|null>}
     */
    async _reaCompleteRun({ reaRun = this._reaActiveRun(), deliverable = null, reason = 'discussion_complete', verificationContext = null } = {}) {
        if (!reaRun || reaRun.isEnded) return null;
        /** @type {{passed: boolean, results?: Array<{name: string, passed: boolean}>}|null} */
        let verification = null;
        if (typeof reaRun.hasVerifiers === 'function' && reaRun.hasVerifiers()) {
            try {
                verification = await reaRun.runVerifiers({ context: verificationContext ?? { output: deliverable } });
            } catch {
                verification = { passed: false, results: [] };
            }
        }
        return await this._reaDecide({
            proposal: {
                kind: 'stop',
                reason,
                verified: verification ? verification.passed === true : true,
                deliverable
            },
            verification
        });
    }

    /** Tokens reported by the group's turns so far. */
    get usageTokens() { return this._usageTokens; }
    /** USD the backend reported for the group's turns so far (0 when unreported). */
    get usageUsd() { return this._usageUsd; }

    /**
     * The budget the next turn may spend: the group cap minus the tokens
     * already reported. Without this decrement every turn received the full
     * cap and a long discussion could spend N× it.
     * @returns {{maxTotalTokens?: number, maxBudgetUsd?: number}|null}
     */
    _remainingBudget() {
        const pool = this._budgetPool;
        // The group's own cap is the budget; a host attempt ledger is cap-less by
        // design, so its usage must not count against the unit's remaining budget.
        const budget = this._budget
            ?? (pool ? { maxTotalTokens: pool.maxTotalTokens ?? undefined, maxBudgetUsd: pool.maxBudgetUsd ?? undefined } : null);
        return remainingBudget({
            budget,
            // The pool is the live ledger; the group counter can only be larger
            // when a host (or a test) seeds it directly.
            spent: this._ownBudgetPool && pool ? Math.max(pool.usage.total_tokens, this._usageTokens) : this._usageTokens,
            spentUsd: this._ownBudgetPool && pool ? Math.max(pool.usage.cost_usd ?? 0, this._usageUsd) : this._usageUsd,
            emit: ({ usage, maxTotalTokens, maxBudgetUsd }) => this._runCtx.emit({ emitter: this, name: EVENTS.CLIENT.BUDGET_EXCEEDED, payload: { usage, maxTotalTokens, maxBudgetUsd } }),
        });
    }

    /**
     * A turn runs in a child context so parallel agents cannot race on the
     * parent. On a sequential turn we commit the child's objective and turn
     * counter back, so cadence advances and the update is not discarded.
     * @param {AgentContext|null|undefined} ctx
     */
    #commitObjectiveFrom(ctx) {
        if (!ctx || !this._agentContext || ctx === this._agentContext) return;
        if (ctx.objective && ctx.objective !== this._agentContext.objective) {
            this._agentContext.applyObjective({ next: ctx.objective });
        }
        this._agentContext.objectiveTurn = Math.max(this._agentContext.objectiveTurn ?? 0, ctx.objectiveTurn ?? 0);
    }

    /**
     * Parallel agents must keep isolated children (a single agent cannot leak
     * an update or race the parent), but the group still needs to advance its
     * cadence or every turn restates from turn 0. Advance to the max child
     * turn; adopt an objective only when every agent independently produced
     * the same update (consensus). A lone restatement stays in its child.
     * @param {{contexts?: Array<AgentContext|null|undefined>}} arg0
     */
    #commitParallelObjective({ contexts = [] }) {
        const groupCtx = this._agentContext;
        if (!groupCtx) return;
        const children = /** @type {AgentContext[]} */ (contexts.filter(Boolean));
        if (children.length === 0) return;
        const maxTurn = Math.max(...children.map((c) => c.objectiveTurn ?? 0));
        groupCtx.objectiveTurn = Math.max(groupCtx.objectiveTurn ?? 0, maxTurn);
        // A non-participating agent (goal clean, or a turn that failed before
        // its context existed) must not turn a lone restatement into "consensus".
        if (children.length !== this.#s.agents.length) return;
        const changed = children.filter((c) => c.objective && c.objective !== groupCtx.objective);
        if (changed.length === children.length && changed.every((c) => c.objective === changed[0].objective)) {
            groupCtx.applyObjective({ next: changed[0].objective });
        }
    }

    /**
     * @template {GroupSession} T
     * @param {{session: T, owner?: DiscussionClient|null}} arg0
     * @returns {T}
     */
    _applyPolicies({ session, owner = this.client }) {
        if (this._retryPolicy) session.withRetryPolicy?.({ policy: this._retryPolicy });
        if (this._streamTimeoutPolicy) session.withStreamTimeout?.({ policy: this._streamTimeoutPolicy });
        if (!session._circuitBreaker) {
            session.withCircuitBreaker?.({ breaker: getCircuitBreaker({ client: owner, key: circuitKey({ provider: session.provider ?? '', model: session.model ?? '' }) }) });
        }
        return session;
    }

    /**
     * The client an agent's turns run on. An agent that resolved to its own
     * client still charges the attempt ledger: the owner becomes a view over the
     * runner's ledger.
     * @param {{agent: DiscussionAgent}} arg0
     * @returns {DiscussionClient|null}
     */
    #agentOwner({ agent }) {
        const owner = /** @type {DiscussionClient|null} */ (resolveAgentClient({ parent: this.client, agent }));
        if (this._budgetPool) {
            // Wrap even when the owner IS the base client: the turn's session must
            // join the group ledger, or its spend leaves the group cap blind.
            return /** @type {DiscussionClient} */ (pooledClient({
                client: /** @type {{session: Function, sessionWithId?: Function}} */ (/** @type {unknown} */ (owner)),
                pool: this._budgetPool,
            }));
        }
        return owner;
    }

    /**
     * Registers a discussion agent. Requires a name and either a model+provider
     * (LLM agent) or an `execute` callback (code/remote agent). The callback gets the
     * turn bag plus `client`/`budgetPool` (a frozen view); spend through `client` is reported.
     * @param {{name: string, persona?: string, model?: string, provider?: string, client?: Object, tools?: Array<Object>, maxIterations?: number, autoExtend?: boolean|Object, errorHandlers?: Object|null, handoff?: Object|null, transfer?: string|Object|null, execute?: Function, verify?: Function, fallbackModel?: string, hedgeAfterMs?: number, timeoutMs?: number, maxElapsedMs?: number, circuitBreaker?: import('../support/retry-policy.mjs').CircuitBreaker|null, retryPolicy?: Object}} arg0
     * @returns {DiscussionSession}
     */
    addAgent({ name, persona, model, provider, client, tools = [], maxIterations, autoExtend, errorHandlers, handoff, transfer, execute, verify, fallbackModel, hedgeAfterMs, timeoutMs, maxElapsedMs, circuitBreaker, retryPolicy }) {
        if (!name) throw new ConfigurationError({ message: 'DiscussionSession.addAgent requires name' });
        // E-5: the ledger identifies an author by name. Two agents sharing one, or an
        // agent claiming the judge/aggregator author, makes each read the other's
        // turns as its own — the transcript then lies about who said what.
        if (name === 'Judge' || name === 'Aggregator') {
            throw new ConfigurationError({ message: `DiscussionSession.addAgent: "${name}" is a reserved author name (the judge and aggregator turns are recorded under it) — pick another name.`, options: { option: 'name' } });
        }
        if (this.#s.agents.some((a) => a.name === name)) {
            throw new ConfigurationError({ message: `DiscussionSession.addAgent: an agent named "${name}" already exists — duplicate names make each agent read the other's turns as its own.`, options: { option: 'name' } });
        }
        const clientProvider = /** @type {{provider?: string}|null|undefined} */ (client)?.provider;
        const resolvedBackend = provider ?? clientProvider ?? null;
        if (!execute && (!model || !resolvedBackend)) throw new ConfigurationError({ message: 'DiscussionSession.addAgent requires model and provider, or execute' });
        this.#s.agents.push({ name, persona, model, provider: /** @type {string} */ (/** @type {unknown} */ (resolvedBackend)), client: client ?? null, tools, maxIterations, autoExtend, errorHandlers, handoff: handoff ?? null, transfer: transfer ?? null, execute, verify, fallbackModel, hedgeAfterMs, timeoutMs, maxElapsedMs, circuitBreaker, retryPolicy });
        return this;
    }

    /**
     * Installs this session's RunContext into AsyncLocalStorage for the
     * duration of `fn`. If called inside an enclosing ambient RunContext and
     * this session has no explicit parent, temporarily parents `_runCtx` to it.
     * @template T
     * @param {{fn: () => Promise<T>}} arg0
     * @returns {Promise<T>}
     */
    async #runInContext({ fn }) {
        const ambient = currentRunContext();
        if (ambient === this._runCtx) return fn();
        const prev = this._runCtx;
        const reparented = ambient !== null && this._runCtx.parentRunId === null;
        if (reparented) this._runCtx = RunContext.child(ambient);
        try {
            return await runWithRunContext({ runContext: this._runCtx, fn });
        } finally {
            if (reparented) this._runCtx = prev;
        }
    }

    /**
     * Runs one or more discussion turns: sequential mode runs each agent in order;
     * parallel mode runs them concurrently and commits in registration order.
     * Termination conditions (mention tokens or a ledger predicate) are checked
     * at the turn boundary.
     * @param {DiscussArgs} args
     * @returns {Promise<{stopped: boolean, reason: string|null, turns: number}>}
     */
    async discuss(args) {
        assertNotInFlight({ flag: this.#s.inFlight, label: 'DiscussionSession.discuss() is already in flight; concurrent runs on one session are not supported.' });
        this.#s.inFlight = true;
        try {
            return await this.#runInContext({ fn: () => this._reaWithRoot({
                instruction: args?.instruction ?? '',
                objective: this._objective ?? args?.instruction ?? '',
                signal: args?.signal ?? null,
                limits: { maxTurns: args?.turns ?? LIMITS.discussion_turns },
                fn: async ({ reaRun, owned }) => {
                    const result = await this.#discussLoop(args);
                    if (owned) {
                        if (this._reaRequestedStop) {
                            await this._reaDecide({
                                signals: { humanStopped: true },
                                proposal: { kind: 'stop', reason: 'human_stop', verified: false }
                            });
                        } else if (this._reaBudgetObserved) {
                            await this._reaDecide({
                                signals: { budgetExceeded: true },
                                proposal: { kind: 'stop', reason: 'budget', verified: false }
                            });
                        } else if (result.stopped) {
                            await this._reaCompleteRun({
                                reaRun,
                                deliverable: result.reason ?? 'discussion terminated',
                                reason: 'discussion_complete',
                                verificationContext: { output: result.reason ?? '', ledger: this.getLedger(), session: this }
                            });
                        } else {
                            await this._reaDecide({
                                signals: { structuralCap: { reason: 'max_turns', detail: 'turns' } },
                                proposal: { kind: 'stop', reason: 'max_turns', verified: false }
                            });
                        }
                    }
                    return result;
                }
            })});
        } finally {
            this.#s.inFlight = false;
        }
    }

    /**
     * The body of `discuss`; `conclude` calls this directly because it already
     * holds the in-flight guard for its whole pipeline.
     * @param {DiscussArgs} arg0
     * @returns {Promise<{stopped: boolean, reason: string|null, turns: number}>}
     */
    async #discussLoop({ instruction, turns = LIMITS.discussion_turns, sequential = false, signal, followUp, tail, summarize, termination, allowPass = false }) {
        const opts = { signal, followUp, tail, summarize, allowPass };
        const passHint = allowPass
            ? ' If you have nothing to contribute that is not already on the table, reply with exactly PASS.'
            : '';
        const term = normalizeTermination({ termination });
        /** @type {string|null} */
        let stoppedReason = null;
        let t = 0;
        for (; t < turns; t++) {
            throwIfAborted({ signal, message: 'Discussion aborted.' });
            this.#s.turn = t + 1;
            this.#s.round += 1;
            this._runCtx.emit({ emitter: this, name: EVENTS.DISCUSSION.TURN_START, payload: { turn: t + 1, total: turns } });
            if (sequential) {
                for (const agent of this.#s.agents) {
                    const [turnOutcome] = await runDueSteps({
                        steps: [{
                            key: agent.name,
                            run: () => runAgentTurn({ session: this, state: this.#s, ctx: this.#ctx, agent, instruction: instruction + passHint, type: 'discussion', options: { ...opts, verify: agent.verify } }),
                        }],
                    });
                    if (turnOutcome.status === 'rejected') throw turnOutcome.reason;
                }
            } else {
                await runParallelTurn({ session: this, state: this.#s, ctx: this.#ctx, instruction: instruction + passHint, opts });
            }
            this._runCtx.emit({ emitter: this, name: EVENTS.DISCUSSION.TURN_END, payload: { turn: t + 1, ledgerCount: this.#s.ledger.length } });

            if (this.#s.stopRequested) {
                this._reaRequestedStop = true;
                stoppedReason = this.#s.stopRequested === true ? 'operator stop requested' : String(this.#s.stopRequested);
                break;
            }
            const termReason = term.check(this.#s.ledger);
            if (termReason) { stoppedReason = termReason; break; }
        }
        this.#s.stopRequested = false;
        const stopped = stoppedReason !== null;
        const turnsRan = stopped ? t + 1 : t;
        this.#s.lastTurn = this.#s.round;
        this.#s.turn = 0;
        if (stopped) {
            this._runCtx.emit({ emitter: this, name: EVENTS.DISCUSSION.TERMINATED, payload: { reason: stoppedReason, turn: turnsRan } });
        }
        return { stopped, reason: stoppedReason, turns: turnsRan };
    }

    /**
     * Requests a cooperative stop at the next turn boundary so `discuss()` breaks
     * with a `discussion:terminated` event. Contrast the hard abort (`signal`),
     * which throws mid-turn.
     * @param {{reason?: string|boolean}} [arg0] - Stop reason, or true for the default.
     * @returns {DiscussionSession}
     */
    requestStop({ reason = true } = {}) {
        this.#s.stopRequested = reason;
        return this;
    }

    /**
     * Clears the ledger, summary folds and stop latch so the next discussion
     * starts clean.
     * @returns {DiscussionSession}
     */
    reset() {
        this.#s.ledger.length = 0;
        this.#s.summaryCache.clear();
        this.#s.stopRequested = false;
        this.#s.lastTurn = 0;
        this.#s.prunedCount = 0;
        this.#s.prunedCap = 0;
        this.#s.prunedSummary = null;
        return this;
    }

    /**
     * Evaluates the discussion. With `options.asVerdict`, returns a
     * machine-readable verdict `{ passed, score, revision, reason, content }`;
     * otherwise the raw ledger entry is returned.
     * @param {{instruction?: string, options?: {asVerdict?: boolean, name?: string, persona?: string, model?: string, provider?: string, client?: DiscussionClient|null, tools?: Array<Object>, execute?: Function, signal?: AbortSignal, followUp?: Function, tail?: number, summarize?: SummarizeOption}}} arg0
     * @returns {Promise<Object|null>} the ledger entry or parsed verdict.
     */
    async judge({ instruction, options = {} }) {
        return this.#runInContext({ fn: () => this._reaWithRoot({
            instruction: instruction ?? '',
            objective: this._objective ?? instruction ?? '',
            signal: options.signal ?? null,
            fn: async ({ reaRun, owned }) => {
                if (this.#s.agents.length === 0) throw new ConfigurationError({ message: 'No agents in discussion' });
                if (owned) {
                    await this._reaBeginAction({
                        action: {
                            type: 'judge',
                            agent: options.name ?? 'Judge',
                            turn: this.#s.turn,
                            round: this.#s.round
                        }
                    });
                }
                const result = await this.#judgeCore({ instruction, options });
                if (owned) {
                    const verdict = /** @type {{passed?: boolean, score?: number, reason?: string, revision?: string, content?: string, author?: string, error?: boolean}|null} */ (result);
                    await this._reaObserve({
                        observation: {
                            actionType: 'judge',
                            author: verdict?.author ?? options.name ?? 'Judge',
                            type: 'verdict',
                            turn: this.#s.turn,
                            round: this.#s.round,
                            passed: options.asVerdict ? verdict?.passed === true : verdict?.error !== true,
                            error: verdict?.error === true ? String(verdict.content ?? '').slice(0, LIMITS.runner_summary_chars) : null,
                            usage: { total_tokens: 0, cost_usd: 0 }
                        }
                    });
                }
                if (options.asVerdict && result && typeof result === 'object') {
                    const verdict = /** @type {{passed?: boolean, score?: number, reason?: string, revision?: string}} */ (result);
                    await this._reaReflect({
                        reflection: {
                            kind: 'judge',
                            passed: verdict.passed === true,
                            score: typeof verdict.score === 'number' && Number.isFinite(verdict.score) ? verdict.score : 0,
                            reason: String(verdict.reason ?? '').slice(0, LIMITS.runner_summary_chars),
                            revision: verdict.revision === 'full' ? 'full' : 'minor',
                            round: this.#s.lastTurn || this.#s.round
                        }
                    });
                }
                if (owned) {
                    const verdict = /** @type {{passed?: boolean, content?: string, error?: boolean}|null} */ (result);
                    if (options.asVerdict && verdict?.passed !== true) {
                        await this._reaDecide({
                            signals: { verificationFailed: true },
                            proposal: {
                                kind: 'stop',
                                reason: 'verification',
                                verified: false,
                                deliverable: verdict?.content ?? ''
                            }
                        });
                    } else if (verdict?.error === true) {
                        await this._reaDecide({
                            signals: { unrecoverableError: true },
                            proposal: {
                                kind: 'stop',
                                reason: 'error',
                                verified: false,
                                deliverable: verdict.content ?? ''
                            }
                        });
                    } else {
                        await this._reaCompleteRun({
                            reaRun,
                            deliverable: verdict?.content ?? result,
                            reason: 'discussion_complete',
                            verificationContext: { output: verdict?.content ?? result, session: this }
                        });
                    }
                }
                return result;
            }
        })});
    }

    /**
     * @param {{instruction?: string, options?: {asVerdict?: boolean, name?: string, persona?: string, model?: string, provider?: string, client?: DiscussionClient|null, tools?: Array<Object>, execute?: Function, signal?: AbortSignal, followUp?: Function, tail?: number, summarize?: SummarizeOption}}} arg0
     * @returns {Promise<Object|null>}
     */
    async #judgeCore({ instruction, options = {} }) {
        if (this.#s.agents.length === 0) throw new ConfigurationError({ message: 'No agents in discussion' });
        const judgeName = assertAuthorName({ name: options.name, agents: this.#s.agents, fallback: 'Judge' });
        const ref = this.#s.agents[0];
        const tail = options.tail;
        const prompt = options.asVerdict
            ? `Evaluate the discussion below. Identify the strongest contribution and explain why.\n\n${instruction || ''}\n\n` +
              'Return your verdict as a single JSON object at the END of your response, with EXACTLY these fields:\n' +
              '{ "passed": boolean, "score": number (0-100), "reason": string, "revision": "minor" | "full" }\n' +
              'where "minor" means only targeted corrections are needed, and "full" means the case must be re-planned from scratch.'
            : `Evaluate the discussion below. Identify the strongest contribution and explain why.\n\n${instruction || ''}`;

        if (options.asVerdict && !this.#s.ledger.some(isSubstantiveEntry)) {
            return { passed: false, score: 0, revision: 'minor', reason: 'No substantive discussion to judge.', content: '' };
        }

        // A confident System One consensus skips the judge turn entirely. More
        // than eight substantive entries may hide a dissent outside the window,
        // so that case keeps the LLM judge. E-3: only the latest round counts,
        // and a pass or an error is not agreement; W2E-9: a round that is
        // already uncovered is never put to the gate (that would spend a model
        // call on a state that cannot be a consensus).
        const round = this.#s.lastTurn > 0 ? this.#s.ledger.filter(e => e.turn === this.#s.lastTurn) : this.#s.ledger;
        const substantive = round.filter(isSubstantiveEntry);
        const answered = new Set(substantive.map(e => e.author));
        const covered = this.#s.agents.every(a => answered.has(a.name));
        const passed = round.filter(e => e.pass === true).length;
        const errors = round.filter(e => String(e.content ?? '').startsWith('[error:')).length;
        if (options.asVerdict && covered && this._decisionGate?.available && substantive.length <= 8) {
            // Keep the full entries: the decision state is compacted for the DM,
            // but the verdict must return the contribution, not its excerpt.
            const excerptOf = (/** @type {string} */ text) => text.length > 800 ? `${text.slice(0, 600)} … ${text.slice(-200)}` : text;
            const entries = substantive.map(e => ({ author: e.author, type: e.type, content: excerptOf(String(e.content)) }));
            const agreement = await this._decisionGate.gate({
                state: { instruction: instruction ?? '', entries, registered: this.#s.agents.length, substantive: substantive.length, passes: passed, errors },
                question: noulQuestion({ instructions: 'Do the substantive entries agree on one recommendation with no unresolved objection?', criteria: { true: 'They converge on one recommendation and no entry raises an open objection.', false: 'They disagree or an objection remains unresolved.' } }),
                signal: options.signal,
            });
            if (covered && !agreement.escalated && agreement.verdict === true && agreement.certainty !== null && agreement.certainty >= LIMITS.decision_skip_certainty) {
                const strongest = await this._decisionGate.choose({
                    state: { instruction: instruction ?? '', entries },
                    question: choiceQuestion({ instructions: 'Which entry is the strongest contribution?', criteria: { ...Object.fromEntries(entries.map((e, i) => ['e' + i, (e.author + ': ' + e.content).slice(0, 240)])), other: 'None of these is the strongest.' } }),
                    signal: options.signal,
                });
                const match = /^e(\d+)$/.exec(String(strongest.choice ?? ''));
                const index = match ? Number(match[1]) : -1;
                if (!strongest.escalated && !strongest.escaped && index >= 0 && index < substantive.length) {
                    return { passed: true, score: Math.round(agreement.certainty * 100), revision: 'minor', reason: 'decision_gate_consensus', content: String(substantive[index].content) };
                }
            }
        }

        const entry = await runAgentTurn({
            session: this,
            state: this.#s,
            ctx: this.#ctx,
            agent: {
                name: judgeName,
                persona: options.persona || 'You are a quality evaluator. Examine all contributions and determine the best one. Explain your reasoning.',
                model: options.model || ref.model,
                provider: options.provider || ref.provider,
                client: options.client ?? ref.client ?? null,
                tools: options.tools || [],
                execute: options.execute,
            },
            instruction: prompt,
            type: 'verdict',
            options: { signal: options.signal, followUp: options.followUp, tail, summarize: options.summarize }
        });
        if (!options.asVerdict) return entry;
        const content = entry?.content ?? '';
        const parsed = extractVerdictJson({ content });
        if (parsed.success && parsed.data && typeof parsed.data === 'object') {
            const raw = parsed.data.score;
            const hasScore = typeof raw === 'number' && Number.isFinite(raw);
            return {
                passed: parsed.data.passed === true,
                score: hasScore ? raw : NaN,
                revision: parsed.data.revision === 'full' ? 'full' : 'minor',
                reason: String(parsed.data.reason ?? ''),
                content
            };
        }
        return { passed: false, score: 0, revision: 'minor', reason: content, content };
    }

    /**
     * Synthesizes the discussion (and any verdict) into a final answer.
     * @param {{instruction?: string, options?: {name?: string, persona?: string, model?: string, provider?: string, client?: DiscussionClient|null, tools?: Array<Object>, execute?: Function, signal?: AbortSignal, followUp?: Function, tail?: number, summarize?: SummarizeOption}}} arg0
     * @returns {Promise<LedgerEntry>} the aggregation ledger entry.
     */
    async aggregate({ instruction, options = {} }) {
        return this.#runInContext({ fn: () => this._reaWithRoot({
            instruction: instruction ?? '',
            objective: this._objective ?? instruction ?? '',
            signal: options.signal ?? null,
            fn: async ({ reaRun, owned }) => {
                const tokensBefore = this._usageTokens;
                const usdBefore = this._usageUsd;
                if (owned) {
                    await this._reaBeginAction({
                        action: {
                            type: 'aggregate',
                            agent: options.name ?? 'Aggregator',
                            turn: this.#s.turn,
                            round: this.#s.round
                        }
                    });
                }
                const entry = await aggregateDiscussion({ session: this, state: this.#s, ctx: this.#ctx, instruction, options });
                if (owned) {
                    await this._reaObserve({
                        observation: {
                            actionType: 'aggregate',
                            author: entry.author,
                            type: entry.type,
                            turn: this.#s.turn,
                            round: this.#s.round,
                            passed: entry.error !== true,
                            error: entry.error === true ? String(entry.content ?? '').slice(0, LIMITS.runner_summary_chars) : null,
                            usage: {
                                total_tokens: Math.max(0, this._usageTokens - tokensBefore),
                                cost_usd: Math.max(0, this._usageUsd - usdBefore)
                            }
                        }
                    });
                    if (entry.error === true) {
                        await this._reaDecide({
                            signals: { unrecoverableError: true },
                            proposal: {
                                kind: 'stop',
                                reason: 'error',
                                verified: false,
                                deliverable: entry.content
                            }
                        });
                    } else {
                        await this._reaCompleteRun({
                            reaRun,
                            deliverable: entry.content,
                            reason: 'discussion_complete',
                            verificationContext: { output: entry.content, entry, session: this }
                        });
                    }
                }
                return entry;
            }
        })});
    }

    /**
     * Runs a minor revision turn per agent or triggers full per-agent DAG
     * planning with the feedback injected. Emits `discussion:replan`.
     * @param {{instruction: string, mode?: string, round?: number, tail?: number, signal?: AbortSignal, followUp?: Function, summarize?: SummarizeOption, context?: Object}} arg0
     * @returns {Promise<void>}
     */
    async replan({ instruction, mode = 'minor', round, tail, signal, followUp, summarize, context }) {
        return this.#runInContext({ fn: () => this._reaWithRoot({
            instruction,
            objective: this._objective ?? instruction,
            signal: signal ?? null,
            fn: async ({ reaRun, owned }) => {
                await this._reaDecide({ proposal: { kind: 'replan', reason: 'replan' } });
                await this._reaSetPlan({
                    plan: {
                        agents: this._reaPlanAgents(),
                        objective: this._objective,
                        round: round ?? this.#s.round
                    },
                    reason: 'replan'
                });
                await replanDiscussion({ session: this, state: this.#s, ctx: this.#ctx, instruction, mode, round, tail, signal, followUp, summarize, context });
                if (owned) {
                    await this._reaCompleteRun({
                        reaRun,
                        deliverable: instruction,
                        reason: 'discussion_complete',
                        verificationContext: { output: instruction, ledger: this.getLedger(), session: this }
                    });
                }
            }
        })});
    }

    /**
     * Full conclude pipeline: optional plan → discuss → judge → (replan → rediscuss)* → aggregate,
     * bounded by maxRounds. The judge verdict decides the branch (pass / minor
     * revision / full re-plan); the returned entry carries `accepted` and `verdict`.
     * @param {{instruction: string, options?: ConcludeOptions}} arg0
     * @returns {Promise<Object>} the aggregate entry + { accepted, verdict }.
     */
    async conclude({ instruction, options = {} }) {
        return concludeDiscussion({ session: this, state: this.#s, ctx: this.#ctx, instruction, options });
    }

    /**
     * Executes a task DAG (with duplicate/unknown-dependency validation). Each
     * task's output is a ledger entry visible to every later task and phase.
     * @param {{tasks: Array<Object>, signal?: AbortSignal, followUp?: Function, allowPass?: boolean, sequential?: boolean}} arg0 - [{ title, description, assignee, dependsOn, subagent_type?, verify?, maxRetries? }].
     * @returns {Promise<void>}
     */
    async runTasks({ tasks, signal, followUp, allowPass = false, sequential = false }) {
        return this.#runInContext({ fn: () => this._reaWithRoot({
            instruction: 'tasks',
            objective: this._objective ?? '',
            signal: signal ?? null,
            fn: async ({ reaRun, owned }) => {
                const result = await runDiscussionTasks({ session: this, state: this.#s, ctx: this.#ctx, tasks, signal, followUp, allowPass, sequential });
                if (owned) {
                    if (this._reaRequestedStop) {
                        await this._reaDecide({
                            signals: { humanStopped: true },
                            proposal: { kind: 'stop', reason: 'human_stop', verified: false }
                        });
                    } else if (this._reaBudgetObserved) {
                        await this._reaDecide({
                            signals: { budgetExceeded: true },
                            proposal: { kind: 'stop', reason: 'budget', verified: false }
                        });
                    } else {
                        await this._reaCompleteRun({
                            reaRun,
                            deliverable: 'tasks complete',
                            reason: 'discussion_complete',
                            verificationContext: { output: 'tasks complete', ledger: this.getLedger(), session: this }
                        });
                    }
                }
                return result;
            }
        })});
    }

    /**
     * Picks an assignee for a task that names none. A confident choice only;
     * an escalation, the escape option, or a roster of one returns null (the
     * caller then records today's "no assignee" error).
     * @param {{task: DiscussionTask, signal?: AbortSignal}} arg0
     * @returns {Promise<string|null>}
     */
    async #decideAssignee({ task, signal }) {
        if (!this._decisionGate?.available || this.#s.agents.length < 2) return null;
        const picked = await this._decisionGate.choose({
            state: { task: task.title, description: task.description ?? '' },
            question: choiceQuestion({ instructions: 'Which agent is the best fit for this task?', criteria: { ...Object.fromEntries(this.#s.agents.map(a => [a.name, String(a.persona ?? a.name).slice(0, 200)])), other: 'None of these agents fits this task.' } }),
            signal,
        });
        return !picked.escalated && !picked.escaped ? picked.choice : null;
    }

    /**
     * Plans a per-agent DAG and executes every step on a fresh subagent context
     * (isolated, no shared history). Step outputs feed dependents via template
     * interpolation.
     * @param {{instruction: string, options?: {model?: string, context?: Object, allowPass?: boolean, signal?: AbortSignal, followUp?: Function}}} arg0
     * @returns {Promise<void>}
     */
    async planForEach({ instruction, options = {} }) {
        return this.#runInContext({ fn: () => this._reaWithRoot({
            instruction,
            objective: this._objective ?? instruction,
            signal: options.signal ?? null,
            fn: async ({ reaRun, owned }) => {
                const result = await planDiscussionForEach({ session: this, state: this.#s, ctx: this.#ctx, instruction, options });
                if (owned) {
                    if (this._reaRequestedStop) {
                        await this._reaDecide({
                            signals: { humanStopped: true },
                            proposal: { kind: 'stop', reason: 'human_stop', verified: false }
                        });
                    } else if (this._reaBudgetObserved) {
                        await this._reaDecide({
                            signals: { budgetExceeded: true },
                            proposal: { kind: 'stop', reason: 'budget', verified: false }
                        });
                    } else {
                        await this._reaCompleteRun({
                            reaRun,
                            deliverable: instruction,
                            reason: 'discussion_complete',
                            verificationContext: { output: instruction, ledger: this.getLedger(), session: this }
                        });
                    }
                }
                return result;
            }
        })});
    }

    /**
     * Serializable agent roster for kernel plan records.
     * @returns {Array<{name: string, tools: Array<string>}>}
     */
    _reaPlanAgents() {
        return this.#s.agents.map((agent) => ({
            name: agent.name,
            tools: (agent.tools ?? [])
                .map((tool) => /** @type {{name?: unknown}|null|undefined} */ (tool)?.name)
                .filter((name) => typeof name === 'string')
        }));
    }

    /**
     * Registered agent roster (name + tools only).
     * @returns {Array<{name: string, tools: Array<Object>|undefined}>}
     */
    getAgents() { return this.#s.agents.map((a) => ({ name: a.name, tools: a.tools })); }

    /**
     * The committed discussion ledger — a SHALLOW copy. The array is yours; the
     * row objects are the session's, so editing `rows[0].content` does change
     * this session (the rows are the same objects `appendLedger` stored). Seed a
     * ledger with `appendLedger`, never by mutating this array.
     * @returns {Array<Object>}
     */
    getLedger() {
        return [...this.#s.ledger];
    }

    /**
     * Append rows to the ledger — the public seeding seam. It replaces the
     * `getLedger().push(…)` side channel, which worked by redefining `push` on
     * a copy (a mutation that looked like a read). Invalid rows are refused
     * loudly rather than silently dropped: a caller that seeds a malformed row
     * gets a `ConfigurationError`, not a ledger that quietly differs from what
     * it asked for. It appends exactly what it is given and does NOT prune: a
     * seed restores history, and the cap applies on the next committed turn.
     * @param {{entries: Array<LedgerEntry>}} arg0
     * @returns {number} How many rows were appended.
     */
    appendLedger({ entries }) {
        return appendLedgerRows({ state: this.#s, entries });
    }

    /**
     * Serializes the durable discussion state as a versioned JSON string.
     * Runtime-only state (clients, agents, tools, promises, context caches) is
     * excluded; the summary cache is intentionally not persisted.
     * @returns {string}
     */
    save() {
        /** @type {Array<LedgerEntry>} */
        const ledger = this.#s.ledger.map((row) => {
            /** @type {LedgerEntry} */
            const copy = {
                author: row.author,
                content: row.content,
                thoughtSignature: row.thoughtSignature ?? null
            };
            if (row.type !== undefined) copy.type = row.type;
            if (row.pass !== undefined) copy.pass = row.pass;
            if (row.error !== undefined) copy.error = row.error;
            if (row.turn !== undefined) copy.turn = row.turn;
            return copy;
        });
        /** @type {DiscussionCheckpointPayload} */
        const payload = {
            version: 1,
            agentNames: this.#s.agents.map((agent) => agent.name),
            objective: this._objective,
            turn: this.#s.turn,
            round: this.#s.round,
            lastTurn: this.#s.lastTurn,
            ledger,
            summaryCache: [],
            prunedCount: this.#s.prunedCount,
            prunedCap: typeof this.#s.prunedCap === 'number' && Number.isFinite(this.#s.prunedCap) ? this.#s.prunedCap : null,
            prunedSummary: this.#s.prunedSummary,
            ledgerPruneMode: this.#s.ledgerPruneMode,
            stopRequested: this.#s.stopRequested,
            usageTokens: this._usageTokens,
            usageUsd: this._usageUsd,
            agentContext: contextChainJSON({ ctx: this._agentContext }) ?? null,
            journal: this._journal?.toJSON?.() ?? null,
            reaRunId: this._reaRunId ?? null
        };
        return JSON.stringify(payload);
    }

    /**
     * Restores a session from a v1 checkpoint JSON string. Parse and shape
     * errors, agent mismatches and journal errors are `ConfigurationError` with
     * option `discussion_checkpoint`. Restore is silent: no ledger/agent events
     * are emitted and no pruning runs.
     * @param {{json?: string|null, options?: DiscussionLoadOptions, agents?: Array<Parameters<DiscussionSession['addAgent']>[0]>}} [arg0]
     * @returns {DiscussionSession}
     */
    static load({ json = null, options = {}, agents = [] } = {}) {
        const payload = parseDiscussionCheckpointPayload({ json });
        if (!isPlainObject(options)) throw discussionCheckpointError('Discussion checkpoint: options must be a plain object.');
        if (!Array.isArray(agents)) throw discussionCheckpointError('Discussion checkpoint: agents must be an array.');
        const sessionOptions = /** @type {DiscussionLoadOptions} */ (options);
        const session = new DiscussionSession({
            client: sessionOptions.client ?? null,
            options: sessionOptions
        });
        for (const agent of agents) {
            if (!isPlainObject(agent)) throw discussionCheckpointError('Discussion checkpoint: agent config must be a plain object.');
            session.addAgent(/** @type {Parameters<DiscussionSession['addAgent']>[0]} */ (/** @type {unknown} */ (agent)));
        }
        if (payload.agentNames.length > 0 && sessionOptions.allowAgentMismatch !== true) {
            const addedNames = session.#s.agents.map((agent) => agent.name);
            const same = addedNames.length === payload.agentNames.length
                && addedNames.every((name, index) => name === payload.agentNames[index]);
            if (!same) {
                throw discussionCheckpointError(
                    `Discussion checkpoint: agent mismatch (saved [${payload.agentNames.join(', ')}], got [${addedNames.join(', ')}]).`
                );
            }
        }
        let maxLedgerTurn = 0;
        for (const row of payload.ledger) {
            if (typeof row.turn === 'number' && row.turn > maxLedgerTurn) maxLedgerTurn = row.turn;
        }
        session.#s.ledger = payload.ledger;
        session.#s.round = Math.max(payload.round, maxLedgerTurn);
        session.#s.turn = payload.turn;
        session.#s.lastTurn = payload.lastTurn;
        session.#s.prunedCount = payload.prunedCount;
        session.#s.prunedCap = payload.prunedCap;
        session.#s.prunedSummary = payload.prunedSummary;
        session.#s.ledgerPruneMode = payload.ledgerPruneMode;
        session.#s.stopRequested = payload.stopRequested;
        session.#s.summaryCache = new Map();
        session.#s.summaryChain = Promise.resolve();
        session.#s.inFlight = false;
        session._usageTokens = payload.usageTokens;
        session._usageUsd = payload.usageUsd;
        if (payload.objective !== null) session._objective = payload.objective;
        session._reaRunId = payload.reaRunId;
        try {
            if (payload.agentContext !== null) {
                const restored = AgentContext.fromJSON(/** @type {Parameters<typeof AgentContext.fromJSON>[0]} */ (/** @type {unknown} */ (payload.agentContext)));
                if (restored) session._agentContext = restored;
            }
            if (payload.journal !== null) {
                const savedJournal = ExecutionJournal.fromJSON(payload.journal);
                if (sessionOptions.journal) {
                    if (typeof sessionOptions.journal.merge !== 'function') {
                        throw new Error('options.journal must expose merge().');
                    }
                    sessionOptions.journal.merge({ other: savedJournal });
                    session._journal = sessionOptions.journal;
                } else {
                    session._journal = savedJournal;
                }
            }
        } catch (error) {
            if (error instanceof ConfigurationError && error.option === 'discussion_checkpoint') throw error;
            const message = error instanceof Error ? error.message : String(error);
            throw discussionCheckpointError(`Discussion checkpoint: ${message}`);
        }
        return session;
    }

    /**
     * Phase 2: fold the oldest ledger entries into a retained rolling summary,
     * on demand — call it at any time between discuss/judge/aggregate turns.
     * Unlike the automatic Phase-1 cap (a bare count marker), this keeps the
     * evicted content in compressed form; every later turn's context shows
     * `[Earlier discussion summary]: …` instead of the omission count.
     * Best-effort: a failed/empty summarizer returns null and leaves the count
     * marker in place (never silent, never a throw).
     * @param {{summarize?: SummarizeOption, keep?: number, signal?: AbortSignal}} [arg0]
     * @returns {Promise<{summarized: boolean, dropped: number, summary: string|null}>}
     */
    async summarizeLedger({ summarize = true, keep, signal } = {}) {
        return summarizeLedgerRows({ session: this, state: this.#s, summarize, keep, signal });
    }
}
