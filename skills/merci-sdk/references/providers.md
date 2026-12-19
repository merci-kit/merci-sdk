<!-- d10-allow-credit: documents the JetBrains AI Platform provider. -->
# Providers

Two axes, one session shape. `ProviderType` (`lib/core/constants/providers.mjs`)
names the eight providers; `StandardType` (`lib/core/constants/standards.mjs`)
names the four wire standards. A provider is an endpoint, its credentials and
its model catalogue; a standard is the wire contract its client speaks. Two
providers on one standard differ in tier and capability, not in wire shape.

| `ProviderType` | Value | Standard | Wire |
| --- | --- | --- | --- |
| `JETBRAINS` | `jetbrains` | `jetbrains` | `chat`, `responses`, `task` |
| `OPENROUTER` | `openrouter` | `oai` | `completions`, `responses` |
| `OPENAI` | `openai` | `oai` | `completions`, `responses` |
| `LOCAL` | `local` | `oai` | `completions` |
| `GOOGLE_GENAI` | `google_genai` | `gai` | `generateContent` |
| `VERTEX` | `vertex` | `gai` | `generateContent` |
| `ANTHROPIC` | `anthropic` | `aai` | `messages` |
| `OPENCODE` | `opencode` | `oai` | `completions`, `responses` |

| Standard | Contract | Providers |
| --- | --- | --- |
| `oai` | OpenAI Chat Completions **and** the Responses API | `openai`, `openrouter`, `opencode`, `local` |
| `aai` | Anthropic Messages | `anthropic` |
| `gai` | Google `generateContent` | `google_genai`, `vertex` |
| `jetbrains` | JetBrains AI chat/responses, plus a `task` transport surface | `jetbrains` |

There is no `DEFAULT` sentinel: `resolveProvider()` reads `PROVIDER` from
`secret.env` and returns the concrete provider value.

## Capabilities differ by provider

| Provider | `embeddings` | `pdfMedia` | native search | native scrape | prompt cache |
| --- | --- | --- | --- | --- | --- |
| `jetbrains` | yes | yes | no | yes | no |
| `openrouter` | yes | yes | yes | yes | no |
| `openai` | yes | yes | yes | no | no |
| `local` | yes | no | no | no | no |
| `google_genai` | yes | yes | yes | yes | no |
| `vertex` | yes | yes | yes | yes | no |
| `anthropic` | no | yes | yes | yes | yes |
| `opencode` | yes | no | no | no | no |

`providerDescriptorFor({ provider })` returns the descriptor (or `null`);
read a capability from it instead of guessing by provider name.

## Credentials

```js
const provider = resolveProvider(); // reads PROVIDER from secret.env
const { client } = await initializeClient({ provider, options: loadCredentials({ provider }) });
```

`resolveProvider()` has no `DEFAULT` sentinel: with no argument it reads
`PROVIDER` and throws `ConfigurationError` when that value is missing or
unknown; its optional `provider` field returns the argument as given.
`initializeClient` returns the resolved `provider` beside the client; that
value is on `client.provider` and `session.provider`, and `session.standard` is
derived from it.

`secret.env` carries `PROVIDER=<one of the values above>` plus that provider's
credentials: `OPENAI_API_KEY` (+ optional `OPENAI_BASE_URL`),
`ANTHROPIC_API_KEY` (+ optional `ANTHROPIC_BASE_URL`), `GEMINI_API_KEY`,
`OPENROUTER_API_KEY` (+ optional `OPENROUTER_URL`), `OPENCODE_API_KEY` (+
optional `OPENCODE_URL`, `OPENCODE_TIER=zen`),
`VERTEX_CREDENTIALS` (service-account JSON path) + `VERTEX_LOCATION` (default
`global`), and `LM_STUDIO_URL` for local (no API key).
`loadCredentials({ provider })` reads exactly what `initializeClient` expects —
pass its result through, do not rebuild the options object by hand. Never
commit `secret.env`, never log keys.

`jetbrains` is the exception: it authenticates with a bearer token, not an API key.
`loadCredentials({ provider: 'jetbrains' })` returns `token` (`JETBRAINS_TOKEN`) plus the
refresh-persistence target; the package ships **no default endpoint**, so also
set `JETBRAINS_BASE_URL` or pass `options.endpoint` — otherwise `initializeClient`
throws `ConfigurationError: JetBrains endpoint is not configured`.

A base URL resolves in this order, highest first: `options.baseURL` (a non-empty
string) → the provider's URL env key (`OPENAI_BASE_URL`, `ANTHROPIC_BASE_URL`,
`OPENROUTER_URL`, `LM_STUDIO_URL`, `OPENCODE_URL`; trimmed, blank ignored) →
the descriptor default (for `opencode`, `OPENCODE_TIER=zen` picks
`https://opencode.ai/zen/v1` instead of the `zen/go/v1` default) → the
standard's built-in default endpoint. `null` means "unset". This holds for `initializeClient`,
`loadCredentials` and direct client construction; `loadCredentials` keeps a
`baseURL` key whose value is `undefined` when the env var is unset or blank
(`opencode` resolves to its tier URL instead). Any other explicit `baseURL` —
empty, whitespace-only or non-string — throws `ConfigurationError`.
`options.anthropicOptions` is rejected: the Anthropic transport is a native
`fetch` connector, so pass the endpoint as `options.baseURL` and the transport
values as `options.transportOptions` (`fetch`, `defaultHeaders`, `timeout`).

## Model tiers and roles (no hardcoded ids)

Four model tiers resolve per provider:

- Orchestrators, judges, planners: `getDefaultModel({ provider })`.
- Cheap tier (an agent file's `model: tool`): `getToolModel({ provider })`.
- Embeddings: `getEmbeddingModel({ provider })` (Anthropic has no embedding
  endpoint).
- Discriminative "System One" calls: `getDecisionModel({ provider })` (`''`
  where the provider has no decision wire: `jetbrains`, `local`, `vertex`,
  `anthropic`).

A host can split the three client roles across providers with
`createRoleClients({ roles, options })` (`ClientRole`: `generative`,
`embedding`, `decision`), or resolve all of them at once with
`createAgenticRuntime({ roles, options })`. Each role reads its own
`*_PROVIDER` / `*_MODEL` env keys and inherits `PROVIDER` when unset.

Open a conversation: `client.session(model)` (a string) or
`client.sessionWithId({ model, sessionId })` to pin the conversation id.

## Subpath imports

Import only what the feature needs — each entry has its own `types`:

| Import | Module |
| --- | --- |
| `merci-sdk` | root: clients, sessions, messages, orchestration, memory, permissions |
| `merci-sdk/oai` | `oai` standard: `openai`, `openrouter`, `opencode`, `local` |
| `merci-sdk/gai` | `gai` standard: `google_genai`, `vertex` |
| `merci-sdk/aai` | `aai` standard: `anthropic` |
| `merci-sdk/jai` | `jetbrains` standard: JetBrains AI client |
| `merci-sdk/json` | JSON support |
| `merci-sdk/tools` | tools (MCP, A2A, skills, shell) |
| `merci-sdk/acp` | ACP agent |
| `merci-sdk/planning` | DAG planning |
| `merci-sdk/messaging` | unified message shapes |
| `merci-sdk/evals` | `runEvals`, `EVAL_SCORERS` |
| `merci-sdk/cassette` | record/replay vendor calls |
| `merci-sdk/sessions` | session stores (local file, in-memory) |
| `merci-sdk/inbox` | inbox stores and leases |
| `merci-sdk/otel` | OTLP telemetry exporter |
| `merci-sdk/workspace` | workspace manager and confined tools |
| `merci-sdk/scheduler` | work sources, claims, attempts, scheduler |
| `merci-sdk/operator` | read-only operator HTTP surface |
| `merci-sdk/workflow-policy` | `WORKFLOW.md` contract |
| `merci-sdk/orchestration` | `createOrchestration` composition root |
| `merci-sdk/knowledge` | knowledge graph, wiki, OKF |
| `merci-sdk/agents` | `*.agent.yaml` definition files |

See `references/platform.md` for the last seven modules.

## Transport seam

The unified methods cover sessions, messages, embeddings and model lists. The
call-level transport seam is `client.transport` (replaceable in tests and
cassettes). For the `oai` standard it is the SDK's built-in `fetch` connector,
not a vendor SDK object — the four `oai` providers need no vendor SDK. Configure
it with `transportOptions` (`fetch`, `defaultHeaders`, `timeout`, `maxRetries`).
The `aai` and `gai` clients use the same native `fetch` pattern and expose their
connector in that slot; no vendor SDK object is involved on any of the three
standards.
Prefer the unified methods; drop to the seam only for a call no unified method
covers.

## Protocol vs provider (do not confuse)

`ProtocolType` (`chat`, `responses`, `task`, `completions`, `messages`,
`generateContent`) is the wire contract a session speaks — not the provider.
Provider tiers (GenAI vs Vertex, OpenRouter vs plain OpenAI) are selected by the
provider/`PROVIDER`, never by `withProtocol()`. `withProtocol()` is for the rare
case of forcing a contract on a compatible endpoint.

## Provider choice heuristics

- Need Responses-API features (`previousResponseId`, `store`) or
  OpenAI-specific knobs (`serviceTier`, `logprobs`, `promptCacheKey`): `openai`.
- Need Anthropic prompt caching (`cachePoints`) or Claude models: `anthropic`.
- Need Gemini/Vertex grounding or `cachedContent`: `google_genai` / `vertex`.
- Need JetBrains AI models, or the JetBrains `task` transport: `jetbrains` (endpoint and
  `JETBRAINS_TOKEN` required).
- Need price/usage passthrough for money budgets: a gateway provider
  (`openrouter`) that reports `usage.cost` — the SDK never prices anything
  itself (see `safety.md`).
- Offline/privacy: `local`.
- Unsure: the unified parameter builder (`withParameters({ params })`)
  accepts every knob; a provider ignores what its wire has no shape for.
  `examples/02_conversation.mjs` exercises the knobs end to end.
