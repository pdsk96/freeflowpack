/**
 * FreeFlowPack gateway: one loopback listener that speaks the wire dialects the
 * agent CLIs actually use, and forwards every turn to the local pi-freeflow
 * daemon (relay pool, Zen fingerprint, catalog retirement, audit log).
 *
 *   POST /v1/messages            Anthropic Messages   (Claude Code, OpenClaw)
 *   POST /v1/messages/count_tokens
 *   POST /v1/chat/completions    OpenAI Chat Completions (OpenClaw, SDKs)
 *   POST /v1/responses           OpenAI Responses      (Codex CLI)
 *   GET  /v1/models              both listing shapes
 *   GET  /health
 *   GET  /metrics                Prometheus metrics
 *
 * No key is required: the listener is loopback-only and guarded by a loopback
 * Host check, and it attaches the daemon's installation token itself.
 */

import http from "node:http";
import { HOST, PORT } from "../config.ts";
import { ensureToken } from "../token.ts";
import { isProxyAlive, startProxy } from "../proxy.ts";
import { anthropicCountTokens, anthropicErrorBody, anthropicMessageFromChat, chatBodyFromAnthropic } from "./anthropic.ts";
import { aggregateChatSse } from "./aggregate.ts";
import { AnthropicStreamTranslator } from "./anthropic-stream.ts";
import { anthropicModelList, defaultGatewayModel, gatewayCatalog, openAiModelList, resolveGatewayModel } from "./models.ts";

type Json = Record<string, unknown>;

const MAX_BODY_BYTES = 32 * 1024 * 1024;
const DEFAULT_GATEWAY_PORT = 28181;
const ALLOWED_HOST = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i;

/** Startup time for uptime tracking. */
const GATEWAY_START_TIME = Date.now();

/** In-flight request counter for graceful shutdown. */
let inFlightRequests = 0;

/** Simple Prometheus-style metrics registry (in-memory counters). */
interface MetricLabels {
 endpoint?: string;
 method?: string;
 status?: number;
}

const metrics = new Map<string, number>();

function metricKey(name: string, labels?: MetricLabels): string {
 const parts = [name];
 if (labels) {
  const kv = Object.entries(labels)
   .filter(([, v]) => v !== undefined)
   .map(([k, v]) => `${k}="${v}"`);
  if (kv.length > 0) parts.push(`{${kv.join(",")}}`);
 }
 return parts.join("");
}

function incrementMetric(name: string, labels?: MetricLabels): void {
 const key = metricKey(name, labels);
 metrics.set(key, (metrics.get(key) ?? 0) + 1);
}

function getMetric(name: string, labels?: MetricLabels): number {
 return metrics.get(metricKey(name, labels)) ?? 0;
}

function formatMetric(name: string, help: string, type: "counter" | "gauge"): string {
 const lines: string[] = [`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`];
 for (const [key, value] of metrics) {
  if (!key.startsWith(name)) continue;
  lines.push(`${key} ${value}`);
 }
 lines.push("");
 return lines.join("\n");
}

/** Port for the gateway listener (`PI_FREEFLOW_GATEWAY_PORT`, else 28181). */
export function gatewayPort(): number {
 const raw = process.env["PI_FREEFLOW_GATEWAY_PORT"];
 if (raw) {
  const parsed = Number(raw);
  if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) return parsed;
 }
 return DEFAULT_GATEWAY_PORT;
}

function isRecord(v: unknown): v is Json {
 return typeof v === "object" && v !== null && !Array.isArray(v);
}

function respondJson(res: http.ServerResponse, status: number, body: Json): void {
 res.writeHead(status, { "content-type": "application/json" });
 res.end(JSON.stringify(body));
 incrementMetric("gateway_requests_by_status", { status });
}

async function readJsonBody(req: http.IncomingMessage): Promise<Json | null> {
 const chunks: Buffer[] = [];
 let size = 0;
 for await (const chunk of req) {
  const buf = chunk as Buffer;
  size += buf.length;
  if (size > MAX_BODY_BYTES) return null;
  chunks.push(buf);
 }
 if (size === 0) return {};
 const text = Buffer.concat(chunks).toString("utf8");
 try {
  const parsed: unknown = JSON.parse(text);
  return isRecord(parsed) ? parsed : null;
 } catch {
  return null;
 }
}

export interface GatewayOptions {
 port?: number;
 daemonPort?: number;
 fetchImpl?: typeof fetch;
 autoStartDaemon?: boolean;
}

export interface GatewayHandle {
 server: http.Server;
 port: number;
 close(): Promise<void>;
 drain(timeoutMs?: number): Promise<void>;
}

export async function startGateway(opts: GatewayOptions = {}): Promise<GatewayHandle> {
 const port = opts.port ?? gatewayPort();
 const daemonPort = opts.daemonPort ?? PORT;
 let daemonStart: Promise<unknown> | null = null;
 const ensureDaemon = async (): Promise<void> => {
  if (await isProxyAlive(daemonPort)) return;
  if (opts.autoStartDaemon === false) {
   throw new Error(`FreeFlowPack daemon is not answering on port ${daemonPort}`);
  }
  if (daemonStart === null) daemonStart = startProxy(daemonPort, { walk: false });
  await daemonStart;
 };
 const doFetch: typeof fetch = opts.fetchImpl ?? fetch;
 const forward = async (path: string, body: Json): Promise<Response> => {
  await ensureDaemon();
  const headers: Record<string, string> = { "content-type": "application/json" };
  const token = ensureToken();
  if (token) headers["authorization"] = `Bearer ${token}`;
  return doFetch(`http://${HOST}:${daemonPort}${path}`, {
   method: "POST",
   headers,
   body: JSON.stringify(body),
  });
 };

 const anthropicFail = (res: http.ServerResponse, status: number, message: string): void => {
  respondJson(res, status, anthropicErrorBody(status, message));
 };

 const frame = (event: string, data: Json): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

 const syntheticStream = (res: http.ServerResponse, message: Json): void => {
  const content = Array.isArray(message["content"]) ? message["content"] : [];
  const head = { ...message, content: [], stop_reason: null, stop_sequence: null };
  let out = frame("message_start", { type: "message_start", message: head });
  for (let index = 0; index < content.length; index += 1) {
   const block = content[index] as Json;
   if (block["type"] === "tool_use") {
    out += frame("content_block_start", { type: "content_block_start", index, content_block: { type: "tool_use", id: block["id"], name: block["name"], input: {} } });
    out += frame("content_block_delta", { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block["input"] ?? {}) } });
   } else {
    out += frame("content_block_start", { type: "content_block_start", index, content_block: { type: "text", text: "" } });
    out += frame("content_block_delta", { type: "content_block_delta", index, delta: { type: "text_delta", text: String(block["text"] ?? "") } });
   }
   out += frame("content_block_stop", { type: "content_block_stop", index });
  }
  out += frame("message_delta", { type: "message_delta", delta: { stop_reason: message["stop_reason"] ?? "end_turn", stop_sequence: null }, usage: message["usage"] ?? { output_tokens: 0 } });
  out += frame("message_stop", { type: "message_stop" });
  res.end(out);
 };

 const handleAnthropic = async (res: http.ServerResponse, parsed: Json): Promise<void> => {
  const requested = typeof parsed["model"] === "string" ? parsed["model"] : "";
  const model = resolveGatewayModel(requested) ?? defaultGatewayModel();
  if (model === null) {
   anthropicFail(res, 503, "no free model available in the catalog");
   return;
  }
  const wantsStream = parsed["stream"] === true;
  let upstream: Response;
  try {
   upstream = await forward("/v1/chat/completions", chatBodyFromAnthropic(parsed, model));
  } catch (err) {
   anthropicFail(res, 502, err instanceof Error ? err.message : String(err));
   return;
  }
  if (!upstream.ok) {
   const text = await upstream.text().catch(() => "");
   const detail = text.trim() === "" ? `upstream ${upstream.status}` : text.slice(0, 2000);
   anthropicFail(res, upstream.status, detail);
   return;
  }
  const contentType = (upstream.headers.get("content-type") ?? "").toLowerCase();
  if (!wantsStream) {
   let data: Json | null = null;
   if (contentType.includes("text/event-stream")) {
    const text = await upstream.text().catch(() => "");
    const agg = aggregateChatSse(text);
    data = {
     id: "chatcmpl-gateway",
     choices: [
      {
       message: {
        role: "assistant",
        content: agg.content,
        tool_calls: agg.toolCalls.map((tc) => ({
         id: tc.id,
         type: "function",
         function: { name: tc.name, arguments: tc.args },
        })),
       },
       finish_reason: agg.finishReason,
      },
     ],
     usage: agg.usage,
    };
   } else {
    data = (await upstream.json().catch(() => null)) as Json | null;
   }
   if (data === null) {
    anthropicFail(res, 502, "upstream returned an unreadable body");
    return;
   }
   respondJson(res, 200, anthropicMessageFromChat(data, model));
   return;
  }
  res.writeHead(200, {
   "content-type": "text/event-stream",
   "cache-control": "no-cache",
   connection: "keep-alive",
   "x-accel-buffering": "no",
  });
  if (upstream.body === null) {
   res.end();
   return;
  }
  if (!contentType.includes("text/event-stream")) {
   const text = await upstream.text().catch(() => "");
   let data: Json | null = null;
   try {
    const parsedText: unknown = JSON.parse(text);
    data = isRecord(parsedText) ? parsedText : null;
   } catch {
    data = null;
   }
   if (data === null) {
    res.end(frame("error", { type: "error", error: { type: "api_error", message: text.slice(0, 500) } }));
    return;
   }
   syntheticStream(res, anthropicMessageFromChat(data, model));
   return;
  }
  const translator = new AnthropicStreamTranslator(model, anthropicCountTokens(parsed));
  const decoder = new TextDecoder();
  for await (const chunk of upstream.body) {
   res.write(translator.push(decoder.decode(chunk as Uint8Array, { stream: true })));
  }
  res.write(translator.end());
  res.end();
 };

 const handlePassthrough = async (res: http.ServerResponse, path: string, body: Json): Promise<void> => {
  const resolved = resolveGatewayModel(body["model"]);
  if (resolved !== null) body["model"] = resolved;
  let upstream: Response;
  try {
   upstream = await forward(path, body);
  } catch (err) {
   const message = err instanceof Error ? err.message : String(err);
   respondJson(res, 502, { error: { type: "api_error", message } });
   return;
  }
  res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" });
  if (upstream.body === null) {
   res.end();
   return;
  }
  for await (const chunk of upstream.body) res.write(chunk as Uint8Array);
  res.end();
 };

 const server = http.createServer((req, res) => {
  const run = async (): Promise<void> => {
   inFlightRequests++;
   try {
    // Request metrics: count every incoming request by method + endpoint
    const endpoint = req.url ? new URL(req.url ?? "/", `http://${HOST}:${port}`).pathname : "/";
    const method = req.method ?? "GET";
    incrementMetric("gateway_requests_total", { endpoint, method });

    if (req.method === "OPTIONS") {
     res.writeHead(204);
     res.end();
     return;
    }
    if (!ALLOWED_HOST.test(String(req.headers.host ?? ""))) {
     respondJson(res, 403, { error: "forbidden host" });
     return;
    }
    const url = new URL(req.url ?? "/", `http://${HOST}:${port}`);
    const pathname = url.pathname;
    if (req.method === "GET" && (pathname === "/metrics" || pathname === "/metrics/")) {
     const uptimeSeconds = Math.floor((Date.now() - GATEWAY_START_TIME) / 1000);
     const totalRequests = getMetric("gateway_requests_total");
     const lines: string[] = [];
     lines.push("# HELP gateway_requests_total Total number of HTTP requests received");
     lines.push("# TYPE gateway_requests_total counter");
     for (const [key, value] of metrics) {
      if (key.startsWith("gateway_requests_total")) lines.push(`${key} ${value}`);
     }
     lines.push("");
     lines.push("# HELP gateway_uptime_seconds Gateway uptime in seconds");
     lines.push("# TYPE gateway_uptime_seconds gauge");
     lines.push(`gateway_uptime_seconds ${uptimeSeconds}`);
     lines.push("");
     lines.push("# HELP gateway_models_count Number of models in the catalog");
     lines.push("# TYPE gateway_models_count gauge");
     lines.push(`gateway_models_count ${gatewayCatalog().length}`);
     lines.push("");
     const body = lines.join("\n");
     res.writeHead(200, { "content-type": "text/plain; version=0.0.4" });
     res.end(body);
     return;
    }
    if (req.method === "GET" && (pathname === "/health" || pathname === "/")) {
     const daemonAlive = await isProxyAlive(daemonPort);
     const catalog = gatewayCatalog();
     respondJson(res, daemonAlive ? 200 : 503, {
      ok: daemonAlive,
      service: "freeflowpack-gateway",
      models: catalog.length,
      defaultModel: defaultGatewayModel(),
      daemonPort,
      daemonConnected: daemonAlive,
     });
     return;
    }
    if (req.method === "GET" && (pathname === "/v1/models" || pathname === "/models")) {
     const catalog = gatewayCatalog();
     const minContextParam = url.searchParams.get("min_context");
     const filtered = minContextParam
      ? catalog.filter((m) => typeof m.contextWindow === "number" && m.contextWindow >= Number(minContextParam))
      : catalog;
     const wantsAnthropic = req.headers["anthropic-version"] !== undefined || url.searchParams.get("format") === "anthropic";
     respondJson(res, 200, wantsAnthropic ? anthropicModelList(filtered) : openAiModelList(filtered));
     return;
    }
    if (req.method !== "POST") {
     respondJson(res, 405, { error: "method not allowed" });
     return;
    }
    const parsed = await readJsonBody(req);
    if (parsed === null) {
     respondJson(res, 400, { error: "invalid or oversized json body" });
     return;
    }
    switch (pathname) {
     case "/v1/messages":
      await handleAnthropic(res, parsed);
      return;
     case "/v1/messages/count_tokens":
      respondJson(res, 200, { input_tokens: anthropicCountTokens(parsed) });
      return;
     case "/v1/chat/completions":
      await handlePassthrough(res, "/v1/chat/completions", parsed);
      return;
     case "/v1/responses":
      await handlePassthrough(res, "/v1/responses", parsed);
      return;
     default:
      respondJson(res, 404, { error: "unknown endpoint" });
    }
   } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (!res.headersSent) respondJson(res, 500, { error: { type: "api_error", message } });
    else res.end();
   } finally {
    inFlightRequests--;
   }
  };
  run().catch(() => {});
 });
 await new Promise<void>((resolve, reject) => {
  const onError = (err: Error): void => reject(err);
  server.once("error", onError);
  server.listen(port, HOST, () => {
   server.removeListener("error", onError);
   resolve();
  });
 });
 const address = server.address();
 const bound = typeof address === "object" && address !== null ? address.port : port;
 return {
  server,
  port: bound,
  close: async (): Promise<void> => {
   await new Promise<void>((resolve) => server.close(() => resolve()));
  },
  drain: async (timeoutMs = 10_000): Promise<void> => {
   const start = Date.now();
   while (inFlightRequests > 0 && Date.now() - start < timeoutMs) {
    await new Promise((resolve) => setTimeout(resolve, 50));
   }
  },
 };
}
