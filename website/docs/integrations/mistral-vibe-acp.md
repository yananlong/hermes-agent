---
sidebar_position: 2
title: "Mistral Vibe (structured ACP)"
description: "Use a local Mistral Vibe 3.2.1 install as a Hermes inference backend while Hermes keeps the tool loop"
---

# Mistral Vibe (structured ACP)

The `mistral-vibe-acp` model-provider plugin turns a local Mistral Vibe 3.2.1 install into an inference backend for Hermes. Hermes sends structured messages and function schemas through a private ACP extension, receives structured assistant text and tool calls, and then executes those calls itself through the normal Hermes executor and approval flow. Vibe's own agent loop, tools, MCP servers, connectors and telemetry stay disabled; its `/session/prompt` path is rejected for this transport.

This is not the same provider as the catalog's [`mistral-acp`](https://github.com/Thorballer/hermes-mistral-acp) plugin. That one runs Vibe 2.24.5 as an ACP agent; this one calls Vibe 3.2.1's structured `execute_completion` API as pure inference.

:::warning Third-party, unofficial provider
The plugin is not bundled with Hermes and is not affiliated with Mistral. It depends on private Vibe 3.2.1 APIs and is gated to exactly that version. Subscription coverage of this use is not guaranteed and may bill as pay-as-you-go; verify billing with Mistral before relying on a specific subscription bucket.
:::

## Requirements

- Hermes v1. The provider needs the generic `ACPClient.initialize_params` capability hook (`agent/acp_client.py`) and the `ProviderProfile.requires_mistral_tool_ids` route declaration (`providers/base.py`).
- Linux or macOS.
- The Vibe 3.2.1 Python tool: `uv tool install mistral-vibe==3.2.1`, followed by `vibe --setup`.

## Install

Model providers are plugin kinds with their own discovery path. The provider is distributed as its own plugin repository, outside the Hermes tree, so installing it never edits the Hermes checkout:

```bash
hermes plugins install <owner>/hermes-mistral-vibe-acp
```

:::note Installing the reviewed package before the catalog entry lands
The standalone repository is not published yet. The reviewed package is preserved on the
`provider/mistral-vibe-acp-port` branch of the fork at commit
`6e8af88921ed603ffe28cb0a00dc5ea3e8c38555` (the branch tip); install exactly that commit:

```bash
hermes plugins install "https://github.com/yananlong/hermes-agent.git#plugins/model-providers/mistral-vibe-acp" --ref 6e8af88921ed603ffe28cb0a00dc5ea3e8c38555
```
:::

Or drop a checkout of the plugin directory onto the user model-provider path:

```bash
git clone <plugin-repository-url> hermes-mistral-vibe-acp
mkdir -p ~/.hermes/plugins/model-providers
cp -R hermes-mistral-vibe-acp ~/.hermes/plugins/model-providers/mistral-vibe-acp
hermes plugins enable mistral-vibe-acp
```

Do not copy it into the Hermes source tree's `plugins/model-providers/`: bundled plugins ship with Hermes, and a third-party provider belongs under `$HERMES_HOME/plugins/model-providers/` (or an installed plugin directory with `kind: model-provider` in `plugin.yaml`).

## Select the provider

```bash
hermes chat --provider mistral-vibe-acp --model mistral-large-4-0
```

`hermes model` also lists it as **Mistral Vibe (structured ACP)**, and the model picker reads the model list Vibe itself offers over ACP. The provider accepts text messages, JSON Schema function definitions, `tool_choice`, temperature, output-token limits, reasoning effort and streaming; images, audio, redacted reasoning and malformed tool calls — a call id repeated, a result that names no call in the history, a second result for one call — are rejected before inference instead of being silently dropped.

Vibe's extension only completes on its Mistral backend, so every alias this route offers — including `deepseek-…` and `zai-…` ids — is executed through Mistral's API. Mistral accepts only a nine-character alphanumeric tool-call id, so the profile declares the backend (`requires_mistral_tool_ids`) and Hermes rewrites the id on the outgoing copy while keeping each call paired with its tool result. Hermes still executes every call; the id a model returns is the id Hermes records and replays.

Context windows for the route's model ids resolve from Hermes's built-in catalog when no endpoint metadata is available: `mistral-large-4-0` and `mistral-large-4` at 1,048,576, `mistral-medium-latest` at 262,144, and the capped `zai-glm-5-3-flash-vibe-free` tier at 262,144 (the `zai-glm-5-3` family stays at 1,048,576). That keeps compaction inside the window Vibe's own catalog declares.

## Isolation

- The Vibe process runs in a private empty scratch workspace and advertises no ACP filesystem, terminal or MCP client capabilities. Every ACP client-tool request is refused, so shell and file work stays on Hermes's approval-gated tools.
- Hermes API credentials and an inherited `MISTRAL_API_KEY` are not forwarded to Vibe. Vibe authenticates from its own `VIBE_HOME/.env`, keyring or retained OIDC settings; run `vibe --setup` against the same `VIBE_HOME` Hermes uses.
- Each completion uses a fresh ACP process and session. Streaming cancellation terminates only that request's child. There is no fallback to stock Vibe prompting or an HTTP client.

## Configuration

| Variable | Purpose |
|---|---|
| `VIBE_ACP_BINARY` | Path to the `vibe-acp` entrypoint when Vibe is not on `PATH` |
| `VIBE_ACP_PYTHON` | Vibe's Python interpreter when the launcher's shebang does not identify it |
| `VIBE_ACP_LOCAL_COMMAND` | Replacement launcher implementing the same structured extension |

## Version and provenance

Plugin version `1.0.0`. The reviewed provider was ported in five commits on the v1 lineage:

- `5ef5222103b3e48fa54ae56ad6ceb57ba5413a02` — Add structured Vibe 3 ACP provider
- `2a613762c78d35af5c08c2be067afc0bc70d562e` — Fix Vibe ACP stream usage options
- `39b6fe7c731dff60e746b70f74c8c026ae93d8a8` — Keep Vibe native protocol inside ACP subprocess
- `61da98244e0611ba72b9b85adc30b67eac81668c` — Require ACP capability hook for Vibe provider
- `3f9612bddae97d9a82bfc0b514fbe6c95d946fa3` — Correct Vibe provider attribution

The patch in the plugin package (`patches/hermes-core-acp-hook.patch`) adds the generic ACP hook to pre-v1 Hermes checkouts; v1 already has it. The provider's no-inference test suite runs against a Hermes v1 checkout:

```bash
scripts/run_tests.sh /path/to/hermes-mistral-vibe-acp/tests/test_mistral_vibe_structured_acp.py
```

## Troubleshooting

- **"Hermes ACP transport lacks the initialize_params capability hook"** — update Hermes to v1; the plugin withholds ACP client capabilities through that hook.
- **`Unexpected tool call id` from Mistral after a tool runs** — the request left Hermes without the nine-character rewrite, which means the installed Hermes predates `ProviderProfile.requires_mistral_tool_ids`. Update Hermes; do not shorten ids by hand.
- **Launcher not found** — install `mistral-vibe==3.2.1`, or point `VIBE_ACP_BINARY` at the `vibe-acp` entrypoint.
- **Wrong interpreter / missing native packages** — set `VIBE_ACP_PYTHON` to Vibe's Python executable; Vibe's native packages must not be installed into Hermes's environment.
- **Sign-in failures** — run `vibe --setup` with the same `VIBE_HOME` Hermes uses; the plugin does not read Vibe's credential files.
