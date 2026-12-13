# Third-party notice — JetBrains AI Platform gateway

The gateway transport in this directory (`lib/backends/jai-vendor/`) implements
the request/response protocol of JetBrains' published Python client:

| | |
|---|---|
| Upstream package | `grazie_api_gateway_client` (Python) |
| Upstream page | https://pypi.org/project/grazie_api_gateway_client/ |
| Author | JetBrains |
| Reference version | 0.3.3 (the last 0.x release; the project marks this v1 client deprecated in favour of its v2 client) |
| Upstream license | Apache License 2.0 |

This directory is a JavaScript/ESM implementation written for this SDK. Where
it reproduces upstream request shapes, headers or JSON envelopes, those
portions remain subject to the upstream copyright and the Apache-2.0 terms.
The license text this repository ships is in the root
[`LICENSE`](../../../LICENSE); the upstream project's own copy is available on
the page above.

Thanks to JetBrains for publishing the client and documenting the protocol it
speaks.
