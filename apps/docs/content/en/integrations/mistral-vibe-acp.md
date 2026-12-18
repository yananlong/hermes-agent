---
sidebar_position: 2
title: "Mistral Vibe (structured ACP)"
description: "Use a local Mistral Vibe 3.2.1 install as a Hermes inference backend while Hermes keeps the tool loop"
---

# Mistral Vibe (structured ACP)

The `mistral-vibe-acp` model-provider plugin turns a local Mistral Vibe 3.2.1 install into an inference backend for Hermes. Hermes sends structured messages and function schemas through a private ACP extension, receives structured assistant text and tool calls, and then executes those calls itself through the normal Hermes executor and approval flow. Vibe's own agent loop, tools, MCP servers, connectors and telemetry stay disabled; its `/session/prompt` path is rejected for this transport.

This is separate from the catalog's [`mistral-acp`](https://github.com/Thorballer/hermes-mistral-acp) plugin. The community provider targets Vibe 2.24.5 and reuses warm processes; this provider calls Vibe 3.2.1's structured `execute_completion` API in a fresh process for each completion. Both leave tool execution to Hermes.

:::warning[Third-party, unofficial provider]
The plugin is not bundled with Hermes and is not affiliated with Mistral. It depends on private Vibe 3.2.1 APIs and is gated to exactly that version. Subscription coverage of this use is not guaranteed and may bill as pay-as-you-go; verify billing with Mistral before relying on a specific subscription bucket.
:::

## Requirements

- Hermes v1. The provider needs the generic `ACPClient.initialize_params` capability hook, ACP stream-reset support, and the `ProviderProfile.requires_mistral_tool_ids` route declaration.
- Linux or macOS.
- The Vibe 3.2.1 Python tool: `uv tool install mistral-vibe==3.2.1`, followed by `vibe --setup`.

## Install

The provider is an out-of-tree plugin. Until it has a standalone repository, its source is
[versioned on a separate fork branch](https://github.com/yananlong/hermes-agent/tree/ce190d1b478776f11928d0c049e857e7369b145c/plugins/model-providers/mistral-vibe-acp).
Install the same reviewed revision on each machine:

```bash
hermes plugins install "https://github.com/yananlong/hermes-agent.git#plugins/model-providers/mistral-vibe-acp" --ref ce190d1b478776f11928d0c049e857e7369b145c --enable
```

The installer puts it under the user's plugin directory; it does not modify the Hermes source
checkout. Restart the session or reload plugins after installation.

## Select the provider

```bash
hermes chat --provider mistral-vibe-acp --model mistral-large-4-0
```

`hermes model` lists it as **Mistral Vibe (structured ACP)**. The picker reads Vibe's available models and also offers the separately configured `zai-glm-5-4` API route under that same provider. The provider accepts text messages, JSON Schema function definitions, `tool_choice`, temperature, output-token limits, reasoning effort and streaming; images, audio, redacted reasoning and malformed tool calls are rejected before inference instead of being silently dropped.

GLM 5.4 requires a private Vibe configuration and the profile's Mistral API credential on each
machine. Follow the [GLM 5.4 setup instructions](https://github.com/yananlong/hermes-agent/blob/ce190d1b478776f11928d0c049e857e7369b145c/plugins/model-providers/mistral-vibe-acp/README.md#glm-54-api-route); installing the plugin does not copy credentials or profile state.

Vibe's extension only completes on its Mistral backend, so every alias this route offers — including `deepseek-…` and `zai-…` ids — is executed through Mistral's API. Mistral accepts only a nine-character alphanumeric tool-call id, so the profile declares the backend (`requires_mistral_tool_ids`) and Hermes rewrites the id on the outgoing copy while keeping each call paired with its tool result. Hermes still executes every call; the id a model returns is the id Hermes records and replays.

Context windows for the route's model ids resolve from Hermes's built-in catalog when no endpoint metadata is available: `mistral-large-4-0` and `mistral-large-4` at 1,048,576, `mistral-medium-latest` at 262,144, and the capped `zai-glm-5-3-flash-vibe-free` tier at 262,144 (the `zai-glm-5-3` family stays at 1,048,576). The provider declares a 1,048,576-token window for its `zai-glm-5-4` route.

## Isolation

- The Vibe process runs in a private empty scratch workspace and advertises no ACP filesystem, terminal or MCP client capabilities. Every ACP client-tool request is refused, so shell and file work stays on Hermes's approval-gated tools.
- Ordinary Vibe models authenticate from Vibe's own `VIBE_HOME/.env`, keyring or retained OIDC settings; inherited Hermes API credentials are not forwarded. The `zai-glm-5-4` route instead uses the selected Hermes profile's configured Mistral API credential in a separate private Vibe home.
- Each completion uses a fresh ACP process and session. Streaming cancellation terminates only that request's child. There is no fallback to stock Vibe prompting or an HTTP client.

## Configuration

| Variable | Purpose |
|---|---|
| `VIBE_ACP_BINARY` | Path to the `vibe-acp` entrypoint when Vibe is not on `PATH` |
| `VIBE_ACP_PYTHON` | Vibe's Python interpreter when the launcher's shebang does not identify it |
| `VIBE_ACP_LOCAL_COMMAND` | Replacement launcher implementing the same structured extension |

## Version and provenance

Plugin version `1.0.2` is pinned above. The provider was originally ported in five commits on the v1 lineage:

- `5ef5222103b3e48fa54ae56ad6ceb57ba5413a02` — Add structured Vibe 3 ACP provider
- `2a613762c78d35af5c08c2be067afc0bc70d562e` — Fix Vibe ACP stream usage options
- `39b6fe7c731dff60e746b70f74c8c026ae93d8a8` — Keep Vibe native protocol inside ACP subprocess
- `61da98244e0611ba72b9b85adc30b67eac81668c` — Require ACP capability hook for Vibe provider
- `3f9612bddae97d9a82bfc0b514fbe6c95d946fa3` — Correct Vibe provider attribution

The patch in the plugin package (`patches/hermes-core-acp-hook.patch`) adds the generic ACP hook to pre-v1 Hermes checkouts; v1 already has it. The plugin README describes how to run its no-inference tests against a Hermes v1 checkout:

```bash
scripts/run_tests.sh /path/to/hermes_vibe_acp/tests/test_mistral_vibe_structured_acp.py /path/to/hermes_vibe_acp/tests/test_mistral_vibe_glm54_route.py
```

## Troubleshooting

- **"Hermes ACP transport lacks the initialize_params capability hook"** — update Hermes to v1; the plugin withholds ACP client capabilities through that hook.
- **`Unexpected tool call id` from Mistral after a tool runs** — ensure both Hermes and the pinned plugin above have the route-aware nine-character rewrite; older plugin revisions do not declare it for every model alias.
- **Launcher not found** — install `mistral-vibe==3.2.1`, or point `VIBE_ACP_BINARY` at the `vibe-acp` entrypoint.
- **Wrong interpreter / missing native packages** — set `VIBE_ACP_PYTHON` to Vibe's Python executable; Vibe's native packages must not be installed into Hermes's environment.
- **Sign-in failures** — run `vibe --setup` with the same `VIBE_HOME` Hermes uses. For GLM 5.4, check the separate per-profile API configuration linked above.
