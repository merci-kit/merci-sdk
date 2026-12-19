// @ts-check
/**
 * Example 27 — merci behind an editor protocol.
 *
 * An editor speaks the Agent Client Protocol to this process. The ACP client is
 * the official SDK client on the other end of a real NDJSON transport (two
 * byte pipes, in memory); the ACP agent is `createAcpAgent` wrapping a live
 * merci session scoped to a workspace.
 *
 *   A — the editor connects : `initialize` negotiates ACP v1 and reports
 *       `ACP_AGENT_VERSION`; the client announces its capabilities.
 *   B — session/new         : the agent mints a session id and the merci
 *       session factory receives the editor's cwd; `session/list` shows it.
 *   C — a coding question   : a real model reads `config.json` in the workspace
 *       and answers with the retry limit; every thought, message chunk and tool
 *       call arrives as a `session/update` notification over the transport, and
 *       the turn ends with `ACP_STOP_REASONS.END_TURN`.
 *   D — permissions         : `permissionAllowed` grants only an option the
 *       agent offered — a reject, an unknown option id, a cancelled outcome and
 *       an empty list all deny. Then a live shell command is offered to the
 *       editor, the editor rejects it, and the command never runs.
 *   E — cancellation        : `session/cancel` is a notification, sent while the
 *       turn is streaming; the prompt resolves with the CANCELLED stop reason.
 *   F — session lifecycle   : `session/fork` copies the checkpoint into a
 *       branch, `session/delete` archives the branch, `session/load` restores
 *       the original checkpoint (`loadSession` advertised true), and
 *       `session/close` archives the original.
 *
 * REA: each ACP id mirrors an `acp:<id>` SessionRecord, checkpoints use a
 * `LocalFileSessionStore`, and the live turn persists a REA trajectory.
 *
 * What this shows:
 *   - the ACP v1 agent and session lifecycle, driven by a real client
 *   - fail-closed permissions wired from a shell gate to the editor
 *   - stop reasons as the protocol's answer for every turn
 *
 * Run: `node examples/27_acp_agent.mjs`
 * Needs: `PROVIDER` + provider credentials in `secret.env`.
 *
 * @version 0.23.0
 */
import { EventEmitter } from 'node:events';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
    EVENTS, LocalFileRunTrajectoryStore,
    createSessionService,
    defaultDisplay, initializeClient, loadCredentials, log,
} from 'merci-sdk';
import { ACP_AGENT_VERSION, ACP_STOP_REASONS, createAcpAgent, permissionAllowed } from 'merci-sdk/acp';
import { createContextTools, createShellTool } from 'merci-sdk/tools';
import { LocalFileSessionStore } from 'merci-sdk/sessions';
import { client, methods, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk/unstable';
import { SCRATCH_DIR } from './_shared/real-tools.mjs';
import { reportUsage, resolveExample, runMain, trackUsage, warnEmptyAnswer, wireClient } from './_shared/example-utils.mjs';

const WORKSPACE = join(SCRATCH_DIR, '27-acp-workspace');
const STATE_DIR = join(SCRATCH_DIR, '27-acp-state');
const SESSION_STORE_DIR = join(STATE_DIR, 'sessions', 'checkpoints');
const CONFIG_FILE = join(WORKSPACE, 'config.json');
const CONFIG = { service: 'billing', retryLimit: 3, timeoutSeconds: 30 };
const EDITOR_FILE = join(WORKSPACE, 'editor-only.txt');
const CODING_QUESTION = 'Read the file config.json in this workspace and report the retry limit. Answer in one sentence and name the file you read.';
const SHELL_QUESTION = `Run this exact shell command with the shell tool: node -e "require('node:fs').writeFileSync('editor-only.txt','ran')" . Then report the outcome in one sentence.`;
const LONG_QUESTION = 'Write a 300-word description of a deployment pipeline, with headings.';

const ALLOW = { optionId: 'opt-allow', name: 'Allow once', kind: 'allow_once' };
const REJECT = { optionId: 'opt-reject', name: 'Reject', kind: 'reject_once' };
const CASES = [
    { name: 'allow_once', options: [ALLOW], answer: { outcome: { outcome: 'selected', optionId: 'opt-allow' } }, expected: true },
    { name: 'reject_once', options: [REJECT], answer: { outcome: { outcome: 'selected', optionId: 'opt-reject' } }, expected: false },
    { name: 'an option id that was never offered', options: [ALLOW], answer: { outcome: { outcome: 'selected', optionId: 'never-offered' } }, expected: false },
    { name: 'a cancelled outcome', options: [ALLOW], answer: { outcome: { outcome: 'cancelled' } }, expected: false },
    { name: 'an empty option list', options: [], answer: { outcome: { outcome: 'selected', optionId: 'opt-allow' } }, expected: false },
];

/**
 * Two byte pipes wired into a pair of NDJSON streams: the agent writes one way,
 * the client writes the other. Real protocol bytes, no child process.
 */
function ndjsonDuplex() {
    const clientToAgent = new TransformStream();
    const agentToClient = new TransformStream();
    return {
        agentStream: ndJsonStream(agentToClient.writable, clientToAgent.readable),
        clientStream: ndJsonStream(clientToAgent.writable, agentToClient.readable),
    };
}

/** @param {{filePath: string}} arg0 */
async function exists({ filePath }) {
    try {
        await readFile(filePath);
        return true;
    } catch {
        return false;
    }
}

async function main() {
    const { provider, toolModel } = resolveExample();
    const { client: sdk } = await initializeClient({ provider, options: loadCredentials({ provider }) });
    wireClient({ client: sdk });
    const usage = trackUsage({ client: sdk });

    log.header({ t: `Example 27 — ACP v1: merci behind an editor protocol (${provider})` });
    await rm(WORKSPACE, { recursive: true, force: true });
    await mkdir(WORKSPACE, { recursive: true });
    await rm(STATE_DIR, { recursive: true, force: true });
    await mkdir(join(STATE_DIR, 'sessions'), { recursive: true });
    await mkdir(SESSION_STORE_DIR, { recursive: true });
    await mkdir(join(STATE_DIR, 'rea-runs'), { recursive: true });
    const sessionStore = new LocalFileSessionStore({ dir: SESSION_STORE_DIR });
    const sessionService = createSessionService({ indexFile: join(STATE_DIR, 'sessions', 'index.json'), sessionStore });
    const trajectoryStore = new LocalFileRunTrajectoryStore({ dir: join(STATE_DIR, 'rea-runs') });
    await writeFile(CONFIG_FILE, `${JSON.stringify(CONFIG, null, 2)}\n`, 'utf8');
    await writeFile(join(WORKSPACE, 'AGENTS.md'), '# House rules\n\n- Answer from the files in this workspace.\n- Name the file you read.\n', 'utf8');
    log.option({ name: 'workspace', value: WORKSPACE, source: 'withAutoContext({ root }) + context tools + shell roots' });
    log.option({ name: 'transport', value: 'NDJSON over two in-memory byte pipes', source: 'ndJsonStream(...) — the official ACP transport framing' });
    log.option({ name: 'model', value: toolModel, source: 'resolveExample().toolModel' });
    log.option({ name: 'agent', value: `merci-sdk ${ACP_AGENT_VERSION}`, source: `createAcpAgent({ createSession, sessionService, trajectoryStore, loadSession: true }) · protocol ${PROTOCOL_VERSION}` });
    log.option({ name: 'state', value: STATE_DIR, source: 'LocalFileSessionStore + SessionService + LocalFileRunTrajectoryStore' });

    let checks = 0;
    let failures = 0;
    /** @param {{name: string, ok: boolean, detail?: string}} arg0 */
    const check = ({ name, ok, detail = '' }) => {
        checks++;
        if (!ok) failures++;
        log.check({ name, passed: ok, detail });
    };

    /** The editor-side bridge of the turn currently in flight. */
    const turnBridge = { current: /** @type {any} */ (null) };
    /** The shell gate's live verdicts, captured where the gate decides. */
    const gate = { requests: 0, allowed: 0, denied: 0, started: 0 };
    const shellEvents = new EventEmitter();
    shellEvents.on(EVENTS.SHELL.COMMAND_START, () => { gate.started += 1; });

    const shellTool = createShellTool({ options: {
        roots: [WORKSPACE],
        cwd: WORKSPACE,
        eventEmitter: shellEvents,
        approvalCallback: async (/** @type {string} */ command, /** @type {any[]} */ args) => {
            const bridge = turnBridge.current;
            if (!bridge) return false;
            gate.requests += 1;
            const options = [ALLOW, REJECT];
            const response = await bridge.requestPermission({
                toolCall: { toolCallId: `gate-${gate.requests}`, title: `${command} ${Array.isArray(args) ? args.join(' ') : ''}`, kind: 'execute', status: 'pending', rawInput: { command, args } },
                options,
            });
            const allowed = permissionAllowed({ response, options });
            if (allowed) gate.allowed += 1;
            else gate.denied += 1;
            return allowed;
        },
    } });

    /** @type {Array<{sessionId: string, acpSessionId: string, cwd: string, parentSessionId: string|null}>} */
    const spawned = [];
    /** @type {any[]} */
    const builtSessions = [];
    const checkpointLoads = { calls: 0, messages: 0 };
    const app = createAcpAgent({
        createSession: ({ sessionId, cwd, parentSessionId }) => {
            const createdSessionId = String(sessionId);
            spawned.push({
                sessionId: createdSessionId,
                acpSessionId: createdSessionId.replace(/^acp:/, ''),
                cwd: String(cwd),
                parentSessionId: parentSessionId === null || parentSessionId === undefined ? null : String(parentSessionId),
            });
            const built = sdk.session(toolModel)
                .withAutoContext({ options: { root: cwd } })
                .withTools({ tools: [...createContextTools({ options: { root: cwd } }), shellTool] })
                .withSystemMessage('You are a coding agent inside an editor. Read files before you answer. Use the shell tool when the request names a command. If a tool is denied, report the denial and stop — never retry the same call.')
                .withSessionService({ service: sessionService, sessionId: createdSessionId, threadId: createdSessionId })
                .withSessionStore({ store: sessionStore, threadId: createdSessionId })
                .withRea({ trajectoryStore });
            const loadCheckpoint = built.loadCheckpoint.bind(built);
            /** @type {any} */ (built).loadCheckpoint = async () => {
                const loaded = await loadCheckpoint();
                checkpointLoads.calls += 1;
                checkpointLoads.messages = Array.isArray(loaded?.messages) ? loaded.messages.length : 0;
                return loaded;
            };
            builtSessions.push(built);
            return built;
        },
        sessionService,
        trajectoryStore,
        loadSession: true,
        onTurnContext: (/** @type {any} */ bridge) => { turnBridge.current = bridge; },
    });

    const { agentStream, clientStream } = ndjsonDuplex();
    const agentConnection = app.connect(agentStream);
    const clientApp = client({ name: 'merci-acp-editor' });
    /** @type {any} */
    const editor = { ctx: null, updates: [], permissionRequests: [], cancelOnFirstChunk: false, cancelSent: false };

    clientApp.onNotification(methods.client.session.update, (/** @type {any} */ { params }) => {
        editor.updates.push(params.update);
        if (editor.cancelOnFirstChunk && !editor.cancelSent && params.update?.sessionUpdate === 'agent_message_chunk') {
            editor.cancelSent = true;
            void editor.ctx?.notify(methods.agent.session.cancel, { sessionId: params.sessionId });
        }
    });
    clientApp.onRequest(methods.client.session.requestPermission, (/** @type {any} */ { params }) => {
        editor.permissionRequests.push(params);
        // This editor refuses every permission it is asked for: fail closed.
        return { outcome: { outcome: 'selected', optionId: REJECT.optionId } };
    });

    try {
        await clientApp.connectWith(clientStream, async (/** @type {any} */ ctx) => {
            editor.ctx = ctx;

            // ── A: the editor connects ────────────────────────────────────────
            log.section({ t: 'A — the editor connects: initialize over the transport' });
            const init = /** @type {any} */ (await ctx.request(methods.agent.initialize, {
                protocolVersion: PROTOCOL_VERSION,
                clientCapabilities: { fs: { readTextFile: true }, elicitation: { form: {} } },
            }));
            log.event({ type: 'acp.initialize', payload: { protocolVersion: init.protocolVersion, agent: init.agentInfo?.name, version: init.agentInfo?.version } });
            check({ name: 'A: initialize negotiates ACP v1', ok: init.protocolVersion === PROTOCOL_VERSION, detail: `protocol=${init.protocolVersion}` });
            check({ name: 'A: the agent reports the merci agent version', ok: init.agentInfo?.version === ACP_AGENT_VERSION, detail: `${init.agentInfo?.name} ${init.agentInfo?.version}` });
            check({ name: 'A: the agent advertises loadSession', ok: init.agentCapabilities?.loadSession === true, detail: `loadSession=${init.agentCapabilities?.loadSession}` });

            // ── B: session/new ───────────────────────────────────────────────
            log.section({ t: 'B — session/new: the editor opens a workspace session' });
            const created = /** @type {any} */ (await ctx.request(methods.agent.session.new, { cwd: WORKSPACE, mcpServers: [] }));
            const sessionId = String(created.sessionId);
            const listed = /** @type {any} */ (await ctx.request(methods.agent.session.list, {}));
            log.option({ name: 'session.id', value: sessionId, source: "ctx.request(methods.agent.session.new, { cwd })" });
            check({ name: 'B: the agent minted a merci session id', ok: /^merci-/.test(sessionId), detail: sessionId });
            check({ name: 'B: session/list holds exactly that session', ok: listed.sessions?.length === 1 && listed.sessions[0]?.sessionId === sessionId, detail: `sessions=${listed.sessions?.length ?? 0}` });
            const newRecord = await sessionService.get({ sessionId: `acp:${sessionId}` });
            check({
                name: 'B: session/new mirrors an acp:<id> SessionRecord with acpId and cwd',
                ok: Boolean(newRecord)
                    && newRecord?.threadId === `acp:${sessionId}`
                    && newRecord?.metadata?.acpId === sessionId
                    && newRecord?.metadata?.cwd === WORKSPACE
                    && newRecord?.status !== 'archived',
                detail: `${newRecord?.id ?? '(none)'} metadata=${JSON.stringify(newRecord?.metadata ?? null)}`,
            });

            // ── C: a real coding question ────────────────────────────────────
            log.section({ t: 'C — a coding question: prompt → session/update → end_turn' });
            editor.updates = [];
            log.user({ m: CODING_QUESTION });
            const coding = /** @type {any} */ (await ctx.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: 'text', text: CODING_QUESTION }] }));
            const kinds = editor.updates.map((/** @type {any} */ update) => update.sessionUpdate);
            const answerText = editor.updates
                .filter((/** @type {any} */ update) => update.sessionUpdate === 'agent_message_chunk')
                .map((/** @type {any} */ update) => update.content?.text ?? '')
                .join('');
            const toolTitles = editor.updates
                .filter((/** @type {any} */ update) => update.sessionUpdate === 'tool_call')
                .map((/** @type {any} */ update) => update.title ?? update.toolCallId);
            warnEmptyAnswer({ answer: answerText, label: 'the ACP turn' });
            log.list({ title: 'session/update kinds', items: [...new Set(kinds)] });
            log.list({ title: 'tool calls the editor saw', items: toolTitles.length > 0 ? toolTitles : ['(none — answered from the workspace block)'] });
            check({ name: 'C: the model answered with the retry limit from config.json', ok: /\b3\b/.test(answerText) && /config\.json/i.test(answerText), detail: log.truncate({ text: answerText, n: 160 }) });
            check({ name: 'C: the answer arrived as agent_message_chunk updates', ok: kinds.includes('agent_message_chunk') && answerText.length > 0, detail: `${kinds.length} update(s)` });
            check({ name: 'C: the turn ends with end_turn', ok: coding.stopReason === ACP_STOP_REASONS.END_TURN, detail: `stopReason=${coding.stopReason}` });
            check({
                name: 'C: the merci session was built for the editor cwd and acp:<id> mapping',
                ok: spawned[0]?.sessionId === `acp:${sessionId}` && spawned[0]?.acpSessionId === sessionId && spawned[0]?.cwd === WORKSPACE && spawned[0]?.parentSessionId === null,
                detail: `${spawned[0]?.sessionId} (${spawned[0]?.acpSessionId}) @ ${spawned[0]?.cwd}`,
            });
            const liveRecord = await sessionService.get({ sessionId: `acp:${sessionId}` });
            const liveOutcome = /** @type {Record<string, any>|null} */ (liveRecord?.outcome ?? null);
            check({
                name: 'C: the live prompt records an outcome and lastRevision without archiving',
                ok: Boolean(liveRecord)
                    && liveRecord?.status !== 'archived'
                    && liveRecord?.archivedAt === null
                    && liveOutcome !== null
                    && liveOutcome.status === 'unverified'
                    && liveRecord?.lastRevision !== null,
                detail: `status=${liveRecord?.status} outcome=${JSON.stringify(liveOutcome)} lastRevision=${String(liveRecord?.lastRevision)}`,
            });
            const liveBuilt = builtSessions[0];
            const liveRea = liveBuilt?.getLastReaRun?.() ?? null;
            const liveTrajectory = liveRea?.state?.runId ? await trajectoryStore.load(liveRea.state.runId) : null;
            check({
                name: 'C: the live turn persisted a REA trajectory through the store',
                ok: Boolean(liveRea?.state?.runId)
                    && liveTrajectory?.runId === liveRea.state.runId
                    && Array.isArray(liveTrajectory?.records) && liveTrajectory.records.length > 0,
                detail: `run=${String(liveRea?.state?.runId ?? '(none)')} status=${String(liveRea?.state?.status ?? '(none)')} records=${liveTrajectory?.records?.length ?? 0}`,
            });

            // ── D: fail-closed permissions ───────────────────────────────────
            log.section({ t: 'D — permissions: only an offered allow grants anything' });
            const verdicts = CASES.map((testCase) => ({
                name: testCase.name,
                allowed: permissionAllowed({ response: testCase.answer, options: testCase.options }),
                expected: testCase.expected,
            }));
            log.list({ title: 'permissionAllowed verdicts', items: verdicts.map((verdict) => `${verdict.name} → ${verdict.allowed ? 'allow' : 'deny'}`) });
            check({ name: 'D: every static verdict matches the fail-closed rule', ok: verdicts.every((verdict) => verdict.allowed === verdict.expected), detail: verdicts.map((verdict) => `${verdict.name}=${verdict.allowed}`).join(' ') });

            editor.updates = [];
            editor.permissionRequests = [];
            log.user({ m: SHELL_QUESTION });
            const denied = /** @type {any} */ (await ctx.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: 'text', text: SHELL_QUESTION }] }));
            const denialText = editor.updates
                .filter((/** @type {any} */ update) => update.sessionUpdate === 'agent_message_chunk')
                .map((/** @type {any} */ update) => update.content?.text ?? '')
                .join('');
            log.event({ type: 'acp.permission', payload: { requests: editor.permissionRequests.length, gate } });
            check({ name: 'D: the shell gate asked the editor for permission', ok: editor.permissionRequests.length >= 1 && gate.requests >= 1, detail: `requests=${editor.permissionRequests.length} gate=${gate.requests}` });
            check({
                name: 'D: the offered request names the real command',
                ok: editor.permissionRequests[0]?.toolCall?.rawInput?.command === 'node' && editor.permissionRequests[0]?.sessionId === sessionId,
                detail: `${editor.permissionRequests[0]?.toolCall?.rawInput?.command} ${JSON.stringify(editor.permissionRequests[0]?.toolCall?.rawInput?.args ?? null)}`,
            });
            check({ name: 'D: the editor rejection denied the call', ok: gate.denied >= 1 && gate.allowed === 0, detail: `denied=${gate.denied} allowed=${gate.allowed}` });
            check({ name: 'D: the denied command never ran', ok: gate.started === 0 && !(await exists({ filePath: EDITOR_FILE })), detail: `command starts=${gate.started}, editor-only.txt ${(await exists({ filePath: EDITOR_FILE })) ? 'exists' : 'absent'}` });
            check({ name: 'D: the model reported the denial', ok: denied.stopReason === ACP_STOP_REASONS.END_TURN && /denied|refus|not permitted|not allowed/i.test(denialText), detail: log.truncate({ text: denialText, n: 140 }) });

            // ── E: cancellation is a notification ────────────────────────────
            log.section({ t: 'E — cancellation: a notification that stops the turn' });
            editor.updates = [];
            editor.cancelOnFirstChunk = true;
            editor.cancelSent = false;
            log.user({ m: LONG_QUESTION });
            const long = /** @type {any} */ (await ctx.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: 'text', text: LONG_QUESTION }] }));
            check({ name: 'E: the cancel went out while the turn was streaming', ok: editor.cancelSent === true, detail: `chunks before cancel=${editor.updates.length}` });
            check({ name: 'E: the turn stopped with the cancelled stop reason', ok: long.stopReason === ACP_STOP_REASONS.CANCELLED, detail: `stopReason=${long.stopReason}` });
            const afterCancel = /** @type {any} */ (await ctx.request(methods.agent.session.list, {}));
            check({ name: 'E: the connection stays usable after the cancel', ok: afterCancel.sessions?.length === 1, detail: `sessions=${afterCancel.sessions?.length ?? 0}` });
            log.list({ title: 'stop reasons exercised', items: [ACP_STOP_REASONS.END_TURN, ACP_STOP_REASONS.CANCELLED].map((reason) => `${reason} (${String(reason) === coding.stopReason || String(reason) === long.stopReason ? 'observed' : 'offered'})`) });

            // ── F: session lifecycle — fork, delete, load, close ─────────────
            log.section({ t: 'F — session lifecycle: fork, delete, load, close' });
            const originalCheckpoint = await sessionStore.load(`acp:${sessionId}`);
            check({
                name: 'F: the live session wrote a checkpoint under acp:<id>',
                ok: Boolean(originalCheckpoint) && Array.isArray(originalCheckpoint?.messages) && originalCheckpoint.messages.length > 0,
                detail: `messages=${originalCheckpoint?.messages?.length ?? 0}`,
            });
            const forked = /** @type {any} */ (await ctx.request(methods.agent.session.fork, { sessionId, cwd: WORKSPACE, mcpServers: [] }));
            const branchId = String(forked.sessionId);
            const forkRecord = await sessionService.get({ sessionId: `acp:${branchId}` });
            const forkCheckpoint = await sessionStore.load(`acp:${branchId}`);
            const forkSpawn = spawned[spawned.length - 1];
            log.option({ name: 'session.fork', value: branchId, source: "ctx.request(methods.agent.session.fork, { sessionId })" });
            check({
                name: 'F: session/fork mints a new id and an acp:<newId> record with acpId, cwd and forkedFrom',
                ok: branchId.length > 0
                    && branchId !== sessionId
                    && Boolean(forkRecord)
                    && forkRecord?.metadata?.acpId === branchId
                    && forkRecord?.metadata?.cwd === WORKSPACE
                    && typeof forkRecord?.metadata?.forkedFrom === 'string'
                    && String(forkRecord?.metadata?.forkedFrom ?? '').includes(sessionId),
                detail: `${branchId} metadata=${JSON.stringify(forkRecord?.metadata ?? null)}`,
            });
            check({
                name: 'F: session/fork copied the checkpoint into the branch',
                ok: Boolean(forkCheckpoint) && Array.isArray(forkCheckpoint?.messages) && forkCheckpoint.messages.length > 0,
                detail: `branch=${branchId} messages=${forkCheckpoint?.messages?.length ?? 0}`,
            });
            check({
                name: 'F: the fork factory preserved parentSessionId and the acp:<newId> mapping',
                ok: forkSpawn?.sessionId === `acp:${branchId}` && forkSpawn?.acpSessionId === branchId && forkSpawn?.parentSessionId === sessionId,
                detail: `${forkSpawn?.sessionId} parent=${String(forkSpawn?.parentSessionId ?? '(none)')}`,
            });
            await ctx.request(methods.agent.session.delete, { sessionId: branchId });
            const deletedRecord = await sessionService.get({ sessionId: `acp:${branchId}` });
            const afterDelete = /** @type {any} */ (await ctx.request(methods.agent.session.list, {}));
            check({
                name: 'F: session/delete archives the branch and the local list returns to the original',
                ok: deletedRecord?.status === 'archived'
                    && deletedRecord?.archivedAt != null
                    && afterDelete.sessions?.length === 1
                    && afterDelete.sessions[0]?.sessionId === sessionId,
                detail: `branch.status=${deletedRecord?.status} sessions=${afterDelete.sessions?.length ?? 0}`,
            });
            const loaded = /** @type {any} */ (await ctx.request(methods.agent.session.load, { sessionId, cwd: WORKSPACE, mcpServers: [] }));
            const loadSpawn = spawned[spawned.length - 1];
            check({
                name: 'F: session/load restores the original checkpoint before close',
                ok: Object.keys(loaded ?? {}).length === 0
                    && checkpointLoads.calls >= 1
                    && checkpointLoads.messages > 0
                    && loadSpawn?.sessionId === `acp:${sessionId}`
                    && loadSpawn?.cwd === WORKSPACE,
                detail: `loadCheckpoint.calls=${checkpointLoads.calls} messages=${checkpointLoads.messages} result=${JSON.stringify(loaded)}`,
            });
            await ctx.request(methods.agent.session.close, { sessionId });
            const closedRecord = await sessionService.get({ sessionId: `acp:${sessionId}` });
            const finalList = /** @type {any} */ (await ctx.request(methods.agent.session.list, {}));
            check({
                name: 'F: session/close archives the original and leaves the local list empty',
                ok: closedRecord?.status === 'archived'
                    && closedRecord?.archivedAt != null
                    && finalList.sessions?.length === 0,
                detail: `status=${closedRecord?.status} sessions=${finalList.sessions?.length ?? 0}`,
            });
        });
    } finally {
        agentConnection.close();
    }

    reportUsage({ provider, usage });
    log.totals({ entries: { checks, failed: failures, 'shell.requests': gate.requests, 'shell.denied': gate.denied, 'shell.started': gate.started } });
    if (failures === 0) log.success({ m: 'ACP v1 lifecycle, permissions and stop reasons verified.' });
    else log.warn({ m: `${failures}/${checks} live check(s) failed — inspect the log above.` });
}

runMain({ mainFn: main });
