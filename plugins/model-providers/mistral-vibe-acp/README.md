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

This provider is an out-of-tree model-provider plugin. Until it has a standalone repository, its
source is maintained on a separate branch of the Hermes fork and is not part of Hermes core. The
[Hermes integration guide](https://github.com/yananlong/hermes-agent/blob/pr/v1-on-main-health/apps/docs/content/en/integrations/mistral-vibe-acp.md)
provides the installation command with an immutable commit. Restart or reload plugins after installing.

The packaged `vibe-acp-local` launcher finds the Python interpreter from the installed `vibe-acp` entrypoint and starts the reviewed adapter with `-I`. Vibe's native Python packages stay in that subprocess; they are not required in Hermes's Python environment. If Vibe is installed outside `PATH`, set `VIBE_ACP_BINARY` to the `vibe-acp` entrypoint. If its shebang does not identify the right interpreter, set `VIBE_ACP_PYTHON` to Vibe's Python executable. `VIBE_ACP_LOCAL_COMMAND` can point at a replacement launcher that implements the same extension.

## Structured request contract

The child supports text messages, images, assistant function calls and tool results, JSON Schema function definitions, Chat Completions `tool_choice`, temperature, output-token limits, reasoning effort, streaming deltas, and Vibe's reported token usage. Audio, redacted reasoning, legacy function calls, and malformed tool calls — a call id repeated, a result that names no call in the history, a second result for one call — are rejected before inference; the adapter does not flatten or silently omit them.

## Image input

A user message and a tool result may carry images as base64 data URLs (`data:<mime>;base64,<payload>`); the parts keep their order relative to text and become Vibe image blocks with that mime type and payload. The vendor's adapter sends them to Mistral as `image_url` parts and keeps at most the 8 most recent images per request, replacing older ones with a text notice — the provider passes every image through and does not truncate history itself. Hermes's `detail` hint has no Vibe equivalent and is dropped. A remote `http(s)` image URL is refused with `UnsupportedPayload`: the adapter only builds `data:<mime>;base64,<payload>`, so a URL cannot be carried, and the provider must not fetch it. Audio, video, non-image mime types, malformed data URLs, and images in system messages are also refused before any Vibe process is spawned. The profile declares per-model `model_capabilities` only for models measured to read images (`deepseek-v4-1-flash-1017`, `mistral-large-4-0`, `zai-glm-5-4`, `mistral-5-0-flash`, `mistral-5-0-nano`); `zai-glm-5-3` rejects image content on the Mistral API, so its route stays text-only.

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
- Hermes API credentials and inherited `MISTRAL_API_KEY` shell values are not forwarded to ordinary Vibe requests. Vibe authenticates existing subscription models from its normal `VIBE_HOME/.env`, keyring, or retained Vibe OIDC settings. The exact `zai-glm-5-4` model uses a separate private `VIBE_HOME` at `$HERMES_HOME/plugin-data/mistral-vibe-api-acp`, its declared model config, and the configured `HERMES_CUSTOM_API_MISTRAL_AI_API_KEY` read from `$HERMES_HOME/.env` by `vibe-api-acp-local`. The API key is injected into that one child process only; it is not copied into plugin files or global environment. Keep both Vibe homes separate.
- Every Hermes completion uses a fresh ACP process and session. Streaming cancellation terminates only that request's child. There is no fallback to stock Vibe prompting or an HTTP client.
- **Billing is uncertain.** This adapter bypasses Vibe's agent turn while using its authenticated Unified Harness completion backend. Hermes usage values are provider response usage, not evidence of which Mistral account or allowance was charged. Verify billing with Mistral before relying on a specific subscription bucket.

No paid inference is needed for the automated tests. A real provider call uses the configured Vibe account.

### GLM 5.4 API route

The `zai-glm-5-4` entry appears under **Mistral Vibe (structured ACP)**. It uses the Mistral API
credential stored in the selected Hermes profile's `.env` as
`HERMES_CUSTOM_API_MISTRAL_AI_API_KEY`. Configure that credential through Hermes on each machine;
do not copy it into the plugin or the Vibe configuration. The `.env` file must be owned by the user
and have no group or other access.

The GLM 5.4 route also needs its own private Vibe configuration in each Hermes profile. The
following creates it under the current `HERMES_HOME`, or under `~/.hermes` when that is unset.
It refuses to overwrite either configuration file:

```sh
( set -eu
hermes_profile="${HERMES_HOME:-$HOME/.hermes}"
vibe_api_home="$hermes_profile/plugin-data/mistral-vibe-api-acp"
if [ -L "$vibe_api_home" ]; then
  printf '%s\n' "Vibe API configuration directory must not be a symbolic link." >&2
  exit 1
fi
install -d -m 700 "$vibe_api_home"
if [ -e "$vibe_api_home/config.toml" ] || [ -L "$vibe_api_home/config.toml" ] ||
   [ -e "$vibe_api_home/trusted_folders.toml" ] || [ -L "$vibe_api_home/trusted_folders.toml" ]; then
  printf '%s\n' "Vibe API configuration already exists; leaving it unchanged." >&2
  exit 1
fi
umask 077
cat > "$vibe_api_home/config.toml" <<'TOML'
active_model = "zai-glm-5-4"
enable_builtin_models = false
enable_model_catalog = false

[[models]]
name = "zai-glm-5-4"
provider = "mistral"
alias = "zai-glm-5-4"
max_context_length = 1048576
thinking = "high"
thinking_levels = ["low", "high", "max"]
TOML
printf 'trusted = []\nuntrusted = []\n' > "$vibe_api_home/trusted_folders.toml"
)
```

Create this configuration separately for each profile that uses the API route. Other Vibe models
continue to use their ordinary Vibe home and credentials.

## Development

The provider branch keeps its tests in the fork's top-level `tests/` directory. To test the
package against a Hermes v1 checkout, first copy the plugin directory and the two
`test_mistral_vibe_*.py` files into a separate temporary directory, with the tests in its `tests/`
subdirectory. Then run from the Hermes checkout:

```sh
scripts/run_tests.sh /path/to/hermes_vibe_acp/tests/test_mistral_vibe_structured_acp.py /path/to/hermes_vibe_acp/tests/test_mistral_vibe_glm54_route.py
```

When Vibe is on `PATH`, a test starts its real ACP subprocess with a fake backend and verifies that
the Hermes parent has no Vibe package. Additional native protocol compatibility tests are opt-in
with `HERMES_TEST_VIBE_321=1` in the test interpreter's environment; run those in isolation because
they load Vibe's native modules into the test process. The tests do not issue inference requests.
