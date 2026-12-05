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
import { AgentContext, normalizeHandoff } from './agent-context.mjs';
import { resolveAgentClient } from './task.mjs';
import { pooledClient } from './pooled-client.mjs';
import { ensureBudgetPool } from './budget-pool.mjs';
import { remainingBudget } from './budget-accounting.mjs';
import { CLIENT_VIEW_BASE } from '../support/utils.mjs';
import { ConfigurationError } from '../core/errors.mjs';
import { LIMITS } from '../core/limit-config.mjs';
import { getCircuitBreaker, circuitKey } from '../support/retry-policy.mjs';
import { EVENTS, RunContext, currentRunContext, runWithRunContext } from '../core/events.mjs';
import { noulQuestion, choiceQuestion } from '../messaging/decision.mjs';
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
 * @property {number} prunedCap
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
 * @property {(arg0: DiscussArgs) => Promise<{stopped: boolean, reason: string|null, turns: number}>} discussLoop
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
    }

    /**
     * @param {{agent: Object}} arg0
     * @returns {{autoExtend?: boolean|Object, errorHandlers?: Object|null}}
     */
    _exhaustionOpts({ agent }) {
        const source = /** @type {{autoExtend?: boolean|Object, errorHandlers?: Object|null}} */ (agent);
        return resolveExhaustionOpts({ source, autoExtend: this._autoExtend, errorHandlers: this._errorHandlers });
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
            return await this.#runInContext({ fn: () => this.#discussLoop(args) });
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
        return this.#runInContext({ fn: async () => {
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
        } });
    }

    /**
     * Synthesizes the discussion (and any verdict) into a final answer.
     * @param {{instruction?: string, options?: {name?: string, persona?: string, model?: string, provider?: string, client?: DiscussionClient|null, tools?: Array<Object>, execute?: Function, signal?: AbortSignal, followUp?: Function, tail?: number, summarize?: SummarizeOption}}} arg0
     * @returns {Promise<LedgerEntry>} the aggregation ledger entry.
     */
    async aggregate({ instruction, options = {} }) {
        return aggregateDiscussion({ session: this, state: this.#s, ctx: this.#ctx, instruction, options });
    }

    /**
     * Runs a minor revision turn per agent or triggers full per-agent DAG
     * planning with the feedback injected. Emits `discussion:replan`.
     * @param {{instruction: string, mode?: string, round?: number, tail?: number, signal?: AbortSignal, followUp?: Function, summarize?: SummarizeOption, context?: Object}} arg0
     * @returns {Promise<void>}
     */
    async replan({ instruction, mode = 'minor', round, tail, signal, followUp, summarize, context }) {
        return replanDiscussion({ session: this, state: this.#s, ctx: this.#ctx, instruction, mode, round, tail, signal, followUp, summarize, context });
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
        return runDiscussionTasks({ session: this, state: this.#s, ctx: this.#ctx, tasks, signal, followUp, allowPass, sequential });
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
        return planDiscussionForEach({ session: this, state: this.#s, ctx: this.#ctx, instruction, options });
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
