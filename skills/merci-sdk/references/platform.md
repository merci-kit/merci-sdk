# Platform modules

The engines in `orchestration.md` run a single objective. These modules own the
things around a run: what the agent knows, what defines it, where it works, what
queues the work, and who watches it. Each is its own subpath and usable alone;
`createOrchestration` binds four of them.

Runnable proofs: `examples/12_knowledge_graph.mjs`,
`examples/13_knowledge_corpus.mjs`, `examples/34_unknown_data.mjs`, `examples/28_workspace_isolation.mjs`,
`examples/29_workflow_contract.mjs`, `examples/30_scheduler.mjs`,
`examples/31_orchestration.mjs`, `examples/32_agent_files.mjs`.

## Knowledge graph (`merci-sdk/knowledge`)

One typed graph (`merci.knowledge/v1`), one store, two projections. The guide is
`docs/KNOWLEDGE.md` in the SDK repository.

- Build and validate without a model: `buildGraph()` (sections, definitions,
  obligations, prohibitions become nodes with source pointers),
  `validateGraph()`, `loadGraph()` / `saveGraph()`, `graphSha()`.
- Data of unknown shape: `inspectSources()` measures it, `inferShape()` derives
  kinds, keys, labels and relations, `decomposeSources()` builds one node per
  record with its data on `node.fields`. `shapeFor()` does the first two;
  `withKnowledge()` and `syncCorpus()` do all three for structured files. Add
  `ontology: 'auto'` for prose and wiki pages. Files that refer to each other
  must be measured together once, so the shape knows the link; after adoption
  they can be ingested one by one.
- Nothing is dropped silently: what fits no record stays on its document node.
  Check with `auditDocuments({ graph, sources })`. `ingest()` takes folders and
  returns `unread`: files without text, such as PDFs. Pass
  `extract: ({ path }) => ingestDocument({ client, model, path })` to read images,
  and PDFs where the provider accepts them. `syncCorpus()` has no `extract`: pass
  `sources` with the text instead.
- A record is identified by its document and its id (`source.sourceId`,
  `source.key`), so versions of a document never mix. The same id elsewhere is a
  `counterpart` edge that says what differs. When documents replace one another,
  say so, oldest first: `component.supersede({ versions: [[old, new]] })` or
  `syncCorpus({ versions })`. Nothing is retired without it; retired nodes show
  with `includeDeprecated: true`.
- Review, then promise: `component.propose()` → `component.adopt()` stores the
  shape; `ontology: 'adopted'` reuses it. Data it does not describe is still
  read, marked `ontology.status: 'extended'`, and proposed.
  Read `proposal.warnings` first: thin samples, dirty identifiers, questions
  never asked, limits. Each collection carries `confidence` and `doubts`.
- Later data: `component.evolve({ sources })` proposes an extension of the
  adopted shape and lists its `changes`; `adopt({ expected })` accepts it. Pass
  the files the new ones refer to as well. `differs` entries are not applied.
- The model edits through a validated patch: `applyPatch()` refuses a patch the
  graph validator rejects; a decision gate can admit or reject one asserted
  edge (`createDecisionGate()`, `withDecisionGate()`).
- Retrieval: `renderKnowledgeBlock()` (budgeted prompt block),
  `retrieveSubgraph()`, `queryGraph()`, `rankNodes()`, `bm25Scores()`,
  `tokensOf()`; hierarchy edges drive breadcrumbs and maps (`hierarchyOf`).
- Wiki is a view, not a second database: `wikiSurface()` +
  `renderWiki()` write one page per node and stamp `graph-sha256`; any later
  edit is a `wiki-stale` finding until a re-render.
- Corpus cache: `syncCorpus()` writes a source manifest and rebuilds only what
  changed; an orphaned source drops its derived node.
- OKF v0.3 exchange: `renderOkfBundle()` / `readOkfBundle()`.
- Session wiring: `withKnowledge({ ... })` attaches the component
  (`KnowledgeComponent`); read-only graphs use `access: 'read-only'` with
  `persist: false`.

## Agent definition files (`merci-sdk/agents`)

A non-coder owns prompt, tools and limits in `agents/<name>.agent.yaml`.

- `loadAgentFile()` / `loadAgentDirectory()` validate every field, resolve and
  hash declared scripts, and return a deep-frozen spec; `AGENT_FILE_REASONS`
  names every refusal (`AgentFileError`).
- `createAgentToolbox()` supplies the host objects (workspace, host tools);
  `resolveToolset()` turns `use:` groups, `host:` selectors and declared
  scripts into the exact tool list.
- Two consumers for one spec: `applyAgentSpec()` wires a live session,
  `toTaskAgent()` turns it into a subagent profile for `withTaskAgents()`.
- The file never builds a client, names a secret or defines a server: it
  selects what the host already provides. Tools run under the host's approval
  policy.

## Workspaces (`merci-sdk/workspace`)

One work item, one directory or git worktree, one set of confined tools.

- `WorkspaceManager` runs `ensure → beforeRun → work → afterRun → remove`;
  strategies are `WORKSPACE_STRATEGIES.DIRECTORY` (`'directory'`) and
  `GIT_WORKTREE` (`'git-worktree'`), the key derived by `workspaceKeyFor()`.
- Hooks: `WORKSPACE_HOOKS` = `afterCreate`, `beforeRun`, `afterRun`,
  `beforeRemove`; a hook runs under the host's approval gate and fails closed.
- `createWorkspaceTools()` roots `read`/`grep`/`glob` and the shell cwd inside
  the workspace; an outside path is denied (`isInsideRoot()`,
  `resolveWorkspacePath()`). An approved shell operand can still leave — the
  confinement is a path invariant, not a kernel sandbox.
- A dirty worktree is refused without `force`; artifacts go beside the
  worktree so `git status` describes only the item's work.
- Session wiring: `withWorkspace({ workspace })` joins an existing handle.

## Scheduler (`merci-sdk/scheduler`)

External work items into one engine run per attempt.

- `WorkScheduler` polls a read-only work source, claims one item per owner,
  dispatches through `createEngineRunner()`, and keeps the claim across retries,
  continuations and parking.
- Work sources: `createMemoryWorkSource`, `createJsonFileWorkSource`,
  `createFunctionWorkSource`, `createTodoWorkSource`; `normalizeWorkItem()`
  freezes a strict record and `sortForDispatch()` orders the merge.
- Claims: `createMemoryClaimStore` / `createFileClaimStore`
  (`CLAIM_STATES`). Attempts: `createMemoryAttemptStore` /
  `createFileAttemptStore` — the only state that must outlive the process.
- Retry vs park is decided by the failure class, not a counter; the persisted
  number is a failure count, not an ordinal. `resetItem()` clears it.
- One attempt may run any engine: agentic, `planFor` (DAG), `graphFor`
  (state machine), `agents` (discussion).
- Bounds live in `SCHEDULER_DEFAULTS` (poll interval, retry backoff,
  concurrency, max attempts) and are overridable as limits.

## Workflow contract (`merci-sdk/workflow-policy`)

A repo-owned `WORKFLOW.md`: inert YAML front matter plus a Markdown prompt.

- `new WorkflowPolicy({ path })` + `start()` validate, parse and watch the file;
  `snapshot()` is the operator view (health, watch state, prompt size, redacted
  provider).
- `renderPrompt({ issue, attempt })` fills the body strictly; an unknown
  variable is a `PolicyError`. `createPolicyRenderer()` maps a scheduler
  attempt onto the template (1 → first run, N → retry N-1).
- `parseWorkflowMarkdown()` / `loadWorkflowFile()` / `renderPromptTemplate()`
  work with no policy at all.
- A broken edit is refused and the last known good prompt keeps rendering;
  `policyToSchedulerOptions()` and `policyToWorkspaceOptions()` turn the config
  into live options.
- The file may name a model, but the host passes `model` explicitly — nothing
  switches the model implicitly.

## Operator surface (`merci-sdk/operator`)

A read-only window plus one bounded control action. A mountable
`(req, res) => Promise<void>` handler, not a server.

- `createOperatorHttpHandler()` answers `GET <base>/state`,
  `GET <base>/items/<id>` (and the `<base>/<id>` alias), `GET <base>/`
  (`formatStatus()`) and `POST <base>/refresh`.
- `createEventRing()` keeps projected history; `DEFAULT_PREFIXES` omit session
  records, opt them in explicitly.
- The host owns the server, bind address, TLS and reverse proxy. Routes are
  exact and methods are checked.

## Composition root (`merci-sdk/orchestration`)

`createOrchestration()` binds policy → scheduler → workspace → operator in one
call and returns `{ policy, workspace, scheduler, runner, emitter, ring,
handler, reload, start, stop, listen, close }`. It applies a healthy policy reload to the
scheduler, passes the real `WorkspaceManager` to the scheduler, feeds one
emitter to the ring, and uses one approval callback for the session gate, the
workspace shell gate and `WORKFLOW.md` hooks. Boot is strict (a broken file
throws `PolicyError` with its reasons); a live break keeps the last good config.

## Session capabilities you can attach

Every `with*` returns the session; chain them before the terminal
`step()` / `run()`. The ones not covered elsewhere:

| Method | What it adds |
| --- | --- |
| `withDecisionGate({ gate })` | System One gate: a discriminative model admits or rejects a decision (`createDecisionGate`). |
| `withCompaction({ options })` | context compaction; `foldContext` is the primitive. `'auto'` and `true` use the registry thresholds. |
| `withContract({ criteria, judge, maxRetries })` | opt-in completion gate on the final answer: failed criteria retry with their evidence, then a typed exhaustion. Same shape as the DAG/state-machine contract; off by default. |
| `withAutoContext({ options })` / `withObjective({ ctx })` | environment block / restated objective on the wire. |
| `withPlan({ options })` + `withExecute({ options })` | durable plan-then-execute stages (`AGENT_PLAN`, `AGENT_EXECUTE`). |
| `withTodos({ store })` / `withSkills({ skills })` | todo tool backed by a store / workspace `SKILL.md` loading. |
| `withHooks({ hooks })` | lifecycle hooks (`HOOKS`, `STOP`). |
| `withRetryPolicy`, `withCircuitBreaker`, `withTimeout`, `withHeaderTimeout`, `withMaxElapsedMs`, `withStreamTimeout` | transport resilience knobs. |
| `withParameters({ params })` / `withProtocol({ protocol })` | vendor knobs / force a wire contract on a compatible endpoint. |
| `withPromptCache({ points })` | Anthropic prompt-cache markers. |
| `withToolAllowlist` / `withMaxParallelTools` | narrower than `withPermissions` / tool fan-out cap. |
| `withCapability({ capability })` | attach one loadable component without its `with*` sugar. |

## Sessions, inbox, evals, telemetry

- Session stores (`merci-sdk/sessions`): `LocalFileSessionStore` persists a
  thread; `InMemorySessionStore` is for tests and evals. Attach with
  `withSessionStore({ store, threadId })`; `store.fork({ threadId, newThreadId })`
  branches one.
- Inbox (`merci-sdk/inbox`): `LocalFileInboxStore` / `InMemoryInboxStore` with
  leases (`INBOX_STORE_VERSION`); attach with `withInboxStore()`.
- Evals, cassettes and OTLP telemetry are covered in `orchestration.md` and
  `safety.md`.

## Limits

Every bounded number is one setting, resolved per call. Precedence, lowest to
highest: code default → `merci-limits.json` (`MERCI_LIMITS_FILE`) → env →
`setLimits({ values })` → kill switch (`MERCI_LIMITS=limits_off`). Read with
`getLimits()` / `resolveLimit()`; `LIMITS` and `LIMIT_REGISTRY` name them all.
