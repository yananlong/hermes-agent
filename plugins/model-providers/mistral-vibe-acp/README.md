# Mistral Vibe structured ACP provider

This provider uses Vibe 3.2.1 as an inference backend. Hermes sends structured messages and function schemas through a private ACP extension, receives structured assistant text and tool calls, and then runs tools through Hermes's normal executor and approval flow. Vibe's `/session/prompt` path is rejected for this transport.

## Requirements

- Hermes v1 with the `ACPClient.initialize_params` hook and the `_hermes/v1/stream_reset`
  withdrawal event. The provider refuses to start without either, because it must withhold ACP
  client tool capabilities and must be able to withdraw a retried attempt's provisional output.
- Hermes v1 with the `ProviderProfile.requires_mistral_tool_ids` route declaration (`providers/base.py`).
  Vibe's extension only completes on its Mistral backend, so every alias this route offers — including
  `deepseek-…` and `zai-…` ids — is executed through Mistral's API, whose tool-call ids are nine
  alphanumeric characters. The profile declares the backend so Hermes rewrites ids from the route
  instead of guessing from the model's name; assistant calls and their results stay paired.
- Linux or macOS with the Vibe 3.2.1 Python tool installation
- `uv tool install mistral-vibe==3.2.1`, followed by `vibe --setup`

Hermes v1 already carries the `ACPClient.initialize_params` hook (`agent/acp_client.py`, added by
the v1 ACP capability-hook change). `patches/hermes-core-acp-hook.patch` is kept for older Hermes
checkouts that predate it; do not apply it to v1.

This provider is an out-of-tree model-provider plugin: keep it outside the Hermes source tree.
Install it from this repository, or copy the directory into
`$HERMES_HOME/plugins/model-providers/mistral-vibe-acp/` (the discovery path for user model
providers) and restart or reload plugins.

```sh
hermes plugins install <owner>/hermes-mistral-vibe-acp
# or, from a checkout of this repository:
cp -R . "$HERMES_HOME/plugins/model-providers/mistral-vibe-acp"
```

The packaged `vibe-acp-local` launcher finds the Python interpreter from the installed `vibe-acp` entrypoint and starts the reviewed adapter with `-I`. Vibe's native Python packages stay in that subprocess; they are not required in Hermes's Python environment. If Vibe is installed outside `PATH`, set `VIBE_ACP_BINARY` to the `vibe-acp` entrypoint. If its shebang does not identify the right interpreter, set `VIBE_ACP_PYTHON` to Vibe's Python executable. `VIBE_ACP_LOCAL_COMMAND` can point at a replacement launcher that implements the same extension.

## Structured request contract

The child supports text messages, assistant function calls and tool results, JSON Schema function definitions, Chat Completions `tool_choice`, temperature, output-token limits, reasoning effort, streaming deltas, and Vibe's reported token usage. Images, audio, redacted reasoning, legacy function calls, and malformed tool calls — a call id repeated, a result that names no call in the history, a second result for one call — are rejected before inference; the adapter does not flatten or silently omit them.

Model and reasoning picks go through ACP's session config options. The child patches Vibe's model-write seam to always send `session_only=True`, then confirms the selected model and effort in the live session and active Unified Harness route before calling the backend. Unsupported model or effort values fail closed. Hermes and Vibe retain separate tool loops: the extension calls Vibe 3's structured `execute_completion` directly, never its agent loop or dispatcher.

The wire request is ACP `_hermes/v1/complete` (the Python agent method receives `hermes/v1/complete`). This is a private extension, not a standard ACP method. Compatibility is gated to exactly Vibe 3.2.1 because the adapter depends on private ACP, runtime-resource, protocol, and Unified Harness APIs.

## Stream withdrawal on a retry

Vibe's provisional emitter streams an attempt before the completion is final and marks the first
fragment of every attempt `restart=True` (a re-dispatched or recovered completion restates its
content from the beginning). When a restart follows already-published output, the provider emits
one ACP extension notification for that message before forwarding the retry's fragments:

```json
{"jsonrpc": "2.0", "method": "_hermes/v1/stream_reset",
 "params": {"sessionId": "…", "messageId": "…", "scopes": ["text", "reasoning"]}}
```

`scopes` is a non-empty subset of `text` and `reasoning`; `messageId` is the completion action id
the chunk updates carry. Hermes discards the withdrawn attempt's accumulated text/reasoning, keeps
its own tool-call pairing untouched, and streams the restated attempt into the same message. A
consumer that cannot withdraw (already emitted a tool call, or a display with no reset handler)
fails closed with a clear error instead of appending to withdrawn output. A provider or recorded
session that never emits the event behaves exactly as before; Vibe 3.2.1 cannot withdraw a tool
call because structured calls are only finalized with the completion, so a reset after a tool-call
chunk is a protocol anomaly and is refused.

## Isolation and limitations

- The launcher is tied to an empty scratch workspace and does not advertise ACP filesystem, terminal, or MCP client capabilities. Requests from Vibe for any ACP client tool are rejected. Vibe prompt execution is disabled, and the child environment disables Vibe tools, MCP, connectors, plugins, remote plugins, and telemetry.
- Hermes API credentials and inherited `MISTRAL_API_KEY` shell values are not forwarded to the Vibe process. Vibe authenticates from its `VIBE_HOME/.env`, keyring, or the retained Vibe OIDC settings; run `vibe --setup` against the same `VIBE_HOME` used by Hermes. Vibe may maintain its own session and authentication state in that home.
- Every Hermes completion uses a fresh ACP process and session. Streaming cancellation terminates only that request's child. There is no fallback to stock Vibe prompting or an HTTP client.
- **Billing is uncertain.** This adapter bypasses Vibe's agent turn while using its authenticated Unified Harness completion backend. Hermes usage values are provider response usage, not evidence of which Mistral account or allowance was charged. Verify billing with Mistral before relying on a specific subscription bucket.

No paid inference is needed for the automated tests. A real provider call uses the configured Vibe account.

## Development

Run the provider tests from a Hermes v1 checkout, replacing the path with this plugin directory:

```sh
scripts/run_tests.sh /path/to/hermes-mistral-vibe-acp/tests/test_mistral_vibe_structured_acp.py
```

When Vibe is on `PATH`, a test starts its real ACP subprocess with a fake backend and verifies that
the Hermes parent has no Vibe package. Additional native protocol compatibility tests are opt-in
with `HERMES_TEST_VIBE_321=1` in the test interpreter's environment; run those in isolation because
they load Vibe's native modules into the test process. The tests do not issue inference requests.
