// @ts-check
/**
 * @file Fluent ChatSession builder shared by every backend.
 * @version 0.12.0
 *
 * @description
 * The mutable configuration side of a ChatSession: user directive, system
 * prompt, capabilities (memory, todos, skills, state machine, task agents),
 * plan/execute agents, parameters, retry/timeout policies and durable
 * checkpoints. `run()` hands off to the shared agentic loop
 * (runAgenticLoop). AbstractChatSession extends it to add the step engine.
 */

import { resolveProtocol } from '../support/utils.mjs';
import { ConfigurationError } from '../core/errors.mjs';
import { listInboxRows } from './pending-inbox.mjs';
import { AGENT_EXECUTE } from './plan/component.mjs';
import { SYSTEM_MESSAGE_MERGE_SEPARATOR, DEFAULT_PRELOAD } from '../core/constants/index.mjs';
import { LIMITS } from '../core/limit-config.mjs';
import * as inbox from './chat-inbox.mjs';
import * as caps from './chat-capabilities.mjs';
import * as wire from './chat-tools-wire.mjs';
import * as runtime from './chat-runtime.mjs';

/**
 * The client handle the builder holds: a delegation client plus the optional
 * Task API surface exposed by task-capable backends.
 * @typedef {import('./task.mjs').TaskClient & {tasks?: Object}} BuilderClient
 */

/** The memory client the builder falls back to; only `embed` is read.
 * @typedef {Object} MemoryClient
 * @property {Function} [embed]
 * @property {string} [provider]
 */

/** A telemetry exporter `withTelemetry()` accepts.
 * @typedef {Object} TelemetryExporter
 * @property {Function} [onRequest]
 * @property {Function} [attach]
 * @property {Function} [detach]
 */

/** One plugin component rendered into the step context.
 * @typedef {Object} StepComponentEntry
 * @property {import('../core/loadable.mjs').LoadableComponent|null} component
 * @property {boolean} preload
 * @property {string} errorLabel
 * @property {boolean} rethrowAbort
 * @property {Object} [extra]
 * @property {boolean} [volatile]
 */

/** The `withWebSearch()` options.
 * @typedef {Object} WebSearchOptions
 * @property {string} [mode]
 * @property {boolean} [force]
 * @property {number} [maxResults]
 * @property {number} [maxUses]
 * @property {string[]} [allowedDomains]
 * @property {string[]} [blockedDomains]
 * @property {Object|null} [location] - Passed through to the engine (neither engine supports it; the component warns).
 * @property {boolean} [includeVendorMetadata]
 * @property {Record<string, unknown>|null} [tavily] - Passed to the Tavily engine (its apiKey plus its own knobs).
 * @property {Object|null} [inject]
 * @property {Object} [component]
 * @property {boolean} [preload]
 */

/** The run knobs `run()` / `stream()` / `runStreamed()` forward — the loop's
 * own option bag, so an editor autocompletes them and a new loop knob is named
 * in one place.
 * @typedef {import('./agentic-core.mjs').LoopOptions} LoopOptions
 */

/** The config bag `_attachWebCap()` normalises and hands to the component.
 * @typedef {Object} WebCapConfig
 * @property {string} [mode]
 * @property {string} [model]
 * @property {boolean} [force]
 * @property {Object|null} [inject]
 */

/**
 * Fluent builder for ChatSession configuration. Every `with*` returns the
 * builder for chaining; `run()` executes the agentic loop.
 */
export class ChatSessionBuilder {
    /** @type {string|null} */ _explicitSessionId = null;
    /** @type {import('./journal.mjs').ExecutionJournal|null} */ _journal = null;
    /** @type {Object|null} */ _compaction = null;
    /** @type {((arg0: {name: string, content: string}) => Promise<string>)|null} */ _toolSpill = null;
    /** @type {{criteria: Array<{name: string, check: Function}>, judge: Function|null, maxRetries: number, review: boolean}|null} */ _contract = null;
    /** @type {string|null} */ _userSystemMessage = null;
    /** @type {Array<{text: string, cache?: boolean}>|null|undefined} */ _userSystemBlocks = undefined;
    /** @type {string|null} */ _sdkDescriptor = null;
    /** @type {string[]} */ _announcedParts = [];
    /** @type {Set<string>} */ _activatedCaps = new Set();
    /** @type {Record<string, Object|null>|undefined} */ _parameters = {};
    /** @type {import('./memory/manager.mjs').MemoryManager|null} */ _memoryManager = null;
    /** @type {MemoryClient|null} */ _memoryClient = null;
    /** @type {Array<import('../messaging/unified-parameter.mjs').Tool>} */ _toolsStore = [];
    /** @type {import('./workspace/manager.mjs').WorkspaceHandleLike|null} */ _workspace = null;
    /** @type {import('./workspace/registry.mjs').WorkspaceRegistry|null} */ _workspaceRegistry = null;
    /** @type {Promise<unknown>|null} */ _workspaceBinding = null;
    /** @type {Set<string>} */ _activatedDeferredTools = new Set();
    /** @type {import('../messaging/unified-parameter.mjs').Tool|null} */ _toolSearchTool = null;
    /** @type {Array<import('../messaging/unified-parameter.mjs').Tool>} */ _skillToolsStore = [];
    /** @type {{callback: Function, timeoutMs?: number}|null} */ _approvalPolicy = null;
    /** @type {{maxTotalTokens?: number, maxBudgetUsd?: number}|null} */ _budget = null;
    /** @type {import('./budget-pool.mjs').BudgetPool|undefined} */ _budgetPool = undefined;
    /** @type {import('./decision-gate.mjs').DecisionGate|null} */ _decisionGate = null;
    /** @type {import('./chat-session.mjs').RetryPolicyLike|null} */ _retryPolicy = null;
    /** @type {string[][]|undefined} */ _toolAllowlists = undefined;
    /** @type {number|undefined} */ _totalTimeoutMs = undefined;
    /** @type {number|undefined} */ _maxElapsedMs = undefined;
    /** @type {import('./chat-session.mjs').ApiObserverLike|undefined} */ _apiObserver = undefined;
    /** @type {import('./chat-session.mjs').StreamTimeoutPolicyLike|undefined} */ _streamTimeoutPolicy = undefined;
    /** @type {import('../support/retry-policy.mjs').CircuitBreaker|undefined} */ _circuitBreaker = undefined;
    /** @type {number|null|undefined} */ _headerTimeoutMs = undefined;
    /** @type {number|null} */ _toolTimeoutMs = null;
    /** @type {number|null} */ _maxParallelTools = null;
    /** @type {import('./permissions.mjs').PermissionRules} */ _permissionRules = { allow: [], deny: [], mode: 'default' };
    /** @type {{rules: Array<import('./guardrails.mjs').GuardrailRule>, check: Function}|null} */ _guardrails = null;
    /** @type {TelemetryExporter|null} */ _telemetryExporter = null;
    /** @type {(() => void)|null} */ _telemetryDetach = null;
    /** @type {boolean} */ _objectivePassWarned = false;
    /** @type {Object|null} */ _vendorClient = null;
    /** @type {Map<string, Array<import('../messaging/unified-parameter.mjs').Tool>>} */ _capabilityTools = new Map();
    /** @type {import('../tools/skills.mjs').SkillsLibrary|null} */ _skillsLibrary = null;
    /** @type {boolean} */ _skillsPreload = DEFAULT_PRELOAD;
    /** @type {import('./memory/component.mjs').MemoryComponent|null} */ _memoryComponent = null;
    /** @type {boolean} */ _memoryPreload = DEFAULT_PRELOAD;
    /** @type {Array<StepComponentEntry>} */ _extraStepComponents = [];
    /** @type {Array<{name?: string, order: number, process: Function}>} */ _contextProcessors = [];
    /** @type {import('../core/hooks.mjs').HookRegistry|null} */ _hooks = null;
    /** @type {import('./todos/component.mjs').TodoComponent|null} */ _todoComponent = null;
    /** @type {boolean} */ _todoPreload = DEFAULT_PRELOAD;
    /** @type {import('../core/loadable.mjs').LoadableComponent|null} */ _webSearchComponent = null;
    /** @type {import('../core/loadable.mjs').LoadableComponent|null} */ _webScrapeComponent = null;
    /** @type {boolean} */ _webSearchPreload = true;
    /** @type {boolean} */ _webScrapePreload = true;
    /** @type {boolean} */ _browserPreload = true;
    /** @type {import('../core/loadable.mjs').LoadableComponent|null} */ _browserComponent = null;
    /** @type {import('./websearch/component.mjs').WebSearchConfig & {preload?: boolean}|undefined} */ _webSearch = undefined;
    /** @type {import('./webscrape/component.mjs').WebScrapeConfig & {force?: boolean, preload?: boolean}|undefined} */ _webScrape = undefined;
    /** @type {import('./browser/component.mjs').BrowserConfig|undefined} */ _browser = undefined;
    /** @type {import('./knowledge/component.mjs').KnowledgeComponent|undefined} */ _knowledgeComponent = undefined;
    /** @type {string|null} */ _agent = null;
    /** @type {string|null} */ _agentPrev = null;
    /** @type {Record<string, string>|null} */ _agentRules = null;
    /** @type {Array<import('../messaging/unified-parameter.mjs').Tool>} */ _planTools = [];
    /** @type {import('../messaging/unified-parameter.mjs').Tool|null} */ _planExitTool = null;
    /** @type {import('./planning/approval.mjs').ApprovalCoordinator|null} */ _planExitCoordinator = null;
    /** @type {string|null} */ _planExitGateId = null;
    /** @type {boolean} */ _planExitRequested = false;
    /** @type {boolean} */ _planHandoff = false;
    /** @type {{root: string, env: boolean, instructions: boolean, stopAt?: string}|null} */ _autoContext = null;
    /** @type {{points: number, type: string, ttl?: string}|undefined} */ _promptCache = undefined;
    /** @type {import('node:events').EventEmitter|null} */ eventEmitter = null;
    /** @type {Object|null|undefined} */ client = undefined;
    /** @type {number|undefined} */ _taskDepth = undefined;
    /** @type {Map<string, import('./task.mjs').TaskAgent>|undefined} */ _taskAgents = undefined;
    /** @type {number|undefined} */ _taskMaxDepth = undefined;
    /** @type {boolean|undefined} */ _taskMaxDepthDeclared = undefined;
    /** @type {string|undefined} */ _taskRosterText = undefined;
    /** @type {symbol|null|undefined} */ _runToken = undefined;
    /** @type {number|string|null|undefined} */ _checkpointRevision = undefined;
    /** @type {import('./spawn-registry.mjs').SpawnTree|undefined} */ _spawnTree = undefined;
    /** @type {string|undefined} */ provider = undefined;
    /** @type {string|undefined} */ standard = undefined;
    /** @type {string|undefined} */ model = undefined;
    /** @type {string|undefined} */ protocol = undefined;
    /** @type {import('../core/events.mjs').RunContext|undefined} */ _sessionRunCtx = undefined;
    /** @type {Array<import('./chat-session.mjs').ChatRow>|undefined} */ _lastStepMessages = undefined;
    /** @type {import('./agent-context.mjs').AgentContext|null} */ _agentContext = null;
    /** @type {import('./sessions.mjs').SessionStore|undefined} */ _sessionStore = undefined;
    /** @type {string|undefined} */ _threadId = undefined;
    /** @type {import('./inbox-store.mjs').InboxStore|undefined} */ _inboxStore = undefined;
    /** @type {string|null|undefined} */ _inboxThreadId = undefined;
    /** @type {boolean|undefined} */ _inboxLoaded = undefined;
    /** @type {Promise<void>|null|undefined} */ _inboxLoadPromise = undefined;
    /** @type {Promise<void>|undefined} */ _inboxSaveTail = undefined;
    /** @type {Array<Record<string, unknown>>|undefined} */ _pendingInputRows = undefined;
    /** @type {boolean|undefined} */ _runInFlight = undefined;
    /** @type {string|undefined} */ _lastRunText = undefined;
    /** @type {Object|null|undefined} */ _lastRunUsage = undefined;
    /** @type {Array<unknown>|undefined} */ _lastRunCitations = undefined;
    /** @type {Array<unknown>|undefined} */ _lastRunSources = undefined;
    /** @type {string|null|undefined} */ _lastRunFinishReason = undefined;
    /** @type {boolean|undefined} */ _lastRunTruncated = undefined;
    /** @type {'length'|'premature_end'|null|undefined} */ _lastRunTruncatedBy = undefined;
    /** @type {boolean|undefined} */ _lastRunContentFiltered = undefined;
    /** @type {'max_iterations'|'empty'|'schema'|'filtered'|null|undefined} */ _lastRunFallbackKind = undefined;
    /** @type {string|null} */ _lastRunCheckpointError = null;
    /** @type {import('./rea/trajectory.mjs').RunTrajectoryStore|null} */ _reaTrajectoryStore = null;
    /** @type {'verified_required'|'allow_unverified'|null} */ _reaCompletionPolicy = null;
    /** @type {Array<import('./rea/verification.mjs').Verifier>|null} */ _reaVerifiers = null;
    /** @type {{state: Object, records: Array<Object>, pendingApprovals: Array<Object>}|null} */ _lastReaRun = null;
    /** @type {import('./session-service.mjs').SessionService|null} */ _sessionService = null;
    /** @type {import('./team/service.mjs').TeamService|null} */ _teamService = null;
    /** @type {string|null} */ _leadId = null;
    /** @type {{ sessionId?: string, leaseId?: string, rootRunId?: string|null, ownerRunId?: string|null, owner?: string|null, borrowed?: boolean, handle?: { isLost: () => boolean, check: () => Promise<boolean>, release: () => Promise<void>, owner?: string } }|null} */ _sessionLease = null;
    /** @type {string|null} */ _sessionServiceId = null;
    /** @type {Record<string, unknown>|undefined} */ _reaMetadata = undefined;

    constructor() { wire.initBuilderState({ session: this }); }

    /**
     * Stable conversation id: explicit (withSessionId / inherited / checkpoint)
     * wins, else the auto-minted id carried by this session's RunContext.
     * @type {string|null}
     */
    get sessionId() { return this._explicitSessionId ?? this._sessionRunCtx?.sessionId ?? null; }

    set sessionId(id) {
        this._explicitSessionId = id;
        if (this._sessionRunCtx) this._sessionRunCtx.sessionId = id;
    }

    /**
     * The active agent name (identity): AGENT_EXECUTE by default, AGENT_PLAN
     * after withPlan() until withExecute() overrides it.
     * @returns {string}
     */
    get agent() { return this._agent ?? AGENT_EXECUTE; }

    /**
     * The workspace handle bound by `withWorkspace()`, or `null`.
     * @returns {import('./workspace/manager.mjs').WorkspaceHandleLike|null}
     */
    get workspace() { return this._workspace; }

    /** @param {{name: string, rules: Record<string, string>}} arg0 */
    _setAgent({ name, rules }) { wire.setAgent({ session: this, name, rules }); }

    /**
     * @param {{options?: {store?: Map<string, import('./todos/component.mjs').TodoTask>|null, filePath?: string|null, approvalTimeoutMs?: number, rules?: Record<string, string>}}} arg0 -
     * @returns {this}
     */
    withPlan({ options = {} } = {}) { wire.configurePlan({ session: this, options }); return this; }

    /**
     * @param {{options?: {rules?: Record<string, string>}}} arg0 -
     * @returns {this}
     */
    withExecute({ options = {} } = {}) { wire.configureExecute({ session: this, options }); return this; }

    /**
     * @param {{tools: Array<Object>}} arg0 -
     * @returns {this}
     */
    withPlanTools({ tools }) { wire.configurePlanTools({ session: this, tools }); return this; }

    /**
     * @param {{approved?: boolean, details?: Record<string, unknown>, gateId?: string|null}} arg0 -
     *   `gateId` is the `plan:exit_requested` gate to answer. A late click that
     *   names a served gate is ignored; omitting it keeps the legacy behaviour.
     * @returns {this}
     */
    approvePlanExit({ approved = true, details = {}, gateId = null } = {}) { wire.approveSessionPlanExit({ session: this, approved, details, gateId }); return this; }

    /**
     * rendered into the system context each step.
     * @param {{options?: {root?: string, env?: boolean, instructions?: boolean, stopAt?: string}}} arg0 -
     * @returns {this}
     */
    withAutoContext({ options = {} } = {}) { wire.configureAutoContext({ session: this, options }); return this; }

    /**
     * Sets the user's true system content (merged into the system slot each
     * step, right after the SDK descriptor). A string is one block; an array is
     * a split system (SP6) — `{text, cache: true}` blocks are the cacheable
     * role template, `cache: false` blocks are the per-spawn adaptation. The
     * split reaches the wire only on Anthropic with `withPromptCache()`.
     * `{ content }` is accepted as a wrapper for either form; any other object
     * is a `ConfigurationError` instead of rendering "[object Object]".
     * @param {import('./chat-tools-wire.mjs').SystemMessageInput} content
     * @returns {this}
     */
    withSystemMessage(content) { wire.configureSystemMessage({ session: this, content }); return this; }

    /**
     * - Called with **no argument**: injects the default SDK descriptor
     *   (`DEFAULT_SYSTEM_PROMPT`).
     * - Called with a **non-empty string**: injects that string as a
     *   user-provided SDK descriptor.
     * - Called with `null`, `undefined`, or `''`: treated as if the method was
     *   never called (no descriptor) and surfaced loudly — a
     *   `parameter_warning` event plus an SDK error line.
     * Additive and idempotent: the descriptor is prepended to the system
     * prompt and injected only once, no matter how many times this is called
     * (the last non-empty value wins). Call order is irrelevant — the
     * descriptor is always rendered before capability announces and the user
     * system message.
     * @param {{args?: Array<string|null|undefined>}} arg0 - Zero args for the SDK
     *   default, or one non-empty descriptor string.
     * @returns {this}
     */
    withSDKDescriptorMessage({ args = [] } = {}) { wire.configureSDKDescriptorMessage({ session: this, args }); return this; }

    /**
     * is automatically re-injected into every delegated subagent's context (the
     * task tool reads `session._agentContext`) and into the executor/DAG step
     * prompts this session drives — the general direction survives every hop.
     * The objective is MUTABLE by default: the run restates it from the work so
     * far on a cadence, so the direction stays current and recent. The value
     * passed here is the initial one (kept on the context as `objectiveInitial`);
     * `adaptable: false` freezes it for the whole run.
     *
     * `options.inherit` (default true): false keeps the objective lead-only — the
     * lead still sees and restates it, but no child hop (task, DAG, state machine,
     * discussion, MCP/A2A envelope) inherits it unless the host opts that hop in
     * with an explicit `handoff.goal`. `options.lint` (default true): false
     * silences the OBJECTIVE_LINT_* warnings. Never put lead-only tool
     * instructions ("call `task` twice", "write the memo") in an inherited
     * objective — every subagent receives it as authority.
     * @param {{ctx: import('./agent-context.mjs').AgentContext|string, options?: Object}} arg0 - A context or a plain objective string.
     * @returns {this}
     */
    withObjective({ ctx, options = {} }) { wire.configureObjective({ session: this, ctx, options }); return this; }

    /** @param {{capId: string, announceOverride?: string|null}} arg0 */
    _announceCapability({ capId, announceOverride = null }) { caps.announceCapability({ session: this, capId, announceOverride }); }

    /**
     * The SDK descriptor (only when `withSDKDescriptorMessage` was called)
     * plus capability announcements; override with `withSDKDescriptorMessage`.
     * @returns {string|null}
     */
    getSystemMessage() {
        const parts = [this._sdkDescriptor, ...this._announcedParts].filter(Boolean);
        return parts.length ? parts.join(SYSTEM_MESSAGE_MERGE_SEPARATOR) : null;
    }

    /**
     * @param {{tools: Array<import('../messaging/unified-parameter.mjs').Tool|string|null|undefined>|null}} arg0 -
     * @returns {this}
     */
    withTools({ tools }) { wire.configureTools({ session: this, tools }); return this; }

    /**
     * Appends tools to the list `withTools()` set, replacing a tool of the same
     * name. This is the seam a loader uses (`applyAgentSpec`, a skill library, a
     * host belt) to add its tools after the host has already set its own; unlike
     * `withTools`, an existing tool survives.
     * @param {{tools: Array<import('../messaging/unified-parameter.mjs').Tool|string|null|undefined>|null, replace?: boolean}} arg0 -
     * @returns {this}
     */
    withAdditionalTools({ tools, replace = true }) { return this._appendTools({ tools, replace }); }

    /** @param {{tools: Array<import('../messaging/unified-parameter.mjs').Tool|string|null|undefined>|null, replace?: boolean}} arg0 @returns {this} */
    _appendTools({ tools, replace = true }) { wire.appendTools({ session: this, tools, replace }); return this; }

    /**
     * Appends the workspace context, shell, and artifact tools to the session's
     * tool list. `read`/`grep`/`glob` stay inside `workspace.path`; a shell
     * operand outside it reaches the approval gate; `save_artifact` writes to
     * the artifact directory (`workspace.root` by default), not
     * `workspace.path`.
     *
     * The shell is bound only when a callback exists or `permissionMode` is
     * `bypassPermissions`; otherwise the call fails closed instead of running
     * an ungated shell. The callback is the explicit argument, else the
     * session's `withApproval()` policy. `permissionMode` follows the session's
     * `withPermissions()` mode unless passed explicitly. The built shell
     * re-reads both on every call, so a later `withPermissions()` or
     * `withApproval()` change applies without rebuilding the tool.
     *
     * Appends to the list `withTools()` set; a tool of the same name is
     * replaced, so calling it twice with the same workspace does not duplicate
     * a tool. A later `withTools()` replaces the whole list.
     *
     * @param {import('./chat-capabilities.mjs').WorkspaceOptions} [arg0] -
     * @returns {this}
     */
    withWorkspace(arg0) {
        caps.configureWorkspace({ session: this, options: arg0 });
        return this;
    }

    /**
     * Opts the session into a `WorkspaceRegistry`. Order is independent of
     * `withWorkspace()`: if a workspace is already bound, the session binding
     * is validated and started immediately; otherwise the next `withWorkspace()`
     * binds it. The returned bind promise is stored on `_workspaceBinding` and
     * awaited at the start of the first run, so a binding failure surfaces
     * there as the original error. A non-empty session id is required when the
     * registry is attached (`option: 'sessionId'`).
     * @param {{ registry?: import('./workspace/registry.mjs').WorkspaceRegistry }} [arg0]
     * @returns {this}
     */
    withWorkspaceRegistry({ registry } = {}) {
        const candidate = /** @type {Record<string, unknown>|null|undefined} */ (/** @type {unknown} */ (registry));
        if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)
            || typeof candidate.bindSession !== 'function') {
            throw new ConfigurationError({
                message: 'withWorkspaceRegistry: registry must expose bindSession({ workspace, sessionId }).',
                options: { option: 'workspaceRegistry' }
            });
        }
        this._workspaceRegistry = /** @type {import('./workspace/registry.mjs').WorkspaceRegistry} */ (registry);
        if (this._workspace) {
            caps.bindWorkspaceRegistry({ session: this, workspace: this._workspace });
        }
        return this;
    }

    /** @param {{tool: import('../messaging/unified-parameter.mjs').Tool|string}} arg0 @returns {import('../messaging/unified-parameter.mjs').Tool} */
    _toWireTool({ tool }) { return wire.toWireTool({ session: this, tool }); }

    /** @returns {Array<import('../messaging/unified-parameter.mjs').Tool>} */
    get _tools() { return wire.buildToolsList({ session: this }); }

    /** @param {{list: Array<import('../messaging/unified-parameter.mjs').Tool>}} arg0 @returns {Array<import('../messaging/unified-parameter.mjs').Tool>} */
    _withToolSearch({ list }) { return wire.withToolSearch({ session: this, list }); }

    /** @returns {Array<import('../messaging/unified-parameter.mjs').Tool>} */
    _requestTools() { return wire.requestTools({ session: this }); }

    /** @param {{list: Array<import('../messaging/unified-parameter.mjs').Tool>}} arg0 @returns {Array<import('../messaging/unified-parameter.mjs').Tool>} */
    _withTaskRoster({ list }) { return caps.withTaskRoster({ session: this, list }); }

    /** @returns {boolean} */
    _canDelegate() { return caps.canDelegate({ session: this }); }

    /** @param {{capId: string, tools: Array<import('../messaging/unified-parameter.mjs').Tool|Object|null>|null}} arg0 */
    _registerCapabilityTools({ capId, tools }) { caps.registerCapabilityTools({ session: this, capId, tools }); }

    /**
     * The underlying vendor client, if one was set.
     * @returns {Object|null}
     */
    getVendorClient() { return this._vendorClient; }

    /**
     * @param {{policy: import('./chat-session.mjs').RetryPolicyLike}} arg0 -
     * @returns {this}
     */
    withRetryPolicy({ policy }) { this._retryPolicy = policy; return this; }

    /**
     * session's requests (ms). Honored by the gateway transport only; other
     * backends ignore it. Unset (null) keeps the global `JETBRAINS_HEADER_TIMEOUT_MS`.
     * @param {{ms: number|null}} arg0 -
     * @returns {this}
     */
    withHeaderTimeout({ ms }) { this._headerTimeoutMs = ms; return this; }

    /**
     * fail-fasts the step (coded BREAKER_OPEN, never retried) instead of
     * burning a full header-timeout wait against a downed backend.
     * @param {{breaker: import('../support/retry-policy.mjs').CircuitBreaker}} arg0 - A CircuitBreaker instance.
     * @returns {this}
     */
    withCircuitBreaker({ breaker }) { this._circuitBreaker = breaker; return this; }

    /**
     * (ms, 0 = unbounded). A backoff that would overshoot the deadline
     * surfaces the last error instead of hanging past the caller's patience.
     * @param {{ms: number}} arg0 -
     * @returns {this}
     */
    withMaxElapsedMs({ ms }) { this._maxElapsedMs = ms; return this; }

    /**
     * Sets the run budget.
     *
     * `maxTotalTokens` caps the tokens one run may spend — it always works.
     * `maxBudgetUsd` caps what the run may cost, **as the backend reports it**:
     * the SDK never estimates a price, so the cap is enforced only when the
     * backend's own response carries a cost (a gateway that answers
     * `usage.cost`, for example). When it reports none, the cap cannot be
     * enforced, the SDK says so (`run:budget_unreported`) and the token budget
     * governs.
     *
     * The budget is a **session-lifetime** cap, not a per-run one: a session
     * that shares its budget pool with subagents binds the pool for the whole
     * session, so consecutive runs on one session draw down the same total.
     * @param {{budget?: {maxTotalTokens?: number, maxBudgetUsd?: number}|null}} arg0
     * @returns {this}
     */
    withBudget({ budget } = {}) { wire.configureBudget({ session: this, budget }); return this; }

    /**
     * Installs the System One gate for this session's agentic loop. The loop may
     * take one bounded extra round when the gate is certain one more round
     * finishes; decision usage is charged to this session's budget pool. An
     * explicit `run({ options: { decisionGate } })` still wins for one call.
     * @param {{gate?: import('./decision-gate.mjs').DecisionGate|null}} [arg0]
     * @returns {this}
     */
    withDecisionGate({ gate = null } = {}) { wire.configureDecisionGate({ session: this, gate }); return this; }

    /**
     * Installs the guardrails for the session: the tripwire that watches what
     * goes into the model (`phase: 'input'`) and what comes out of it
     * (`phase: 'output'`).
     *
     * A rule is `{ name?, phase?, pattern | test, action?, message? }` — a
     * `RegExp`, a case-insensitive substring, or a predicate
     * `test: (text) => boolean | Promise<boolean>`. `action: 'block'` (the
     * default) refuses the run with a `GuardrailViolationError`; `action: 'warn'`
     * reports the match and lets the run continue. The tool phases watch tool
     * calls: a blocking `tool_input` rule stops the tool before it runs, a
     * blocking `tool_output` rule withholds its result from the model. An
     * `output` rule is judged on every assistant text row the run appends, and
     * streamed deltas reach `onEvent` before that check — a blocked answer may
     * already have been streamed, but it never reaches memory or a checkpoint.
     *
     * @param {{rules?: Array<import('./guardrails.mjs').GuardrailRule>}} arg0
     * @returns {this}
     */
    withGuardrails({ rules = [] } = {}) { wire.configureGuardrails({ session: this, rules }); return this; }

    /**
     * Sets the tool permission policy for the session.
     *
     * - `allow` — tool names or globs (`read_*`). An argument pattern such as
     *   `Bash(rm:*)` throws `ConfigurationError`. An empty list means no
     *   restriction; a non-empty list means only the matching tools are
     *   exposed to the model.
     * - `deny` — tool names or globs that are never exposed. The deny list
     *   always wins over the allow list.
     * - `mode` — how a *gated* tool (one that declares `requiresApproval`) is
     *   treated: `default` asks every time, `acceptEdits` approves only a tool
     *   that carries the `editsFiles: true` brand (and never one that also
     *   declares `runsCode`), `bypassPermissions` approves everything (an
     *   explicit, dangerous opt-in). The brand, not the tool name, is the
     *   gate: a host's own editor sets `editsFiles: true` on its definition to
     *   be auto-approved. `save_artifact` is the SDK's branded writer; a tool
     *   loaded from an MCP server never carries the brand.
     *
     * @param {{allow?: string[], deny?: string[], mode?: 'default'|'acceptEdits'|'bypassPermissions'}} arg0
     * @returns {this}
     */
    withPermissions({ allow = [], deny = [], mode = 'default' } = {}) { wire.configurePermissions({ session: this, allow, deny, mode }); return this; }

    /**
     * Session-local tool allowlist composed ON TOP of the permission rules
     * (wave 5: `handoff.tools`). Entries are exact tool names or glob patterns.
     * Each call adds a LAYER; a tool must match every layer, so a delegated
     * child can narrow but never widen an inherited scope. `patterns: null` is
     * a no-op; an empty array (or no argument) denies every tool.
     * @param {{patterns?: string[]|null}} [arg0]
     * @returns {this}
     */
    withToolAllowlist({ patterns = [] } = {}) { wire.configureToolAllowlist({ session: this, patterns }); return this; }

    /**
     * Sets the default per-tool timeout for a run. A tool that hangs must not
     * stall the whole agent turn: the round unblocks with a timeout error and
     * the turn continues. A tool may override the default with its own
     * `timeoutMs`.
     * @param {{ms?: number}} [arg0]
     * @returns {this}
     */
    withToolTimeout({ ms = LIMITS.tool_timeout_ms } = {}) { wire.configureToolTimeout({ session: this, ms }); return this; }

    /**
     * Caps how many tool calls from one model turn run at once. The rest queue;
     * the results keep the model's call order. `0` or `null` removes the cap.
     * @param {{max: number|null}} arg0
     * @returns {this}
     */
    withMaxParallelTools({ max }) { wire.configureMaxParallelTools({ session: this, max }); return this; }

    /**
     * @param {{policy: import('./chat-session.mjs').StreamTimeoutPolicyLike}} arg0 -
     * @returns {this}
     */
    withStreamTimeout({ policy }) { this._streamTimeoutPolicy = policy; return this; }

    /**
     * @param {{timeout: number|{chunkMs?: number, firstChunkMs?: number, totalMs?: number}}} arg0
     * @returns {this}
     */
    withTimeout({ timeout }) { wire.configureTimeout({ session: this, timeout }); return this; }

    /**
     * @param {{observer: import('./chat-session.mjs').ApiObserverLike}} arg0 -
     * @returns {this}
     */
    withApiObserver({ observer }) { this._apiObserver = observer; return this; }

    /**
     * Ships the session's events and vendor calls to an OTLP endpoint.
     *
     * The exporter is attached to the session's event emitter and — unless
     * `observer: false` — runs next to the default API observer through a
     * `CompositeApiObserver`, so the `api_request` / `api_response` events
     * keep working while the exporter also sees the calls.
     *
     * @param {{exporter: TelemetryExporter, observer?: boolean}} arg0
     * @returns {this}
     */
    withTelemetry({ exporter, observer = true }) { wire.configureTelemetry({ session: this, exporter, observer }); return this; }

    /**
     * Registers a user context processor, run in `_prepareStepMessages` after the
     * built-in context blocks are assembled and ordered by `order` (ascending).
     * Receives `{ session, messages, contextParts }`; may return
     * `{ contextParts?, messages? }`. Zero processors is identical to the default
     * assembly. A processor exception propagates (fail-loud).
     * @param {{name?: string, order?: number, process: Function}} arg0
     * @returns {this}
     */
    withContextProcessor({ name, order = 0, process }) { wire.configureContextProcessor({ session: this, name, order, process }); return this; }

    /**
     * Attaches an ordered async hook registry (from `createHooks()`), enabling
     * the intervene layer: request and tool middleware registered by hook name
     * (`request:before`, `tool:before` / `tool:after` / `tool:error`). Hooks may
     * transform a value (return the next one; `undefined` means unchanged),
     * mutate their `ctx`, and veto a tool call by returning `STOP`. One registry
     * per session; calling again replaces it.
     * @param {{hooks: import('../core/hooks.mjs').HookRegistry}} arg0
     * @returns {this}
     */
    withHooks({ hooks }) { wire.configureHooks({ session: this, hooks }); return this; }

    /**
     * Registers task-agent profiles on THIS session, preferred over the client
     * registry, so a session/graph can carry its own roster without mutating a
     * shared client. Same profile shape as the module-level withTaskAgents().
     * `options.maxDepth` is a cap the host names; without it the session carries
     * the implicit default, which a profile's own `maxDepth` may raise (W4-2).
     * @param {{agents?: Array<import('./task.mjs').TaskAgent>, options?: {maxDepth?: number}}} arg0
     * @returns {this}
     */
    withTaskAgents({ agents = [], options = {} } = {}) { caps.configureTaskAgents({ session: this, agents, options }); return this; }

    /**
     * backend's supported set (ProtocolType). Tiers (Gemini vs Vertex, OpenCode
     * zen/go) are NOT protocols — they stay on the backend/tier selectors.
     * Transport-only protocols (the Task API) are rejected here.
     * @param {{protocol: string}} arg0 - e.g. 'chat'|'responses' (gateway), 'completions'|'responses' (OpenAI-compatible), 'messages' (Anthropic), 'generateContent' (Google).
     * @returns {this}
     */
    withProtocol({ protocol }) { this.protocol = resolveProtocol({ provider: this.provider, protocol, session: true }); return this; }

    /**
     * tool whose definition sets `requiresApproval` (shell tools keep their own
     * gate). `fn(name, args, ctx)` returns boolean|Promise<boolean> (or
     * `{approved, reason}`). Timeout/abort semantics come from
     * ApprovalCoordinator; passing a non-function clears the policy.
     * @param {{fn: Function|null, options?: {timeoutMs?: number}}} arg0 -
     * @returns {this}
     */
    withApproval({ fn, options = {} }) {
        this._approvalPolicy = typeof fn === 'function' ? { callback: fn, timeoutMs: options.timeoutMs } : null;
        return this;
    }

    /**
     * form, which requires a backend override).
     * @param {{params: Object|Function}} arg0 -
     * @returns {this}
     */
    withParameters({ params }) { wire.configureParameters({ session: this, params }); return this; }

    /**
     * Enables prompt caching for this session (wave 4, 4.4). Backend-neutral
     * entry point: the Anthropic adapter turns it into `cache_control`
     * breakpoints on the stable prefix; OpenAI/Gemini cache the same prefix
     * automatically, so the call is a no-op there (and never leaks a private
     * parameter into their bodies). Backends without caching ignore it.
     * @param {{points?: number, type?: string, ttl?: string}} [arg0] - `points`
     *   is the breakpoint budget (0–4, clamped); `ttl` is `'5m'` (default) or
     *   `'1h'` for the extended Anthropic cache.
     * @returns {this}
     */
    withPromptCache({ points = LIMITS.prompt_cache_points, type = 'ephemeral', ttl } = {}) { wire.configurePromptCache({ session: this, points, type, ttl }); return this; }

    /**
     * @param {{provider: Object, options?: {syncInterval?: number, distillationModel?: string, embedder?: Function|null, engine?: Object, preload?: boolean, client?: Object, sessionId?: string|(() => string|null|undefined), scope?: 'session'|'shared', admissionGate?: import('./decision-gate.mjs').DecisionGate|null}, admissionGate?: import('./decision-gate.mjs').DecisionGate|null}} arg0 - A MemoryProvider (or provider-contract object). Pass `embedder: null` to force lexical-only recall even on an embedding-capable backend. `sessionId` names the conversations facts dedupe against; the default is the session's own id. `scope` is `'session'` (default) or `'shared'`. `admissionGate` (top-level or inside `options`) is the System One filter before a distilled fact is stored.
     * @returns {this}
     */
    withMemory({ provider, options = {}, admissionGate = undefined }) { caps.configureMemory({ session: this, provider, options, admissionGate }); return this; }

    /**
     * @param {{
     *   capability: string,
     *   toolName: string,
     *   legNoun: string,
     *   param: string,
     *   resolveMode: (arg0: {sessionProvider: string|undefined, mode?: string}) => string,
     *   cfg: WebCapConfig,
     *   injected: import('./chat-capabilities.mjs').WebCapComponent|Object|null|undefined,
     *   existing: import('../core/loadable.mjs').LoadableComponent|null|undefined,
     *   make: () => import('./chat-capabilities.mjs').WebCapComponent,
     *   toTool: (arg0: {c: import('./chat-capabilities.mjs').WebCapComponent}) => import('../messaging/unified-parameter.mjs').Tool|Object|null,
     *   store: (component: import('../core/loadable.mjs').LoadableComponent|null) => void,
     *   noNativeWire?: boolean
     * }} arg0
     * @returns {this}
     */
    _attachWebCap({ capability, toolName, legNoun, param, resolveMode, cfg, injected, existing, make, toTool, store, noNativeWire = false }) {
        caps.attachWebCap({ session: this, capability, toolName, legNoun, param, resolveMode, cfg, injected, existing, make, toTool, store, noNativeWire });
        return this;
    }

    /**
     * @param {{options?: WebSearchOptions}} arg0
     * @returns {this}
     */
    withWebSearch({ options = {} } = {}) { caps.configureWebSearch({ session: this, options }); return this; }

    /**
     * The `web_scrape` function tool is registered whenever the resolved mode
     * needs the tool leg ('tavily', 'curl', or a native_*_fallback as the
     * fallback); pure 'native' relies on server-side injection in the adapters.
     * Backends with no native scrape leg (openai, local, opencode) are
     * downgraded to 'tavily' with a parameter_warning. The native path IS the tool
     * leg (Task API); explicit `tavily` opts force the Tavily engine (incl. on
     * the gateway); explicit `curl` opts force the curl engine.
     * @param {{options?: import('./chat-capabilities.mjs').WebScrapeOptions}} arg0 -
     * @returns {this}
     */
    withWebScrape({ options = {} } = {}) { caps.configureWebScrape({ session: this, options }); return this; }

    /**
     * The `browser` function tool is registered whenever the resolved mode needs
     * the tool leg ('obscura', 'curl', 'tool'); 'off' registers nothing.
     * Obscura drives the standalone `obscura fetch` binary (no Playwright);
     * explicit `curl` opts force the curl engine.
     * @param {{options?: import('./chat-capabilities.mjs').BrowserOptions}} arg0 -
     * @returns {this}
     */
    withBrowser({ options = {} } = {}) { caps.configureBrowser({ session: this, options }); return this; }

    /**
     * Attaches the knowledge capability: one canonical typed graph (the ASG)
     * plus a generated wiki view of it.
     *
     * The graph is a *capability*, not a memory feature: memory stores flat facts
     * with no relations, and adding edges to `MemoryFact` would break three
     * shipped providers. Instead the `memory` surface indexes bank facts as
     * `fact` nodes, so memory and the graph compose without either changing.
     *
     * The per-step block is **volatile** on purpose — it is keyed on the last
     * user turn, so it must ride the trailing row rather than enter the cached
     * prompt prefix.
     * @param {import('./chat-capabilities.mjs').KnowledgeOptions} [arg0] -
     *   `dir` is where `graph.json`, `ontology.json`, `validate.json` and
     *   `wiki/` live. `profile` is `'generic'` (default) or `'legal'`, or a
     *   custom `{kinds, relations}`; a stored graph's own profile wins when this
     *   is omitted. `surfaces` names the read-only adapters to run, and `seed`
     *   gives each one its input: `{ document: { paths }, data: { name, data },
     *   wiki: { dir }, memory: { facts }, todos: { store }, plan: { plan } }`. A surface with no
     *   seed is skipped, so `surfaces` alone changes nothing. `gate` defaults to
     *   the session's decision gate and gates semantic edges only;
     *   `gatePolicy: 'closed'` (default) admits an edge only on an explicit
     *   `verdict: true`, so an uncalibrated gate does not read as approval.
     *   Without a `profile`, structured input (tables, JSON, YAML, XML, logs) is
     *   inspected and its kinds, fields and relations are derived from what it
     *   holds (recorded as `graph.ontology.status: 'proposed'`). `ontology:
     *   'auto'` does the same for prose and wiki pages, and asks the gate about
     *   what the measurement leaves open; `'adopted'` validates against
     *   `ontology.json` written by `adoptOntology()` and reads new data with the
     *   shape adopted there; what that shape does not know is read as measured
     *   and marked `'extended'`. Adoption is always a separate, versioned act.
     *   `paths` takes files and folders; one without text (a PDF, a scan) is named
     *   in a `source-incomplete` finding unless `extract` turns it into text.
     *   `view: 'wiki'` is a read-only compatibility alias. `access` controls mutation independently; `persist: false` disables store reads/writes. `scorer`, `edgeFilter`, `direction`, and `hubDamping` configure retrieval.
     * @returns {this}
     */
    withKnowledge(arg0 = {}) { caps.configureKnowledge({ session: this, options: arg0 }); return this; }

    /**
     * Lexical retrieval with BM25 over the session's knowledge corpus.
     *
     * Sugar for `withKnowledge({ lexical: 'bm25', ... })`: same component, same
     * `knowledge_query`/`knowledge_patch` tools, same store — no separate index
     * and no second search verb. Pass `paths` for the one-file(s)-per-call
     * shorthand, or the full `withKnowledge` options.
     * @param {import('./chat-capabilities.mjs').KnowledgeOptions} [arg0] -
     *   `k1`/`b` (default `1.2`/`0.75`) and `normalize`/`ngrams`/`fields` live
     *   under `bm25`; `paths` seeds the document surface.
     * @returns {this}
     */
    withBM25(arg0 = {}) { caps.configureBM25({ session: this, options: arg0 }); return this; }

    /**
     * @param {{store?: Map<string, import('./todos/component.mjs').TodoTask>|Map<string|number, import('./todos/component.mjs').TodoTask>|null, options?: {filePath?: string|null, preload?: boolean, scope?: 'session'|'shared', sessionId?: string|(() => string|null|undefined)|null}}} arg0 - Shared task store (defaults to a fresh Map when omitted). `scope` is `'shared'` (default) or `'session'`; `sessionId` defaults to the session's own id.
     * @returns {this}
     */
    withTodos({ store, options = {} }) { caps.configureTodos({ session: this, store, options }); return this; }

    /**
     * registers its load/save tool surfaces, and subscribes its per-step block
     * to the session loop. This is how future extensions (including
     * ExternalToolCapability / AcpCapability) plug in without core changes.
     * @param {{capability: import('../core/loadable.mjs').LoadableComponent, preload?: boolean, extraTools?: Array<Object>, volatile?: boolean, extra?: Object|null}} arg0 - A LoadableComponent
     *   (optionally with shouldInjectStep/stepBlock overrides and a tools() array).
     *   `volatile: true` puts the block in the trailing uncached row instead of
     *   the cached system prefix — required for any block keyed on live state;
     *   `extra` is merged into the step ctx the component reads.
     * @returns {this}
     */
    withCapability({ capability, preload = DEFAULT_PRELOAD, extraTools = [], volatile = false, extra = null }) {
        caps.configureCapability({ session: this, capability, preload, extraTools, volatile, extra });
        return this;
    }

    /**
     * @param {{graph: Object, options?: Object}} arg0 - { entry, nodes, edges }.
     * @returns {this}
     */
    withStateMachine({ graph, options = {} }) { caps.configureStateMachine({ session: this, graph, options }); return this; }

    /**
     * @param {{skills: Array<Object>, options?: {preload?: boolean}}} arg0 -
     * @returns {this}
     */
    withSkills({ skills, options = {} }) { caps.configureSkills({ session: this, skills, options }); return this; }

    /**
     * (task tool, DAG steps, discussion agents) inherit it so the whole tree
     * shares one conversation id; the parent constructor prefers it over the
     * auto-minted id (fallback: this session's run-id).
     * @param {{id?: string, sessionId?: string}} arg0 -
     * @returns {this}
     */
    withSessionId({ id, sessionId }) {
        this._explicitSessionId = id ?? sessionId ?? null;
        if (this._sessionRunCtx) this._sessionRunCtx.sessionId = this._explicitSessionId;
        return this;
    }

    /**
     * Opts the session into durable identity and a session-root lease through a
     * SessionService. Additive: without it the runtime is unchanged. `threadId`
     * sets `_threadId`, so it also drives the checkpoint thread and inbox key
     * until `withSessionStore()`/`withInboxStore()` override them.
     * @param {{ service?: import('./session-service.mjs').SessionService, sessionId?: string|null, threadId?: string|null }} [arg0]
     * @returns {this}
     */
    withSessionService({ service, sessionId = null, threadId = null } = {}) {
        const candidate = /** @type {Record<string, unknown>|null|undefined} */ (/** @type {unknown} */ (service));
        const required = ['ensureSession', 'acquireLease', 'releaseLease', 'verifyLease', 'update'];
        if (!candidate || typeof candidate !== 'object' || required.some((name) => typeof candidate[name] !== 'function')) {
            throw new ConfigurationError({
                message: 'withSessionService: service must expose ensureSession, acquireLease, releaseLease, verifyLease and update.',
                options: { option: 'sessionService' }
            });
        }
        if (sessionId !== null) {
            if (typeof sessionId !== 'string' || sessionId.trim() === '') {
                throw new ConfigurationError({
                    message: 'withSessionService: sessionId must be a non-empty string or null.',
                    options: { option: 'sessionId' }
                });
            }
            this._explicitSessionId = sessionId.trim();
            if (this._sessionRunCtx) this._sessionRunCtx.sessionId = this._explicitSessionId;
        }
        if (threadId !== null) {
            if (typeof threadId !== 'string' || threadId.trim() === '') {
                throw new ConfigurationError({
                    message: 'withSessionService: threadId must be a non-empty string or null.',
                    options: { option: 'threadId' }
                });
            }
            this._threadId = threadId.trim();
        }
        this._sessionService = /** @type {import('./session-service.mjs').SessionService} */ (service);
        return this;
    }

    /**
     * Attaches a TeamService and optional lead id for lead/worker spawn
     * tracking. Additive: without it spawn behavior is unchanged, and call
     * order is independent of `withSessionService()`.
     * @param {{ service?: import('./team/service.mjs').TeamService, leadId?: string|null }} [arg0]
     * @returns {this}
     */
    withTeam({ service, leadId = null } = {}) {
        const candidate = /** @type {Record<string, unknown>|null|undefined} */ (/** @type {unknown} */ (service));
        const required = ['getTeam', 'createLead', 'handOver', 'attachWorker', 'recordReport', 'recordUsage', 'resolveOwner'];
        if (!candidate || typeof candidate !== 'object' || required.some((name) => typeof candidate[name] !== 'function')) {
            throw new ConfigurationError({
                message: 'withTeam: service must expose getTeam, createLead, handOver, attachWorker, recordReport, recordUsage and resolveOwner.',
                options: { option: 'teamService' }
            });
        }
        if (leadId !== null) {
            if (typeof leadId !== 'string' || leadId.trim() === '') {
                throw new ConfigurationError({
                    message: 'withTeam: leadId must be a non-empty string or null.',
                    options: { option: 'leadId' }
                });
            }
            this._leadId = leadId.trim();
        } else {
            this._leadId = null;
        }
        this._teamService = /** @type {import('./team/service.mjs').TeamService} */ (service);
        return this;
    }

    /**
     * the conversation row + AgentContext are persisted under `threadId`, so
     * a later session can resume with loadCheckpoint() (fault tolerance, HITL
     * pauses, plan→execute handoffs).
     * Any `SessionStore` works (`LocalFileSessionStore`, `InMemorySessionStore`, or a
     * host's own); saves are last-write-wins.
     * @param {{store: import('./sessions.mjs').SessionStore, threadId: string}} arg0 -
     * @returns {this}
     */
    withSessionStore({ store, threadId }) {
        this._sessionStore = store;
        this._threadId = threadId;
        wire.warnIfInboxThreadDiverges({ session: this });
        return this;
    }

    /**
     * Makes the session inbox durable. The rows `enqueueInput` accepted are
     * written after every change and loaded before the first turn, so a host
     * that restarts does not strand what the user sent. Any `InboxStore` works
     * (`InMemoryInboxStore`, `LocalFileInboxStore`, or a host's own).
     *
     * The key is the conversation: an explicit `threadId`, else the one
     * `withSessionStore()` set, else this session's id. Pass it explicitly when
     * the session id is minted per process and the queue must follow the thread.
     * @param {{store: import('./inbox-store.mjs').InboxStore, threadId?: string}} [arg0]
     * @returns {this}
     */
    withInboxStore(arg0) {
        const { store, threadId } = arg0 ?? /** @type {{store?: import('./inbox-store.mjs').InboxStore, threadId?: string}} */ ({});
        wire.configureInboxStore({ session: this, store, threadId });
        return this;
    }

    /**
     * replayed instead of re-executed across retries, and (with a session
     * store) the journal survives a process restart via saveCheckpoint().
     * @param {{journal: import('./journal.mjs').ExecutionJournal}} arg0 -
     * @returns {this}
     */
    withExecutionJournal({ journal }) { this._journal = journal; return this; }

    /**
     * Enables context compaction. Pass `true`, `'auto'`, or `{ options: 'auto' }`
     * for the registry thresholds; `false` disables it; an object forwards
     * `{ thresholdTokens, summarize }`.
     * @param {{options?: boolean|'auto'|Object}|boolean|'auto'} [arg0] -
     * @returns {this}
     */
    withCompaction(arg0) {
        /** @type {unknown} */
        const options = arg0 === undefined
            ? true
            : (typeof arg0 === 'boolean' || typeof arg0 === 'string'
                ? arg0
                : (arg0 !== null && typeof arg0 === 'object' && !Array.isArray(arg0)
                    ? (/** @type {{options?: unknown}} */ (arg0).options ?? true)
                    : arg0));
        if (options === true || options === 'auto') {
            this._compaction = {};
        } else if (options === false || options === null) {
            this._compaction = null;
        } else if (typeof options === 'object' && !Array.isArray(options)) {
            this._compaction = options;
        } else {
            throw new ConfigurationError({
                message: `withCompaction: expected true, false, 'auto', or an options object (got ${typeof options}).`,
                options: { option: 'compaction' }
            });
        }
        return this;
    }

    /**
     * Opt-in completion contract for the session's final answer, the same
     * `{ criteria, judge, maxRetries }` shape the state-machine and DAG engines
     * use. A failed check injects the failed names and their evidence as the
     * next turn and retries, bounded by `maxRetries`. `review: true` also adds
     * one self-review turn when the run has no `followUp` of its own. Off by
     * default: a plain `run()` spends no extra call.
     * @param {{criteria?: Array<{name: string, check: Function}>, judge?: Function|null, maxRetries?: number, review?: boolean}} [arg0] -
     * @returns {this}
     */
    withContract(arg0) {
        if (arg0 !== undefined && (arg0 === null || typeof arg0 !== 'object' || Array.isArray(arg0))) {
            throw new ConfigurationError({
                message: 'withContract: expected a contract object { criteria?, judge?, maxRetries?, review? }.',
                options: { option: 'contract' }
            });
        }
        const { criteria = [], judge = null, maxRetries = LIMITS.default_retry_limit, review = false } = arg0 ?? {};
        if (!Array.isArray(criteria)) {
            throw new ConfigurationError({
                message: 'withContract: criteria must be an array of { name, check }.',
                options: { option: 'contract.criteria' }
            });
        }
        if (judge !== null && typeof judge !== 'function') {
            throw new ConfigurationError({
                message: 'withContract: judge must be a function or null.',
                options: { option: 'contract.judge' }
            });
        }
        this._contract = criteria.length === 0 && judge === null && review !== true
            ? null
            : { criteria, judge, maxRetries, review: review === true };
        return this;
    }

    /**
     * Configures the REA kernel for this session's runs. Additive: the legacy
     * `run()` return value and finishReason are unchanged.
     * @param {{ trajectoryStore?: import('./rea/trajectory.mjs').RunTrajectoryStore|null, completionPolicy?: 'verified_required'|'allow_unverified'|null, verifiers?: Array<import('./rea/verification.mjs').Verifier>|null }} [arg0]
     * @returns {this}
     */
    withRea({ trajectoryStore = null, completionPolicy = null, verifiers = null } = {}) {
        if (completionPolicy !== null && completionPolicy !== 'verified_required' && completionPolicy !== 'allow_unverified') {
            throw new ConfigurationError({
                message: `withRea: completionPolicy must be 'verified_required', 'allow_unverified', or null.`,
                options: { option: 'completionPolicy' }
            });
        }
        this._reaTrajectoryStore = trajectoryStore ?? null;
        this._reaCompletionPolicy = completionPolicy;
        this._reaVerifiers = Array.isArray(verifiers) ? verifiers : null;
        return this;
    }

    /** @returns {{state: Object, records: Array<Object>, pendingApprovals: Array<Object>}|null} */
    getLastReaRun() { return this._lastReaRun ?? null; }

    /**
     * Persists the current conversation row + AgentContext. No-op when no
     * store is attached.
     * @returns {Promise<this>}
     */
    async saveCheckpoint() { await runtime.saveSessionCheckpoint({ session: this }); return this; }

    /**
     * Branches the current thread: the stored checkpoint is copied under a new
     * thread id, leaving this thread untouched. The branch can be loaded (or
     * continued) like any other checkpoint.
     *
     * @param {{newThreadId: string, overwrite?: boolean}} arg0
     * @returns {Promise<Object|null>} the forked checkpoint.
     */
    async forkCheckpoint({ newThreadId, overwrite = false }) { return runtime.forkSessionCheckpoint({ session: this, newThreadId, overwrite }); }

    /**
     * Loads the checkpoint and restores it onto this session (messages land
     * in `_lastStepMessages` so inherit:'history' delegation sees them; the
     * AgentContext is REHYDRATED — a raw JSON restore would break every
     * toModelBlock() consumer).
     * @returns {Promise<import('./chat-runtime.mjs').LoadedCheckpoint|null>} the checkpoint, or null when absent.
     */
    async loadCheckpoint() { return runtime.loadSessionCheckpoint({ session: this }); }

    /**
     * Puts a message into the session's inbox from outside the run — typically
     * a host injecting a user message while a turn is already in flight.
     *
     * `delivery: 'steer'` (the default here) reaches the model at the next step
     * boundary of the running turn. `delivery: 'queue'` does not interrupt the
     * step that is running, but it DOES become the next turn of the same run, so
     * `run()` answers it before returning — a one-shot caller never has to call
     * `run()` again for a message the user already sent. A row enqueued without
     * a delivery (a background delegation result) is the one that waits for the
     * next run. A steer claimed by a turn that then fails is put back, so
     * delivery is at-least-once.
     *
     * Enqueueing the same row twice is a no-op: a host that retries a request
     * must not turn one message into two.
     * @param {{input: string|Object, delivery?: 'steer'|'queue'}} arg0 - the text or an already-built row, and its urgency
     * @returns {Object|null} the row that was enqueued, or null when `input` is not a row
     */
    enqueueInput({ input, delivery = 'steer' }) { return runtime.enqueueSessionInput({ session: this, input, delivery }); }

    /**
     * The messages still waiting on the inbox, in delivery order: what a host
     * renders as the pending queue beside the composer. A turn in flight has
     * already claimed its steers, so they are not here.
     * @returns {Array<Object>} a snapshot; mutating it does not change the queue
     */
    getPendingInputs() { return listInboxRows({ session: this }); }

    /**
     * Withdraws one pending message before a turn claims it. Pass the row
     * `enqueueInput` returned, or its `merciId`. Returns null when the message is
     * not pending any more (already claimed, delivered, or never queued).
     * @param {{input: Object|string}} arg0
     * @returns {Object|null} the removed row
     */
    cancelInput({ input }) { return runtime.cancelSessionInput({ session: this, input }); }

    /**
     * Switches a pending message between `steer` (deliver inside the running
     * turn) and `queue` (deliver at the next turn) — the toggle a queue panel
     * offers. Returns null when the message is no longer pending.
     * @param {{input: Object|string, delivery: 'steer'|'queue'}} arg0
     * @returns {Object|null} the pending row
     */
    setInputDelivery({ input, delivery }) { return runtime.setSessionInputDelivery({ session: this, input, delivery }); }

    /**
     * Whether a `run()`/`drainInbox()` is in flight on this session. A host uses
     * it to choose between running now and enqueueing; `run()` itself refuses a
     * second concurrent run with `MERCI-CONCURRENT-RUN-ERR`.
     * @returns {boolean}
     */
    isRunning() { return this._runInFlight === true; }

    /**
     * Runs the queue without inventing a prompt, the way a host's idle
     * dispatcher does: every message the user submitted is answered, one queued
     * message per turn (any steers ride that turn), until the inbox is empty or
     * `maxInboxTurns` is spent. A background delegation result waiting on the
     * inbox rides the turn too — a drain IS the "next turn" SP3 promises it.
     *
     * Returns null when there is nothing to run (no model call, no events), so a
     * host can call it on every idle transition. A message that lands while the
     * drain is working is picked up by the next iteration, so the returned
     * `answers` is per turn, in delivery order.
     *
     * It is safe to call from several workers: when an inbox store is configured,
     * the drain leases the thread (the scheduler's O_EXCL claim file, stale
     * reclaim and heartbeat) and returns `{ skipped: 'lease' }` instead of racing
     * another drainer. With live background subagents it waits (bounded by
     * `backgroundTimeoutMs`) and returns `{ skipped: 'background' }` rather than
     * answering the queue into a tree that is still working.
     * @param {{options?: LoopOptions}} [arg0]
     * @returns {Promise<{answers: Array<{inboxId: string|null, text: string}>, text: string, skipped?: 'background'|'lease'}|null>}
     */
    async drainInbox({ options = {} } = {}) { return inbox.drainSessionInbox({ session: this, options }); }

    /**
     * Whether a background subagent THIS session started is still running.
     *
     * A foreground delegation blocks the run itself (`isRunning()`), so only the
     * detached ones matter here: the spawn registry deletes a background task
     * from its live map the moment it settles, and the spawn record names the
     * session that started it. A descendant's work implies a live top-level
     * background record, so the chain is covered without walking it.
     * @returns {boolean}
     */
    hasLiveBackgroundWork() { return inbox.hasLiveSessionBackgroundWork({ session: this }); }

    /**
     * Waits until every background subagent this session started has settled.
     * The drain calls this so a queued message is not answered into a parent that
     * is still waiting on its own children (OpenChamber's rule: the turn is only
     * over once no subagent runs).
     * @param {{timeoutMs?: number, recheckMs?: number}} [arg0] - `0` checks once and returns immediately
     * @returns {Promise<boolean>} true when nothing is running, false when the deadline passed first
     */
    async waitForBackgroundWork({ timeoutMs = LIMITS.inbox_background_wait_ms, recheckMs = LIMITS.inbox_background_recheck_ms } = {}) {
        return inbox.waitForSessionBackgroundWork({ session: this, timeoutMs, recheckMs });
    }

    /** @returns {string} */
    _inboxLeaseOwner() { return inbox.createInboxLeaseOwner(); }

    /** @param {{name: string, payload: Record<string, unknown>}} arg0 */
    _emitInboxEvent({ name, payload }) { return inbox.emitSessionInboxEvent({ session: this, name, payload }); }

    /** @returns {string|null} */
    _inboxKey() { return inbox.sessionInboxKey({ session: this }); }

    /**
     * Loads the durable inbox once. Stored rows go BEFORE anything enqueued
     * while the load was in flight (they are older), and a row already in
     * memory is not duplicated by its `merciId`.
     * @returns {Promise<Array<Object>>} the pending rows after the merge
     */
    async loadInbox() { return inbox.loadSessionInbox({ session: this }); }

    /** @returns {void} */
    _scheduleInboxPersist() { return inbox.scheduleSessionInboxPersist({ session: this }); }

    /** @returns {Promise<void>} */
    async _flushInbox() { return inbox.flushSessionInbox({ session: this }); }

    /**
     * Runs the agent once, or over a streamed input.
     *
     * `initialInput` is a prompt string, a message history, or an **async
     * iterable**: every chunk of the iterable becomes the next user turn of the
     * same conversation, so the caller can feed the agent while it is already
     * working, and the answer of the last turn is returned.
     *
     * A `steer` or `queue` row a host enqueued with `enqueueInput` while this run
     * was working becomes another turn of this SAME run (never a promise that
     * waits for a call that may never come), so the returned string is the answer
     * to the last of them. That holds for a message that lands between the loop's
     * last turn boundary and this promise resolving too: the run claims it before
     * returning. `maxInboxTurns` caps how many such turns one run may add
     * (default `MERCI_LIMIT_MAX_INBOX_TURNS`); past the cap the rows stay pending
     * and visible, and the run returns the answer it has.
     *
     * `options` carries the run knobs (`maxIterations`, `signal`, `onEvent`,
     * `followUp`, `compaction`, `retryPolicy`, …). `retryPolicy` enables a
     * run-level retry on mid-run failures, resuming from the last
     * completed step; defaults to the session's withRetryPolicy policy (no retry by default).
     * @param {{initialInput: string|Array<Object>|AsyncIterable<string|Object>, options?: LoopOptions}} arg0
     * @returns {Promise<string>}
     */
    async run({ initialInput, options = {} }) { return runtime.runSession({ session: this, initialInput, options }); }

    /** @param {{pending: number}} arg0 */
    _warnInboxExhausted({ pending }) { runtime.warnSessionInboxExhausted({ session: this, pending }); }

    /**
     * The last attempted run in one object: the deliverable `run()` returned,
     * the final message rows, the usage, citations, and sources the `RUN_END`
     * event carries, and the run's outcome.
     *
     * `run()` keeps its string return for compatibility, so the outcome is read
     * here: `finishReason` (`stop` / `length` / `premature_end` / `empty` /
     * `schema` / `content_filtered` / `max_turns` / `budget` / `error` /
     * `aborted`), `truncated` + `truncatedBy`, `contentFiltered`, and
     * `fallbackKind` (`max_iterations` / `empty` / `schema` / `filtered`, or
     * null) for an answer that is an SDK sentinel rather than model text.
     *
     * This is the supported way to read what a run produced: the rows used to
     * be reachable only through the internal `_lastStepMessages`, and the
     * metadata only through `onEvent`, so a host that needed both read a
     * private field.
     * @returns {import('./chat-runtime.mjs').LastRunSummary}
     */
    getLastRun() { return runtime.getSessionLastRun({ session: this }); }

    /** @param {{initialInput: string|Array<Object>, options?: LoopOptions}} arg0 @returns {Promise<string>} */
    async _runOnce({ initialInput, options = {} }) { return runtime.runSessionOnce({ session: this, initialInput, options }); }

    /** @param {{input: AsyncIterable<string|Object>, options?: LoopOptions}} arg0 @returns {Promise<string>} */
    async _runStreamed({ input, options = {} }) { return runtime.runSessionStreamed({ session: this, input, options }); }
}
