// @ts-check
/**
 * Example 33 — Agent swarm: web investigation, then festive execution (Santa Claus vs Ded Moroz).
 *
 * A live investigation phase feeds a live execution phase. Every section is a
 * step a real team takes:
 *
 *   A — setup          : three discussion agents (lead, analyst, writer) and two
 *       delegated profiles (`researcher` with a nested `fact_checker`). The
 *       shared scratchpad is one memory bank on disk plus one todo Map, passed
 *       to every agent turn with `scope: 'shared'`.
 *   B — investigation  : a web-enabled session uses `web_search`, `web_scrape`
 *       and the `browser` read leg to investigate Santa Claus vs Ded Moroz.
 *       The scrape/browser targets are selected from the live search results
 *       (no fixed URL hints); the findings are saved into the shared scratchpad
 *       and injected into the execution objective, so every worker builds on
 *       what was found.
 *   C — execution      : `runTasks` executes a dependency DAG — the lead frames
 *       workstreams, `researcher` (a delegated subagent) runs in parallel with
 *       `analyst`, and `writer` drafts the festive brief. The researcher calls
 *       the `task` tool to spawn a nested `fact_checker`. The draft task carries
 *       an LLM `verify` gate: its first attempt omits the recommendation and
 *       owner, the judge rejects it with evidence, and the verification retry
 *       loop feeds that evidence back to the writer for a corrected attempt.
 *   D — team progress  : `judge({ asVerdict: true })` evaluates the team's
 *       progress after the tasks. The progress gate rejects it because the
 *       ledger has no formal lead sign-off yet; that reason drives
 *       `replan({ mode: 'minor' })` — every agent revises and the lead posts the
 *       required `SIGN-OFF: GO | NO-GO` line with owner and condition.
 *   E — communication  : one sequential `discuss` round lets every agent read
 *       the others' ledger entries; the shared todos and memory show the same
 *       coordination through the scratchpad. The re-judged team state is then
 *       accepted.
 *   F — final output   : `aggregate` with the lead persona synthesizes the
 *       accepted ledger into the final festive comparison brief.
 *   G — publication    : a direct `createReaRun` publication gate records all
 *       six REA phases and twelve canonical record types — plan, action,
 *       observation, memory update, verification, approval request/resolution,
 *       decision and run end — proves `evaluateStop` ordered precedence, replays
 *       the persisted trajectory, and publishes the brief plus gate receipt in
 *       the `WorkspaceRegistry`-bound campaign workspace.
 *
 * v0.32.0 durability used across the run:
 *   - `SessionService`: role SessionRecords with lineage, per-run leases,
 *     checkpoint delegation, fork and archive/remove cleanup.
 *   - `TeamService`: lead/worker roster, DAG assignments, append-only decisions
 *     for the replan and launch, and task reports.
 *   - `WorkspaceRegistry`: project-scoped brief workspace bound to a session,
 *     beforeRun/afterRun claims and delivery inside the workspace.
 *   - REA kernel: every investigation chat run and DiscussionSession engine
 *     operation persists a trajectory in one `LocalFileRunTrajectoryStore`.
 *
 * Public API: `DiscussionSession`, `LocalFileMemoryProvider`,
 * `LocalFileRunTrajectoryStore`, `createReaRun`, `createSessionService`,
 * `createTeamService`, `LocalFileTeamStore`, `evaluateStop`,
 * `findPendingApprovals`, `REA_PHASE`, `REA_RECORD_TYPE`, `REA_RUN_STATUS`,
 * `REA_STOP_REASON`, `TRAJECTORY_STORE_VERSION`, `createLlmJudge`,
 * `createTaskTool`, `withAgentDelegation`, `normalizeDelegationEnvelope`,
 * `listSpawns`, `EVENTS`, `resolveSearchMode`, `resolveScrapeMode`,
 * `resolveBrowserMode`, `defaultDisplay`, `initializeClient`, `loadCredentials`,
 * `log`; subpaths `merci-sdk/sessions` (`LocalFileSessionStore`),
 * `merci-sdk/scheduler` (`createFileClaimStore`) and `merci-sdk/workspace`
 * (`WorkspaceRegistry`, `WorkspaceManager`, `LocalFileWorkspaceRegistryStore`,
 * `WORKSPACE_STRATEGIES`).
 *
 * Run: `node examples/33_agent_swarm.mjs`
 * Needs: `PROVIDER` + provider credentials in `secret.env`; a Tavily API key
 * for the default search mode (or override `EXAMPLE_WEB_SEARCH_MODE`).
 *
 * @version 0.32.0
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
    DiscussionSession, EVENTS, LocalFileMemoryProvider, LocalFileRunTrajectoryStore, LocalFileTeamStore,
    REA_PHASE, REA_RECORD_TYPE, REA_RUN_STATUS, REA_STOP_REASON, TRAJECTORY_STORE_VERSION,
    createLlmJudge, createReaRun, createSessionService, createTaskTool, createTeamService, defaultDisplay,
    evaluateStop, findPendingApprovals, initializeClient, listSpawns, loadCredentials, log,
    normalizeDelegationEnvelope, resolveBrowserMode, resolveScrapeMode, resolveSearchMode, withAgentDelegation,
} from 'merci-sdk';
import { createFileClaimStore } from 'merci-sdk/scheduler';
import { LocalFileSessionStore } from 'merci-sdk/sessions';
import { LocalFileWorkspaceRegistryStore, WORKSPACE_STRATEGIES, WorkspaceManager, WorkspaceRegistry } from 'merci-sdk/workspace';
import { SCRATCH_DIR } from './_shared/real-tools.mjs';
import {
    logReaSnapshot, reportUsage, resolveExample, runMain, trackUsage, warnEmptyAnswer, wireClient,
    wireDiscussionEvents, wireReaEvents,
} from './_shared/example-utils.mjs';

const STATE_DIR = join(SCRATCH_DIR, '33-agent-swarm');
const MEMORY_FILE = join(STATE_DIR, 'shared-memory.json');
const TODO_FILE = join(STATE_DIR, 'shared-todos.json');
const SESSION_DIR = join(STATE_DIR, 'sessions');
const SESSION_INDEX = join(STATE_DIR, 'sessions-index.json');
const TEAM_DIR = join(STATE_DIR, 'teams');
const WORKSPACE_DIR = join(STATE_DIR, 'workspaces');
const REGISTRY_DIR = join(STATE_DIR, 'registry');
const CLAIMS_DIR = join(STATE_DIR, 'claims');
const REA_DIR = join(STATE_DIR, 'rea-runs');
const LEAD_SESSION = 'example-33-lead';
const ANALYST_SESSION = 'example-33-analyst';
const WRITER_SESSION = 'example-33-writer';
const RESEARCHER_SESSION = 'example-33-researcher';
const FACT_CHECKER_SESSION = 'example-33-fact-checker';
const BRIEF_SESSION = 'example-33-brief';
const INVESTIGATION_SESSION = 'example-33-investigation';
const INVESTIGATION_FORK = 'example-33-investigation-fork';
const BRIEF_WORK_ITEM = 'festive-brief-33';
const GATE_RUN_ID = 'example-33-publish-gate';
const TEAM_OBJECTIVE_REF = 'objective:33-santa-vs-moroz';
const OWNER = 'Lukas Michna';
const TOPIC = 'Santa Claus vs Ded Moroz';
const SEARCH_QUERY = 'Santa Claus vs Ded Moroz differences traditions';
const SEARCH_MODE = process.env.EXAMPLE_WEB_SEARCH_MODE ?? 'tavily';
const SCRAPE_MODE = process.env.EXAMPLE_WEB_SCRAPE_MODE ?? 'curl';
const BROWSER_MODE = process.env.EXAMPLE_BROWSER_MODE ?? 'curl';
const PROGRESS_CRITERIA = `Evaluate the swarm's progress on the ${TOPIC} festive comparison brief. Set passed=true ONLY if the ledger contains a final sign-off authored by "lead" that starts with the exact marker "SIGN-OFF: GO" or "SIGN-OFF: NO-GO", names the accountable campaign owner ${OWNER}, and states the single condition that must hold before publishing the brief. If that lead sign-off is missing, set passed=false, score 60 or lower, revision="minor", and explain exactly what is missing.`;

/** @param {{filePath: string}} arg0 */
async function readJson({ filePath }) {
    try {
        return JSON.parse(await readFile(filePath, 'utf8'));
    } catch {
        return null;
    }
}

/**
 * Wraps a trajectory store while remembering every run id written, so the
 * example can prove what the kernel persisted and replay it from disk.
 * @param {{store: any}} arg0
 * @returns {{runIds: Set<string>, store: any}}
 */
function trackTrajectory({ store }) {
    /** @type {Set<string>} */
    const runIds = new Set();
    return {
        runIds,
        store: {
            load: (/** @type {string} */ runId) => store.load(runId),
            append: async (/** @type {{runId: string}} */ args) => { runIds.add(String(args.runId)); return store.append(args); },
            save: async (/** @type {{runId: string}} */ args) => { runIds.add(String(args.runId)); return store.save(args); },
            clear: (/** @type {string} */ runId) => store.clear(runId),
        },
    };
}

async function main() {
    const { provider, defaultModel, toolModel } = resolveExample();
    const { client } = await initializeClient({ provider, options: loadCredentials({ provider }) });
    wireClient({ client });
    const usage = trackUsage({ client });

    log.header({ t: `Example 33 — Agent swarm: web investigation + festive execution (${provider})` });
    await rm(STATE_DIR, { recursive: true, force: true });
    await mkdir(STATE_DIR, { recursive: true });
    await mkdir(WORKSPACE_DIR, { recursive: true });

    let checks = 0;
    let failures = 0;
    /** @param {{name: string, ok: boolean, detail?: string}} arg0 */
    const check = ({ name, ok, detail = '' }) => {
        checks++;
        if (!ok) failures++;
        log.check({ name, passed: ok, detail });
    };

    // ── A: roster, umbrella envelope, shared scratchpad ──────────────────────
    log.section({ t: 'A — roster, delegation envelope and shared scratchpad' });
    const profiles = [
        {
            name: 'researcher',
            description: 'Delegated researcher that can spawn a nested fact-checker.',
            model: defaultModel,
            systemPrompt: 'You are a delegated researcher. Answer concisely, and when the brief asks for a fact-check, call the task tool exactly once with subagent_type "fact_checker". Include the fact-check result in your final answer.',
        },
        {
            name: 'fact_checker',
            description: 'Leaf fact-checker spawned by the researcher.',
            model: toolModel,
            systemPrompt: 'You are a leaf fact-checker. Reply with one short, direct sentence and nothing else.',
        },
    ];
    withAgentDelegation({ client, agents: profiles, system: 'fixed', tools: 'inherit', maxDepth: 2, maxSpawns: 12 });
    const envelope = normalizeDelegationEnvelope({ client });

    const memoryProvider = new LocalFileMemoryProvider({ options: {
        filePath: MEMORY_FILE,
        name: 'holiday-swarm',
        description: 'shared scratchpad for the swarm',
    } });
    await memoryProvider.store({ content: `Holiday campaign: accountable owner is ${OWNER}; the brief is due before Christmas Eve.`, category: 'brief' });
    await memoryProvider.store({ content: 'Fairness rule: the final brief must compare Santa Claus and Ded Moroz with equal weight.', category: 'constraint' });

    const now = Date.now();
    const todoStore = new Map([
        [1, { id: 1, title: 'Investigate Santa Claus vs Ded Moroz on the web', status: 'pending', createdAt: now }],
        [2, { id: 2, title: 'Lead frames the comparison workstreams', status: 'pending', createdAt: now }],
        [3, { id: 3, title: 'Analyst extracts key differences and shared ground', status: 'pending', createdAt: now }],
        [4, { id: 4, title: 'Writer drafts the festive comparison brief', status: 'pending', createdAt: now }],
    ]);

    // v0.32.0 durable services: one session identity/lease layer, one team
    // roster/decision/report layer, one project-scoped workspace registry and
    // one trajectory store shared by every engine run.
    const sessionStore = new LocalFileSessionStore({ dir: SESSION_DIR, eventEmitter: client });
    const sessionService = createSessionService({
        indexFile: SESSION_INDEX,
        sessionStore,
        leaseDir: join(STATE_DIR, 'session-leases'),
        eventEmitter: client,
        cleanupCheckpointsOnRemove: true,
    });
    const teamService = createTeamService({
        store: new LocalFileTeamStore({ dir: TEAM_DIR, eventEmitter: client }),
        sessionService: /** @type {any} */ (sessionService),
        eventEmitter: client,
    });
    const briefClaims = createFileClaimStore({ dir: CLAIMS_DIR, hostId: 'example-33' });
    const workspaceManager = new WorkspaceManager({
        root: WORKSPACE_DIR,
        strategy: WORKSPACE_STRATEGIES.DIRECTORY,
        eventEmitter: client,
    });
    const registry = new WorkspaceRegistry({
        manager: /** @type {any} */ (workspaceManager),
        store: new LocalFileWorkspaceRegistryStore({ dir: REGISTRY_DIR, eventEmitter: client }),
        registryDir: REGISTRY_DIR,
        claimStore: briefClaims,
        sessionService: /** @type {any} */ (sessionService),
        eventEmitter: client,
    });
    const tracked = trackTrajectory({ store: new LocalFileRunTrajectoryStore({ dir: REA_DIR, eventEmitter: client }) });
    const trajectoryStore = /** @type {any} */ (tracked.store);

    const sessionEvents = { acquisitions: /** @type {Array<any>} */ ([]), releases: /** @type {Array<any>} */ ([]) };
    client.on(EVENTS.SESSION.LEASE_ACQUIRED, (/** @type {any} */ e) => { sessionEvents.acquisitions.push(e); });
    client.on(EVENTS.SESSION.LEASE_RELEASED, (/** @type {any} */ e) => { sessionEvents.releases.push(e); });

    await sessionService.ensureSession({ sessionId: LEAD_SESSION, threadId: LEAD_SESSION, metadata: { agent: 'lead' } });
    await teamService.createLead({ sessionId: LEAD_SESSION });
    for (const [agent, sessionId, parentId, title] of /** @type {Array<[string, string, string, string]>} */ ([
        ['researcher', RESEARCHER_SESSION, LEAD_SESSION, 'Delegated holiday researcher'],
        ['fact_checker', FACT_CHECKER_SESSION, RESEARCHER_SESSION, 'Nested fact-checker'],
        ['analyst', ANALYST_SESSION, LEAD_SESSION, 'Cultural analyst'],
        ['writer', WRITER_SESSION, LEAD_SESSION, 'Festive brief writer'],
    ])) {
        await sessionService.ensureSession({
            sessionId,
            threadId: sessionId,
            parentId,
            role: 'worker',
            metadata: { agent },
        });
        await teamService.attachWorker({ leadId: LEAD_SESSION, sessionId, parentSessionId: parentId, nodeId: agent, title });
    }
    await teamService.setObjectiveRef({ leadId: LEAD_SESSION, objectiveRef: TEAM_OBJECTIVE_REF });

    await sessionService.ensureSession({ sessionId: BRIEF_SESSION, threadId: BRIEF_SESSION, metadata: { agent: 'campaign-brief' } });
    const briefWorkspace = await registry.ensure({ workItemId: BRIEF_WORK_ITEM, identifier: 'MERRY-33', ownerId: BRIEF_SESSION });
    const briefRecord = await registry.bindSession({ workspace: briefWorkspace, sessionId: BRIEF_SESSION, leadId: LEAD_SESSION });
    const briefSession = await sessionService.get({ sessionId: BRIEF_SESSION });

    log.option({ name: 'theme', value: TOPIC, source: 'live web investigation → execution phase' });
    log.option({ name: 'delegation envelope', value: `maxDepth=${envelope.maxDepth} maxSpawns=${envelope.maxSpawns} agents=${envelope.agents.names.join(', ')}`, source: 'withAgentDelegation + normalizeDelegationEnvelope' });
    log.option({ name: 'shared scratchpad', value: `memory=${MEMORY_FILE} · todos=${TODO_FILE}`, source: "memoryOptions/todosOptions scope: 'shared'" });
    log.option({ name: 'SessionService', value: `index=${SESSION_INDEX} · leases=${join(STATE_DIR, 'session-leases')} · storeAttached=${String(sessionService.usesSessionStore({ store: sessionStore }))} · cleanupCheckpointsOnRemove=true`, source: 'createSessionService({ indexFile, sessionStore, leaseDir, cleanupCheckpointsOnRemove })' });
    log.option({ name: 'TeamService', value: `lead=${LEAD_SESSION} · store=${TEAM_DIR}`, source: 'createTeamService({ store: LocalFileTeamStore, sessionService })' });
    log.option({ name: 'WorkspaceRegistry', value: `project=${briefRecord?.projectId ?? '?'} · workspace=${briefWorkspace.key}`, source: 'WorkspaceRegistry({ manager, store, claimStore, sessionService })' });
    log.option({ name: 'REA trajectories', value: REA_DIR, source: 'new LocalFileRunTrajectoryStore({ dir })' });
    check({
        name: 'A: roster, nesting envelope and shared scratchpad are ready',
        ok: profiles.length === 2
            && envelope.maxDepth === 2
            && envelope.agents.names.includes('researcher')
            && envelope.agents.names.includes('fact_checker')
            && todoStore.size === 4
            && memoryProvider.facts.length >= 2,
        detail: `profiles=${profiles.length} maxDepth=${envelope.maxDepth} todos=${todoStore.size} facts=${memoryProvider.facts.length}`,
    });

    const roleRecords = {
        lead: await sessionService.get({ sessionId: LEAD_SESSION }),
        analyst: await sessionService.get({ sessionId: ANALYST_SESSION }),
        writer: await sessionService.get({ sessionId: WRITER_SESSION }),
        researcher: await sessionService.get({ sessionId: RESEARCHER_SESSION }),
        factChecker: await sessionService.get({ sessionId: FACT_CHECKER_SESSION }),
    };
    const teamSeed = await teamService.getTeam({ leadId: LEAD_SESSION });
    log.list({
        title: 'SessionService records',
        items: Object.entries(roleRecords).map(([role, record]) => `${role}: ${record?.id ?? 'missing'} · role=${record?.role ?? '?'} · parent=${record?.parentId ?? 'root'} · lineage=${record?.lineage?.length ?? 0}`),
    });
    log.list({
        title: 'TeamService roster',
        items: [
            `lead ${teamSeed?.leadId ?? '?'} · objectiveRef ${teamSeed?.objectiveRef ?? '(none)'}`,
            ...(teamSeed?.roster ?? []).map((/** @type {any} */ member) => `${member.nodeId} · ${member.title} · parent=${String(member.parentSessionId ?? '?').replace(/^example-33-/, '')}`),
        ],
    });
    check({
        name: 'A: SessionService identity/lineage and TeamService roster are ready',
        ok: roleRecords.lead?.role === 'lead' && roleRecords.lead?.leadId === LEAD_SESSION
            && ['analyst', 'writer', 'researcher', 'factChecker'].every((key) => {
                const record = roleRecords[/** @type {keyof typeof roleRecords} */ (key)];
                return record?.role === 'worker' && record?.leadId === LEAD_SESSION;
            })
            && roleRecords.researcher?.parentId === LEAD_SESSION
            && roleRecords.analyst?.parentId === LEAD_SESSION
            && roleRecords.factChecker?.parentId === RESEARCHER_SESSION
            && (roleRecords.factChecker?.lineage ?? []).includes(LEAD_SESSION)
            && (roleRecords.factChecker?.lineage ?? []).includes(RESEARCHER_SESSION)
            && teamSeed?.roster.length === 4
            && teamSeed?.objectiveRef === TEAM_OBJECTIVE_REF
            && teamSeed?.roster.some((member) => member.nodeId === 'fact_checker' && member.parentSessionId === RESEARCHER_SESSION),
        detail: `sessions=${Object.values(roleRecords).filter(Boolean).length} lead=${roleRecords.lead?.role ?? 'none'} roster=${teamSeed?.roster.length ?? 0} lineage=${roleRecords.factChecker?.lineage?.length ?? 0}`,
    });

    const briefRoundTrip = await registry.forSession({ sessionId: BRIEF_SESSION });
    const briefLookup = await registry.sessionFor({ workspaceId: briefWorkspace.key });
    log.list({
        title: 'WorkspaceRegistry record',
        items: [
            `project   ${briefRecord?.projectId ?? '?'} · strategy ${briefRecord?.strategy ?? '?'}`,
            `workspace ${briefWorkspace.key} · ${briefWorkspace.path}`,
            `binding   session=${briefRecord?.ownerSessionId ?? '?'} · lead=${briefRecord?.leadId ?? '?'} · session.workspaceId=${briefSession?.workspaceId ?? '?'}`,
        ],
    });
    check({
        name: 'A: WorkspaceRegistry created the project workspace and bound it to its session',
        ok: briefRecord !== null
            && String(briefRecord?.projectId ?? '').startsWith('dir_')
            && briefRecord?.workspaceId === briefWorkspace.key
            && briefRecord?.path === briefWorkspace.path
            && briefRecord?.identifier === 'MERRY-33'
            && briefRecord?.status === 'ready'
            && briefRecord?.ownerSessionId === BRIEF_SESSION
            && briefRecord?.leadId === LEAD_SESSION
            && briefSession?.workspaceId === briefWorkspace.key
            && briefRoundTrip?.workspaceId === briefWorkspace.key
            && briefLookup === BRIEF_SESSION,
        detail: `project=${briefRecord?.projectId ?? '?'} workspace=${briefRecord?.workspaceId ?? '?'} owner=${briefRecord?.ownerSessionId ?? '?'} session.workspaceId=${briefSession?.workspaceId ?? '?'}`,
    });

    // ── B: web investigation phase ────────────────────────────────────────────
    log.section({ t: 'B — investigation phase: web_search + web_scrape + browser read leg' });
    const searchLeg = resolveSearchMode({ sessionProvider: provider, mode: SEARCH_MODE });
    const scrapeLeg = resolveScrapeMode({ sessionProvider: provider, mode: SCRAPE_MODE });
    const browserLeg = resolveBrowserMode({ _sessionProvider: provider, mode: BROWSER_MODE });
    log.option({ name: 'web.search', value: `${SEARCH_MODE} → ${searchLeg}`, source: 'EXAMPLE_WEB_SEARCH_MODE / resolveSearchMode' });
    log.option({ name: 'web.scrape', value: `${SCRAPE_MODE} → ${scrapeLeg}`, source: 'EXAMPLE_WEB_SCRAPE_MODE / resolveScrapeMode' });
    log.option({ name: 'browser', value: `${BROWSER_MODE} → ${browserLeg}`, source: 'EXAMPLE_BROWSER_MODE / resolveBrowserMode' });

    const web = {
        search: { start: 0, ok: 0, err: 0 },
        scrape: { start: 0, ok: 0, err: 0, itemErr: 0, lastChars: 0 },
        browser: { start: 0, ok: 0, err: 0, itemErr: 0, lastChars: 0 },
        /** @type {Array<{title: string, url: string}>} */
        sources: [],
    };
    client.on(EVENTS.WEB_SEARCH.SEARCH_START, (/** @type {any} */ e) => { web.search.start++; log.event({ type: EVENTS.WEB_SEARCH.SEARCH_START, payload: { query: e.query, mode: e.mode } }); });
    client.on(EVENTS.WEB_SEARCH.SEARCH_SUCCESS, (/** @type {any} */ e) => {
        web.search.ok++;
        if (Array.isArray(e?.sources)) web.sources = e.sources;
        log.event({ type: EVENTS.WEB_SEARCH.SEARCH_SUCCESS, payload: { query: e.query, sources: e.resultCount, ms: e.durationMs } });
    });
    client.on(EVENTS.WEB_SEARCH.SEARCH_ERROR, (/** @type {any} */ e) => { web.search.err++; log.warn({ m: `${EVENTS.WEB_SEARCH.SEARCH_ERROR} — ${e.error}` }); });
    client.on(EVENTS.WEB_SCRAPE.SCRAPE_START, (/** @type {any} */ e) => { web.scrape.start++; log.event({ type: EVENTS.WEB_SCRAPE.SCRAPE_START, payload: { url: e.url, mode: e.mode } }); });
    client.on(EVENTS.WEB_SCRAPE.SCRAPE_SUCCESS, (/** @type {any} */ e) => {
        if (e?.error) web.scrape.itemErr++; else web.scrape.ok++;
        web.scrape.lastChars = Number(e?.chars ?? 0);
        log.event({ type: EVENTS.WEB_SCRAPE.SCRAPE_SUCCESS, payload: { url: e.url, chars: e.chars, truncated: e.truncated, error: e.error ?? null, ms: e.durationMs } });
    });
    client.on(EVENTS.WEB_SCRAPE.SCRAPE_ERROR, (/** @type {any} */ e) => { web.scrape.err++; log.warn({ m: `${EVENTS.WEB_SCRAPE.SCRAPE_ERROR} — ${e.error}` }); });
    client.on(EVENTS.BROWSER.NAVIGATE_START, (/** @type {any} */ e) => { web.browser.start++; log.event({ type: EVENTS.BROWSER.NAVIGATE_START, payload: { url: e.url, mode: e.mode } }); });
    client.on(EVENTS.BROWSER.NAVIGATE_SUCCESS, (/** @type {any} */ e) => {
        if (e?.error) web.browser.itemErr++; else web.browser.ok++;
        web.browser.lastChars = Number(e?.chars ?? 0);
        log.event({ type: EVENTS.BROWSER.NAVIGATE_SUCCESS, payload: { url: e.url, chars: e.chars, error: e.error ?? null, ms: e.durationMs } });
    });
    client.on(EVENTS.BROWSER.NAVIGATE_ERROR, (/** @type {any} */ e) => { web.browser.err++; log.warn({ m: `${EVENTS.BROWSER.NAVIGATE_ERROR} — ${e.error}` }); });

    const investigationSession = client.session(toolModel)
        .withWebSearch({ options: { mode: SEARCH_MODE, maxResults: 4 } })
        .withWebScrape({ options: { mode: SCRAPE_MODE, maxUrls: 1, format: 'text', timeoutMs: 20_000, maxChars: 9000 } })
        .withBrowser({ options: { mode: BROWSER_MODE, maxChars: 9000, timeoutMs: 20_000, format: 'text' } })
        .withMemory({ provider: memoryProvider, options: { scope: 'shared', preload: false, syncInterval: 1_000_000 } })
        .withTodos({ store: todoStore, options: { scope: 'shared', filePath: TODO_FILE } })
        .withSessionStore({ store: sessionStore, threadId: INVESTIGATION_SESSION })
        .withSessionService({ service: sessionService, sessionId: INVESTIGATION_SESSION, threadId: INVESTIGATION_SESSION })
        .withRea({ trajectoryStore })
        .withSystemMessage('You are the swarm field investigator. Follow each instruction with the named tool only; do not call extra tools unless asked. If a tool returns an error, report it verbatim instead of guessing. Do not call the task tool.');

    log.user({ m: `Use web_search to investigate ${TOPIC}.` });
    const searchAnswer = String(await investigationSession.run({
        initialInput: `Use the web_search tool once with query "${SEARCH_QUERY}" and reply with the top three source titles and URLs.`,
        options: defaultDisplay(),
    }));
    warnEmptyAnswer({ answer: searchAnswer, label: 'the web search' });
    if (web.sources.length > 0) {
        log.list({ title: 'search sources', items: web.sources.slice(0, 3).map((s) => `${s.title} — ${s.url}`) });
    }
    // Use a live search result URL instead of fixed page hints.
    const liveSources = web.sources.filter((s) => /^https?:\/\//i.test(String(s?.url ?? '')));
    /** @param {{title?: string, url?: string}} s */
    const sourceLabel = (s) => `${s.title ?? ''} ${s.url ?? ''}`;
    const liveSource = liveSources.find((s) => /moroz|father[- ]frost|snegurochka/i.test(sourceLabel(s)) && /santa|claus|kringle|nicholas/i.test(sourceLabel(s)))
        ?? liveSources.find((s) => /moroz|father[- ]frost|snegurochka/i.test(sourceLabel(s)))
        ?? liveSources[0];
    if (!liveSource) {
        throw new Error('web_search returned no usable http(s) source URL for the scrape and browser legs.');
    }
    const liveUrl = String(liveSource.url);

    log.user({ m: `Use web_scrape to read ${liveUrl}.` });
    const scrapeAnswer = String(await investigationSession.run({
        initialInput: `Use only the web_scrape tool on ${liveUrl} and list three concrete facts about Ded Moroz: where he lives, when he visits, and who accompanies him.`,
        options: defaultDisplay(),
    }));
    warnEmptyAnswer({ answer: scrapeAnswer, label: 'the web scrape' });

    log.user({ m: `Use the browser read leg to read ${liveUrl}.` });
    const browserAnswer = String(await investigationSession.run({
        initialInput: `Use only the browser tool to read ${liveUrl} — pass a url only and omit action so the read leg is used. List three concrete facts about Santa Claus: where he lives, when he visits, and who helps him.`,
        options: defaultDisplay(),
    }));
    warnEmptyAnswer({ answer: browserAnswer, label: 'the web browser' });

    log.user({ m: `Synthesize the ${TOPIC} investigation into the shared scratchpad.` });
    const synthesisAnswer = String(await investigationSession.run({
        initialInput: 'Do not call the task tool. Combine the web_search, web_scrape, and browser findings above into a compact 4-bullet investigation brief comparing Santa Claus and Ded Moroz, and include one source URL from the search results. Before your final reply, call save_memory with the brief labelled "Investigation brief Santa Claus vs Ded Moroz", then call manage_todos with action "update", id "1", status "completed".',
        options: defaultDisplay(),
    }));
    warnEmptyAnswer({ answer: synthesisAnswer, label: 'the investigation synthesis' });

    const rawBrief = synthesisAnswer.trim();
    const fallbackBrief = `Ded Moroz notes: ${scrapeAnswer.trim()}\nSanta Claus notes: ${browserAnswer.trim()}`.trim();
    const investigationBrief = /Santa/i.test(rawBrief) && /Moroz/i.test(rawBrief) ? rawBrief : fallbackBrief;
    const investigationSavedByModel = memoryProvider.facts.some((fact) => /Santa/i.test(fact.content) && /Moroz/i.test(fact.content));
    const investigationTodoDone = todoStore.get(1)?.status === 'completed';
    if (!investigationSavedByModel) {
        log.condition({ label: 'investigation scratchpad', branch: 'host fallback', why: 'the investigator did not save its brief; the host stores the same findings' });
        await memoryProvider.store({ content: `Investigation brief Santa Claus vs Ded Moroz: ${investigationBrief}`, category: 'investigation' });
    }
    const objective = `Deliver a concise festive comparison brief on ${TOPIC}: give 2-3 key differences, one shared tradition, and a campaign recommendation. Name the accountable campaign owner ${OWNER}, state whether the December family campaign should feature both traditions (GO or NO-GO), and name the single condition that must hold before publishing. Use these live investigation findings as evidence:\n${investigationBrief}`;
    log.info({ m: `investigation brief (${investigationBrief.length} chars): ${log.truncate({ text: investigationBrief.replace(/\s+/g, ' '), n: 220 })}` });
    check({
        name: 'B: web_search returned live sources',
        ok: searchLeg === 'tool' && web.search.start >= 1 && web.search.ok >= 1 && web.sources.length >= 1,
        detail: `leg=${searchLeg} start=${web.search.start} ok=${web.search.ok} err=${web.search.err} sources=${web.sources.length}`,
    });
    check({
        name: 'B: web_scrape and browser read the same live search target about Ded Moroz and Santa Claus',
        ok: scrapeLeg === 'tool' && browserLeg === 'tool'
            && web.sources.some((s) => s.url === liveUrl)
            && web.scrape.start >= 1 && web.scrape.ok >= 1 && web.scrape.err === 0 && web.scrape.itemErr === 0 && web.scrape.lastChars > 500
            && web.browser.start >= 1 && web.browser.ok >= 1 && web.browser.err === 0 && web.browser.itemErr === 0 && web.browser.lastChars > 500
            && /moroz/i.test(scrapeAnswer) && /santa/i.test(browserAnswer),
        detail: `targetFromSearch=true scrape=${web.scrape.ok}/${web.scrape.start} chars=${web.scrape.lastChars} err=${web.scrape.err}/${web.scrape.itemErr} browser=${web.browser.ok}/${web.browser.start} chars=${web.browser.lastChars} err=${web.browser.err}/${web.browser.itemErr}`,
    });
    check({
        name: 'B: the investigator saved its findings, marked todo 1, and seeded the execution objective',
        ok: /Santa/i.test(investigationBrief) && /Moroz/i.test(investigationBrief)
            && investigationSavedByModel
            && investigationTodoDone
            && objective.includes(investigationBrief),
        detail: `modelSaved=${investigationSavedByModel} todo1=${todoStore.get(1)?.status ?? 'missing'} facts=${memoryProvider.facts.length} briefChars=${investigationBrief.length} objectiveChars=${objective.length}`,
    });

    // SessionService: attribute live leases/checkpoint outcome to this session,
    // prove manual checkpoint delegation advances lastRevision, then fork/cleanup.
    const investigationRunIds = [...tracked.runIds];
    const lastInvestigationRea = /** @type {any} */ (investigationSession.getLastReaRun());
    const investigationLeaseKeys = `session:${INVESTIGATION_SESSION}`;
    const investigationLeaseEvents = {
        acquired: sessionEvents.acquisitions.filter((e) => e?.key === investigationLeaseKeys),
        released: sessionEvents.releases.filter((e) => e?.key === investigationLeaseKeys),
    };
    const acquiredLeaseIds = new Set(investigationLeaseEvents.acquired.map((e) => String(e.leaseId)));
    const releasedLeaseIds = new Set(investigationLeaseEvents.released.map((e) => String(e.leaseId)));
    const leaseEvidenceOk = investigationLeaseEvents.acquired.length >= 4
        && investigationLeaseEvents.acquired.length === acquiredLeaseIds.size
        && [...acquiredLeaseIds].every((leaseId) => releasedLeaseIds.has(leaseId));
    const recordBeforeManualSave = await sessionService.get({ sessionId: INVESTIGATION_SESSION });
    await investigationSession.saveCheckpoint();
    const investigationRecord = await sessionService.get({ sessionId: INVESTIGATION_SESSION });
    const manualSaveAdvanced = recordBeforeManualSave?.lastRevision !== null && recordBeforeManualSave?.lastRevision !== undefined
        && investigationRecord?.lastRevision !== null && investigationRecord?.lastRevision !== undefined
        && Number(investigationRecord.lastRevision) > Number(recordBeforeManualSave.lastRevision);
    const investigationOutcome = /** @type {any} */ (investigationRecord?.outcome);
    const outcomeMatchesRea = Boolean(lastInvestigationRea?.state)
        && investigationOutcome?.status === REA_RUN_STATUS.UNVERIFIED
        && investigationOutcome?.stopReason === REA_STOP_REASON.UNVERIFIED_COMPLETION
        && investigationOutcome?.status === lastInvestigationRea?.state?.status
        && investigationOutcome?.stopReason === lastInvestigationRea?.state?.stopReason;
    /** @param {any} checkpoint @returns {number} */
    const sourceMessages = (checkpoint) => Array.isArray(checkpoint?.messages) ? checkpoint.messages.length : 0;
    const forkRecord = await sessionService.fork({
        sessionId: INVESTIGATION_SESSION,
        newSessionId: INVESTIGATION_FORK,
        newThreadId: INVESTIGATION_FORK,
    });
    const sourceCheckpointBefore = await sessionStore.load(INVESTIGATION_SESSION);
    const forkCheckpointBefore = await sessionStore.load(INVESTIGATION_FORK);
    await sessionService.archive({ sessionId: INVESTIGATION_FORK });
    const forkRemoval = await sessionService.remove({ sessionId: INVESTIGATION_FORK });
    const forkRecordAfter = await sessionService.get({ sessionId: INVESTIGATION_FORK });
    const forkCheckpointAfter = await sessionStore.load(INVESTIGATION_FORK);
    const sourceRecordAfter = await sessionService.get({ sessionId: INVESTIGATION_SESSION });
    const sourceCheckpointAfter = await sessionStore.load(INVESTIGATION_SESSION);
    log.list({
        title: 'investigation session record',
        items: [
            `session  ${investigationRecord?.id ?? '?'} · status=${investigationRecord?.status ?? '?'} · lease=${investigationRecord?.lease === null ? 'released' : 'held'}`,
            `checkpoint lastRevision=${String(recordBeforeManualSave?.lastRevision ?? 'null')}→${String(investigationRecord?.lastRevision ?? 'null')} · messages=${sourceMessages(sourceCheckpointBefore)}`,
            `leases   acquired ${investigationLeaseEvents.acquired.length} · released ${investigationLeaseEvents.released.length} · matched ${leaseEvidenceOk}`,
            `fork     ${forkRecord.id} from ${String(forkRecord.metadata?.forkedFrom ?? '?')} · messages=${sourceMessages(forkCheckpointBefore)} · removed=${forkRemoval.removed}`,
        ],
    });
    check({
        name: 'B: SessionService leased and checkpointed the investigator, then forked and cleaned up a branch',
        ok: investigationRecord !== null
            && sessionService.usesSessionStore({ store: sessionStore })
            && investigationRecord?.status === 'idle'
            && investigationRecord?.lease === null
            && manualSaveAdvanced
            && outcomeMatchesRea
            && leaseEvidenceOk
            && forkRecord?.id === INVESTIGATION_FORK
            && forkRecord?.threadId === INVESTIGATION_FORK
            && forkRecord?.metadata?.forkedFrom === INVESTIGATION_SESSION
            && sourceMessages(sourceCheckpointBefore) > 0
            && sourceMessages(forkCheckpointBefore) === sourceMessages(sourceCheckpointBefore)
            && forkRemoval?.removed === true
            && forkRecordAfter === null
            && forkCheckpointAfter === null
            && sourceRecordAfter?.id === INVESTIGATION_SESSION
            && sourceCheckpointAfter !== null,
        detail: `status=${investigationRecord?.status ?? 'none'} revision=${String(recordBeforeManualSave?.lastRevision ?? 'null')}→${String(investigationRecord?.lastRevision ?? 'null')} leases=${investigationLeaseEvents.acquired.length}/${investigationLeaseEvents.released.length} outcome=${String(investigationOutcome?.status)}/${String(investigationOutcome?.stopReason)} fork=${forkRecord?.id ?? 'none'} messages=${sourceMessages(forkCheckpointBefore)} removed=${String(forkRemoval?.removed)} sourceIntact=${sourceRecordAfter !== null && sourceCheckpointAfter !== null}`,
    });

    const investigationTrajectories = await Promise.all(investigationRunIds.map(async (runId) => /** @type {any} */ (await trajectoryStore.load(runId))));
    const investigationRequiredTypes = [
        REA_RECORD_TYPE.RUN_STARTED,
        REA_RECORD_TYPE.INTENT_CAPTURED,
        REA_RECORD_TYPE.ACTION_SELECTED,
        REA_RECORD_TYPE.ACTION_STARTED,
        REA_RECORD_TYPE.OBSERVATION,
        REA_RECORD_TYPE.DECISION,
        REA_RECORD_TYPE.RUN_ENDED,
    ];
    const investigationTrajectoriesOk = investigationRunIds.length >= 4
        && investigationTrajectories.every((trajectory) => trajectory !== null
            && trajectory.version === TRAJECTORY_STORE_VERSION
            && trajectory.runId === trajectory.state?.runId
            && trajectory.state?.status === REA_RUN_STATUS.UNVERIFIED
            && trajectory.state?.stopReason === REA_STOP_REASON.UNVERIFIED_COMPLETION
            && Array.isArray(trajectory.records)
            && trajectory.records.length >= 6
            && trajectory.records.every((/** @type {any} */ record, /** @type {number} */ index) => record.seq === index + 1)
            && investigationRequiredTypes.every((type) => trajectory.records.some((/** @type {any} */ record) => record.type === type)));
    logReaSnapshot({ label: 'investigation (last chat run)', snapshot: investigationTrajectories.at(-1) ?? null });
    check({
        name: 'B: every investigation chat run persisted a replayable REA trajectory',
        ok: investigationTrajectoriesOk
            && lastInvestigationRea?.state?.runId === investigationRunIds.at(-1),
        detail: `runs=${investigationRunIds.length} loaded=${investigationTrajectories.filter(Boolean).length} status=${investigationTrajectories.at(-1)?.state?.status ?? 'none'}/${investigationTrajectories.at(-1)?.state?.stopReason ?? 'none'} records=${investigationTrajectories.at(-1)?.records?.length ?? 0}`,
    });

    // ── C: execution phase — assigned tasks, nested subagents, review feedback ─
    log.section({ t: 'C — execution phase: assigned tasks, nested subagents and the draft review loop' });
    const group = new DiscussionSession({
        client,
        options: {
            objective,
            memoryProvider,
            // The agents write the shared bank explicitly; skip automatic per-turn distillation.
            memoryOptions: { scope: 'shared', preload: false, syncInterval: 1_000_000 },
            todosStore: /** @type {any} */ (todoStore),
            todosOptions: { scope: 'shared', filePath: TODO_FILE },
            rea: { trajectoryStore },
        },
    });
    wireDiscussionEvents({ group });
    wireReaEvents({ emitter: group });
    /** @type {string[]} */
    const groupRunIds = [];
    group.on(EVENTS.REA.RUN_STARTED, (/** @type {any} */ e) => { groupRunIds.push(String(e.runId)); });
    group.addAgent({
        name: 'lead',
        persona: 'You are the swarm lead and manager. You frame work, coordinate the team through the shared scratchpad and ledger, and give the final festive brief decision. Keep replies under 80 words.',
        model: defaultModel,
        provider,
        maxIterations: 8,
    });
    group.addAgent({
        name: 'analyst',
        persona: 'You are the cultural analyst. Compare Santa Claus and Ded Moroz: name concrete differences and shared ground. Keep replies under 80 words.',
        model: defaultModel,
        provider,
        maxIterations: 8,
    });
    group.addAgent({
        name: 'writer',
        persona: 'You are the festive brief writer. Turn the investigated findings into a short, lively comparison brief. Keep replies under 100 words.',
        model: toolModel,
        provider,
        maxIterations: 8,
    });
    log.option({ name: 'objective', value: log.truncate({ text: objective, n: 220 }), source: 'DiscussionSession options.objective — seeded by the investigation findings' });
    log.option({ name: 'agents', value: group.getAgents().map((a) => a.name).join(', '), source: 'group.addAgent()' });

    /** @type {Array<any>} */
    const verifyFails = [];
    /** @type {Array<any>} */
    const verifyRetries = [];
    /** @type {Array<any>} */
    const verifyPasses = [];
    /** @type {Array<any>} */
    const replanEvents = [];
    /** @type {Array<{name: string, agent: string}>} */
    const toolCalls = [];
    group.on(EVENTS.DISCUSSION.VERIFY_FAIL, (e) => {
        verifyFails.push(e);
        log.warn({ m: `verify_fail [${e.agent ?? 'agent'}] ${log.truncate({ text: String(e.evidence ?? ''), n: 120 })}` });
    });
    group.on(EVENTS.DISCUSSION.VERIFY_RETRY, (e) => {
        verifyRetries.push(e);
        log.warn({ m: `verify_retry [${e.agent ?? 'agent'}] attempt=${e.attempt ?? '?'}` });
    });
    group.on(EVENTS.DISCUSSION.VERIFY_PASS, (e) => {
        verifyPasses.push(e);
        log.info({ m: `verify_pass [${e.agent ?? 'agent'}] ${log.truncate({ text: String(e.evidence ?? ''), n: 120 })}` });
    });
    group.on(EVENTS.DISCUSSION.REPLAN, (e) => { replanEvents.push(e); });
    group.on(EVENTS.DISCUSSION.TOOL_CALL_START, (e) => { toolCalls.push({ name: String(e.name ?? ''), agent: String(e.agent ?? '') }); });

    const draftJudge = createLlmJudge({
        client,
        model: defaultModel,
        criteria: [
            { name: 'The output is a short festive brief with at least two bullets comparing Santa Claus and Ded Moroz (for example timing, appearance, companions, or gift-giving).' },
            { name: 'The output gives an explicit GO or NO-GO recommendation for a December family campaign featuring both traditions.' },
            { name: `The output names the accountable campaign owner ${OWNER}.` },
        ],
    });
    /** @param {unknown} output */
    const verifyDraft = async (output) => draftJudge({ ctx: { getAll: () => ({ artifact: String(output ?? '') }) } });

    const tasks = [
        {
            title: 'frame-workstreams',
            assignee: 'lead',
            description: [
                'Act as the swarm lead. Do not call the task tool; use only the shared scratchpad tools.',
                'Call load_memory with query "Santa Claus Ded Moroz investigation" and call load_todos.',
                'Reply with two short bullets naming the workstreams the team will run for the Santa Claus vs Ded Moroz brief.',
                'Then call save_memory with one plan note and call manage_todos with action "update", id "2", status "completed".',
                'Do NOT post the formal sign-off line yet — that happens after the team progress review.',
            ].join(' '),
        },
        {
            title: 'research',
            subagent_type: 'researcher',
            dependsOn: ['frame-workstreams'],
            description: [
                'Research the key differences between Santa Claus and Ded Moroz using the investigation findings in the objective.',
                'Call the task tool exactly once with subagent_type "fact_checker" and prompt "Fact-check one concrete difference between Santa Claus and Ded Moroz and reply with one sentence.".',
                'Then reply with two concise findings, including the fact-check result.',
            ].join(' '),
        },
        {
            title: 'assess-traditions',
            assignee: 'analyst',
            dependsOn: ['frame-workstreams'],
            description: [
                'Do not call the task tool; use only the shared scratchpad tools.',
                'Read the shared scratchpad: call load_memory with query "Santa Claus Ded Moroz investigation" and call load_todos.',
                'From the findings and ledger, list two cultural differences between Santa Claus and Ded Moroz and one shared tradition in concise bullets.',
                'Then call save_memory with a one-line comparison summary and call manage_todos with action "update", id "3", status "completed".',
            ].join(' '),
        },
        {
            title: 'draft-brief',
            assignee: 'writer',
            dependsOn: ['research', 'assess-traditions'],
            maxRetries: 2,
            verify: verifyDraft,
            description: [
                'Do not call the task tool; use only the shared scratchpad tools.',
                'Read the shared scratchpad with load_memory for "Santa Claus Ded Moroz investigation".',
                'Draft two or three concise bullets for the Santa Claus vs Ded Moroz festive comparison brief using the findings and ledger.',
                'This is an intermediate draft: do NOT include a final campaign recommendation and do NOT name the accountable owner yet.',
                'After answering, call save_memory with a one-line draft note and call manage_todos with action "update", id "4", status "completed".',
            ].join(' '),
        },
    ];
    log.user({ m: objective });
    for (const [member, workRef] of [
        ['lead', 'frame-workstreams'],
        ['researcher', 'research'],
        ['analyst', 'assess-traditions'],
        ['writer', 'draft-brief'],
        ['fact_checker', 'nested-fact-check'],
    ]) {
        await teamService.assign({ leadId: LEAD_SESSION, member, workRef });
    }
    await group.runTasks({ tasks });
    const afterTasks = /** @type {Array<any>} */ (group.getLedger());
    const taskEntries = afterTasks.filter((e) => e.type === 'task');
    const taskAuthors = taskEntries.map((e) => e.author);
    const writerPass = afterTasks.findLast((e) => e.author === 'writer' && e.type === 'task');
    log.list({
        title: 'task ledger',
        items: taskEntries.map((e) => `${e.author} (${e.type}): ${log.truncate({ text: String(e.content ?? '').replace(/\s+/g, ' '), n: 90 })}`),
    });
    check({
        name: 'C: the execution DAG ran the lead, delegated researcher, analyst and writer tasks without errors',
        ok: ['lead', 'researcher', 'analyst', 'writer'].every((name) => taskAuthors.includes(name))
            && taskEntries.every((e) => !String(e.content ?? '').startsWith('[error:')),
        detail: `entries=${taskEntries.length} authors=${[...new Set(taskAuthors)].join(',')}`,
    });

    let spawns = listSpawns({ client });
    const researcherSpawns = spawns.filter((h) => h.agent === 'researcher');
    const researcherSpawn = researcherSpawns.find((h) => spawns.some((n) => n.agent === 'fact_checker' && n.parentId === h.id))
        ?? researcherSpawns.find((h) => h.status === 'done')
        ?? researcherSpawns[0]
        ?? null;
    let nestedSpawn = researcherSpawn ? spawns.find((h) => h.parentId === researcherSpawn.id && h.agent === 'fact_checker') ?? null : null;
    let nestedOrigin = nestedSpawn ? 'model' : 'none';
    if (!nestedSpawn && researcherSpawn?.session) {
        nestedOrigin = 'host-fallback';
        log.condition({ label: 'nested subagent', branch: 'host fallback', why: 'the researcher answered without calling the nested task tool; the host drives the same tool on its session' });
        const nestedTool = /** @type {any} */ (createTaskTool({ session: /** @type {any} */ (researcherSpawn.session) }));
        await nestedTool.execute({ args: {
            description: 'nested fact-check',
            prompt: 'Fact-check one concrete difference between Santa Claus and Ded Moroz and reply with one sentence.',
            subagent_type: 'fact_checker',
        } });
        spawns = listSpawns({ client });
        nestedSpawn = spawns.find((h) => h.parentId === researcherSpawn.id && h.agent === 'fact_checker') ?? null;
    }
    log.list({
        title: 'spawn tree',
        items: spawns.map((h) => `${h.agent} · ${h.status} · parent=${String(h.parentId ?? 'root').slice(0, 12)} · lineage=${h.lineage.length}`),
    });
    check({
        name: 'C: the researcher subagent tree contains a nested fact-checker',
        ok: Boolean(researcherSpawn && nestedSpawn)
            && researcherSpawn?.status === 'done'
            && nestedSpawn?.status === 'done'
            && nestedSpawn?.parentId === researcherSpawn?.id
            && (nestedSpawn?.lineage ?? []).includes(String(researcherSpawn?.id)),
        detail: `origin=${nestedOrigin} outer=${researcherSpawn?.id ?? 'none'} nested=${nestedSpawn?.id ?? 'none'} parent=${nestedSpawn?.parentId ?? 'none'} lineage=${nestedSpawn?.lineage?.length ?? 0}`,
    });
    check({
        name: 'C: LLM review rejected the incomplete draft and the writer processed the feedback',
        ok: verifyFails.length >= 1
            && verifyRetries.length >= 1
            && verifyPasses.length >= 1
            && Boolean(writerPass)
            && new RegExp(OWNER, 'i').test(String(writerPass?.content ?? ''))
            && /\b(go|no-go|ship|ships|both|feature|recommend)\b/i.test(String(writerPass?.content ?? '')),
        detail: `fails=${verifyFails.length} retries=${verifyRetries.length} passes=${verifyPasses.length} evidence=${log.truncate({ text: String(verifyFails[0]?.evidence ?? ''), n: 100 })}`,
    });
    check({
        name: 'C: LLM review passed the writer after the feedback retry',
        ok: verifyPasses.length >= 1 && Boolean(writerPass),
        detail: `${verifyPasses.length} pass(es) · ${log.truncate({ text: String(verifyPasses.at(-1)?.evidence ?? ''), n: 120 })}`,
    });

    // TeamService reports track the real ledger outputs and the nested spawn.
    // DiscussionSession agents are engine-agnostic in v0.32.0, so the host
    // records each real task/spawn result as a durable team report.
    for (const [role, sessionId] of [
        ['lead', LEAD_SESSION],
        ['researcher', RESEARCHER_SESSION],
        ['analyst', ANALYST_SESSION],
        ['writer', WRITER_SESSION],
    ]) {
        const entry = [...taskEntries].reverse().find((e) => e.author === role);
        const failed = !entry || String(entry.content ?? '').startsWith('[error:');
        await teamService.recordReport({
            leadId: LEAD_SESSION,
            report: {
                sessionId,
                state: failed ? 'failed' : 'done',
                text: failed ? `No completed task output for ${role}` : String(entry.content ?? '').replace(/\s+/g, ' ').slice(0, 300),
                artifacts: [`task:${role}`],
            },
        });
    }
    await teamService.recordReport({
        leadId: LEAD_SESSION,
        report: {
            sessionId: FACT_CHECKER_SESSION,
            state: nestedSpawn?.status === 'done' ? 'done' : 'failed',
            text: nestedSpawn?.status === 'done' ? `Nested fact-check completed by ${nestedSpawn.agent}` : 'Nested fact-check did not complete',
            artifacts: [`spawn:${String(nestedSpawn?.id ?? 'missing')}`],
        },
    });
    const teamAfterTasks = await teamService.getTeam({ leadId: LEAD_SESSION });
    log.list({
        title: 'TeamService after tasks',
        items: [
            `assignments ${teamAfterTasks?.assignments.filter((a) => a.supersededAt === null).length ?? 0}: ${(teamAfterTasks?.assignments ?? []).map((a) => `${a.member}→${String(a.workRef)}`).join(', ')}`,
            `reports     ${teamAfterTasks?.reports.length ?? 0}: ${(teamAfterTasks?.roster ?? []).map((m) => `${m.nodeId}:${m.status}`).join(', ')}`,
        ],
    });
    check({
        name: 'C: TeamService recorded DAG/nested assignments and reports for all workers and the lead',
        ok: teamAfterTasks?.roster.length === 4
            && teamAfterTasks.roster.every((member) => member.status === 'done' && member.settled === true)
            && teamAfterTasks.assignments.length >= 5
            && ['frame-workstreams', 'research', 'assess-traditions', 'draft-brief', 'nested-fact-check']
                .every((workRef) => teamAfterTasks.assignments.some((assignment) => assignment.workRef === workRef && assignment.supersededAt === null))
            && teamAfterTasks.reports.length >= 5
            && teamAfterTasks.reports.every((report) => report.state === 'done')
            && [LEAD_SESSION, ANALYST_SESSION, WRITER_SESSION, RESEARCHER_SESSION, FACT_CHECKER_SESSION]
                .every((sessionId) => teamAfterTasks.reports.some((report) => report.sessionId === sessionId)),
        detail: `roster=${teamAfterTasks?.roster.length ?? 0} openAssignments=${teamAfterTasks?.assignments.filter((a) => a.supersededAt === null).length ?? 0} reports=${teamAfterTasks?.reports.length ?? 0} (lead+workers) settled=${teamAfterTasks?.roster.filter((m) => m.settled).length ?? 0}`,
    });

    // ── D: team progress evaluation and replanning ───────────────────────────
    log.section({ t: 'D — team progress evaluation → replan' });
    const hasLeadSignoff = (/** @type {Array<any>} */ entries) => entries.some((e) => e.author === 'lead'
        && /(?:^|\n)\s*(?:\*\*)?SIGN-OFF:\s*(GO|NO-GO)\b/i.test(String(e.content ?? ''))
        && new RegExp(OWNER, 'i').test(String(e.content ?? ''))
        && /(?:condition|prerequisite)/i.test(String(e.content ?? '')));
    const verdict1 = /** @type {any} */ (await group.judge({ instruction: PROGRESS_CRITERIA, options: { asVerdict: true } }));
    log.option({ name: 'team progress verdict #1', value: `passed=${verdict1?.passed} score=${verdict1?.score ?? 'n/a'} revision=${verdict1?.revision ?? '?'}`, source: 'group.judge({ asVerdict: true })' });
    log.info({ m: `judge reason: ${log.truncate({ text: String(verdict1?.reason ?? ''), n: 180 })}` });
    const preReplanSignoff = hasLeadSignoff(group.getLedger());
    // Progress is accepted only when the judge agrees AND the ledger holds the required sign-off line.
    const progressAccepted1 = verdict1?.passed === true && preReplanSignoff;
    log.condition({ label: 'progress gate', branch: progressAccepted1 ? 'accept' : 'reject', why: `judge=${verdict1?.passed} requiredSignoff=${preReplanSignoff}` });
    check({
        name: 'D: the team progress gate rejects progress until the lead signs off',
        ok: progressAccepted1 === false && !preReplanSignoff,
        detail: `judge=${verdict1?.passed} score=${verdict1?.score ?? 'n/a'} leadSignoff=${preReplanSignoff} reason=${log.truncate({ text: String(verdict1?.reason ?? ''), n: 100 })}`,
    });

    const replanReason = verdict1?.reason ? String(verdict1.reason) : 'the required lead sign-off is missing';
    const replanInstruction = [
        `The team progress review rejected the current state (score ${verdict1?.score ?? 0}/100): ${replanReason}`,
        'The required formal sign-off line is missing from the ledger. Do not call any tools in this revision round.',
        `Revise your work. Lead: begin your reply with exactly "SIGN-OFF: GO" or "SIGN-OFF: NO-GO", name the accountable campaign owner ${OWNER}, and state the single condition that must hold before publishing the festive brief as "Condition: ...".`,
        'Analyst and writer: keep your revision brief and aligned with the lead sign-off.',
    ].join(' ');
    await group.replan({ instruction: replanInstruction, mode: 'minor', round: 1 });
    const revisions = /** @type {Array<any>} */ (group.getLedger()).filter((e) => e.type === 'revision');
    const leadSignoff = [...revisions].reverse().find((e) => e.author === 'lead');
    check({
        name: 'D: the failed progress review triggers a replan and the lead posts a sign-off',
        ok: replanEvents.length >= 1
            && revisions.length >= 3
            && revisions.every((e) => !String(e.content ?? '').startsWith('[error:'))
            && Boolean(leadSignoff)
            && hasLeadSignoff([leadSignoff]),
        detail: `replans=${replanEvents.length} revisions=${revisions.length} lead=${log.truncate({ text: String(leadSignoff?.content ?? '').replace(/\s+/g, ' '), n: 110 })}`,
    });
    await teamService.addDecision({
        leadId: LEAD_SESSION,
        input: {
            id: 'decision-replan',
            topic: 'draft-revision',
            decision: 'replan-minor',
            reason: replanReason.replace(/\s+/g, ' ').slice(0, 300),
            authority: 'lead',
            refs: ['progress-gate:1'],
        },
    });

    // ── E: agent communication, sync and the shared scratchpad ───────────────
    log.section({ t: 'E — communication over the ledger, synchronised through the scratchpad' });
    const beforeDiscuss = /** @type {Array<any>} */ (group.getLedger()).length;
    const targetDiscussionEntries = beforeDiscuss + 3;
    const discuss = await group.discuss({
        instruction: `The progress review forced a revision and the lead has now signed off the ${TOPIC} brief. Do not call any tools. Read the ledger. Lead: begin your reply with exactly "SIGN-OFF: GO" or "SIGN-OFF: NO-GO", name campaign owner ${OWNER}, and state the publishing condition as "Condition: ..."; then state your strongest finding and one open question in at most two sentences. Analyst and writer: state your strongest finding and one open question in at most two sentences and confirm alignment with the lead's sign-off.`,
        turns: 1,
        sequential: true,
        termination: ({ ledger }) => ledger.length >= targetDiscussionEntries,
    });
    const afterDiscuss = /** @type {Array<any>} */ (group.getLedger());
    const discussEntries = afterDiscuss.slice(beforeDiscuss).filter((e) => e.type === 'discussion' && !String(e.content ?? '').startsWith('[error:'));
    const discussAuthors = [...new Set(discussEntries.map((e) => e.author))];
    const todoFile = await readJson({ filePath: TODO_FILE });
    const memoryBank = await readJson({ filePath: MEMORY_FILE });
    const memoryFacts = Array.isArray(memoryBank?.facts) ? memoryBank.facts : [];
    const completedTodos = [...todoStore.values()].filter((t) => t.status === 'completed').length;
    log.list({
        title: 'discussion entries',
        items: discussEntries.map((e) => `${e.author}: ${log.truncate({ text: String(e.content ?? '').replace(/\s+/g, ' '), n: 90 })}`),
    });
    log.list({
        title: 'shared scratchpad',
        items: [
            `todos  : ${[...todoStore.values()].map((t) => `${t.id}:${t.status}`).join(' · ')} (file=${Array.isArray(todoFile?.tasks) ? todoFile.tasks.length : 0} task(s))`,
            `memory : ${memoryFacts.length} fact(s) on disk (${memoryFacts.map((/** @type {any} */ f) => String(f.content).slice(0, 34)).join(' | ')})`,
            `tools  : ${[...new Set(toolCalls.map((t) => `${t.agent}:${t.name}`))].join(', ')}`,
        ],
    });
    check({
        name: 'E: the sequential discussion synchronized all three agents over the shared ledger',
        ok: discuss.stopped === true
            && discuss.reason === 'termination condition met'
            && discuss.turns === 1
            && ['lead', 'analyst', 'writer'].every((name) => discussAuthors.includes(name)),
        detail: `entries=${discussEntries.length} authors=${discussAuthors.join(',')} turns=${discuss.turns} stopped=${String(discuss.stopped)} reason=${String(discuss.reason)}`,
    });
    check({
        name: 'E: agents read and updated one shared memory bank and todo board',
        ok: toolCalls.some((t) => t.name === 'load_memory')
            && toolCalls.some((t) => t.name === 'load_todos')
            && completedTodos >= 1
            && Array.isArray(todoFile?.tasks) && todoFile.tasks.length === 4
            && todoFile.tasks.filter((/** @type {any} */ t) => t.status === 'completed').length >= 1
            && memoryFacts.length > 2
            && memoryFacts.some((/** @type {any} */ f) => /Santa/i.test(String(f.content)) && /Moroz/i.test(String(f.content)))
            && memoryFacts.every((/** @type {any} */ f) => f.sessionKey == null),
        detail: `readTools=${[...new Set(toolCalls.map((t) => t.name))].join(',')} todosDone=${completedTodos}/4 facts=${memoryFacts.length}`,
    });
    const verdict2 = /** @type {any} */ (await group.judge({ instruction: PROGRESS_CRITERIA, options: { asVerdict: true } }));
    log.option({ name: 'team progress verdict #2', value: `passed=${verdict2?.passed} score=${verdict2?.score ?? 'n/a'} revision=${verdict2?.revision ?? '?'}`, source: 'group.judge({ asVerdict: true })' });
    log.info({ m: `judge reason: ${log.truncate({ text: String(verdict2?.reason ?? ''), n: 180 })}` });
    const postReplanSignoff = hasLeadSignoff(group.getLedger());
    const progressAccepted2 = verdict2?.passed === true && postReplanSignoff;
    check({
        name: 'E: after the replan and team sync the progress gate accepts the signed-off state',
        ok: progressAccepted2,
        detail: `judge=${verdict2?.passed} score=${verdict2?.score ?? 'n/a'} leadSignoff=${postReplanSignoff} reason=${log.truncate({ text: String(verdict2?.reason ?? ''), n: 100 })}`,
    });
    const signoffDecision = /SIGN-OFF:\s*(GO|NO-GO)/i.exec(String(leadSignoff?.content ?? ''))?.[1]?.toUpperCase() ?? 'GO';
    await teamService.addDecision({
        leadId: LEAD_SESSION,
        input: {
            id: 'decision-launch',
            topic: 'campaign-launch',
            decision: signoffDecision,
            reason: String(leadSignoff?.content ?? '').replace(/\s+/g, ' ').slice(0, 300),
            authority: 'lead',
            refs: ['progress-gate:2'],
        },
    });

    // ── F: final synthesis from the lead persona ─────────────────────────────
    log.section({ t: 'F — final output: the lead persona synthesizes the accepted ledger' });
    const finalEntry = /** @type {any} */ (await group.aggregate({
        instruction: `Do not call any tools. As the swarm lead, write the final concise Santa Claus vs Ded Moroz festive comparison brief and campaign decision. Include whether the December family campaign should feature both traditions (GO or NO-GO), two key differences, one shared tradition, the accountable campaign owner ${OWNER}, and the single condition that must hold before publishing. At most 140 words.`,
        options: { persona: 'You are the swarm lead. Synthesize the accepted investigation and team work into one clear, final festive comparison brief.' },
    }));
    const finalText = String(finalEntry?.content ?? '');
    warnEmptyAnswer({ answer: finalText, label: 'the swarm final output' });
    log.assistant({ m: finalText });
    check({
        name: 'F: the final synthesis covers both figures, owner, campaign call and condition',
        ok: finalText.trim().length > 0
            && !finalText.startsWith('[error:')
            && /Santa/i.test(finalText)
            && /Moroz/i.test(finalText)
            && new RegExp(OWNER, 'i').test(finalText)
            && /\b(go|no-go|recommend|both|feature)\b/i.test(finalText)
            && /(?:condition|prerequisite)/i.test(finalText),
        detail: log.truncate({ text: finalText.replace(/\s+/g, ' '), n: 160 }),
    });

    // ── G: REA publication gate, trajectory replay, team ledger, workspace ──
    log.section({ t: 'G — publication gate: REA verification/approval, replay, team ledger and workspace' });

    const groupRunIdsSnapshot = [...groupRunIds];
    const groupTrajectories = await Promise.all(groupRunIdsSnapshot.map(async (runId) => /** @type {any} */ (await trajectoryStore.load(runId))));
    const finalGroupRunId = String(groupRunIdsSnapshot.at(-1) ?? '');
    const finalAggregateTrajectory = groupTrajectories.find((trajectory) => trajectory?.runId === finalGroupRunId) ?? null;
    const terminalStatuses = [REA_RUN_STATUS.DONE, REA_RUN_STATUS.UNVERIFIED, REA_RUN_STATUS.FAILED, REA_RUN_STATUS.ABORTED];
    const canonicalTypes = Object.values(REA_RECORD_TYPE);
    const canonicalPhases = Object.values(REA_PHASE);
    const groupHasReplanDecision = groupTrajectories.some((trajectory) => trajectory.records.some((/** @type {any} */ record) => record.type === REA_RECORD_TYPE.DECISION && record.decisionKind === 'replan'));
    const groupHasJudgeRejection = groupTrajectories.some((trajectory) => trajectory.state?.status === REA_RUN_STATUS.FAILED && trajectory.state?.stopReason === REA_STOP_REASON.VERIFICATION);
    const groupHasCompletedRun = groupTrajectories.some((trajectory) => trajectory.state?.status === REA_RUN_STATUS.DONE && trajectory.state?.stopReason === REA_STOP_REASON.COMPLETED);
    const groupHasMaxTurns = groupTrajectories.some((trajectory) => trajectory.state?.stopReason === REA_STOP_REASON.MAX_TURNS);
    const groupTrajectoriesOk = groupRunIdsSnapshot.length >= 6
        && groupTrajectories.every((trajectory) => trajectory !== null
            && trajectory.version === TRAJECTORY_STORE_VERSION
            && trajectory.runId === trajectory.state?.runId
            && terminalStatuses.includes(trajectory.state?.status)
            && Array.isArray(trajectory.records)
            && trajectory.records.length > 0
            && trajectory.records.every((/** @type {any} */ record) => canonicalTypes.includes(record.type) && canonicalPhases.includes(record.phase))
            && [REA_RECORD_TYPE.RUN_STARTED, REA_RECORD_TYPE.INTENT_CAPTURED, REA_RECORD_TYPE.DECISION, REA_RECORD_TYPE.RUN_ENDED]
                .every((type) => trajectory.records.some((/** @type {any} */ record) => record.type === type)))
        && groupHasReplanDecision
        && groupHasJudgeRejection
        && groupHasCompletedRun
        && !groupHasMaxTurns
        && finalAggregateTrajectory !== null
        && finalAggregateTrajectory.state?.status === REA_RUN_STATUS.DONE
        && finalAggregateTrajectory.state?.stopReason === REA_STOP_REASON.COMPLETED
        && [REA_RECORD_TYPE.ACTION_SELECTED, REA_RECORD_TYPE.ACTION_STARTED, REA_RECORD_TYPE.OBSERVATION, REA_RECORD_TYPE.DECISION, REA_RECORD_TYPE.RUN_ENDED]
            .every((type) => finalAggregateTrajectory.records.some((/** @type {any} */ record) => record.type === type));
    log.list({
        title: 'swarm REA trajectories',
        items: groupTrajectories.map((/** @type {any} */ trajectory) => `${trajectory?.runId ?? '?'} · ${String(trajectory?.state?.status ?? '?')}/${String(trajectory?.state?.stopReason ?? '?')} · ${trajectory?.records?.length ?? 0} record(s)`),
    });
    check({
        name: 'G: every swarm engine operation persisted a canonical REA trajectory in the shared store',
        ok: groupTrajectoriesOk,
        detail: `runs=${groupRunIdsSnapshot.length} loaded=${groupTrajectories.filter(Boolean).length} replan=${groupHasReplanDecision} judgeReject=${groupHasJudgeRejection} maxTurns=${groupHasMaxTurns} final=${finalAggregateTrajectory?.state?.status ?? 'none'}/${finalAggregateTrajectory?.state?.stopReason ?? 'none'}`,
    });

    const publicationLease = /** @type {any} */ (await sessionService.acquireLease({
        sessionId: BRIEF_SESSION,
        owner: 'example-33-publisher',
        rootRunId: GATE_RUN_ID,
    }));
    const competingLease = /** @type {any} */ (await sessionService.acquireLease({
        sessionId: BRIEF_SESSION,
        owner: 'example-33-competing-writer',
    }));
    const leaseHeld = publicationLease?.acquired === true
        && competingLease?.acquired === false
        && await sessionService.verifyLease({ sessionId: BRIEF_SESSION, leaseId: publicationLease.leaseId, rootRunId: GATE_RUN_ID });

    const briefVerifier = {
        name: 'brief-content',
        /** @param {{ context?: unknown }} arg0 */
        verify: ({ context }) => {
            const output = String(/** @type {any} */ (context)?.output ?? '');
            const checks = /** @type {Array<[boolean, string]>} */ ([
                [/Santa/i.test(output), 'Santa Claus'],
                [/Moroz/i.test(output), 'Ded Moroz'],
                [new RegExp(OWNER, 'i').test(output), OWNER],
                [/\b(go|no-go|recommend|both|feature)\b/i.test(output), 'campaign recommendation'],
                [/(?:condition|prerequisite)/i.test(output), 'publish condition'],
            ]);
            const failed = checks.filter(([ok]) => !ok).map(([, label]) => label);
            return {
                passed: failed.length === 0,
                failed,
                evidence: failed.length === 0 ? 'brief names both figures, owner, recommendation and condition' : `missing: ${failed.join(' / ')}`,
            };
        },
    };
    const gateRun = createReaRun({
        runId: GATE_RUN_ID,
        sessionId: BRIEF_SESSION,
        threadId: BRIEF_SESSION,
        leadId: LEAD_SESSION,
        workspaceId: briefWorkspace.key,
        leaseId: publicationLease.leaseId,
        ownerRunId: publicationLease.rootRunId,
        objective: `Verify, approve and publish the ${TOPIC} festive brief`,
        completionPolicy: 'verified_required',
        verifiers: [briefVerifier],
        emitter: client,
        trajectoryStore,
    });
    await gateRun.start({ intent: {
        goal: `Publish the approved ${TOPIC} brief for ${OWNER}`,
        constraints: [`Owner approval by ${OWNER} is required before publishing.`, 'The brief must pass content verification.'],
        successCriteria: ['Both figures are compared', 'A campaign recommendation is stated', `The owner ${OWNER} is named`, 'The publish condition is stated'],
        origin: 'lead',
    } });
    await gateRun.setPlan({
        plan: { steps: ['inspect-brief', 'verify-brief', 'approve-publication', 'write-brief'], owner: OWNER, workspaceId: briefWorkspace.key },
        reason: 'publication gate for the accepted brief',
    });
    const briefMentionsBoth = /Santa/i.test(finalText) && /Moroz/i.test(finalText);
    const briefMentionsOwner = new RegExp(OWNER, 'i').test(finalText);
    const briefMentionsCall = /\b(go|no-go|recommend|both|feature)\b/i.test(finalText);
    const briefMentionsCondition = /(?:condition|prerequisite)/i.test(finalText);
    await gateRun.selectAction({ action: { type: 'inspect_brief', tool: 'brief-content' } });
    await gateRun.startAction({ action: { type: 'inspect_brief', tool: 'brief-content' } });
    await gateRun.observe({ observation: {
        actionType: 'inspect_brief',
        tool: 'brief-content',
        briefChars: finalText.length,
        mentionsBoth: briefMentionsBoth,
        mentionsOwner: briefMentionsOwner,
        mentionsRecommendation: briefMentionsCall,
        mentionsCondition: briefMentionsCondition,
    } });
    // Verify the deliverable before asking for approval; the approval decision
    // and its persisted resolution are derived from the real verification result.
    const gateVerification = await gateRun.runVerifiers({ context: { output: finalText } });
    const approvalApproved = gateVerification.passed === true;
    const gateApproval = /** @type {any} */ (await gateRun.requestApproval({
        kind: 'publish_brief',
        payload: { owner: OWNER, briefChars: finalText.length, workspaceId: briefWorkspace.key, verificationPassed: approvalApproved },
    }));
    const gatePendingTrajectory = /** @type {any} */ (await trajectoryStore.load(gateRun.runId));
    const pendingOnDisk = findPendingApprovals({ records: gatePendingTrajectory?.records ?? [], runId: gateRun.runId });
    const pendingAtRequest = pendingOnDisk.length;
    const pendingMatchesApproval = pendingOnDisk.length === 1 && pendingOnDisk[0]?.id === gateApproval.id;
    const awaitingStatus = gatePendingTrajectory?.state?.status;
    await gateRun.resolveApproval({
        id: gateApproval.id,
        approved: approvalApproved,
        resolution: {
            approvedBy: OWNER,
            verificationPassed: approvalApproved,
            note: approvalApproved ? 'approved after content verification' : 'content verification failed',
        },
    });
    await memoryProvider.store({
        content: `Publication gate: ${approvalApproved ? 'approved' : 'rejected'} the ${TOPIC} brief for ${OWNER} (${finalText.length} chars).`,
        category: 'publication',
    });
    const memoryFactCount = memoryProvider.facts.length;
    await gateRun.recordMemoryUpdated({ update: {
        kind: 'publication_gate',
        facts: memoryFactCount,
        owner: OWNER,
        verificationPassed: approvalApproved,
    } });
    await gateRun.reflect({
        reflection: {
            kind: 'publication_ready',
            critique: approvalApproved ? 'verification passed and owner approved publication' : 'publication blocked by failed verification',
            verificationPassed: approvalApproved,
        },
    });
    const gateDecision = /** @type {any} */ (await gateRun.decide({
        proposal: { kind: 'stop', verified: approvalApproved, reason: approvalApproved ? 'verified brief approved for publication' : 'brief failed verification' },
    }));
    const gateTrajectory = /** @type {any} */ (await trajectoryStore.load(gateRun.runId));
    const gateRecords = Array.isArray(gateTrajectory?.records) ? gateTrajectory.records : [];
    const gateTypes = [...new Set(gateRecords.map((/** @type {any} */ record) => String(record.type)))];
    const gatePhases = [...new Set(gateRecords.map((/** @type {any} */ record) => String(record.phase)))];
    const replayedPending = findPendingApprovals({ records: gateRecords, runId: gateRun.runId }).length;
    const approvalResolvedRecord = gateRecords.find((/** @type {any} */ record) => record.type === REA_RECORD_TYPE.APPROVAL_RESOLVED);
    const verificationReflection = gateRecords.find((/** @type {any} */ record) => record.type === REA_RECORD_TYPE.REFLECTION && record.kind === 'verification');
    const memoryUpdatedRecord = gateRecords.find((/** @type {any} */ record) => record.type === REA_RECORD_TYPE.MEMORY_UPDATED);
    const verificationIndex = gateRecords.findIndex((/** @type {any} */ record) => record.type === REA_RECORD_TYPE.REFLECTION && record.kind === 'verification');
    const approvalRequestedIndex = gateRecords.findIndex((/** @type {any} */ record) => record.type === REA_RECORD_TYPE.APPROVAL_REQUESTED);
    const approvalResolvedIndex = gateRecords.findIndex((/** @type {any} */ record) => record.type === REA_RECORD_TYPE.APPROVAL_RESOLVED);
    const approvalAfterVerification = verificationIndex >= 0 && verificationIndex < approvalRequestedIndex && approvalRequestedIndex < approvalResolvedIndex;
    const approvalStatus = String(approvalResolvedRecord?.status ?? (approvalResolvedRecord?.approved === true ? 'approved' : 'rejected'));
    logReaSnapshot({ label: 'publication gate', snapshot: gateTrajectory });
    check({
        name: 'G: publication gate persisted all six phases and twelve canonical REA record types with verification and approval',
        ok: gateTrajectory !== null
            && gateTrajectory.version === TRAJECTORY_STORE_VERSION
            && gateTrajectory.runId === gateRun.runId
            && gateTrajectory.state?.runId === gateRun.runId
            && gateTrajectory.state?.status === REA_RUN_STATUS.DONE
            && gateTrajectory.state?.stopReason === REA_STOP_REASON.COMPLETED
            && gateTrajectory.state?.phase === REA_PHASE.ENDED
            && gateTrajectory.state?.sessionId === BRIEF_SESSION
            && gateTrajectory.state?.threadId === BRIEF_SESSION
            && gateTrajectory.state?.leadId === LEAD_SESSION
            && gateTrajectory.state?.workspaceId === briefWorkspace.key
            && gateTrajectory.state?.leaseId === publicationLease.leaseId
            && canonicalPhases.every((phase) => gatePhases.includes(phase)) && gatePhases.length === canonicalPhases.length
            && canonicalTypes.every((type) => gateTypes.includes(type)) && gateTypes.length === canonicalTypes.length
            && gateRecords.every((/** @type {any} */ record, /** @type {number} */ index) => record.seq === index + 1)
            && gateDecision?.stop === true && gateDecision?.status === REA_RUN_STATUS.DONE
            && gateVerification.passed === true && gateVerification.results.length >= 1
            && verificationReflection?.verification?.passed === true
            && approvalAfterVerification
            && pendingAtRequest === 1 && pendingMatchesApproval && awaitingStatus === REA_RUN_STATUS.AWAITING_HUMAN
            && replayedPending === 0 && approvalResolvedRecord?.approved === true
            && approvalStatus === 'approved' && approvalResolvedRecord?.resolution?.verificationPassed === true
            && memoryUpdatedRecord?.update?.kind === 'publication_gate' && memoryUpdatedRecord?.update?.facts === memoryFactCount
            && memoryProvider.facts.some((fact) => /Publication gate:/i.test(String(fact.content)))
            && leaseHeld,
        detail: `status=${gateTrajectory?.state?.status ?? 'none'}/${gateTrajectory?.state?.stopReason ?? 'none'} phases=${gatePhases.length}/6 types=${gateTypes.length}/12 records=${gateRecords.length} ordered=${approvalAfterVerification} pendingDisk=${pendingAtRequest}→${replayedPending} approval=${approvalStatus} memoryFacts=${memoryFactCount} leaseHeld=${leaseHeld}`,
    });

    const stopProbeRunId = 'example-33-stop-precedence';
    const stopProbe = createReaRun({
        runId: stopProbeRunId,
        objective: `Stop precedence probe for ${TOPIC}`,
        completionPolicy: 'verified_required',
        emitter: client,
        trajectoryStore,
    });
    await stopProbe.start({ intent: { goal: 'Verify ordered stop precedence', origin: 'host' } });
    const stopProbeResult = /** @type {any} */ (await stopProbe.decide({
        signals: { aborted: true, safetyBlocked: true, budgetExceeded: true, verificationFailed: true },
        proposal: { kind: 'stop', reason: 'conflicting stop signals', verified: false },
    }));
    const stopProbeTrajectory = /** @type {any} */ (await trajectoryStore.load(stopProbe.runId));
    const stopProbeDecision = stopProbeTrajectory?.records?.find((/** @type {any} */ record) => record.type === REA_RECORD_TYPE.DECISION);
    const stopProbeEnded = stopProbeTrajectory?.records?.find((/** @type {any} */ record) => record.type === REA_RECORD_TYPE.RUN_ENDED);
    const budgetPriority = /** @type {any} */ (evaluateStop({
        run: { completionPolicy: 'verified_required' },
        signals: { budgetExceeded: true, verificationFailed: true },
        verification: { passed: false },
    }));
    check({
        name: 'G: stop precedence — persisted abort beats safety/budget/verification; pure policy puts budget before verification',
        ok: stopProbeResult.stop === true
            && stopProbeResult.status === REA_RUN_STATUS.ABORTED && stopProbeResult.stopReason === REA_STOP_REASON.ABORTED
            && stopProbeTrajectory?.state?.status === REA_RUN_STATUS.ABORTED
            && stopProbeTrajectory?.state?.stopReason === REA_STOP_REASON.ABORTED
            && stopProbeDecision?.status === REA_RUN_STATUS.ABORTED && stopProbeDecision?.stopReason === REA_STOP_REASON.ABORTED
            && stopProbeEnded?.status === REA_RUN_STATUS.ABORTED && stopProbeEnded?.stopReason === REA_STOP_REASON.ABORTED
            && budgetPriority.stop === true && budgetPriority.status === REA_RUN_STATUS.FAILED && budgetPriority.stopReason === REA_STOP_REASON.BUDGET,
        detail: `persisted abort→${String(stopProbeTrajectory?.state?.status)}/${String(stopProbeTrajectory?.state?.stopReason)} · budgetPolicy→${String(budgetPriority.status)}/${String(budgetPriority.stopReason)}`,
    });

    const teamRecord = await teamService.getTeam({ leadId: LEAD_SESSION });
    const openAssignments = (teamRecord?.assignments ?? []).filter((assignment) => assignment.supersededAt === null);
    log.list({
        title: 'TeamService final ledger',
        items: [
            `roster     ${teamRecord?.roster.length ?? 0} · ${(teamRecord?.roster ?? []).map((member) => `${member.nodeId}:${member.status}`).join(', ')}`,
            `assignments ${openAssignments.length} open · decisions ${teamRecord?.decisions.length ?? 0} · reports ${teamRecord?.reports.length ?? 0}`,
            `decisions  ${(teamRecord?.decisions ?? []).map((decision) => `${decision.id}:${decision.decision}`).join(' · ')}`,
            `objective  ${teamRecord?.objectiveRef ?? '(none)'}`,
        ],
    });
    check({
        name: 'G: TeamService holds the roster, DAG/nested assignments, append-only decisions and reports',
        ok: teamRecord?.leadId === LEAD_SESSION
            && teamRecord?.objectiveRef === TEAM_OBJECTIVE_REF
            && teamRecord?.roster.length === 4
            && teamRecord.roster.every((member) => member.status === 'done' && member.settled === true)
            && ['frame-workstreams', 'research', 'assess-traditions', 'draft-brief', 'nested-fact-check']
                .every((workRef) => openAssignments.some((assignment) => assignment.workRef === workRef))
            && teamRecord?.decisions.length === 2
            && teamRecord.decisions[0].id === 'decision-replan' && teamRecord.decisions[0].decision === 'replan-minor' && teamRecord.decisions[0].authority === 'lead'
            && teamRecord.decisions[1].id === 'decision-launch' && teamRecord.decisions[1].decision === signoffDecision && teamRecord.decisions[1].authority === 'lead'
            && teamRecord?.reports.length >= 5
            && teamRecord.reports.every((report) => report.state === 'done')
            && [LEAD_SESSION, ANALYST_SESSION, WRITER_SESSION, RESEARCHER_SESSION, FACT_CHECKER_SESSION]
                .every((sessionId) => teamRecord.reports.some((report) => report.sessionId === sessionId)),
        detail: `roster=${teamRecord?.roster.length ?? 0} assignments=${openAssignments.length} decisions=[${(teamRecord?.decisions ?? []).map((decision) => decision.id).join(',')}] reports=${teamRecord?.reports.length ?? 0} objective=${teamRecord?.objectiveRef ?? 'none'}`,
    });

    const publicationLeaseReleased = await sessionService.releaseLease({ sessionId: BRIEF_SESSION, leaseId: publicationLease.leaseId });
    const publicationLeaseGone = !(await sessionService.verifyLease({ sessionId: BRIEF_SESSION, leaseId: publicationLease.leaseId }));
    await registry.beforeRun({ workspace: briefWorkspace });
    let secondClaimReason = 'none';
    try {
        await registry.beforeRun({ workspace: briefWorkspace });
    } catch (error) {
        secondClaimReason = String(/** @type {any} */ (error)?.reason ?? (error instanceof Error ? error.message : error));
    }
    const workspaceClaimKey = `workspace:${briefRecord?.projectId ?? ''}:${briefWorkspace.key}`;
    const claimedDuringRun = await briefClaims.isClaimed({ workItemId: workspaceClaimKey });
    const briefPath = join(briefWorkspace.path, 'brief.md');
    const gateReceiptPath = join(briefWorkspace.path, 'publication-gate.json');
    await writeFile(briefPath, `${finalText.trim()}\n`, 'utf8');
    await writeFile(gateReceiptPath, `${JSON.stringify({
        runId: gateRun.runId,
        status: gateDecision?.status,
        stopReason: gateDecision?.stopReason,
        verificationPassed: gateVerification.passed === true,
        approvalId: gateApproval.id,
        approvalStatus,
        owner: OWNER,
        sessionId: BRIEF_SESSION,
        workspaceId: briefWorkspace.key,
    }, null, 2)}\n`, 'utf8');
    await registry.afterRun({ workspace: briefWorkspace, outcome: 'published' });
    const claimedAfterRun = await briefClaims.isClaimed({ workItemId: workspaceClaimKey });
    const savedBrief = (await readFile(briefPath, 'utf8')).trim();
    const savedReceipt = /** @type {any} */ (await readJson({ filePath: gateReceiptPath }));
    const finalRegistryRecord = await registry.get({ workspaceId: briefWorkspace.key });
    const finalBriefSession = await sessionService.get({ sessionId: BRIEF_SESSION });
    log.list({
        title: 'published brief workspace',
        items: [
            `workspace  ${briefWorkspace.path}`,
            `files      ${join(briefWorkspace.path, 'brief.md')} · ${join(briefWorkspace.path, 'publication-gate.json')}`,
            `registry   ${finalRegistryRecord?.status ?? '?'} · owner=${finalRegistryRecord?.ownerSessionId ?? '?'} · lead=${finalRegistryRecord?.leadId ?? '?'}`,
            `claim      held=${claimedDuringRun} · second beforeRun=${secondClaimReason} · released=${!claimedAfterRun}`,
        ],
    });
    check({
        name: 'G: the approved brief and gate receipt are published inside the registry-bound workspace',
        ok: secondClaimReason === 'in_use'
            && claimedDuringRun === true && claimedAfterRun === false
            && publicationLeaseReleased === true && publicationLeaseGone === true
            && finalRegistryRecord !== null
            && finalRegistryRecord.projectId === briefRecord?.projectId
            && finalRegistryRecord.status === 'ready'
            && finalRegistryRecord.ownerSessionId === BRIEF_SESSION
            && finalRegistryRecord.leadId === LEAD_SESSION
            && finalBriefSession?.workspaceId === briefWorkspace.key
            && savedBrief === finalText.trim() && savedBrief.length > 0
            && savedReceipt?.runId === gateRun.runId
            && savedReceipt?.status === REA_RUN_STATUS.DONE
            && savedReceipt?.stopReason === REA_STOP_REASON.COMPLETED
            && savedReceipt?.verificationPassed === true
            && savedReceipt?.approvalId === gateApproval.id
            && savedReceipt?.approvalStatus === approvalStatus
            && savedReceipt?.owner === OWNER,
        detail: `claim=${claimedDuringRun}/${claimedAfterRun} second=${secondClaimReason} briefChars=${savedBrief.length} receipt=${String(savedReceipt?.status)}/${String(savedReceipt?.stopReason)} approval=${String(savedReceipt?.approvalStatus)} owner=${String(finalRegistryRecord?.ownerSessionId)} leaseReleased=${publicationLeaseReleased && publicationLeaseGone}`,
    });

    reportUsage({ provider, usage });
    log.totals({ entries: { checks, failed: failures } });
    if (failures === 0) log.success({ m: 'Web investigation fed the swarm execution: search, scrape, browser, nested subagents, shared scratchpad, review feedback, progress replan, REA publication gate, durable services and final festive brief all held.' });
    else log.warn({ m: `${failures}/${checks} live check(s) failed — inspect the log above.` });
}

runMain({ mainFn: main });
