# Third-party notices

Attributions for third-party software whose protocol or published client this
project follows. The license this repository ships is **Apache-2.0**
([`LICENSE`](LICENSE)).

## JetBrains AI Platform gateway client

The gateway transport in [`lib/backends/jai-vendor/`](lib/backends/jai-vendor/)
implements the request/response protocol of JetBrains' published Python client.

| | |
|---|---|
| Package | `grazie_api_gateway_client` (Python) |
| Upstream page | https://pypi.org/project/grazie_api_gateway_client/ |
| Author | JetBrains |
| Reference version | 0.3.3 (the package marks this v1 client deprecated in favour of its v2 client) |
| Upstream license | Apache License 2.0 |

Where this implementation reproduces upstream request shapes, headers or JSON
envelopes, those portions remain subject to the upstream copyright and the
Apache-2.0 terms. The upstream project's own license text is available on the
page above.

Credit: JetBrains, for publishing the client and documenting the protocol it
speaks. The same attribution travels with the code in
[`lib/backends/jai-vendor/NOTICE.md`](lib/backends/jai-vendor/NOTICE.md).


## OpenAI Node client

| | |
|---|---|
| Package | `openai` |
| Package page | https://www.npmjs.com/package/openai |
| License | Apache-2.0 |
| Reference version | 7.74.0 |

The OAI transport follows the request/response shapes documented by the
official TypeScript client. This project implements them with native `fetch`;
it does not bundle or depend on the package.

## Anthropic TypeScript client

| | |
|---|---|
| Package | `@anthropic-ai/sdk` |
| Package page | https://www.npmjs.com/package/@anthropic-ai/sdk |
| License | Apache-2.0 |
| Reference version | 1.20.0 |

The AAI transport follows the Messages API shapes documented by the official
TypeScript client. Native `fetch` implementation; the package is not a
dependency.

## Google Gen AI SDK

| | |
|---|---|
| Package | `@google/genai` |
| Package page | https://www.npmjs.com/package/@google/genai |
| License | Apache-2.0 |
| Reference version | 3.9.0 |

The GAI transport follows the `generateContent` shapes documented by the
official SDK. Native `fetch` implementation; the package is not a dependency.

## OpenCode SDK

| | |
|---|---|
| Package | `@opencode-ai/sdk` |
| Package page | https://www.npmjs.com/package/@opencode-ai/sdk |
| License | MIT |
| Reference version | 1.19.6 |

OpenCode runs on the OAI transport; its endpoint, API-key and session-header
wiring follows the OpenCode client conventions. The package is not a
dependency.
