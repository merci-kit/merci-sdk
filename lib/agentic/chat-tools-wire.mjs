// @ts-check
/**
 * @file Chat session builder state initialization, agent/plan/system-message setup, tool wiring, and policy configuration.
 * @version 0.12.0
 */
import { createRequire } from 'node:module';

import { isToolPermitted, matchesGlob, normalizePermissionRules } from './permissions.mjs';
import { createGuardrails } from './guardrails.mjs';
import { CompositeApiObserver } from '../support/api-observer.mjs';
import { InactivityTimeoutPolicy } from '../support/stream-timeout.mjs';
import { sdkError, sdkWarn, emitParameterWarning } from '../support/utils.mjs';
import { createTaskTool, TASK_TOOL_NAME } from './task.mjs';
import { AgentContext } from './agent-context.mjs';
import { normalizeObjectivePolicy, emitObjectiveLintWarnings } from './objective.mjs';
import { ATTEMPT_LEDGER, ensureBudgetPool, syncBudgetPoolCaps } from './budget-pool.mjs';
import { createPlanExitTool, AGENT_PLAN, AGENT_EXECUTE, isToolAllowed } from './plan/component.mjs';
import { warnRefusedSpecKeys } from '../messaging/unified-parameter.mjs';
import {
    DEFAULT_SYSTEM_PROMPT,
    CAPABILITY,
    DEFAULT_PRELOAD,
    TOOL_SEARCH_TOOL_NAME
} from '../core/constants/index.mjs';
import { LIMITS } from '../core/limit-config.mjs';
import { AbstractMethodError, ConfigurationError } from '../core/errors.mjs';
import { isBuiltIn } from '../core/builtin-brand.mjs';
import { EVENTS, stampEvent, emitEvent } from '../core/events.mjs';
import { toWireToolParameters } from '../support/json.mjs';
import { attachDecisionUsage } from './decision-usage.mjs';

const require = createRequire(import.meta.url);

/** @typedef {import('./chat-session-builder.mjs').ChatSessionBuilder} SessionBuilder */
/** @typedef {import('./chat-session-builder.mjs').TelemetryExporter} TelemetryExporter */
/** @typedef {string|null|Array<{text: string, cache?: boolean}>|{content?: string|null|Array<{text: string, cache?: boolean}>}} SystemMessageInput */
/** @typedef {import('../messaging/unified-parameter.mjs').Tool} Tool */

/**
 * Initializes all mutable builder state on a fresh `ChatSessionBuilder`
 * instance and registers the default task delegation tool.
 * @param {{session: SessionBuilder}} arg0
 * @returns {void}
 */
export function initBuilderState({ session }) {
    session._explicitSessionId = null;
    session._journal = null;
    session._compaction = null;
    session._userSystemMessage = null;
    session._sdkDescriptor = null;
    session._announcedParts = [];
    session._activatedCaps = new Set();
    session._parameters = {};
    session._memoryManager = null;
    session._memoryClient = null;
    session._toolsStore = [];
    session._workspace = null;
    session._activatedDeferredTools = new Set();
    session._toolSearchTool = null;
    session._skillToolsStore = [];
    session._approvalPolicy = null;
    session._budget = null;
    session._decisionGate = null;
    session._retryPolicy = null;
    session._toolAllowlists = undefined;
    session._totalTimeoutMs = undefined;
    session._apiObserver = undefined;
    session._streamTimeoutPolicy = undefined;
    session._circuitBreaker = undefined;
    session._headerTimeoutMs = undefined;
    session._toolTimeoutMs = LIMITS.tool_timeout_ms || null;
    session._maxParallelTools = LIMITS.max_parallel_tools || null;
    session._permissionRules = { allow: [], deny: [], mode: 'default' };
    session._guardrails = null;
    session._telemetryExporter = null;
    session._telemetryDetach = null;
    session._objectivePassWarned = false;
    session._vendorClient = null;
    session._capabilityTools = new Map();
    session._registerCapabilityTools({
        capId: CAPABILITY.TASK,
        tools: [createTaskTool({ session: /** @type {import('./task.mjs').TaskSession} */ (/** @type {unknown} */ (session)) })]
    });
    session._skillsLibrary = null;
    session._skillsPreload = DEFAULT_PRELOAD;
    session._memoryComponent = null;
    session._memoryPreload = DEFAULT_PRELOAD;
    session._extraStepComponents = [];
    session._contextProcessors = [];
    session._hooks = null;
    session._todoComponent = null;
    session._todoPreload = DEFAULT_PRELOAD;
    session._webSearchComponent = null;
    session._webScrapeComponent = null;
    // m18: the web capabilities' per-step block is preload-configurable. The
    // default stays on — that is the documented behaviour — but `preload:
    // false` now keeps the tool and drops the block.
    session._webSearchPreload = true;
    session._webScrapePreload = true;
    session._browserPreload = true;
    session._browserComponent = null;
    session._agent = null;
    session._agentPrev = null;
    session._agentRules = null;
    session._planTools = [];
    session._planExitTool = null;
    session._planExitCoordinator = null;
    session._planExitGateId = null;
    session._planExitRequested = false;
    session._planHandoff = false;
    session._autoContext = null;
    session.eventEmitter = null;
    session.client = undefined;
    session._taskDepth = undefined;
    session._taskAgents = undefined;
    session._taskMaxDepth = undefined;
    session._taskMaxDepthDeclared = undefined;
    session.provider = undefined;
    session.standard = undefined;
    session.model = undefined;
    session.protocol = undefined;
    session._sessionRunCtx = undefined;
    session._lastStepMessages = undefined;
    session._agentContext = null;
}

/**
 * Switches the active agent identity and updates the agent rule map.
 * @param {{session: SessionBuilder, name: string, rules: Record<string, string>}} arg0
 * @returns {void}
 */
export function setAgent({ session, name, rules }) {
    const prev = session.agent;
    if (prev !== name) {
        session._agentPrev = session._agent;
        session._agent = name;
        if (session.eventEmitter?.emit) {
            session.eventEmitter.emit(EVENTS.CLIENT.AGENT_CHANGED, stampEvent({ name: EVENTS.CLIENT.AGENT_CHANGED, payload: { from: prev, to: name } }));
        }
    }
    session._agentRules = rules;
}

/**
 * Enters plan mode on the session, initializing todos, plan_exit tool, and HITL coordinator.
 * @param {{session: SessionBuilder, options?: {store?: Map<string, import('./todos/component.mjs').TodoTask>|null, filePath?: string|null, approvalTimeoutMs?: number, rules?: Record<string, string>}}} arg0
 * @returns {void}
 */
export function configurePlan({ session, options = {} }) {
    if (!session._todoComponent) {
        session.withTodos({ store: options.store ?? new Map(), options: { filePath: options.filePath ?? null } });
    }
    session._planExitTool = /** @type {Tool} */ (createPlanExitTool({ session: /** @type {import('./plan/component.mjs').PlanSession} */ (session) }));
    const { ApprovalCoordinator } = require('./planning/approval.mjs');
    session._planExitCoordinator = new ApprovalCoordinator({ timeoutMs: options.approvalTimeoutMs });
    session._setAgent({ name: AGENT_PLAN, rules: { ...(options.rules ?? {}) } });
}

/**
 * Enters execute mode on the session.
 * @param {{session: SessionBuilder, options?: {rules?: Record<string, string>}}} arg0
 * @returns {void}
 */
export function configureExecute({ session, options = {} }) {
    session._setAgent({ name: AGENT_EXECUTE, rules: { '*': 'allow', ...(options.rules ?? {}) } });
}

/**
 * Sets the explicit tool list permitted during plan mode.
 * @param {{session: SessionBuilder, tools: Array<Object>}} arg0
 * @returns {void}
 */
export function configurePlanTools({ session, tools }) {
    session._planTools = /** @type {Array<Tool>} */ ((Array.isArray(tools) ? tools : []).filter(Boolean));
}

/**
 * Resolves (or pre-resolves) the session's plan-exit approval gate.
 * @param {{session: SessionBuilder, approved?: boolean, details?: Record<string, unknown>, gateId?: string|null}} arg0
 * @returns {void}
 */
export function approveSessionPlanExit({ session, approved = true, details = {}, gateId = null }) {
    if (gateId !== null && session._planExitGateId !== null && gateId !== session._planExitGateId) return;
    // A served gate refuses a late duplicate, but the next plan_exit's
    // approval may legitimately arrive first. Rotate only when no gate is
    // waiting or buffered and the last one was served normally (not a
    // timeout/abort), so the pre-resolution targets the next gate.
    const current = session._planExitCoordinator;
    if (current && !current._pending && !current._waitPromise && !current.timedOut && !current._aborted) {
        const { ApprovalCoordinator } = require('./planning/approval.mjs');
        session._planExitCoordinator = new ApprovalCoordinator({ timeoutMs: current.timeoutMs });
    }
    session._planExitCoordinator?.resolve({ approved, details });
}

/**
 * Configures automatic environment and project-instructions context discovery.
 * @param {{session: SessionBuilder, options?: {root?: string, env?: boolean, instructions?: boolean, stopAt?: string}}} arg0
 * @returns {void}
 */
export function configureAutoContext({ session, options = {} }) {
    session._autoContext = {
        root: options.root ?? process.cwd(),
        env: options.env !== false,
        instructions: options.instructions !== false,
        stopAt: options.stopAt,
    };
}

/**
 * Validates and stores the user system message (string, split block array, or wrapper object).
 * @param {{session: SessionBuilder, content: SystemMessageInput}} arg0
 * @returns {void}
 */
export function configureSystemMessage({ session, content }) {
    if (content !== null && typeof content === 'object' && !Array.isArray(content)) {
        if (!Object.prototype.hasOwnProperty.call(content, 'content')) {
            throw new ConfigurationError({ message: 'withSystemMessage: an object must carry a `content` string or block array.', options: { option: 'withSystemMessage' } });
        }
        const inner = content.content;
        if (inner === null) { session.withSystemMessage(null); return; }
        if (typeof inner !== 'string' && !Array.isArray(inner)) {
            throw new ConfigurationError({ message: 'withSystemMessage: `content` must be a string or an array of {text, cache?} blocks.', options: { option: 'withSystemMessage' } });
        }
        if (Array.isArray(inner) && !inner.every((b) => b && typeof b === 'object' && typeof b.text === 'string')) {
            throw new ConfigurationError({ message: 'withSystemMessage: every `content` block must be {text: string, cache?: boolean}.', options: { option: 'withSystemMessage' } });
        }
        session.withSystemMessage(inner);
        return;
    }
    // SP6: `string` keeps the historical behaviour; an array is a split
    // system — a cacheable role template plus a per-spawn adaptation.
    if (Array.isArray(content)) {
        session._userSystemBlocks = content
            .map((b) => ({
                text: String(b?.text ?? ''),
                ...(b?.cache === false ? { cache: false } : {}),
            }))
            .filter((b) => b.text.length > 0);
        session._userSystemMessage = null;
        return;
    }
    session._userSystemBlocks = null;
    session._userSystemMessage = content;
}

/**
 * Sets or clears the SDK descriptor prefix in the system message.
 * @param {{session: SessionBuilder, args?: Array<string|null|undefined>}} arg0
 * @returns {void}
 */
export function configureSDKDescriptorMessage({ session, args = [] }) {
    if (args.length === 0) {
        session._sdkDescriptor = DEFAULT_SYSTEM_PROMPT;
        return;
    }
    const content = args[0];
    if (content === null || content === undefined || content === '') {
        session._sdkDescriptor = null;
        emitParameterWarning({ emitter: session.eventEmitter, model: session.model, parameter: 'withSDKDescriptorMessage', provider: session.provider, standard: session.standard, message: 'Empty SDK descriptor ignored — no descriptor will be injected. Call with no argument for the default descriptor, or pass a non-empty string.' });
        sdkError({ prefix: 'CHAT-SESSION', args: ['withSDKDescriptorMessage() called with an empty value; no SDK descriptor will be injected.'] });
        return;
    }
    session._sdkDescriptor = content;
}

/**
 * Converts a tool's Zod `parameters` to plain JSON Schema at ingestion and
 * surfaces any problem as a `parameter_warning`.
 * @param {{session: SessionBuilder, tool: Tool|string}} arg0
 * @returns {Tool}
 */
export function toWireTool({ session, tool }) {
    return toWireToolParameters({
        tool: /** @type {Tool} */ (tool),
        onWarn: ({ message }) => emitParameterWarning({
            emitter: session.eventEmitter,
            model: session.model,
            parameter: 'tool.parameters',
            message,
            provider: session.provider,
            standard: session.standard
        })
    });
}

/**
 * Converts each tool at ingestion and appends it; a tool of the same name is
 * replaced in place unless it is a branded built-in or `replace` is false.
 * @param {{session: SessionBuilder, tools: Array<Tool|string|null|undefined>|null, replace?: boolean}} arg0
 * @returns {void}
 */
export function appendTools({ session, tools, replace = true }) {
    const list = /** @type {Array<Tool|string>} */ ((Array.isArray(tools) ? tools : []).filter(Boolean));
    for (const tool of list) {
        const wire = session._toWireTool({ tool });
        const name = wire?.name;
        const at = typeof name === 'string' ? session._toolsStore.findIndex((entry) => entry?.name === name) : -1;
        if (at >= 0) {
            if (isBuiltIn({ tool: session._toolsStore[at] }) && !isBuiltIn({ tool: wire })) {
                throw new ConfigurationError({
                    message: `Tool "${String(name)}" is a built-in and cannot be replaced by a non-built-in tool.`,
                    options: { option: 'tools' }
                });
            }
            if (!replace) {
                throw new ConfigurationError({
                    message: `Tool "${String(name)}" is already registered; refusing to replace it.`,
                    options: { option: 'tools' }
                });
            }
            session._toolsStore[at] = wire;
        } else session._toolsStore.push(wire);
    }
}

/**
 * Computes the effective permitted tool list for the session (plan mode vs
 * execute mode, capability tools, allowlist layers, permissions, delegation
 * visibility, roster annotation, and deferred `tool_search`).
 * @param {{session: SessionBuilder}} arg0
 * @returns {Array<Tool>}
 */
export function buildToolsList({ session }) {
    const canDelegate = session._canDelegate();
    const { allow, deny } = session._permissionRules;

    // wave 5 — `handoff.tools` composes ON TOP of the permission rules: the
    // child can never gain what the parent denied, and an empty list denies
    // everything (`[]` is not "unset").
    const allowlists = Array.isArray(session._toolAllowlists) ? session._toolAllowlists : null;
    /** @param {Array<Tool>} list @returns {Array<Tool>} */
    const permitted = (list) => session._withTaskRoster({
        list: (allowlists
            // Every layer must admit the tool, so an inherited scope cannot be
            // widened by a later one (wave 5: nested delegation).
            ? list.filter((t) => typeof t?.name === 'string' && allowlists.every((layer) => layer.some((pattern) => matchesGlob({ name: /** @type {string} */ (t.name), pattern }))))
            : list
        ).filter((t) => typeof t?.name === 'string' && isToolPermitted({ name: t.name, allow, deny }))
    });

    /** @param {{list: Array<Tool>}} arg0 @returns {Array<Tool>} */
    const visible = ({ list }) => (canDelegate ? list : list.filter((t) => t?.name !== TASK_TOOL_NAME));

    if (session._agent === AGENT_PLAN) {
        /** @type {Array<Tool>} */
        const caps = [
            ...(session._capabilityTools.get(CAPABILITY.TODOS) ?? []),
            ...(session._capabilityTools.get(CAPABILITY.TASK) ?? []),
            ...(session._planExitTool ? [session._planExitTool] : [])
        ];
        const capNames = new Set(caps.map((t) => t && t.name).filter(Boolean));
        /** @type {Array<Tool>} */
        const candidates = [
            ...session._planTools.filter((t) => !(t && t.name && capNames.has(t.name))),
            ...caps
        ];
        /** @type {Record<string, string>} */
        const rules = { '*': 'deny', ...(session._agentRules ?? {}) };
        for (const t of candidates) {
            if (t && t.name && rules[t.name] === undefined) rules[t.name] = 'allow';
        }
        return session._withToolSearch({ list: permitted(visible({ list: candidates.filter((t) => isToolAllowed({ name: t?.name ?? null, rules })) })) });
    }
    if (!session._capabilityTools || session._capabilityTools.size === 0) {
        return session._withToolSearch({ list: permitted([...session._toolsStore, ...session._skillToolsStore]) });
    }
    /** @type {Set<string>} */
    const names = new Set();
    for (const list of session._capabilityTools.values()) {
        for (const t of list) {
            if (t && t.name) names.add(t.name);
        }
    }
    /** @type {Array<Tool>} */
    const all = [
        ...session._toolsStore.filter((t) => !(t && t.name && names.has(t.name))),
        ...session._skillToolsStore.filter((t) => !(t && t.name && names.has(t.name))),
        ...[...session._capabilityTools.values()].flat(),
    ];
    return session._withToolSearch({
        list: permitted(visible({
            list: session._agentRules
                ? all.filter((t) => isToolAllowed({ name: typeof t === 'string' ? t : (t?.name ?? null), rules: session._agentRules ?? {} }))
                : all
        }))
    });
}

/**
 * Appends `tool_search` when the permitted list carries a deferred tool.
 * It is added after permissions, so a session allowed to use deferred tools
 * can always discover them; with nothing deferred the list is unchanged.
 * @param {{session: SessionBuilder, list: Array<Tool>}} arg0
 * @returns {Array<Tool>}
 */
export function withToolSearch({ session, list }) {
    if (!list.some((t) => t?.deferLoading === true)) return list;
    if (!session._toolSearchTool) {
        session._toolSearchTool = {
            name: TOOL_SEARCH_TOOL_NAME,
            description: 'Search the tools that are not loaded in this request. Call it before using a tool that is not in the current list; matches are loaded for the next turn.',
            parameters: {
                type: 'object',
                properties: { query: { type: 'string', description: 'Words to match against a tool name or description.' } },
                required: ['query'],
            },
            /** @param {{args?: {query?: unknown}}} arg0 */
            execute: async ({ args }) => {
                const terms = String(args?.query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
                // Read the live list: the deferred set can change between turns.
                const matches = session._tools.filter((t) => typeof t?.name === 'string' && t.deferLoading === true
                    && terms.every((term) => `${t.name} ${t.description ?? ''}`.toLowerCase().includes(term)));
                const found = matches.slice(0, LIMITS.tool_search_max_results);
                for (const t of found) if (typeof t.name === 'string') session._activatedDeferredTools.add(t.name);
                return {
                    success: true,
                    result: {
                        tools: found.map((t) => ({ name: t.name, description: t.description ?? '' })),
                        ...(matches.length > found.length ? { note: `Showing ${found.length} of ${matches.length} matches; refine the query.` } : {}),
                        ...(found.length === 0 ? { note: 'No deferred tool matched.' } : {}),
                    },
                };
            },
        };
    }
    return [...list, session._toolSearchTool];
}

/**
 * Returns the tools sent with one request: every permitted tool except a
 * deferred one that `tool_search` has not activated.
 * @param {{session: SessionBuilder}} arg0
 * @returns {Array<Tool>}
 */
export function requestTools({ session }) {
    const all = session._tools;
    if (!all.some((t) => t?.deferLoading === true)) return all;
    return all.filter((t) => t?.deferLoading !== true || (typeof t.name === 'string' && session._activatedDeferredTools.has(t.name)));
}

/**
 * Configures the session-lifetime token/USD budget and syncs the budget pool.
 * @param {{session: SessionBuilder, budget?: {maxTotalTokens?: number, maxBudgetUsd?: number}|null}} arg0
 * @returns {void}
 */
export function configureBudget({ session, budget }) {
    const maxTotalTokens = Number(budget?.maxTotalTokens);
    const maxBudgetUsd = Number(budget?.maxBudgetUsd);
    const tokens = Number.isFinite(maxTotalTokens) && maxTotalTokens > 0 ? { maxTotalTokens } : null;
    const usd = Number.isFinite(maxBudgetUsd) && maxBudgetUsd > 0 ? { maxBudgetUsd } : null;
    session._budget = tokens || usd ? { ...(tokens ?? {}), ...(usd ?? {}) } : null;
    const borrowed = session._budgetPool;
    if (session._budget && borrowed && /** @type {Record<symbol, unknown>} */ (/** @type {unknown} */ (borrowed))[ATTEMPT_LEDGER]) {
        // A budget applied after joining must bound this unit's subtree; the
        // attempt ledger itself stays cap-less.
        delete session._budgetPool;
        ensureBudgetPool({ session, parent: borrowed });
    } else {
        // D12: only the pool's owner may move the tree's cap.
        syncBudgetPoolCaps({ session });
    }
}

/**
 * Configures chunk, first-chunk, and total timeouts on the session.
 * @param {{session: SessionBuilder, timeout: number|{chunkMs?: number, firstChunkMs?: number, totalMs?: number}}} arg0
 * @returns {void}
 */
export function configureTimeout({ session, timeout }) {
    const spec = typeof timeout === 'number' ? { chunkMs: timeout } : (timeout ?? {});
    const chunkRaw = Number(spec.chunkMs);
    const chunkMs = Number.isFinite(chunkRaw) && chunkRaw > 0 ? chunkRaw : undefined;
    const firstRaw = Number(spec.firstChunkMs);
    const firstChunkMs = Number.isFinite(firstRaw) && firstRaw > 0 ? firstRaw : 0;
    session._streamTimeoutPolicy = new InactivityTimeoutPolicy({
        ...(chunkMs !== undefined ? { timeoutMs: chunkMs } : {}),
        firstChunkMs,
    });
    const totalRaw = Number(spec.totalMs);
    session._totalTimeoutMs = Number.isFinite(totalRaw) && totalRaw > 0 ? totalRaw : 0;
    if (firstChunkMs > 0) session._headerTimeoutMs = firstChunkMs;
}

/**
 * Attaches a telemetry exporter to the session's observer and event emitter.
 * @param {{session: SessionBuilder, exporter: TelemetryExporter, observer?: boolean}} arg0
 * @returns {void}
 */
export function configureTelemetry({ session, exporter, observer = true }) {
    if (!exporter) return;
    session._telemetryExporter = exporter;
    if (observer && typeof exporter.onRequest === 'function') {
        // The composite takes the observer contract; the session's own view and a telemetry
        // exporter are structural (`onRequest` as a plain Function), so they meet here.
        // The exporter goes first: it must be observing before the default observer emits
        // api_request, or that event would land on the run instead of the call.
        const observers = /** @type {Array<import('../support/api-observer.mjs').ApiObserver>} */ (
            /** @type {unknown} */ ([exporter, session._apiObserver].filter(Boolean))
        );
        session._apiObserver = new CompositeApiObserver({ observers });
    }
    if (typeof exporter.attach === 'function' && session.eventEmitter) {
        session._telemetryDetach = exporter.attach({ emitter: session.eventEmitter });
    }
}

/**
 * Validates and merges object-form vendor parameters onto the session.
 * @param {{session: SessionBuilder, params: Object|Function}} arg0
 * @returns {void}
 */
export function configureParameters({ session, params }) {
    if (typeof params === 'function') {
        throw new AbstractMethodError({ message: 'AbstractChatSession.withParameters: function form requires a standard override.' });
    }
    if (params && typeof params === 'object') {
        // No translator runs here, so a key this standard refuses would be
        // stored silently; warn like the fluent builder does.
        warnRefusedSpecKeys({ standard: session.standard, spec: /** @type {Record<string, unknown>} */ (params), eventEmitter: session.eventEmitter, model: session.model, provider: session.provider });
        session._parameters = { ...session._parameters, ...params };
    }
}

/**
 * Sets the session's objective context and normalizes its objective policy.
 * @param {{session: SessionBuilder, ctx: AgentContext|string, options?: Object}} arg0
 * @returns {void}
 */
export function configureObjective({ session, ctx, options = {} }) {
    session._agentContext = typeof ctx === 'string' ? AgentContext.fromObjective({ objective: ctx }) : ctx;
    if (session._agentContext) session._agentContext.objectivePolicy = normalizeObjectivePolicy({ opts: options });
    emitObjectiveLintWarnings({ session });
}

/**
 * Replaces the session's tool store and clears any prior workspace binding.
 * @param {{session: SessionBuilder, tools: Array<Tool|string|null|undefined>|null}} arg0
 * @returns {void}
 */
export function configureTools({ session, tools }) {
    const list = /** @type {Array<Tool|string>} */ ((Array.isArray(tools) ? tools : []).filter(Boolean));
    session._toolsStore = list.map((t) => session._toWireTool({ tool: t }));
    // A whole-list replacement drops the workspace binding it was appended to.
    session._workspace = null;
}

/**
 * Installs or clears the session's System One decision gate.
 * @param {{session: SessionBuilder, gate?: import('./decision-gate.mjs').DecisionGate|null}} arg0
 * @returns {void}
 */
export function configureDecisionGate({ session, gate = null }) {
    session._decisionGate = gate ? attachDecisionUsage({ session, gate }) : null;
}

/**
 * Installs guardrails on the session.
 * @param {{session: SessionBuilder, rules?: Array<import('./guardrails.mjs').GuardrailRule>}} arg0
 * @returns {void}
 */
export function configureGuardrails({ session, rules = [] }) {
    session._guardrails = createGuardrails({ rules });
}

/**
 * Normalizes and stores the session tool permission policy, warning on bypass mode.
 * @param {{session: SessionBuilder, allow?: string[], deny?: string[], mode?: 'default'|'acceptEdits'|'bypassPermissions'}} arg0
 * @returns {void}
 */
export function configurePermissions({ session, allow = [], deny = [], mode = 'default' }) {
    session._permissionRules = normalizePermissionRules({ rules: { allow, deny, mode } });
    if (session._permissionRules.mode === 'bypassPermissions') {
        const message = 'bypassPermissions approves every gated tool without asking — use it only in a trusted environment.';
        sdkWarn({ prefix: 'PERMISSIONS', args: [message] });
        emitEvent({ emitter: session.eventEmitter, name: EVENTS.PERMISSIONS.BYPASS, payload: { mode: 'bypassPermissions' } });
    }
}

/**
 * Adds a session-local tool allowlist layer.
 * @param {{session: SessionBuilder, patterns?: string[]|null}} arg0
 * @returns {void}
 */
export function configureToolAllowlist({ session, patterns = [] }) {
    if (patterns == null) return;
    const layer = Array.isArray(patterns) ? patterns.filter((p) => typeof p === 'string') : [];
    session._toolAllowlists = [...(Array.isArray(session._toolAllowlists) ? session._toolAllowlists : []), layer];
}

/**
 * Configures the default per-tool timeout on the session.
 * @param {{session: SessionBuilder, ms?: number}} arg0
 * @returns {void}
 */
export function configureToolTimeout({ session, ms = LIMITS.tool_timeout_ms }) {
    const value = Number(ms);
    session._toolTimeoutMs = Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * Configures the max concurrent tool calls per turn on the session.
 * @param {{session: SessionBuilder, max: number|null}} arg0
 * @returns {void}
 */
export function configureMaxParallelTools({ session, max }) {
    const value = Number(max);
    session._maxParallelTools = Number.isInteger(value) && value > 0 ? value : null;
}

/**
 * Registers a user context processor on the session.
 * @param {{session: SessionBuilder, name?: string, order?: number, process: Function}} arg0
 * @returns {void}
 */
export function configureContextProcessor({ session, name, order = 0, process }) {
    if (typeof process !== 'function') {
        throw new ConfigurationError({ message: 'withContextProcessor: process must be a function', options: { option: 'process' } });
    }
    session._contextProcessors.push({ name, order: Number(order) || 0, process });
}

/**
 * Attaches an async hook registry to the session.
 * @param {{session: SessionBuilder, hooks: import('../core/hooks.mjs').HookRegistry}} arg0
 * @returns {void}
 */
export function configureHooks({ session, hooks }) {
    if (!hooks || typeof hooks.runWaterfall !== 'function' || typeof hooks.runSerial !== 'function') {
        throw new ConfigurationError({ message: 'withHooks: hooks must be a HookRegistry (from createHooks())', options: { option: 'hooks' } });
    }
    session._hooks = hooks;
}

/**
 * Enables prompt caching breakpoints on the session.
 * @param {{session: SessionBuilder, points?: number, type?: string, ttl?: string}} arg0
 * @returns {void}
 */
export function configurePromptCache({ session, points = LIMITS.prompt_cache_points, type = 'ephemeral', ttl }) {
    const count = Number.isFinite(points) ? Math.max(1, Math.min(LIMITS.prompt_cache_points_max, Math.floor(points))) : LIMITS.prompt_cache_points;
    session._promptCache = {
        points: count,
        type: typeof type === 'string' && type ? type : 'ephemeral',
        ...(ttl ? { ttl: String(ttl) } : {}),
    };
}

/**
 * Warns when `withSessionStore({ threadId })` and `withInboxStore({ threadId })`
 * are configured with distinct thread IDs on the same session.
 * @param {{session: SessionBuilder}} arg0
 * @returns {void}
 */
export function warnIfInboxThreadDiverges({ session }) {
    if (session._threadId && session._inboxThreadId && session._threadId !== session._inboxThreadId) {
        const message = `Session store threadId '${session._threadId}' differs from inbox store threadId '${session._inboxThreadId}'; checkpoints and queued inputs will persist under separate keys.`;
        sdkWarn({ prefix: 'INBOX', args: [message] });
        emitEvent({
            emitter: session.eventEmitter ?? null,
            name: EVENTS.CLIENT.WARNING,
            payload: {
                code: 'INBOX_THREAD_MISMATCH',
                sessionThreadId: session._threadId,
                inboxThreadId: session._inboxThreadId,
                message,
            },
            runContext: session._sessionRunCtx ?? null,
        });
    }
}

/**
 * Attaches a durable inbox store to the session.
 * @param {{session: SessionBuilder, store?: import('./inbox-store.mjs').InboxStore, threadId?: string}} arg0
 * @returns {void}
 */
export function configureInboxStore({ session, store, threadId }) {
    if (!store || typeof store.load !== 'function' || typeof store.save !== 'function' || typeof store.clear !== 'function') {
        throw new ConfigurationError({
            message: 'withInboxStore requires a store with load/save/clear (InMemoryInboxStore or LocalFileInboxStore).',
            options: { option: 'withInboxStore' }
        });
    }
    session._inboxStore = store;
    session._inboxThreadId = threadId ?? null;
    warnIfInboxThreadDiverges({ session });
}
