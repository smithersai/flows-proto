# @smthrs/model

Schema-first Effect model protocols, routes, and streaming events for flows. It separates provider-neutral model requests from provider framing, authentication, endpoint selection, transport execution, and event normalization.

## Check a tool call offline

After installing workspace dependencies, run the [Chat Completions tests](test/OpenAIChatCompletions.test.ts)
from the repository root. They replay local stream data without provider credentials.

```sh
pnpm --dir packages/model exec vitest run test/OpenAIChatCompletions.test.ts --coverage.enabled=false
```

A tool call can arrive in pieces. An argument fragment without an index,
ID or function name continues a single open call. With two calls open the
same fragment is ambiguous and the stream fails. When adapting a provider
that streams parallel calls, preserve the index or ID on every fragment.

`OpenAIChatCompletions.protocol` combines usage across chunks. A finish chunk that supplies only an output count keeps the input count from an earlier chunk. After settlement, the stream skips repeated counts and emits corrections, including zero. `ModelEvent.settledMessage` keeps the latest reported value of each counter.

## Read a partial response

`Framing.sse` ignores `retry:` directives and continues reading later events. For an incomplete response, `OpenAIResponses.protocol` emits any reported usage before settlement. A `content_filter` reason becomes `content-filter`. Other or missing reasons yield `length`. A streamed error with a null code still carries its message.

## Public API

The root entry point exports these namespaces; each is also importable from `@smthrs/model/<Module>`.

| Module                  | Public exports                                                                                                                                                                                                                                                                                    | Description                                                                       |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `AnthropicMessages`     | `Body`, `protocol`                                                                                                                                                                                                                                                                                | Implements Anthropic Messages request encoding and stream decoding.               |
| `Auth`                  | `credentialNamePattern`, `isCredentialName`, `Redacted`, `Auth`, `apiKeyHeader`, `bearer`                                                                                                                                                                                                         | Models redacted authentication and constructs API-key or bearer headers.          |
| `CanonicalJson`         | `stringify`, `bytes`, `shortHash`                                                                                                                                                                                                                                                                 | Produces canonical JSON text, bytes, and stable short hashes.                     |
| `DeferredTools`         | `ProtocolId`, `Resolution`, `supportsDeferred`, `resolve`                                                                                                                                                                                                                                         | Resolves deferred-tool support for a provider protocol.                           |
| `Endpoint`              | `Endpoint`, `MakeOptions`, `make`, `render`                                                                                                                                                                                                                                                       | Validates and renders model endpoint URLs.                                        |
| `Framing`               | `Framing`, `sse`, `ndjson`                                                                                                                                                                                                                                                                        | Frames server-sent events and newline-delimited JSON.                             |
| `Model`                 | `ModelFailure`, `Model`, `make`, `layer`, `makeNoop`, `layerNoop`                                                                                                                                                                                                                                 | Defines the provider-neutral streaming Model service.                             |
| `ModelError`            | `ModelErrorCode`, `isContextOverflow`, `ModelError`                                                                                                                                                                                                                                               | Defines typed configuration, routing, transport, protocol, and provider failures. |
| `ModelEvent`            | `Usage`, `TextStart`, `TextDelta`, `TextEnd`, `ThinkingStart`, `ThinkingDelta`, `ThinkingEnd`, `ToolCallStart`, `ToolCallDelta`, `ToolCallEnd`, `ToolResult`, `UsageEvent`, `Retry`, `Settle`, `ModelEvent`, `settledMessage`                                                                     | Defines normalized streaming events and settled-message projection.               |
| `ModelRequest`          | `JsonObject`, `StopReason`, `SystemPart`, `TextPart`, `ThinkingPart`, `ToolCallPart`, `ToolResultPart`, `ContentPart`, `AssistantContentPart`, `UserMessage`, `AssistantMessage`, `ToolMessage`, `Message`, `ToolDefinition`, `ReasoningEffort`, `GenerationParams`, `ToolChoice`, `ModelRequest` | Supplies schemas and inferred types for provider-neutral requests.                |
| `OpenAIChatCompletions` | `Body`, `State`, `protocol`                                                                                                                                                                                                                                                                       | Encodes Chat Completions requests and parses streamed responses.                  |
| `OpenAICompatible`      | `make`                                                                                                                                                                                                                                                                                            | Builds routes for OpenAI-compatible chat protocols.                               |
| `OpenAIChatGPT`         | `defaultBaseUrl`, `clientHeaders`, `make`                                                                                                                                                                                                                                                         | Builds a ChatGPT subscription route for the Responses protocol.                   |
| `OpenAIResponses`       | `Body`, `ChatGPTBody`, `State`, `protocol`, `chatgptProtocol`                                                                                                                                                                                                                                     | Implements OpenAI Responses request encoding and stream decoding.                 |
| `Protocol`              | `Protocol`, `ProtocolBody`, `ProtocolStream`, `make`, `jsonEvent`                                                                                                                                                                                                                                 | Defines and constructs provider protocol codecs.                                  |
| `RequestExecutor`       | `ErrorClassifier`, `ExecuteOptions`, `RequestError`, `rebuildAfter`, `Transport`, `fixed`, `RequestExecutor`, `makeWith`, `make`, `layer`                                                                                                                                                         | Executes framed HTTP model requests through the kernel HTTP client.               |
| `Route`                 | `PreparedRequest`, `Config`, `Route`, `prepare`, `make`, `toModel`, `layer`, `anthropic`, `openai`, `openaiCompatible`                                                                                                                                                                            | Combines endpoint, auth, protocol, and transport into a Model layer.              |
| `ToolStream`            | `OpenToolCall`, `State`, `Completed`, `EndResult`, `FlushResult`, `initial`, `start`, `delta`, `end`, `flushAborted`                                                                                                                                                                              | Reconstructs streamed tool calls and flushes incomplete calls.                    |

```ts
import { Model } from "@smthrs/model"
import { Effect } from "effect"

const program = Effect.gen(function*() {
  const model = yield* Model.Model
  return model
}).pipe(Effect.provide(Model.layerNoop()))
```

The no-op layer provides the model service locally. Its default stream fails with `no_route`. Use `Route.layer(config)` for a configured provider route or `Model.layer(implementation)` for a custom provider. `@smthrs/model/package.json` is also exported; `internal/*` and nested `*/index` subpaths are blocked.
