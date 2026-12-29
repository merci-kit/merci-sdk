<p align="center">
  <img src="https://raw.githubusercontent.com/merci-kit/merci-sdk/main/docs/merci-sdk-logo.png" alt="Merci SDK" width="140">
</p>

# Merci SDK

[![npm version](https://img.shields.io/npm/v/merci-sdk.svg?color=brightgreen)](https://www.npmjs.com/package/merci-sdk)

**Agentic SDK for OpenAI, Gemini and Anthropic compatible endpoints.**

Merci is a TypeScript/JavaScript SDK for building agents on OpenAI, Gemini, Anthropic
and any OpenAI-compatible endpoint (OpenRouter, OpenCode, local servers). It ships the
agent runtime: MCP / A2A / ACP, durable human-in-the-loop gates, an
execution journal, DAG planning, state machines, multi-agent discussion, memory, and a
314-event observability spine — with zero runtime orchestration dependencies.

Four API standards (`oai`, `aai`, `gai`, `jetbrains`) cover eight providers:
`openai`, `openrouter`, `opencode`, `local`, `anthropic`, `google_genai`,
`vertex`, `jetbrains`.

```bash
npm install merci-sdk
# or
pnpm add merci-sdk
```

ESM only: `import` works on Node 22.13+, `require()` needs Node 22.13+.

A published tarball ships the generated declarations in `dist/types`. An npm git
dependency builds them with the `prepare` script during install; pnpm links
`file:` dependencies without running their scripts, so run
`pnpm run build:types` once in that checkout. A production-only install without
the TypeScript dev dependency skips the build instead of failing.

---

## Quickstart

```bash
# from an installed package (in a repo checkout: cp secret.env.example secret.env)
cp node_modules/merci-sdk/secret.env.example secret.env
```

```js
import {
    createUserMessage,
    getDefaultModel,
    initializeClient,
    loadCredentials,
    resolveProvider,
} from 'merci-sdk';

// PROVIDER comes from secret.env; the model comes from that provider's descriptor.
const provider = resolveProvider();
const model = getDefaultModel({ provider });
const { client } = await initializeClient({ provider, options: loadCredentials({ provider }) });

const session = client.session(model).withSystemMessage('You are terse.');
const stream = session.step({ messages: [createUserMessage({ provider, content: 'Hello!' })] });

for await (const event of stream) {
    if (event.type === 'text') process.stdout.write(String(event.content ?? ''));
}
```

Switch backends by editing `PROVIDER` alone: the session keeps the same code and
`getDefaultModel` resolves that provider's brain tier (`getToolModel` is the
cheap leaf tier for tool sessions). No model name is hardcoded.

`secret.env` is read from `MERCI_ENV_FILE` if set, else from `./secret.env`
in the directory you start the process in, else from the package's own checkout.

Run the full catalogue of **34 live showcases** in `examples/` — from the quickstart above
to subagents, DAG workflows, state machines, MCP, A2A, knowledge graphs and the
unattended coordination layer. Every showcase runs a real model; offline proofs live
under `test/examples/`.

---

## What is in the box

| Area | Capability |
| --- | --- |
| **Providers** | Four standards (`oai`, `aai`, `gai`, `jetbrains`) over eight providers: OpenAI (Chat Completions **and** Responses), Anthropic Messages, Google GenAI / Vertex, JetBrains, OpenRouter, OpenCode, any local OpenAI-compatible server |
| **Agent runtime** | Tool loop with per-step budgets and compaction, hedging, fallback-model ladder, per-agent transport routing, streaming events |
| **Orchestration** | DAG planner + executor + evaluator (with replan), `StateMachine`, multi-agent `DiscussionSession`, plan/execute stages, subagent delegation |
| **Control** | Durable HITL approval gates (persisted in the checkpoint), tool allow/deny tiers, execution journal with at-most-once side effects, shell sandboxing by default |
| **Protocols** | MCP client **and** server, A2A client, and skills from `merci-sdk/tools`; ACP agent from `merci-sdk/acp` — optional protocol stacks stay out of the root import |
| **Knowledge** | One typed graph (`merci.knowledge/v1`) with an open relation set, a validator, budgeted subgraph retrieval, and a generated wiki view. Wiki navigation is derived from `contains`/`part_of` edges at read time: flat data stays flat, while nested corpora and optional level descriptions produce breadcrumbs, child/parent links, hierarchy indexes, and arbitrary-depth maps. The shape comes from the data: hand over a folder of tables, JSON, YAML, XML, HTML, logs and text, and the kinds, fields and relations are derived from what they hold. Nothing is dropped silently: every word of a document is in the graph, or the document is named as unread. An id is unique inside its document, so two documents never mix. Attach with `withKnowledge()`, seed from document, data, wiki-corpus, memory, todo and plan surfaces, and cache per corpus with `syncCorpus()`. OKF v0.3 interop is built in: `renderOkfBundle()` writes and `readOkfBundle()` reads a bundle with `type`/`sources`/`generated`/`verified`/`status`/`stale_after` frontmatter, an `index.md`/`log.md`, trust tiers from current verifications, and bundle-absolute or relative links. Opt-in folded n-grams/BM25 or a custom scorer, edge filters, direction, hub damping, and read-only validation protect retrieval precision |
| **Observability** | 314 typed events, hierarchical run context, hooks, lifecycle phases, event logger, pluggable API observer |
| **Coordination** | A repo-owned `WORKFLOW.md` contract, per-item directory/worktree isolation, a work-item scheduler with claims, retries, parking and budgets, and a read-only operator API — bound by `createOrchestration`, or used as four separate subpaths |
| **REA kernel** | One shared loop contract across chat, DAG, StateMachine, Discussion, CLI and the scheduler: six phases, 12 canonical record types with `rea:*` events, ordered stop precedence, verification/approval/budget, trajectory persistence, plus `SessionService` (`merci-sdk/session-service`), `TeamService` (`merci-sdk/team`) and `WorkspaceRegistry` (`merci-sdk/workspace`) |
| **Focused entries** | Optional capabilities load from `merci-sdk/knowledge`, `workspace`, `scheduler`, `workflow-policy`, `operator`, `orchestration`, `sessions`, `inbox`, and `planning`; the root keeps shared clients, messages, errors, and core runtime APIs |
| **Agent files** | `*.agent.yaml` definitions loaded by `merci-sdk/agents`: one frozen spec, catalog groups and `native:`/`host:`/`skill:`/`script:`/`mcp:`/`acp:`/`a2a:` selectors, contained script tools, and one resolved toolset for both a runnable session and a subagent profile |

---

## Documentation

| Where | What |
| --- | --- |
| [`docs/README.md`](https://github.com/merci-kit/merci-sdk/blob/main/docs/README.md) | Documentation index and feature tour |
| [`docs/getting_started.html`](https://merci-kit.github.io/merci-sdk/getting_started.html) | Browser guide |
| [`docs/lessons/`](https://merci-kit.github.io/merci-sdk/tutorials.html) | 42 self-contained lessons |
| [`docs/api_reference.html`](https://merci-kit.github.io/merci-sdk/api_reference.html) | API reference |
| [`docs/ORCHESTRATION.md`](https://github.com/merci-kit/merci-sdk/blob/main/docs/ORCHESTRATION.md) | The coordination layer: one `createOrchestration` call, the five seams, the lifecycle, and the operator view |
| [`docs/KNOWLEDGE.md`](https://github.com/merci-kit/merci-sdk/blob/main/docs/KNOWLEDGE.md) | Documents of any shape into one graph and wiki: what is read, the completeness check, the derived shape, ids and links, adoption |
| [`docs/REA.md`](https://github.com/merci-kit/merci-sdk/blob/main/docs/REA.md) | The shared REA loop contract: phases, record types, stop precedence, sessions, teams, workspaces, and migration notes |
| [`docs/WORKSPACES.md`](https://github.com/merci-kit/merci-sdk/blob/main/docs/WORKSPACES.md) | Per-item workspace isolation: strategies, lifecycle, hooks, artifacts |
| [`docs/SCHEDULER.md`](https://github.com/merci-kit/merci-sdk/blob/main/docs/SCHEDULER.md) | The work-item scheduler: tick, claims, retries, parking, workspaces, budgets, events |
| [`docs/WORKFLOW_POLICY.md`](https://github.com/merci-kit/merci-sdk/blob/main/docs/WORKFLOW_POLICY.md) | `WORKFLOW.md`: the repo-owned prompt and runtime contract, strict rendering, live reload, last-known-good |
| [`docs/OPERATOR_API.md`](https://github.com/merci-kit/merci-sdk/blob/main/docs/OPERATOR_API.md) | The operator API: state, item detail, refresh, the status page, and the event ring |
| [`docs/CONTRIBUTING.md`](https://github.com/merci-kit/merci-sdk/blob/main/docs/CONTRIBUTING.md) | Contribution guide |
| [`STRUCTURE.md`](https://github.com/merci-kit/merci-sdk/blob/main/STRUCTURE.md) | Generated module/symbol map |
| [`examples/23_evals.mjs`](https://github.com/merci-kit/merci-sdk/blob/main/examples/23_evals.mjs) | Testing & evals: `runEvals`, scorers, a recorded cassette, and the failure taxonomy |

---

## Development

```bash
pnpm install
pnpm typecheck        # tsc --noEmit
pnpm test             # the offline test suite
pnpm run check:examples   # the curated capability list still has an example
pnpm run test:examples    # the deterministic example audits run end-to-end
pnpm run check:coverage   # the coverage ratchet
pnpm run audit:deps   # production dependency advisories must be zero
pnpm run pack:check   # npm tarball contents must match the published surface
```

`pnpm typecheck` builds the declarations first (`build:types`). `types` resolves
into `dist/`, which is gitignored, so a consumer tracking this repository — or a
`file:`/symlinked install — must run `pnpm run build:types` once before its own
typecheck sees the SDK.

Conventions for generated and contributed code live in
[`GUIDELINES.md`](https://github.com/merci-kit/merci-sdk/blob/main/GUIDELINES.md)
(architecture rules), enforced by `node scripts/check-guidelines.mjs`.

---

### Third-party notices

Third-party attributions live in
[`THIRD-PARTY-NOTICES.md`](https://github.com/merci-kit/merci-sdk/blob/main/THIRD-PARTY-NOTICES.md).

---

# License and commercial services

The TypeScript/JavaScript SDK in this repository is released under
[Apache-2.0](https://github.com/merci-kit/merci-sdk/blob/main/LICENSE). The
**Merci SDK** name and logo are trademarks of Lukáš Michna (Mobeetle); see
[`TRADEMARK.md`](https://github.com/merci-kit/merci-sdk/blob/main/TRADEMARK.md).

A **Rust implementation** of the SDK is available separately under a
**commercial license**. **Support, development and professional services** for
Merci SDK are available as **paid engagements** — contact
[Lukáš Michna (Mobeetle)](https://github.com/mobeetle) to discuss scope.
