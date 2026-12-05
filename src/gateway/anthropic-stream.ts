/**
 * Incremental Chat Completions SSE -> Anthropic Messages SSE translation.
 *
 * The daemon streams Chat Completions frames (data: {...}, then data: [DONE]).
 * Anthropic clients expect a stateful event sequence: message_start, then one
 * content_block_start/delta/stop per text or tool_use block, then message_delta
 * and message_stop. Reasoning deltas are dropped on purpose: Anthropic thinking
 * blocks require an upstream signature this lane cannot produce, so forwarding
 * them would make Claude Code reject the turn.
 */

type Json = Record<string, unknown>;

const isRecord = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** One Anthropic SSE frame. */
function sse(event: string, data: Json): string {
 return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** Anthropic stop_reason for a Chat Completions finish_reason. */
function stopReason(finish: unknown, hasToolUse: boolean): string {
 if (hasToolUse) return "tool_use";
 switch (typeof finish === "string" ? finish : "") {
  case "tool_calls":
  case "function_call":
   return "tool_use";
  case "length":
   return "max_tokens";
  case "stop_sequence":
   return "stop_sequence";
  default:
   return "end_turn";
 }
}

export class AnthropicStreamTranslator {
 private readonly model: string;
 private readonly inputTokens: number;
 private buffer = "";
 private started = false;
 private finished = false;
 private nextIndex = 0;
 private textIndex: number | null = null;
 private openToolIndex: number | null = null;
 private toolIndexes = new Map<number, number>();
 private finishReason = "stop";
 private outputTokens = 0;

 constructor(model: string, inputTokens = 0) {
  this.model = model;
  this.inputTokens = inputTokens;
 }

 /** Feed raw upstream bytes; returns Anthropic SSE frames to write. */
 push(chunk: string): string {
  this.buffer += chunk.replace(/\r\n/g, "\n");
  let out = this.startFrame();
  for (;;) {
   const boundary = this.buffer.indexOf("\n\n");
   if (boundary === -1) break;
   const block = this.buffer.slice(0, boundary);
   this.buffer = this.buffer.slice(boundary + 2);
   out += this.consumeBlock(block);
   if (this.finished) break;
  }
  return out;
 }

 /** Flush a partial block and close the message. Idempotent. */
 end(): string {
  let out = this.startFrame();
  if (!this.finished && this.buffer.trim() !== "") {
   out += this.consumeBlock(this.buffer);
   this.buffer = "";
  }
  if (!this.finished) out += this.finishFrames();
  return out;
 }

 private startFrame(): string {
  if (this.started) return "";
  this.started = true;
  return sse("message_start", {
   type: "message_start",
   message: {
    id: "msg_gateway",
    type: "message",
    role: "assistant",
    model: this.model,
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: this.inputTokens, output_tokens: 1 },
   },
  });
 }

 private consumeBlock(block: string): string {
  const lines: string[] = [];
  for (const line of block.split("\n")) {
   if (line.startsWith("data:")) lines.push(line.slice(5).trimStart());
  }
  if (lines.length === 0) return "";
  return this.consumePayload(lines.join("\n"));
 }

 private consumePayload(payload: string): string {
  if (payload === "[DONE]") return this.finishFrames();
  let json: unknown = null;
  try {
   json = JSON.parse(payload);
  } catch {
   return "";
  }
  if (typeof json !== "object" || json === null) return "";
  const frame = json as Json;
  const err = frame["error"];
  if (typeof err === "object" && err !== null) return this.errorFrames(err);
  const usage = frame["usage"];
  if (typeof usage === "object" && usage !== null) {
   const out = (usage as Json)["completion_tokens"];
   if (typeof out === "number") this.outputTokens = out;
  }
  const choices = frame["choices"];
  if (!Array.isArray(choices) || choices.length === 0) return "";
  const choice = choices[0] as Json;
  let out = "";
  const delta = choice["delta"];
  if (typeof delta === "object" && delta !== null) out += this.consumeDelta(delta as Json);
  const finish = choice["finish_reason"];
  if (typeof finish === "string") this.finishReason = finish;
  return out;
 }

 private consumeDelta(delta: Json): string {
  let out = "";
  const text = delta["content"];
  if (typeof text === "string" && text !== "") out += this.textDelta(text);
  const calls = delta["tool_calls"];
  if (Array.isArray(calls)) for (const call of calls) out += this.toolDelta(call);
  return out;
 }

 private textDelta(text: string): string {
  let out = "";
  if (this.textIndex === null) {
   this.textIndex = this.nextIndex++;
   out += sse("content_block_start", {
    type: "content_block_start",
    index: this.textIndex,
    content_block: { type: "text", text: "" },
   });
  }
  out += sse("content_block_delta", {
   type: "content_block_delta",
   index: this.textIndex,
   delta: { type: "text_delta", text },
  });
  return out;
 }

 private toolDelta(call: unknown): string {
  if (typeof call !== "object" || call === null) return "";
  const rec = call as Json;
  const rawKey = rec["index"];
  const key = typeof rawKey === "number" ? rawKey : 0;
  const rawFn = rec["function"];
  const fn = typeof rawFn === "object" && rawFn !== null ? (rawFn as Json) : {};
  const existing = this.toolIndexes.get(key);
  let out = "";
  let index = existing;
  if (index === undefined) {
   out += this.closeText();
   index = this.nextIndex++;
   this.toolIndexes.set(key, index);
   const rawId = rec["id"];
   const id = typeof rawId === "string" && rawId !== "" ? rawId : `toolu_${index}`;
   const rawName = fn["name"];
   const name = typeof rawName === "string" && rawName !== "" ? rawName : "tool";
   out += sse("content_block_start", {
    type: "content_block_start",
    index,
    content_block: { type: "tool_use", id, name, input: {} },
   });
  }
  const args = fn["arguments"];
  if (typeof args === "string" && args !== "") {
   out += sse("content_block_delta", {
    type: "content_block_delta",
    index,
    delta: { type: "input_json_delta", partial_json: args },
   });
  }
  return out;
 }

 private closeText(): string {
  if (this.textIndex === null) return "";
  const index = this.textIndex;
  this.textIndex = null;
  return sse("content_block_stop", { type: "content_block_stop", index });
 }

 private closeTools(): string {
  let out = "";
  for (const index of [...this.toolIndexes.values()].sort((a, b) => a - b)) {
   out += sse("content_block_stop", { type: "content_block_stop", index });
  }
  this.toolIndexes.clear();
  return out;
 }

 private finishFrames(): string {
  if (this.finished) return "";
  this.finished = true;
  const hasTool = this.toolIndexes.size > 0;
  let out = this.closeText() + this.closeTools();
  out += sse("message_delta", {
   type: "message_delta",
   delta: { stop_reason: stopReason(this.finishReason, hasTool), stop_sequence: null },
   usage: { output_tokens: this.outputTokens },
  });
  out += sse("message_stop", { type: "message_stop" });
  return out;
 }

 private errorFrames(err: object): string {
  this.finished = true;
  const rec = err as Json;
  const message = typeof rec["message"] === "string" ? rec["message"] : "upstream error";
  return sse("error", { type: "error", error: { type: "api_error", message } });
 }
}
