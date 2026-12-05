---
title: Client Setup
description: Connect Claude Code, Codex, and OpenClaw to the free model gateway
---

# Client Setup

The FreeFlowPack gateway exposes the free model catalog at `http://127.0.0.1:28181` (default) using three wire dialects:

| Client | Endpoint | Wire API | Auth |
|--------|----------|----------|------|
| **Claude Code** | `/v1/messages` | Anthropic Messages | `x-api-key: freeflow` + `anthropic-version: 2023-06-01` |
| **Codex** | `/v1/responses` | OpenAI Responses | `Authorization: Bearer freeflow` |
| **OpenClaw** | `/v1/chat/completions` | OpenAI Chat Completions | `Authorization: Bearer freeflow` |

All endpoints share the same model catalog (`/v1/models`) and relay pool.

---

## Quick Start

```bash
# Start the gateway (daemon auto-starts on port 28180)
npx freeflowpack serve --port 28181 --daemon-port 28180
```

The gateway prints the base URL and ready-to-paste env snippets.

---

## Claude Code

Claude Code uses the Anthropic Messages API natively.

```bash
export ANTHROPIC_BASE_URL=http://127.0.0.1:28181
export ANTHROPIC_AUTH_TOKEN=freeflow
export ANTHROPIC_MODEL=nemotron-3.5-super-vl-free   # or any catalog model
```

Then run `claude` as usual. The gateway translates Anthropic requests → Chat Completions → free model → back to Anthropic SSE.

### Verified Models

All catalog models with `reasoning: true` work well for coding. Start with:

- `nemotron-3.5-super-vl-free` (1M context, vision + reasoning)
- `mimo-v2.6-flash-free` (348K context, reasoning)
- `glm-5.3-flash-free` (297K context, reasoning)

### Streaming

Claude Code streams by default. The gateway returns proper Anthropic SSE (`message_start`, `content_block_delta`, `message_stop`).

### Tool Use

The gateway forwards your declared tools to the upstream. When the model calls a tool, you get standard Anthropic `tool_use` blocks.

---

## Codex

Codex uses the OpenAI Responses API.

```bash
# Codex CLI config (or OPENAI_API_KEY in env)
# wire_api must be "responses"
base_url = "http://127.0.0.1:28181/v1"
wire_api = "responses"
api_key = "freeflow"   # or OPENAI_API_KEY=freeflow
```

The gateway accepts `/v1/responses` and translates to Chat Completions for the daemon.

### Model Selection

Set `model` in Codex config to any catalog ID, e.g. `nemotron-3.5-super-vl-free`.

---

## OpenClaw

OpenClaw speaks standard OpenAI Chat Completions.

```json
// openclaw config
{
  "baseUrl": "http://127.0.0.1:28181/v1",
  "apiKey": "freeflow",
  "model": "nemotron-3.5-super-vl-free"
}
```

### Tool Compatibility

OpenClaw's tool schema is passed through verbatim to the upstream (via the gateway's `tool_translation.ts`). The free models support a subset of OpenAI tools — see the [model catalog](/pages/models) for per-model capabilities.

---

## Model Catalog

List available models:

```bash
curl http://127.0.0.1:28181/v1/models
# Anthropic format:
curl -H "anthropic-version: 2023-06-01" http://127.0.0.1:28181/v1/models
```

Filter by minimum context window (e.g., 1M context models only):

```bash
# 1M context models only
curl "http://127.0.0.1:28181/v1/models?min_context=1000000"
# Any positive threshold
curl "http://127.0.0.1:28181/v1/models?min_context=200000"
```

---

## Troubleshooting

| Symptom | Fix |
|---------|-----|
| `ECONNREFUSED` on 28181 | Daemon not running. Start with `npx freeflowpack serve` or ensure `autoStartDaemon: true` (default). |
| `403 forbidden host` | Client must hit `127.0.0.1`, not `localhost` or hostnames. |
| `401 unauthorized` | Ensure `x-api-key: freeflow` (Claude Code) or `Authorization: Bearer freeflow` (others). |
| Model not found | Use exact catalog ID (no `openai/`, `kilo/`, `freeflow/` prefixes needed but accepted). |
| Streaming hangs | Upstream may have truncated. Check `~/.pi/agent/freeflowpack.log` for `refire` entries. |

---

## Advanced: Custom Ports

```bash
# Custom gateway port
PI_FREEFLOW_GATEWAY_PORT=28182 npx freeflowpack serve

# Custom daemon port (if running multiple gateway instances)
npx freeflowpack serve --port 28182 --daemon-port 28183
```

The gateway token file (`~/.pi/agent/token`) is shared per-installation, so multiple gateway instances on the same machine will conflict. Use one gateway per installation.

---

## See Also

- [Architecture](/pages/architecture) — full data flow diagram
- [Relays](/pages/relays) — add your own egress IPs for more quota
- [Commands](/pages/commands) — `/freeflow` CLI reference
