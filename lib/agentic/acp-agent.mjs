// @ts-check


/**
 * @file ACP (Agent Client Protocol) adapter — merci as the AGENT side.
 * @version 0.12.0
 *
 * @description
 * Exposes a merci ChatSession over the Agent Client Protocol so a code editor
 * (the ACP *client*) can drive it. Built on @agentclientprotocol/sdk (v1
 * schema; `session/fork` lives in the package's `/unstable` entry point).
 *
 * The agent side of ACP v1 is implemented in full:
 *
 *   - `initialize` and `authenticate` negotiate the protocol.
 *   - `session/new`, `session/load`, `session/list`, `session/delete` and
 *     `session/fork` manage sessions. With `createSession` every ACP id gets its
 *     own merci session (a fork passes `parentSessionId`, so the factory decides
 *     what the branch inherits); with a single `session` every id shares it and
 *     prompts run one at a time. `loadSession` is advertised **false** unless
 *     the host opts in with `loadSession: true` plus `createSession` and a
 *     SessionService: without a stored transcript the agent cannot replay a load.
 *   - `session/prompt` runs a turn and reports every delta as a
 *     `session/update` notification (message chunks, thought chunks, tool
 *     calls and plan entries).
 *   - `session/cancel` interrupts the running turn.
 *
 * The client side of ACP is reachable through the hooks the caller supplies:
 * `permissions` (a tool asks the user), `elicit` (structured user input),
 * `readFile` / `writeFile` (the editor's filesystem) and `createTerminal` /
 * `terminalOutput` / `waitForTerminalExit` / `killTerminal` / `releaseTerminal`
 * (the editor's terminal: `terminal/create|output|wait_for_exit|kill|release`).
 * Every hook is optional: a capability the client did not advertise is never
 * called. The terminal methods do not implement a shell tool themselves — they
 * are the bridge a caller's tools use, so a session that needs a shell runs it
 * on the editor's side when the editor offers one.
 */
import { agent, methods, PROTOCOL_VERSION, RequestError } from '@agentclientprotocol/sdk/unstable';
import { ConfigurationError } from '../core/errors.mjs';
import { SDK_VERSION } from '../core/constants/index.mjs';
import { sdkWarn } from '../support/utils.mjs';
import { fallbackKind } from './agentic-core.mjs';
import { contextFromMerciEnvelope } from './agent-context.mjs';
/**
 * A permission request the agent sends the client.
 * @typedef {Object} AcpPermissionRequest
 * @property {Object} [toolCall] - The ACP tool call the permission is for.
 * @property {unknown} [input] - Shorthand for the tool call's raw input.
 * @property {Array<Object>} [options] - The choices the client may pick.
 */

/**
 * An elicitation (structured user input) request.
 * @typedef {Object} AcpElicitRequest
 * @property {string} [message]
 * @property {Object} [schema] - The requested answer shape.
 */

/**
 * A terminal-create request (the editor runs the command).
 * @typedef {Object} AcpTerminalCreateRequest
 * @property {string} command
 * @property {string[]} [args]
 * @property {Array<{name: string, value: string}>} [env]
 * @property {string|null} [cwd]
 * @property {number|null} [outputByteLimit]
 */

/**
 * The client-side methods an ACP turn may call: permission, elicitation, the
 * editor's filesystem and terminal. Each takes the protocol's own params.
 * @typedef {Object} AcpClientBridge
 * @property {string} sessionId
 * @property {Object} client - The connected ACP client.
 * @property {(opts: AcpPermissionRequest) => Promise<unknown>} requestPermission
 * @property {(opts: AcpElicitRequest) => Promise<unknown>} elicit
 * @property {(opts: Object) => Promise<unknown>} readFile
 * @property {(opts: Object) => Promise<unknown>} writeFile
 * @property {(opts: AcpTerminalCreateRequest) => Promise<unknown>} createTerminal
 * @property {(opts: {terminalId: string}) => Promise<unknown>} terminalOutput
 * @property {(opts: {terminalId: string}) => Promise<unknown>} waitForTerminalExit
 * @property {(opts: {terminalId: string}) => Promise<unknown>} killTerminal
 * @property {(opts: {terminalId: string}) => Promise<unknown>} releaseTerminal
 */

/**
 * The merci session an ACP agent drives.
 * @typedef {Object} MerciAcpSession
 * @property {(arg0: {initialInput: string, options?: {signal?: AbortSignal, onEvent?: ((e: Object) => void)|null}}) => Promise<unknown>} run
 * @property {() => Promise<unknown>|unknown} [loadCheckpoint] - Restores a persisted checkpoint for opt-in `session/load`.
 * @property {Object|null} [_agentContext] - The context an ACP prompt carries in its `_meta.merci` envelope.
 */

/**
 * Builds the merci session one ACP id drives: tools, model, memory and
 * policy are the factory's to choose (a fork passes the ACP id it branches
 * from as `parentSessionId`, and is built when `session/fork` is answered).
 * @typedef {(arg0: {sessionId: string, cwd: string, parentSessionId: string|null}) => MerciAcpSession|Promise<MerciAcpSession>} AcpSessionFactory
 */

/**
 * The per-turn client bridge hook. It may return a cleanup function, called
 * when the turn ends, so a caller that installs the bridge globally can
 * restore what it replaced.
 * @typedef {(opts: AcpClientBridge) => (void|(() => void))} AcpTurnContextHook
 */



/** merci version advertised in the ACP initialize handshake. */
export const ACP_AGENT_VERSION = SDK_VERSION;

/** The ACP prompt stop reasons. */
export const ACP_STOP_REASONS = Object.freeze({
    END_TURN: 'end_turn',
    MAX_TOKENS: 'max_tokens',
    REFUSAL: 'refusal',
    CANCELLED: 'cancelled'
});


/**
 * Decides whether an ACP `session/request_permission` response grants the
 * permission. The client selects one of the options the agent offered (or
 * cancels), so the granted kind is the kind of the selected option.
 *
 * @param {{response?: {outcome?: {outcome?: string, optionId?: string}}|null, options?: Array<{optionId?: string, kind?: string}>}} arg0
 * @returns {boolean}
 */
export function permissionAllowed({ response, options = [] } = {}) {
    const decision = response?.outcome;
    if (!decision) return false;
    if (decision.outcome === 'cancelled') return false;
    if (decision.outcome !== 'selected') return false;
    // The selected option must be one the agent actually offered: an unknown
    // option id is a refusal, never an allowance.
    const selected = options.find((o) => o?.optionId === decision.optionId);
    if (!selected) return false;
    const kind = String(selected.kind ?? '');
    return kind === '' ? false : kind.startsWith('allow');
}


/**
 * Formats an Error, plain `{ message }` error object (such as JSON-RPC
 * rejections), or arbitrary thrown value into a loggable message string.
 * @param {unknown} err
 * @returns {string}
 */
function formatErrorMessage(err) {
    if (err instanceof Error) return err.message;
    if (err !== null && typeof err === 'object' && 'message' in err && typeof err.message === 'string') {
        return err.message;
    }
    return String(err);
}


/** @param {{blocks: unknown}} arg0 */
function promptText({ blocks }) {
    if (!Array.isArray(blocks)) return '';
    return blocks
        .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('\n');
}


/**
 * Connected ACP client transport surface used by the agent.
 * @typedef {Object} AcpClientTransport
 * @property {(method: string, params?: unknown) => Promise<unknown>} request
 * @property {(method: string, params?: unknown) => Promise<void>} notify
 */

/**
 * Minimal ACP request context passed to internal helpers.
 * @typedef {Object} AcpRequestContext
 * @property {AcpClientTransport} client
 * @property {AbortSignal} [signal]
 */

/**
 * One stream event yielded by a merci session during an ACP turn.
 * @typedef {Object} AcpStreamEvent
 * @property {string} [type]
 * @property {unknown} [content]
 * @property {unknown} [tool_call_id]
 * @property {unknown} [id]
 * @property {unknown} [name]
 * @property {unknown} [kind]
 * @property {unknown} [args]
 * @property {unknown} [input]
 * @property {boolean} [success]
 * @property {unknown} [result]
 * @property {Array<{content?: unknown, title?: unknown, priority?: unknown, status?: unknown}|null|undefined>} [entries]
 */

/**
 * Turns the session's stream events into ACP `session/update` notifications.
 *
 * @param {{ ctx: AcpRequestContext, sessionId: string, messageId: string, toolCallIds: Map<string, string> }} arg0
 * @returns {{ emit: (event: unknown) => void, flush: () => Promise<void> }}
 */
function createUpdateEmitter({ ctx, sessionId, messageId, toolCallIds }) {
    /** @type {Set<Promise<void>>} */
    const pending = new Set();
    let notifyCount = 0;
    /**
     * @param {Record<string, unknown>} update
     * @returns {void}
     */
    const notify = (update) => {
        notifyCount += 1;
        /** @type {Promise<void>} */
        let tracked;
        try {
            tracked = Promise.resolve(ctx.client.notify(methods.client.session.update, { sessionId, update }))
                .then(() => {}, (err) => {
                    sdkWarn({ prefix: 'ACP', args: [`session/update notify failed for "${sessionId}": ${formatErrorMessage(err)}`] });
                });
        } catch (err) {
            sdkWarn({ prefix: 'ACP', args: [`session/update notify failed for "${sessionId}": ${formatErrorMessage(err)}`] });
            return;
        }
        pending.add(tracked);
        tracked.finally(() => { pending.delete(tracked); });
    };

    const flush = async () => {
        while (pending.size > 0) {
            await Promise.all([...pending]);
        }
    };

    /** @param {unknown} event */
    const emit = (event) => {
        if (!event || typeof event !== 'object') return;
        const ev = /** @type {AcpStreamEvent} */ (event);
        if (ev.type === 'text' && ev.content) {
            notify({
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: ev.content },
                messageId
            });
            return;
        }
        if ((ev.type === 'thought' || ev.type === 'reasoning') && ev.content) {
            notify({
                sessionUpdate: 'agent_thought_chunk',
                content: { type: 'text', text: ev.content },
                messageId
            });
            return;
        }
        if (ev.type === 'tool_call' || ev.type === 'tool_call_start') {
            const toolCallId = String(ev.tool_call_id ?? ev.id ?? `tool_${notifyCount}`);
            toolCallIds.set(toolCallId, String(ev.name ?? 'tool'));
            notify({
                sessionUpdate: 'tool_call',
                toolCallId,
                title: String(ev.name ?? 'tool'),
                kind: ev.kind ?? 'other',
                status: 'pending',
                rawInput: ev.args ?? ev.input ?? {}
            });
            return;
        }
        if (ev.type === 'tool_call_end' || ev.type === 'tool_result') {
            const toolCallId = String(ev.tool_call_id ?? ev.id ?? '');
            notify({
                sessionUpdate: 'tool_call_update',
                toolCallId,
                status: ev.success === false ? 'failed' : 'completed',
                content: [{ type: 'content', content: { type: 'text', text: String(ev.content ?? ev.result ?? '') } }]
            });
            return;
        }
        if (ev.type === 'plan' && Array.isArray(ev.entries)) {
            for (const entry of ev.entries) {
                notify({
                    sessionUpdate: 'plan',
                    entries: [{
                        content: String(entry?.content ?? entry?.title ?? ''),
                        priority: entry?.priority ?? 'medium',
                        status: entry?.status ?? 'pending'
                    }]
                });
            }
        }
    };

    return { emit, flush };
}


/**
 * Wraps a merci ChatSession as an ACP agent app.
 *
 * `createSession` gives each ACP id its own merci session, so concurrent
 * prompts on different ids run in parallel and never share a context. A
 * single `session` is shared by every id: its prompts are queued and run one
 * at a time. Either way a prompt's `_meta.merci` context and its `onTurnContext`
 * bridge are scoped to that prompt and restored when it ends.
 *
 * @param {{
 *   session?: MerciAcpSession,
 *   createSession?: AcpSessionFactory|null,
 *   name?: string,
 *   version?: string,
 *   onTurnContext?: AcpTurnContextHook|null,
 *   sessionService?: import('./session-service.mjs').SessionService|null,
 *   trajectoryStore?: import('./rea/trajectory.mjs').RunTrajectoryStore|null,
 *   loadSession?: boolean|null
 * }} arg0
 * @returns {import('@agentclientprotocol/sdk/unstable').AgentApp}
 */
export function createAcpAgent({
    session,
    createSession = null,
    name = 'merci-sdk',
    version = ACP_AGENT_VERSION,
    onTurnContext = null,
    sessionService = null,
    trajectoryStore = null,
    loadSession = false
} = {}) {
    if (typeof createSession !== 'function' && (!session || typeof session.run !== 'function')) {
        throw new ConfigurationError({ message: 'createAcpAgent requires a merci ChatSession (an object exposing run()) or a createSession factory.' });
    }
    if (sessionService !== null && (typeof sessionService !== 'object' || Array.isArray(sessionService))) {
        throw new ConfigurationError({ message: 'createAcpAgent: sessionService must be null or an object.', options: { option: 'sessionService' } });
    }
    if (trajectoryStore !== null && (typeof trajectoryStore !== 'object' || Array.isArray(trajectoryStore))) {
        throw new ConfigurationError({ message: 'createAcpAgent: trajectoryStore must be null or an object.', options: { option: 'trajectoryStore' } });
    }
    if (loadSession !== null && typeof loadSession !== 'boolean') {
        throw new ConfigurationError({ message: 'createAcpAgent: loadSession must be a boolean.', options: { option: 'load_session' } });
    }
    const loadSessionOptIn = loadSession === true && typeof createSession === 'function' && sessionService !== null;
    const app = agent({ name });

    /** @typedef {{id: string, aborts: Set<AbortController>, parent: string|null, cwd: string, session: Promise<MerciAcpSession>|null, tail: Promise<unknown>}} AcpSessionState */
    /** @type {Map<string, AcpSessionState>} */
    const sessions = new Map();
    /** The queue of the shared session: one run at a time, whichever ACP id asked. */
    const shared = { tail: /** @type {Promise<unknown>} */ (Promise.resolve()) };

    /**
     * The merci session an ACP id drives; a factory failure is not cached, so the next prompt retries it.
     * @param {{state: AcpSessionState}} arg0
     * @returns {Promise<MerciAcpSession>}
     */
    const sessionFor = ({ state }) => {
        if (typeof createSession !== 'function') return Promise.resolve(/** @type {MerciAcpSession} */ (session));
        const sessionId = sessionService === null ? state.id : `acp:${state.id}`;
        state.session ??= Promise.resolve(createSession({ sessionId, cwd: state.cwd, parentSessionId: state.parent }))
            .then((created) => {
                if (!created || typeof created.run !== 'function') {
                    throw new ConfigurationError({ message: 'createAcpAgent: createSession must return a merci ChatSession (an object exposing run()).' });
                }
                return created;
            })
            .catch((err) => { state.session = null; throw err; });
        return state.session;
    };
    /** @type {string} */
    const defaultCwd = process.cwd();

    /**
     * Cancels every in-flight turn of a session and forgets it.
     * `session/delete` and `session/close` share this: dropping the record
     * without aborting left a turn writing into a session nobody owns.
     * @param {string} id
     * @returns {void}
     */
    const dropSession = (id) => {
        const state = sessions.get(id);
        for (const abort of state?.aborts ?? []) abort.abort(new Error('Cancelled by the ACP client.'));
        state?.aborts.clear();
        sessions.delete(id);
    };

    /** The capabilities the connected client announced at initialize. */
    /** @typedef {{fs?: {readTextFile?: boolean, writeTextFile?: boolean}, terminal?: boolean, elicitation?: {form?: unknown}|null}} AcpClientCapabilities */
    /** @type {AcpClientCapabilities} */
    let clientCapabilities = {};

    app.onRequest(methods.agent.initialize, (ctx) => {
        clientCapabilities = ctx.params?.clientCapabilities ?? {};
        return {
            protocolVersion: PROTOCOL_VERSION,
            agentCapabilities: {
                promptCapabilities: { image: false, audio: false, embeddedContext: false },
                // Opt-in only: a stored SessionRecord plus a session factory can
                // restore a checkpoint. Without both, keep advertising false so the
                // capability never promises a replay the implementation cannot deliver.
                loadSession: loadSessionOptIn,
                // ACP 1.9.0 lifecycle. The schema treats `{}` as "supported";
                // a boolean would be silently dropped by ZodCatch.
                sessionCapabilities: { list: {}, delete: {}, close: {}, fork: {} }
            },
            agentInfo: { name, version }
        };
    });

    app.onRequest(methods.agent.authenticate, async () => ({}));

    app.onRequest(methods.agent.session.new, async (ctx) => {
        const sessionId = `merci-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
        const cwd = String(ctx.params?.cwd ?? defaultCwd);
        sessions.set(sessionId, { id: sessionId, aborts: new Set(), parent: null, cwd, session: null, tail: Promise.resolve() });
        if (sessionService !== null) {
            try {
                await sessionService.ensureSession({
                    sessionId: `acp:${sessionId}`,
                    threadId: `acp:${sessionId}`,
                    metadata: { acpId: sessionId, cwd }
                });
            } catch (err) {
                dropSession(sessionId);
                throw err;
            }
        }
        return { sessionId };
    });

    /** @param {{params?: {sessionId?: unknown, cwd?: unknown}}} ctx */
    const restoreLoadedSession = async (ctx) => {
        const requested = String(ctx.params?.sessionId ?? '');
        if (sessionService === null) {
            throw RequestError.invalidParams({ sessionId: requested }, 'Unknown ACP session.');
        }
        const record = await sessionService.get({ sessionId: `acp:${requested}` });
        if (!record) {
            throw RequestError.invalidParams({ sessionId: requested }, 'Unknown ACP session.');
        }
        /** @type {AcpSessionState} */
        const state = {
            id: requested,
            cwd: String(ctx.params?.cwd ?? record.metadata?.cwd ?? defaultCwd),
            parent: record.parentId ? record.parentId.replace(/^acp:/, '') : null,
            aborts: new Set(),
            session: null,
            tail: Promise.resolve()
        };
        sessions.set(requested, state);
        /** @type {MerciAcpSession} */
        let target;
        try {
            target = await sessionFor({ state });
        } catch (err) {
            dropSession(requested);
            throw err;
        }
        if (typeof target.loadCheckpoint !== 'function') {
            dropSession(requested);
            throw RequestError.invalidParams({ sessionId: requested }, 'Session checkpoint could not be loaded.');
        }
        try {
            await target.loadCheckpoint();
        } catch {
            dropSession(requested);
            throw RequestError.invalidParams({ sessionId: requested }, 'Session checkpoint could not be loaded.');
        }
        return {};
    };

    app.onRequest(methods.agent.session.load, (ctx) => {
        if (loadSessionOptIn) return restoreLoadedSession(ctx);
        const requested = String(ctx.params?.sessionId ?? '');
        if (!sessions.has(requested)) {
            throw RequestError.invalidParams({ sessionId: requested }, 'Unknown ACP session.');
        }
    });

    app.onRequest(methods.agent.session.list, () => ({
        sessions: [...sessions.values()].map((s) => ({ sessionId: s.id, cwd: s.cwd }))
    }));

    app.onRequest(methods.agent.session.delete, async (ctx) => {
        const requested = String(ctx.params?.sessionId ?? '');
        dropSession(requested);
        if (sessionService !== null) {
            const record = await sessionService.get({ sessionId: `acp:${requested}` });
            if (record) await sessionService.archive({ sessionId: `acp:${requested}` });
        }
        return {};
    });

    app.onRequest(methods.agent.session.close, async (ctx) => {
        const requested = String(ctx.params?.sessionId ?? '');
        dropSession(requested);
        if (sessionService !== null) {
            const record = await sessionService.get({ sessionId: `acp:${requested}` });
            if (record) await sessionService.archive({ sessionId: `acp:${requested}` });
        }
        return {};
    });

    app.onRequest(methods.agent.session.fork, async (ctx) => {
        const requested = String(ctx.params?.sessionId ?? '');
        const source = sessions.get(requested);
        if (!source) {
            throw RequestError.invalidParams({ sessionId: requested }, 'Unknown ACP session.');
        }
        const sessionId = `merci-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
        /** @type {AcpSessionState} */
        const state = { id: sessionId, aborts: new Set(), parent: source.id, cwd: source.cwd, session: null, tail: Promise.resolve() };
        sessions.set(sessionId, state);
        if (sessionService !== null) {
            try {
                let forked = false;
                if (typeof sessionService.hasSessionStore === 'function' && sessionService.hasSessionStore() === true) {
                    try {
                        const record = await sessionService.fork({
                            sessionId: `acp:${source.id}`,
                            newSessionId: `acp:${sessionId}`,
                            newThreadId: `acp:${sessionId}`
                        });
                        forked = true;
                        if (record?.metadata?.acpId !== sessionId || record?.metadata?.cwd !== source.cwd) {
                            await sessionService.update({
                                sessionId: `acp:${sessionId}`,
                                patch: { metadata: { acpId: sessionId, cwd: source.cwd } }
                            });
                        }
                    } catch (err) {
                        if (forked || !(err instanceof ConfigurationError && err.option === 'fork')) throw err;
                    }
                }
                if (!forked) {
                    await sessionService.ensureSession({
                        sessionId: `acp:${sessionId}`,
                        threadId: `acp:${sessionId}`,
                        parentId: `acp:${source.id}`,
                        metadata: { acpId: sessionId, cwd: source.cwd, forkedFrom: source.id }
                    });
                }
                // A branch is the parent as of the fork, not as of the branch's first prompt.
                if (typeof createSession === 'function') await sessionFor({ state });
            } catch (err) {
                dropSession(sessionId);
                throw err;
            }
        } else if (typeof createSession === 'function') {
            await sessionFor({ state });
        }
        return { sessionId };
    });

    app.onNotification(methods.agent.session.cancel, (ctx) => {
        const requested = String(ctx.params?.sessionId ?? '');
        const state = sessions.get(requested);
        // Every turn of the id: the running one and any still queued behind it.
        for (const abort of state?.aborts ?? []) abort.abort(new Error('Cancelled by the ACP client.'));
        state?.aborts.clear();
    });

    app.onRequest(methods.agent.session.prompt, async (ctx) => {
        const requested = String(ctx.params?.sessionId ?? '');
        const state = sessions.get(requested);
        if (!state) {
            throw RequestError.invalidParams({ sessionId: requested }, 'Unknown ACP session.');
        }
        const messageId = `msg-${requested}`;
        // ACP's extension slot is `_meta`: the SDK strips any other unknown field, so a
        // top-level `_merci` only survives a hand-rolled transport (kept as the fallback).
        const params = /** @type {{_meta?: Record<string, unknown>|null, _merci?: unknown}} */ (ctx.params);
        const env = /** @type {import('./agent-context.mjs').MerciEnvelope|import('./agent-context.mjs').AgentContext|null} */ (params?._meta?.merci ?? params?._merci);
        let incoming;
        try {
            incoming = contextFromMerciEnvelope({ env });
        } catch (err) {
            throw RequestError.invalidParams({ _merci: env }, formatErrorMessage(err));
        }

        const toolCallIds = new Map();
        const updates = createUpdateEmitter({ ctx, sessionId: requested, messageId, toolCallIds });
        // The controller exists before the turn is queued, so a cancel reaches a waiting prompt too.
        const abort = new AbortController();
        state.aborts.add(abort);
        const onExternalAbort = () => abort.abort(ctx.signal?.reason ?? new Error('Aborted'));
        if (ctx.signal) {
            if (ctx.signal.aborted) onExternalAbort();
            else ctx.signal.addEventListener('abort', onExternalAbort, { once: true });
        }

        const turn = async () => {
            if (abort.signal.aborted) return { stopReason: ACP_STOP_REASONS.CANCELLED };
            /** @type {MerciAcpSession} */
            let target;
            try {
                target = await sessionFor({ state });
            } catch (err) {
                if (abort.signal.aborted) return { stopReason: ACP_STOP_REASONS.CANCELLED };
                throw err;
            }
            // A cancel that landed while the factory ran.
            if (abort.signal.aborted) return { stopReason: ACP_STOP_REASONS.CANCELLED };
            const previousContext = target._agentContext;
            if (incoming) target._agentContext = incoming;
            /** @type {void|(() => void)} */
            let cleanup = undefined;
            try {
                cleanup = onTurnContext ? onTurnContext(clientBridge({ ctx, sessionId: requested })) : undefined;
                const answer = await target.run({ initialInput: promptText({ blocks: ctx.params.prompt }), options: {
                    signal: abort.signal,
                    onEvent: (e) => { updates.emit(e); }
                } });
                // A fallback sentinel is not an answer: fail the prompt request
                // instead of reporting a successful end_turn.
                const kind = fallbackKind({ text: typeof answer === 'string' ? answer : '' });
                if (kind !== null) throw new Error(`The model produced no usable answer (${kind} fallback).`);
                return { stopReason: ACP_STOP_REASONS.END_TURN };
            } catch (err) {
                if (abort.signal.aborted) return { stopReason: ACP_STOP_REASONS.CANCELLED };
                throw err;
            } finally {
                // Drain in-flight session/update notifies before responding with stopReason.
                await updates.flush();
                if (incoming) target._agentContext = previousContext;
                if (typeof cleanup === 'function') cleanup();
            }
        };

        // One run at a time per merci session: its own lane with a factory, the shared lane without.
        const lane = typeof createSession === 'function' ? state : shared;
        const result = lane.tail.then(turn);
        lane.tail = result.catch(() => {});
        try {
            return await result;
        } finally {
            state.aborts.delete(abort);
            if (ctx.signal) ctx.signal.removeEventListener('abort', onExternalAbort);
        }
    });

    // ── The client side of ACP ─────────────────────────────────────────────
    // The client context only exists for the duration of a request, so the
    // agent hands the caller the client-side methods it can call: permission
    // requests, elicitation and the editor's filesystem. A caller wires them
    // into its own tool layer (for example a shell tool's approval callback).

    /**
     * @param {{ctx: AcpRequestContext, sessionId: string}} arg0
     * @returns {AcpClientBridge}
     */
    const clientBridge = ({ ctx, sessionId }) => {
        /**
         * @param {AcpPermissionRequest} opts
         * @returns {Promise<unknown>}
         */
        const requestPermission = async (opts) => ctx.client.request(methods.client.session.requestPermission, {
            sessionId,
            toolCall: opts?.toolCall ?? { toolCallId: `call_${Date.now().toString(36)}`, title: 'tool', kind: 'other', status: 'pending', rawInput: opts?.input ?? {} },
            options: opts?.options ?? []
        });
        /**
         * @param {AcpElicitRequest} opts
         * @returns {Promise<unknown>}
         */
        const elicit = async (opts) => {
            // A capability the client never announced is never called.
            if (!clientCapabilities?.elicitation?.form) {
                throw new Error('The connected ACP client does not offer elicitation/form.');
            }
            return ctx.client.request(methods.client.elicitation.create, {
                // ACP v1.9: an elicitation is a FORM-mode request tied to a
                // scope. Without `mode` and the session scope a strict client
                // rejects the params (-32602) and the editor never sees the
                // question.
                mode: 'form',
                sessionId,
                message: opts?.message ?? '',
                requestedSchema: opts?.schema ?? { type: 'object', properties: {} }
            });
        };
        /**
         * A capability the client did not announce is never called.
         * @param {Object} opts
         * @returns {Promise<unknown>}
         */
        const readFile = async (opts) => {
            if (!clientCapabilities?.fs?.readTextFile) {
                throw new Error('The connected ACP client does not offer fs/read_text_file.');
            }
            return ctx.client.request(methods.client.fs.readTextFile, opts);
        };
        /**
         * @param {Object} opts
         * @returns {Promise<unknown>}
         */
        const writeFile = async (opts) => {
            if (!clientCapabilities?.fs?.writeTextFile) {
                throw new Error('The connected ACP client does not offer fs/write_text_file.');
            }
            return ctx.client.request(methods.client.fs.writeTextFile, opts);
        };
        /**
         * The editor's terminal. ACP's `terminal/*` is a client-side capability:
         * the agent asks the editor to run the command, then polls/kills/releases
         * the handle. Every method refuses when the client did not announce
         * `terminal: true` — an unadvertised capability is never called.
         * @param {{method: string, params: Record<string, unknown>}} arg0
         * @returns {Promise<unknown>}
         */
        const terminalRequest = async ({ method, params }) => {
            if (!clientCapabilities?.terminal) {
                throw new Error(`The connected ACP client does not offer ${method}.`);
            }
            return ctx.client.request(method, params);
        };
        /**
         * @param {AcpTerminalCreateRequest} opts
         * @returns {Promise<unknown>} `{ terminalId }`
         */
        const createTerminal = async (opts) => terminalRequest({ method: methods.client.terminal.create, params: {
            sessionId,
            command: opts?.command,
            args: opts?.args ?? [],
            ...(opts?.env ? { env: opts.env } : {}),
            ...(opts?.cwd != null ? { cwd: opts.cwd } : {}),
            ...(opts?.outputByteLimit != null ? { outputByteLimit: opts.outputByteLimit } : {}),
        } });
        /**
         * @param {{terminalId: string}} opts
         * @returns {Promise<unknown>} `{ output, truncated, exitStatus? }`
         */
        const terminalOutput = async (opts) => terminalRequest({ method: methods.client.terminal.output, params: { sessionId, terminalId: opts?.terminalId } });
        /**
         * @param {{terminalId: string}} opts
         * @returns {Promise<unknown>} `{ exitCode?, signal? }`
         */
        const waitForTerminalExit = async (opts) => terminalRequest({ method: methods.client.terminal.waitForExit, params: { sessionId, terminalId: opts?.terminalId } });
        /**
         * @param {{terminalId: string}} opts
         * @returns {Promise<unknown>}
         */
        const killTerminal = async (opts) => terminalRequest({ method: methods.client.terminal.kill, params: { sessionId, terminalId: opts?.terminalId } });
        /**
         * @param {{terminalId: string}} opts
         * @returns {Promise<unknown>}
         */
        const releaseTerminal = async (opts) => terminalRequest({ method: methods.client.terminal.release, params: { sessionId, terminalId: opts?.terminalId } });
        return { sessionId, client: ctx.client, requestPermission, elicit, readFile, writeFile, createTerminal, terminalOutput, waitForTerminalExit, killTerminal, releaseTerminal };
    };

    return app;
}
