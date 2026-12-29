// @ts-check
/**
 * @file Chat session capability wiring: workspace, delegation, memory, web, browser, knowledge, todos, skills, state machine.
 * @version 0.12.0
 */
import { createRequire } from 'node:module';

import { PERMISSION_MODES } from './permissions.mjs';
import { normalizeApproval } from './approval.mjs';
import { renderSubagentRoster, resolveDelegationMaxDepth, normalizeDelegationEnvelope } from './task.mjs';
import { getSpawnRegistry } from './spawn-registry.mjs';
import { createStateMachineTool } from './state-machine/machine.mjs';
import { MemoryManager } from './memory/manager.mjs';
import { MemoryComponent } from './memory/component.mjs';
import { ProviderMemoryEngine } from './memory/engine.mjs';
import { SkillsLibrary } from '../tools/skills.mjs';
import { TodoComponent } from './todos/component.mjs';
import { WebSearchComponent } from './websearch/component.mjs';
import { WebScrapeComponent } from './webscrape/component.mjs';
import { BrowserComponent } from './browser/component.mjs';
import { resolveSearchMode } from './websearch/engines.mjs';
import { resolveScrapeMode } from './webscrape/engines.mjs';
import { resolveBrowserMode } from './browser/engines.mjs';
import { normalizeInject } from './web-shared.mjs';
import { captureSessionPolicy } from './session-policy.mjs';
import {
    CAPABILITY,
    CAPABILITY_REGISTRY,
    DEFAULT_PRELOAD,
    WEB_SEARCH_TOOL_NAME,
    WEB_SEARCH_MODES,
    WEB_SCRAPE_TOOL_NAME,
    WEB_SCRAPE_MODES,
    BROWSER_TOOL_NAME,
    BROWSER_MODES,
    isNativeMode,
    ProviderType
} from '../core/constants/index.mjs';
import { LIMITS } from '../core/limit-config.mjs';
import { EVENTS, emitEvent } from '../core/events.mjs';
import { ConfigurationError } from '../core/errors.mjs';
import { emitParameterWarning, sdkWarn } from '../support/utils.mjs';

const require = createRequire(import.meta.url);
const DEFAULT_KNOWLEDGE_DIR = '.knowledge';

/** @type {Array<{ref: WeakRef<SessionBuilder>, sessionId: string|null}>} */
const activeDefaultKnowledgeSessions = [];

/**
 * Tracks live sessions using the default `.knowledge` directory and reports
 * whether another distinct live session is already registered on it.
 * @param {{session: SessionBuilder, sessionKey: string|null}} arg0
 * @returns {boolean}
 */
function registerDefaultKnowledgeSession({ session, sessionKey }) {
    let hasOther = false;
    let foundSelf = false;
    for (let i = activeDefaultKnowledgeSessions.length - 1; i >= 0; i--) {
        const entry = activeDefaultKnowledgeSessions[i];
        const live = entry.ref.deref();
        if (!live) {
            activeDefaultKnowledgeSessions.splice(i, 1);
            continue;
        }
        if (live === session) {
            entry.sessionId = sessionKey;
            foundSelf = true;
            continue;
        }
        if (sessionKey === null || entry.sessionId !== sessionKey) {
            hasOther = true;
        }
    }
    if (!foundSelf) {
        activeDefaultKnowledgeSessions.push({ ref: new WeakRef(session), sessionId: sessionKey });
    }
    return hasOther;
}

/** @typedef {import('./chat-session-builder.mjs').ChatSessionBuilder} SessionBuilder */
/** @typedef {import('./chat-session-builder.mjs').BuilderClient} BuilderClient */
/** @typedef {import('./chat-session-builder.mjs').MemoryClient} MemoryClient */
/** @typedef {import('./chat-session-builder.mjs').WebSearchOptions} WebSearchOptions */
/** @typedef {import('./chat-session-builder.mjs').WebCapConfig} WebCapConfig */
/** @typedef {import('../messaging/unified-parameter.mjs').Tool} Tool */
/** @typedef {import('../core/loadable.mjs').LoadableComponent} LoadableComponent */
/** @typedef {LoadableComponent & { config?: WebCapConfig, toWebSearchTool?: () => Tool|Object|null, toWebScrapeTool?: () => Tool|Object|null, toBrowserTool?: () => Tool|Object|null }} WebCapComponent */

/**
 * The `withWebScrape()` options.
 * @typedef {Object} WebScrapeOptions
 * @property {string} [mode]
 * @property {boolean} [force]
 * @property {number} [maxChars]
 * @property {number} [maxUrls]
 * @property {number} [maxUses]
 * @property {'text'|'markdown'} [format]
 * @property {number} [timeoutMs]
 * @property {string[]} [allowedDomains]
 * @property {string[]} [blockedDomains]
 * @property {boolean} [allowPrivateNetwork]
 * @property {boolean} [includeVendorMetadata]
 * @property {Object|null} [tavily]
 * @property {Object|null} [curl]
 * @property {Object} [component]
 * @property {Object|null} [inject]
 * @property {boolean} [preload]
 */

/**
 * The `withBrowser()` options.
 * @typedef {Object} BrowserOptions
 * @property {string} [mode]
 * @property {boolean} [force]
 * @property {string} [binaryPath]
 * @property {number} [maxChars]
 * @property {number} [maxUrls]
 * @property {'text'|'markdown'} [format]
 * @property {number} [timeoutMs]
 * @property {string[]} [allowedDomains]
 * @property {string[]} [blockedDomains]
 * @property {boolean} [allowPrivateNetwork]
 * @property {boolean} [allowUnpolicedObscura]
 * @property {boolean} [includeVendorMetadata]
 * @property {Object|null} [curl]
 * @property {Object|null} [obscura]
 * @property {string} [endpointURL]
 * @property {string} [screenshotDir]
 * @property {{endpointURL?: string, connect?: string|boolean|Function, screenshotDir?: string}|null} [playwright]
 * @property {Object} [component]
 * @property {Object|null} [inject]
 * @property {boolean} [preload]
 */

/**
 * The `withKnowledge()` options.
 * @typedef {Object} KnowledgeOptions
 * @property {string} [dir]
 * @property {'session'|'shared'} [scope]
 * @property {((arg0: {path: string, name: string}) => Promise<string>)|null} [extract] - turns a document without text (PDF, scan) into text
 * @property {string|object|null} [profile]
 * @property {boolean} [preload]
 * @property {Function|null} [embedder]
 * @property {import('./decision-gate.mjs').DecisionGate|null} [gate]
 * @property {'closed'|'open'} [gatePolicy]
 * @property {'auto'|'adopted'|null} [ontology] - structured data is always inspected
 *   and shaped; `'auto'` also shapes prose and wiki pages, `'adopted'` uses the reviewed shape.
 * @property {Array<string>} [surfaces]
 * @property {Record<string, unknown>|null} [seed]
 * @property {import('./knowledge/model.mjs').KnowledgeGraph|null} [graph]
 * @property {Record<string, string>|null} [sources]
 * @property {'asg'|'wiki'} [view]
 * @property {'read-only'|'read-write'} [access]
 * @property {boolean} [persist]
 * @property {import('./knowledge/query.mjs').KnowledgeScorer|null} [scorer]
 * @property {import('./knowledge/query.mjs').KnowledgeEdgeFilter|null} [edgeFilter]
 * @property {'both'|'outgoing'|'incoming'} [direction]
 * @property {boolean} [hubDamping]
 * @property {'overlap'|'bm25'} [lexical] - the built-in lexical channel. `'overlap'`
 *   (default) keeps the shipped coverage ratio; `'bm25'` ranks the seeded corpus
 *   with BM25 over the cached term-frequency index.
 * @property {import('./knowledge/query.mjs').Bm25Options|null} [bm25] -
 *   BM25 knobs for the `'bm25'` lexical channel.
 * @property {Array<string>|string} [paths] - shorthand for one or more files or folders:
 *   `surfaces: ['document']` plus `seed.document.paths`, ignored when `seed` is set.
 */

/**
 * The `withWorkspace()` options.
 * @typedef {Object} WorkspaceOptions
 * @property {import('./workspace/manager.mjs').WorkspaceHandleLike} workspace
 * @property {Function|{callback: Function, timeoutMs?: number}|{fn: Function, options?: {timeoutMs?: number}}|null} [approvalCallback]
 * @property {import('./permissions.mjs').PermissionMode} [permissionMode]
 * @property {Array<string>} [include]
 * @property {string|null} [artifactsDir]
 * @property {Record<string, unknown>} [context]
 * @property {Record<string, unknown>} [shell]
 */

/**
 * Resolves the optional embedding function for memory/knowledge recall.
 * An explicit `embedder` (including `null` to force lexical-only recall) wins;
 * otherwise binds `client.embed` so `this.provider`/`this.transport` survive,
 * skipping OpenCode (which exposes no embedding endpoint).
 * @param {{client: Object|null|undefined, embedder?: Function|null}} arg0
 * @returns {Function|null}
 */
export function resolveEmbedder({ client, embedder }) {
    if (embedder !== undefined) return embedder;
    const candidate = /** @type {{embed?: Function, provider?: string}|null|undefined} */ (client);
    const embed = typeof candidate?.embed === 'function' ? candidate.embed.bind(candidate) : null;
    if (!embed || candidate?.provider === ProviderType.OPENCODE) return null;
    return (/** @type {string|Array<string>} */ text) => embed({ input: text });
}

/**
 * Records a capability's startup announcement once on the session.
 * @param {{session: SessionBuilder, capId: string, announceOverride?: string|null}} arg0
 * @returns {void}
 */
export function announceCapability({ session, capId, announceOverride = null }) {
    if (session._activatedCaps.has(capId)) return;
    const announce = announceOverride ?? CAPABILITY_REGISTRY[capId]?.announce;
    if (!announce) return;
    session._activatedCaps.add(capId);
    session._announcedParts.push(announce);
}

/**
 * Annotates the built-in task tool with the live delegation roster so the
 * model can only pick a name that exists. Recomputed per request from the
 * session-local roster or the client registry; a no-op when no profile is
 * registered or the built-in tool is not in the list.
 * @param {{session: SessionBuilder, list: Array<Tool>}} arg0
 * @returns {Array<Tool>}
 */
export function withTaskRoster({ session, list }) {
    const taskTool = session._capabilityTools?.get(CAPABILITY.TASK)?.[0];
    if (!taskTool || !Array.isArray(list) || !list.includes(taskTool)) return list;
    // 4.5 — the roster rides a TOOL DESCRIPTION, which is cache level 1: a
    // roster that changes mid-run changes the prefix hash from position 0.
    // Snapshot it per session (agents registered later get a new session), but
    // never freeze an EMPTY snapshot: `if (rendered)` keeps a session built
    // before its agents registered from pinning "no agents" forever.
    if (typeof session._taskRosterText !== 'string') {
        const client = /** @type {import('./task.mjs').TaskClient|null} */ (session.client ?? null);
        const env = normalizeDelegationEnvelope({ client, session });
        const registry = session._taskAgents ?? session._spawnTree?.registry?.agents ?? (client ? getSpawnRegistry({ client }).agents : null);
        const menu = env.agents.restricted
            ? new Map([...(registry?.entries?.() ?? [])]
                .filter(([name]) => env.agents.names.includes(String(name))))
            : registry;
        const rendered = renderSubagentRoster({ agents: menu, withDescriptions: true }) || '';
        if (rendered) session._taskRosterText = rendered;
    }
    const roster = typeof session._taskRosterText === 'string' ? session._taskRosterText : '';
    if (!roster) return list;
    return list.map((t) => (t === taskTool ? { ...t, description: `${t.description}\n\nAvailable subagents: ${roster}` } : t));
}

/**
 * True when at least one registered profile could accept a delegation from
 * this session. A child at or beyond every profile's depth cap gets the
 * `task` tool hidden from its toolbelt.
 * @param {{session: SessionBuilder}} arg0
 * @returns {boolean}
 */
export function canDelegate({ session }) {
    const client = /** @type {import('./task.mjs').TaskClient|null} */ (session.client ?? null);
    const envelope = normalizeDelegationEnvelope({ client, session });
    if (envelope.maxDepthDeclared && envelope.maxDepth <= 0) return false;
    const depth = session._taskDepth ?? 0;
    const depthSession = {
        _taskMaxDepth: session._taskMaxDepth,
        _taskMaxDepthDeclared: session._taskMaxDepthDeclared,
        _spawnTree: session._spawnTree,
        client,
    };
    if (envelope.agents.mode === 'any') {
        return depth < resolveDelegationMaxDepth({ session: depthSession, envelope });
    }
    const registryAgents = [...((session._taskAgents ?? session._spawnTree?.registry?.agents ?? (client ? getSpawnRegistry({ client }).agents : null))?.values?.() ?? [])];
    // A declared roster array is the menu: an empty one advertises nothing.
    const agents = envelope.agents.restricted
        ? registryAgents.filter((p) => envelope.agents.names.includes(String(p?.name)))
        : registryAgents;
    if (agents.length === 0) return false;
    return agents.some((p) => depth < resolveDelegationMaxDepth({ profile: p, session: depthSession, envelope }));
}

/**
 * Registers or clears the tool list owned by a capability.
 * @param {{session: SessionBuilder, capId: string, tools: Array<Tool|Object|null>|null}} arg0
 * @returns {void}
 */
export function registerCapabilityTools({ session, capId, tools }) {
    const list = /** @type {Array<Tool>} */ ((tools || []).filter(Boolean));
    if (list.length) session._capabilityTools.set(capId, list);
    else session._capabilityTools.delete(capId);
}

/**
 * Normalizes a web capability config, downgrades native modes when unsupported,
 * binds forced tool choice, stores the component, announces the capability, and
 * registers or clears its tool leg.
 * @param {{
 *   session: SessionBuilder,
 *   capability: string,
 *   toolName: string,
 *   legNoun: string,
 *   param: string,
 *   resolveMode: (arg0: {sessionProvider: string|undefined, mode?: string}) => string,
 *   cfg: WebCapConfig,
 *   injected: WebCapComponent|Object|null|undefined,
 *   existing: LoadableComponent|null|undefined,
 *   make: () => WebCapComponent,
 *   toTool: (arg0: {c: WebCapComponent}) => Tool|Object|null,
 *   store: (component: LoadableComponent|null) => void,
 *   noNativeWire?: boolean
 * }} arg0
 * @returns {SessionBuilder}
 */
export function attachWebCap({ session, capability, toolName, legNoun, param, resolveMode, cfg, injected, existing, make, toTool, store, noNativeWire = false }) {
    cfg.inject = normalizeInject({ inject: cfg.inject, label: param });
    const hasNativeLeg = session.provider != null
        && resolveMode({ sessionProvider: session.provider, mode: 'native' }) === 'native'
        && !noNativeWire;
    if (session.provider != null && session.provider !== ProviderType.JETBRAINS && !hasNativeLeg
        && isNativeMode({ mode: cfg.mode })) {
        cfg.mode = 'tavily';
        emitParameterWarning({ emitter: session.eventEmitter, model: cfg.model, parameter: param, message: `Backend '${session.provider}' has no native ${legNoun} leg — using the Tavily tool.`, provider: session.provider, standard: session.standard });
    }
    if (cfg.force && resolveMode({ sessionProvider: session.provider, mode: cfg.mode }) === 'tool') {
        session.withParameters({ params: { toolChoice: { type: 'named', name: toolName } } });
    }
    const component = /** @type {WebCapComponent} */ (injected ?? existing ?? make());
    if (component && !injected) component.config = cfg;
    store(component);
    session._announceCapability({ capId: capability, announceOverride: component.startupAnnounce?.() ?? null });
    if (resolveMode({ sessionProvider: session.provider, mode: cfg.mode }) === 'tool') {
        session._registerCapabilityTools({ capId: capability, tools: [toTool({ c: component })] });
    } else {
        session._capabilityTools.delete(capability);
        session._toolsStore = session._toolsStore.filter((t) => t?.name !== toolName);
    }
    return session;
}

/**
 * Validates the session id for a registry binding synchronously and returns
 * the trimmed id. A registry-attached session needs an explicit identity so the
 * durable SessionRecord and registry record name the same session.
 * @param {{session: SessionBuilder}} arg0
 * @returns {string|null} the trimmed id, or null when no registry is attached.
 */
function resolvedWorkspaceSessionId({ session }) {
    if (!session._workspaceRegistry) return null;
    const rawSessionId = session.sessionId ?? session._explicitSessionId ?? null;
    if (typeof rawSessionId !== 'string' || rawSessionId.trim() === '') {
        throw new ConfigurationError({
            message: 'withWorkspace: a non-empty sessionId is required when a WorkspaceRegistry is attached.',
            options: { option: 'sessionId' }
        });
    }
    return rawSessionId.trim();
}

/**
 * Starts the registry binding for `workspace` on `session`. Synchronous throws
 * (including invalid session ids or a binding validation error) become a
 * rejected promise, which is stored on `session._workspaceBinding` and given a
 * no-op catch so it cannot surface as an unhandled rejection before the first
 * run awaits it. Later calls overwrite the stored promise; rejected bindings
 * are not cleared.
 * @param {{session: SessionBuilder, workspace: import('./workspace/manager.mjs').WorkspaceHandleLike}} arg0
 * @returns {Promise<unknown>}
 */
export function bindWorkspaceRegistry({ session, workspace }) {
    const sessionId = /** @type {string} */ (resolvedWorkspaceSessionId({ session }));
    const registry = /** @type {import('./workspace/registry.mjs').WorkspaceRegistry} */ (session._workspaceRegistry);
    /** @type {Promise<unknown>} */
    let promise;
    try {
        // The workspace manager's handle type is a wider duck shape; the
        // registry validates the concrete handle at runtime.
        const bindable = /** @type {import('./workspace/registry.mjs').WorkspaceHandleLike} */ (/** @type {unknown} */ (workspace));
        promise = Promise.resolve(registry.bindSession({ workspace: bindable, sessionId }));
    } catch (error) {
        promise = Promise.reject(error);
    }
    session._workspaceBinding = promise;
    promise.catch(() => {});
    return promise;
}

/**
 * Binds workspace context, shell, and artifact tools onto the session.
 * @param {{session: SessionBuilder, options?: WorkspaceOptions}} arg0
 * @returns {void}
 */
export function configureWorkspace({ session, options }) {
    const raw = options === undefined ? /** @type {Partial<WorkspaceOptions>} */ ({}) : options;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new ConfigurationError({ message: 'withWorkspace requires an options object with a workspace handle.', options: { option: 'workspace' } });
    }
    const {
        workspace,
        approvalCallback = null,
        permissionMode = session._permissionRules?.mode ?? 'default',
        include = ['context', 'shell', 'artifacts'],
        artifactsDir = null,
        context = {},
        shell = {}
    } = raw;
    if (!workspace || typeof workspace !== 'object') {
        throw new ConfigurationError({ message: 'withWorkspace requires a workspace handle.', options: { option: 'workspace' } });
    }
    if (!/** @type {readonly string[]} */ (PERMISSION_MODES).includes(permissionMode)) {
        throw new ConfigurationError({
            message: `withWorkspace: unknown permissionMode "${String(permissionMode)}". Use: ${PERMISSION_MODES.join(', ')}.`,
            options: { option: 'permissionMode' }
        });
    }
    // Validate the identity before mutating anything on the session: a missing
    // session id must fail synchronously instead of half-applying tools.
    resolvedWorkspaceSessionId({ session });
    const callback = approvalCallback ?? session._approvalPolicy?.callback ?? null;
    const { createWorkspaceTools } = require('./workspace/toolbox.mjs');
    // The shell is long-lived; its policy is not. Re-read the session's
    // live approval/mode on every call so a later `withPermissions()` or
    // `withApproval()` change reaches the shell built here.
    const resolvePolicy = () => {
        /** @type {Function|null} */
        let liveCallback = null;
        try {
            liveCallback = normalizeApproval({ value: session._approvalPolicy ?? approvalCallback, origin: 'withWorkspace' })?.callback ?? null;
        } catch {
            liveCallback = null;
        }
        return { approvalCallback: liveCallback, permissionMode: session._permissionRules?.mode ?? permissionMode };
    };
    const built = createWorkspaceTools({
        workspace,
        approvalCallback: callback,
        eventEmitter: session.eventEmitter,
        include,
        artifactsDir,
        context,
        shell,
        permissionMode,
        resolvePolicy
    });

    /** @type {Array<Tool|null>} */
    const rawTools = [...(built.contextTools ?? []), built.shellTool, built.artifactTool];
    const added = rawTools.filter((tool) => tool !== null);
    session._appendTools({ tools: added });
    session._workspace = workspace;
    if (session._workspaceRegistry) {
        bindWorkspaceRegistry({ session, workspace });
    }
    // Reuse the validated workspace artifact tool so oversized tool outputs
    // spill into the exact same workspace-scoped directory (and emit the same
    // artifact event), never into the worktree or process.cwd().
    const artifactTool = built.artifactTool;
    session._toolSpill = artifactTool
        ? ({ name, content }) => /** @type {Promise<string>} */ (artifactTool.execute({ args: { name, content } }))
        : null;
}

/**
 * Registers task-agent profiles on the session.
 * @param {{session: SessionBuilder, agents?: Array<import('./task.mjs').TaskAgent>, options?: {maxDepth?: number}}} arg0
 * @returns {void}
 */
export function configureTaskAgents({ session, agents = [], options = {} }) {
    const map = session._taskAgents ?? new Map();
    for (const a of agents) {
        if (!a || typeof a.name !== 'string' || !a.name) {
            throw new ConfigurationError({ message: 'withTaskAgents: every agent profile needs a string name' });
        }
        map.set(a.name, a);
    }
    session._taskAgents = map;
    // W4-2: remember which of the two this is. A depth the host named is a
    // ceiling over a profile's own; the implicit default is only the fallback
    // a profile without one inherits (docs/SPAWNING.md §6).
    if (options.maxDepth !== undefined) {
        session._taskMaxDepth = options.maxDepth;
        session._taskMaxDepthDeclared = true;
    } else if (session._taskMaxDepth === undefined) {
        session._taskMaxDepth = LIMITS.default_delegation_depth;
        session._taskMaxDepthDeclared = false;
    }
}

/**
 * Wires memory manager, memory engine, component, and memory capability tools.
 * @param {{
 *   session: SessionBuilder,
 *   provider: Object,
 *   options?: {
 *     syncInterval?: number,
 *     distillationModel?: string,
 *     embedder?: Function|null,
 *     engine?: Object,
 *     preload?: boolean,
 *     client?: Object,
 *     sessionId?: string|(() => string|null|undefined),
 *     scope?: 'session'|'shared',
 *     admissionGate?: import('./decision-gate.mjs').DecisionGate|null
 *   },
 *   admissionGate?: import('./decision-gate.mjs').DecisionGate|null
 * }} arg0
 * @returns {void}
 */
export function configureMemory({ session, provider, options = {}, admissionGate = undefined }) {
    // A top-level gate is an accepted alias: a typo that silently disabled
    // admission was a real footgun.
    if (admissionGate !== undefined && options.admissionGate === undefined) options = { ...options, admissionGate };
    const memoryClient = /** @type {MemoryClient} */ (options.client || session.client || session);
    session._memoryClient = memoryClient;
    const embedder = resolveEmbedder({ client: memoryClient, embedder: options.embedder });
    const sessionId = options.sessionId ?? (() => session.sessionId);
    const scope = options.scope ?? 'session';
    session._memoryManager = new MemoryManager({ provider: /** @type {import('./memory/manager.mjs').ManagerProvider} */ (provider), options: {
        syncInterval: options.syncInterval ?? LIMITS.memory_sync_interval,
        distillationModel: options.distillationModel || session.model,
        // B4: facts dedupe against the conversation, not a per-manager UUID. A thunk so
        // a session id set after `withMemory()` still applies, and so a resumed session
        // keeps its identity.
        ...options,
        // After the spread: an explicit `sessionId: null` must not throw the default away.
        sessionId,
        scope,
        embedder,
    } });
    const engine = options.engine || new ProviderMemoryEngine({
        provider: /** @type {import('./memory/engine.mjs').EngineProvider} */ (provider),
        embedder,
        sessionId,
        scope,
    });
    session._memoryComponent = new MemoryComponent({
        engine: /** @type {import('./memory/component.mjs').MemoryEngine} */ (engine),
        manager: session._memoryManager,
        eventEmitter: session.eventEmitter ?? null
    });
    session._announceCapability({ capId: CAPABILITY.MEMORY, announceOverride: session._memoryComponent.startupAnnounce() });
    session._memoryPreload = options.preload ?? DEFAULT_PRELOAD;
    session._registerCapabilityTools({ capId: CAPABILITY.MEMORY, tools: [
        session._memoryComponent.toLoadTool(),
        session._memoryComponent.toSaveTool()
    ] });
}

/**
 * Configures the web_search capability on the session.
 * @param {{session: SessionBuilder, options?: WebSearchOptions}} arg0
 * @returns {SessionBuilder}
 */
export function configureWebSearch({ session, options = {} }) {
    /** @type {WebSearchOptions} */
    const o = options ?? {};
    const mode = o.mode ?? 'native_with_tavily_fallback';
    if (!WEB_SEARCH_MODES.includes(mode)) {
        throw new ConfigurationError({ message: `withWebSearch: unknown mode "${mode}". Expected one of ${WEB_SEARCH_MODES.join(', ')}.`, options: { option: 'mode' } });
    }
    const inject = o.inject ?? null;
    session._webSearchPreload = o.preload !== false;
    session._webSearch = {
        mode,
        force: !!o.force,
        model: session.model ?? '',
        maxResults: o.maxResults ?? LIMITS.web_search_max_results,
        maxUses: o.maxUses,
        allowedDomains: Array.isArray(o.allowedDomains) ? o.allowedDomains : [],
        blockedDomains: Array.isArray(o.blockedDomains) ? o.blockedDomains : [],
        location: o.location ?? null,
        includeVendorMetadata: !!o.includeVendorMetadata,
        tavily: o.tavily ?? null,
        inject: /** @type {import('./web-shared.mjs').WebInjectOptions|null} */ (inject),
        preload: o.preload !== false
    };
    const noNativeWire = session.provider === ProviderType.OPENAI && session.protocol !== 'responses';
    return session._attachWebCap({
        capability: CAPABILITY.WEB_SEARCH, toolName: WEB_SEARCH_TOOL_NAME,
        legNoun: 'search', param: WEB_SEARCH_TOOL_NAME, resolveMode: resolveSearchMode,
        cfg: session._webSearch, injected: o.component, existing: session._webSearchComponent,
        make: () => new WebSearchComponent({
            provider: session.provider,
            config: session._webSearch,
            taskApi: /** @type {{executeJson: Function}|null} */ (/** @type {BuilderClient} */ (session.client)?.tasks ?? null),
            eventEmitter: session.eventEmitter ?? null,
        }),
        toTool: ({ c }) => (c.toWebSearchTool ? c.toWebSearchTool() : c.toLoadTool()),
        store: (c) => { session._webSearchComponent = c; },
        noNativeWire,
    });
}

/**
 * Configures the web_scrape capability on the session.
 * @param {{session: SessionBuilder, options?: WebScrapeOptions}} arg0
 * @returns {SessionBuilder}
 */
export function configureWebScrape({ session, options = {} }) {
    const o = options || {};
    const mode = o.mode ?? 'native_with_tavily_fallback';
    if (!WEB_SCRAPE_MODES.includes(mode)) {
        throw new ConfigurationError({ message: `withWebScrape: unknown mode "${mode}". Expected one of ${WEB_SCRAPE_MODES.join(', ')}.`, options: { option: 'mode' } });
    }
    const maxUrls = o.maxUrls ?? LIMITS.scrape_max_urls;
    if (!Number.isInteger(maxUrls) || maxUrls < 1) {
        throw new ConfigurationError({ message: 'withWebScrape: maxUrls must be a positive integer.', options: { option: 'maxUrls' } });
    }
    const maxUses = o.maxUses;
    if (maxUses !== undefined && (!Number.isInteger(maxUses) || maxUses < 1)) {
        throw new ConfigurationError({ message: 'withWebScrape: maxUses must be a positive integer.', options: { option: 'maxUses' } });
    }
    const format = o.format ?? 'text';
    if (format !== 'text' && format !== 'markdown') {
        throw new ConfigurationError({ message: 'withWebScrape: format must be "text" or "markdown".', options: { option: 'format' } });
    }
    session._webScrapePreload = o.preload !== false;
    session._webScrape = {
        mode,
        force: !!o.force,
        model: session.model ?? '',
        maxChars: o.maxChars ?? LIMITS.scrape_content_max_chars,
        maxUrls,
        maxUses,
        timeoutMs: o.timeoutMs,
        allowedDomains: Array.isArray(o.allowedDomains) ? o.allowedDomains : [],
        blockedDomains: Array.isArray(o.blockedDomains) ? o.blockedDomains : [],
        allowPrivateNetwork: o.allowPrivateNetwork === true,
        includeVendorMetadata: !!o.includeVendorMetadata,
        format,
        tavily: o.tavily ?? null,
        curl: o.curl ?? null,
        inject: /** @type {import('./web-shared.mjs').WebInjectOptions|null} */ (o.inject ?? null),
        preload: o.preload !== false
    };
    return session._attachWebCap({
        capability: CAPABILITY.WEB_SCRAPE, toolName: WEB_SCRAPE_TOOL_NAME,
        legNoun: 'scrape', param: WEB_SCRAPE_TOOL_NAME, resolveMode: resolveScrapeMode,
        cfg: session._webScrape, injected: o.component, existing: session._webScrapeComponent,
        make: () => new WebScrapeComponent({
            provider: session.provider,
            config: session._webScrape,
            taskApi: /** @type {{executeJson: Function}|null} */ (/** @type {BuilderClient} */ (session.client)?.tasks ?? null),
            eventEmitter: session.eventEmitter ?? null,
        }),
        toTool: ({ c }) => (c.toWebScrapeTool ? c.toWebScrapeTool() : c.toLoadTool()),
        store: (c) => { session._webScrapeComponent = c; },
    });
}

/**
 * Configures the browser capability on the session.
 * @param {{session: SessionBuilder, options?: BrowserOptions}} arg0
 * @returns {SessionBuilder}
 */
export function configureBrowser({ session, options = {} }) {
    const o = options || {};
    const mode = o.mode ?? 'obscura';
    if (!BROWSER_MODES.includes(mode)) {
        throw new ConfigurationError({ message: `withBrowser: unknown mode "${mode}". Expected one of ${BROWSER_MODES.join(', ')}.`, options: { option: 'mode' } });
    }
    const maxUrls = o.maxUrls ?? LIMITS.browser_max_urls;
    if (!Number.isInteger(maxUrls) || maxUrls < 1) {
        throw new ConfigurationError({ message: 'withBrowser: maxUrls must be a positive integer.', options: { option: 'maxUrls' } });
    }
    const format = o.format ?? 'text';
    if (format !== 'text' && format !== 'markdown') {
        throw new ConfigurationError({ message: 'withBrowser: format must be "text" or "markdown".', options: { option: 'format' } });
    }
    session._browserPreload = o.preload !== false;
    session._browser = {
        mode,
        force: !!o.force,
        model: session.model ?? '',
        binaryPath: o.binaryPath ?? null,
        maxChars: o.maxChars ?? LIMITS.browser_content_max_chars,
        maxUrls,
        timeoutMs: o.timeoutMs,
        allowedDomains: Array.isArray(o.allowedDomains) ? o.allowedDomains : [],
        blockedDomains: Array.isArray(o.blockedDomains) ? o.blockedDomains : [],
        allowPrivateNetwork: o.allowPrivateNetwork === true,
        includeVendorMetadata: !!o.includeVendorMetadata,
        format,
        // A1-F3: the obscura read leg follows redirects and reports no final
        // URL, so it cannot be held to a domain policy. Unpoliced reads go
        // through curl by default; this flag is the explicit acceptance.
        allowUnpolicedObscura: o.allowUnpolicedObscura === true,
        curl: o.curl ?? null,
        obscura: o.obscura ?? null,
        endpointURL: o.endpointURL ?? null,
        screenshotDir: o.screenshotDir ?? null,
        playwright: o.playwright ?? null,
        inject: /** @type {Record<string, unknown>|null} */ (o.inject ?? null),
        preload: o.preload !== false
    };
    return session._attachWebCap({
        capability: CAPABILITY.BROWSER, toolName: BROWSER_TOOL_NAME,
        legNoun: 'browser', param: BROWSER_TOOL_NAME, resolveMode: resolveBrowserMode,
        cfg: session._browser, injected: o.component, existing: session._browserComponent,
        make: () => new BrowserComponent({
            provider: session.provider,
            config: session._browser,
            eventEmitter: session.eventEmitter ?? null,
        }),
        toTool: ({ c }) => (c.toBrowserTool ? c.toBrowserTool() : c.toLoadTool()),
        store: (c) => { session._browserComponent = c; },
    });
}

/**
 * Configures the knowledge graph capability on the session.
 * @param {{session: SessionBuilder, options?: KnowledgeOptions}} arg0
 * @returns {void}
 */
export function configureKnowledge({ session, options = {} }) {
    const {
        dir,
        scope = 'shared',
        profile = null,
        preload = false,
        embedder = undefined,
        gate = session._decisionGate ?? null,
        gatePolicy = 'closed',
        ontology = null,
        surfaces = ['document'],
        seed = null,
        graph = null,
        sources = null,
        extract = null,
        view = 'asg',
        access = 'read-write',
        persist = true,
        scorer = null,
        edgeFilter = null,
        direction = 'both',
        hubDamping = true,
        lexical = 'overlap',
        bm25 = null,
        paths = null
    } = options;
    if (!['overlap', 'bm25'].includes(lexical)) {
        throw new ConfigurationError({ message: `Unknown knowledge lexical channel '${lexical}'.`, options: { option: 'lexical' } });
    }
    // `paths` is the one-file-per-call shorthand: it ensures the document
    // surface is active, never overwrites an explicit `seed`, and treats `[]` as absent.
    let resolvedSurfaces = surfaces;
    let resolvedSeed = seed;
    if (!seed && paths !== null && paths !== undefined) {
        if (typeof paths !== 'string' && !Array.isArray(paths)) {
            throw new ConfigurationError({ message: 'Knowledge paths must be a file path string or an array of paths.', options: { option: 'paths' } });
        }
        const list = Array.isArray(paths) ? paths : [paths];
        if (list.length > 0) {
            if (list.some((entry) => typeof entry !== 'string' || entry.trim().length === 0)) {
                throw new ConfigurationError({ message: 'Knowledge paths entries must be non-empty strings.', options: { option: 'paths' } });
            }
            const base = Array.isArray(surfaces) ? surfaces : ['document'];
            resolvedSurfaces = base.includes('document') ? base : ['document', ...base];
            resolvedSeed = { document: { paths: list } };
        }
    }
    const hasExplicitDir = typeof dir === 'string' && dir.trim().length > 0;
    const baseDir = hasExplicitDir ? dir : DEFAULT_KNOWLEDGE_DIR;
    const resolvedScope = scope === 'session' ? 'session' : 'shared';
    const sessionKey = typeof session.sessionId === 'string' && session.sessionId.trim()
        ? session.sessionId.trim()
        : null;
    if (!hasExplicitDir && persist !== false && resolvedScope !== 'session') {
        if (registerDefaultKnowledgeSession({ session, sessionKey })) {
            const message = `Multiple concurrent sessions are sharing the default knowledge directory '${baseDir}'. Pass an explicit 'dir' or 'scope: "session"' to isolate per-session graphs.`;
            sdkWarn({ prefix: 'KNOWLEDGE', args: [message] });
            emitEvent({
                emitter: session.eventEmitter ?? null,
                name: EVENTS.CLIENT.WARNING,
                payload: {
                    code: 'KNOWLEDGE_DEFAULT_DIR_SHARED',
                    dir: baseDir,
                    sessionId: sessionKey,
                    message,
                },
                runContext: session._sessionRunCtx ?? null,
            });
        }
    }
    const { KnowledgeComponent } = require('./knowledge/component.mjs');
    const resolvedEmbedder = resolveEmbedder({ client: session.client || session, embedder });
    session._knowledgeComponent = new KnowledgeComponent({
        dir: baseDir,
        scope: resolvedScope,
        sessionId: () => session.sessionId,
        profile,
        preload: preload === true,
        embedder: resolvedEmbedder,
        // Knowledge asks a plain-text question — a narrower shape than the
        // gate's canonical one; the gate forwards it untouched.
        gate: /** @type {import('./knowledge/component.mjs').KnowledgeGate|null} */ (/** @type {unknown} */ (gate ?? null)),
        gatePolicy,
        ontology,
        surfaces: resolvedSurfaces,
        seed: resolvedSeed,
        graph,
        sources,
        extract,
        view,
        access,
        persist,
        scorer,
        edgeFilter,
        direction,
        hubDamping,
        lexical,
        bm25,
        eventEmitter: session.eventEmitter ?? null
    });
    session.withCapability({ capability: session._knowledgeComponent, preload: preload === true, volatile: true });
}

/**
 * Lexical retrieval with BM25 over the session's knowledge corpus.
 *
 * Sugar for `withKnowledge({ lexical: 'bm25', ... })`: same component, same
 * `knowledge_query`/`knowledge_patch` tools, same store. One retrieval stack.
 * @param {{session: SessionBuilder, options?: KnowledgeOptions}} arg0
 * @returns {void}
 */
export function configureBM25({ session, options = {} }) {
    if (options?.lexical !== undefined && options.lexical !== 'bm25') {
        throw new ConfigurationError({
            message: `withBM25() implies lexical: 'bm25'; got '${options.lexical}'. Use withKnowledge({ lexical: 'overlap' }) for the default channel.`,
            options: { option: 'lexical' },
        });
    }
    configureKnowledge({ session, options: { ...options, lexical: 'bm25' } });
}

/**
 * Configures the todos capability on the session.
 * @param {{session: SessionBuilder, store?: Map<string, import('./todos/component.mjs').TodoTask>|Map<string|number, import('./todos/component.mjs').TodoTask>|null, options?: {filePath?: string|null, preload?: boolean, scope?: 'session'|'shared', sessionId?: string|(() => string|null|undefined)|null}}} arg0
 * @returns {void}
 */
export function configureTodos({ session, store = null, options = {} }) {
    const resolvedStore = store ?? new Map();
    session._todoComponent = new TodoComponent({
        store: resolvedStore,
        filePath: options.filePath || null,
        eventEmitter: session.eventEmitter ?? null,
        scope: options.scope ?? 'shared',
        sessionId: options.sessionId ?? (() => session.sessionId),
    });
    session._announceCapability({ capId: CAPABILITY.TODOS, announceOverride: session._todoComponent.startupAnnounce() });
    session._todoPreload = options.preload ?? true;
    session._registerCapabilityTools({ capId: CAPABILITY.TODOS, tools: [
        session._todoComponent.toLoadTool(),
        session._todoComponent.toSaveTool()
    ] });
}

/**
 * Registers a LoadableComponent capability on the session.
 * @param {{session: SessionBuilder, capability: LoadableComponent, preload?: boolean, extraTools?: Array<Object>, volatile?: boolean, extra?: Object|null}} arg0
 * @returns {void}
 */
export function configureCapability({ session, capability, preload = DEFAULT_PRELOAD, extraTools = [], volatile = false, extra = null }) {
    if (!capability || !capability.id) {
        throw new ConfigurationError({ message: 'withCapability: a LoadableComponent with an id is required.', options: { option: 'capability' } });
    }
    session._announceCapability({ capId: capability.id, announceOverride: capability.startupAnnounce?.() ?? null });
    session._registerCapabilityTools({ capId: capability.id, tools: [
        capability.toLoadTool?.() ?? null,
        capability.toSaveTool?.() ?? null,
        ...(Array.isArray(extraTools) ? extraTools : [])
    ] });
    session._extraStepComponents.push({
        component: capability,
        preload,
        errorLabel: `${capability.id} block failed`,
        rethrowAbort: false,
        volatile: volatile === true,
        ...(extra && typeof extra === 'object' ? { extra } : {})
    });
}

/**
 * Registers the state-machine capability on the session.
 * @param {{session: SessionBuilder, graph: Object, options?: Object}} arg0
 * @returns {void}
 */
export function configureStateMachine({ session, graph, options = {} }) {
    session._announceCapability({ capId: CAPABILITY.STATE_MACHINE });
    session._registerCapabilityTools({ capId: CAPABILITY.STATE_MACHINE, tools: [
        createStateMachineTool({ graph, options: {
            client: session.client || session,
            objective: () => session._agentContext?.objective ?? null,
            // These are lazy: a caller may chain .withStateMachine(...)
            // before .withPermissions/.withSkills/.withObjective, and the
            // tool executes later. Snapshotting here silently ignored the
            // late policy and skills.
            agentContext: () => session._agentContext ?? null,
            sessionPolicy: () => captureSessionPolicy({ session }),
            skills: () => (session._skillToolsStore.length > 0 ? session._skillToolsStore : null),
            skillsPreload: () => session._skillsPreload,
            ...options,
        } })
    ] });
}

/**
 * Registers skills and the skills-library capability on the session.
 * @param {{session: SessionBuilder, skills: Array<Object>, options?: {preload?: boolean}}} arg0
 * @returns {void}
 */
export function configureSkills({ session, skills, options = {} }) {
    const list = /** @type {Array<Tool>} */ ((Array.isArray(skills) ? skills : []).filter(Boolean));
    session._skillToolsStore = [...session._skillToolsStore, ...list];
    const existing = /** @type {Array<import('../tools/skills.mjs').SkillEntry>} */ (session._skillsLibrary?.skills ?? []);
    const incoming = /** @type {Array<import('../tools/skills.mjs').SkillEntry>} */ (/** @type {unknown} */ (list));
    session._skillsLibrary = new SkillsLibrary({ skills: [...existing, ...incoming], eventEmitter: session.eventEmitter ?? null });
    session._announceCapability({ capId: CAPABILITY.SKILLS, announceOverride: session._skillsLibrary.startupAnnounce() });
    session._skillsPreload = options.preload ?? DEFAULT_PRELOAD;
    session._registerCapabilityTools({ capId: CAPABILITY.SKILLS, tools: [session._skillsLibrary.toLoadTool()] });
}
