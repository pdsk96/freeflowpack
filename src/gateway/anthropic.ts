/**
 * Anthropic Messages <-> OpenAI Chat Completions wire translation.
 *
 * Claude Code, Codex and OpenClaw each speak a different wire dialect. The free
 * catalog lanes in this package answer Chat Completions (or its Responses
 * sibling), so the gateway converts a caller body into the chat body the local
 * daemon already routes, and converts the answer back.
 *
 * Only wire shape lives here: no relay, no fingerprint, no HTTP.
 */

type Json = Record<string, unknown>;

const isRecord = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** Plain text of an Anthropic content value (string or block array). */
export function anthropicText(content: unknown): string {
 if (typeof content === "string") return content;
 if (!Array.isArray(content)) return "";
 const parts: string[] = [];
 for (const block of content) {
  if (typeof block === "string") {
   parts.push(block);
   continue;
  }
  if (!isRecord(block)) continue;
  if (block["type"] === "text" && typeof block["text"] === "string") parts.push(block["text"]);
 }
 return parts.join("\n");
}

/** `data:` URL for an Anthropic image source, or null when unreadable. */
function anthropicImageUrl(source: unknown): string | null {
 if (!isRecord(source)) return null;
 if (source["type"] === "url" && typeof source["url"] === "string") return source["url"];
 if (source["type"] === "base64" && typeof source["data"] === "string") {
  const media = typeof source["media_type"] === "string" ? source["media_type"] : "image/png";
  return `data:${media};base64,${source["data"]}`;
 }
 return null;
}

/** Chat tool schemas from Anthropic tool declarations. */
function chatToolsFromAnthropic(tools: unknown): Json[] | undefined {
 if (!Array.isArray(tools)) return undefined;
 const out: Json[] = [];
 for (const tool of tools) {
  if (!isRecord(tool)) continue;
  const name = typeof tool["name"] === "string" ? tool["name"] : "";
  if (!name) continue;
  const parameters = isRecord(tool["input_schema"]) ? tool["input_schema"] : { type: "object", properties: {} };
  const fn: Json = { name, parameters };
  if (typeof tool["description"] === "string") fn["description"] = tool["description"];
  out.push({ type: "function", function: fn });
 }
 return out.length > 0 ? out : undefined;
}

/** Chat `tool_choice` from an Anthropic `tool_choice` object. */
function chatToolChoiceFromAnthropic(choice: unknown): unknown {
 if (!isRecord(choice)) return undefined;
 switch (choice["type"]) {
  case "auto":
   return "auto";
  case "any":
   return "required";
  case "none":
   return "none";
  case "tool":
   return typeof choice["name"] === "string"
    ? { type: "function", function: { name: choice["name"] } }
    : "required";
  default:
   return undefined;
 }
}

/**
 * Chat messages from Anthropic messages.
 *
 * `tool_result` blocks become `role: "tool"` messages and are emitted before
 * the text of the same turn (Anthropic packs both into one user message, Chat
 * Completions requires them as separate turns).
 */
export function chatMessagesFromAnthropic(messages: unknown): Json[] {
 if (!Array.isArray(messages)) return [];
 const out: Json[] = [];
 for (const message of messages) {
  if (!isRecord(message)) continue;
  const role = message["role"] === "assistant" ? "assistant" : "user";
  const content = message["content"];

  if (typeof content === "string") {
   out.push({ role, content });
   continue;
  }
  if (!Array.isArray(content)) continue;

  if (role === "assistant") {
   const textParts: string[] = [];
   const toolCalls: Json[] = [];
   for (const block of content) {
    if (!isRecord(block)) continue;
    if (block["type"] === "text" && typeof block["text"] === "string") {
     textParts.push(block["text"]);
     continue;
    }
    if (block["type"] === "tool_use") {
     const id = typeof block["id"] === "string" ? block["id"] : "";
     const name = typeof block["name"] === "string" ? block["name"] : "";
     if (!name) continue;
     const input = isRecord(block["input"]) ? block["input"] : {};
     toolCalls.push({ id, type: "function", function: { name, arguments: JSON.stringify(input) } });
    }
   }
   const assistant: Json = { role: "assistant", content: textParts.join("\n") };
   if (toolCalls.length > 0) assistant["tool_calls"] = toolCalls;
   out.push(assistant);
   continue;
  }

  const toolMessages: Json[] = [];
  const parts: Json[] = [];
  for (const block of content) {
   if (typeof block === "string") {
    parts.push({ type: "text", text: block });
    continue;
   }
   if (!isRecord(block)) continue;
   const type = block["type"];
   if (type === "tool_result") {
    toolMessages.push({
     role: "tool",
     tool_call_id: typeof block["tool_use_id"] === "string" ? block["tool_use_id"] : "",
     content: anthropicText(block["content"]),
    });
    continue;
   }
   if (type === "text") {
    parts.push({ type: "text", text: typeof block["text"] === "string" ? block["text"] : "" });
    continue;
   }
   if (type === "image") {
    const url = anthropicImageUrl(block["source"]);
    if (url !== null) parts.push({ type: "image_url", image_url: { url } });
   }
   // thinking / redacted_thinking / document: no Chat Completions equivalent.
  }
  out.push(...toolMessages);
  if (parts.length > 0) {
   const onlyText = parts.length === 1 && parts[0]["type"] === "text";
   out.push({ role: "user", content: onlyText ? parts[0]["text"] : parts });
  }
 }
 return out;
}

/** Chat Completions request body for an Anthropic Messages request body. */
export function chatBodyFromAnthropic(body: Json, model: string): Json {
 const messages: Json[] = [];
 const system = anthropicText(body["system"]);
 if (system.trim() !== "") messages.push({ role: "system", content: system });
 messages.push(...chatMessagesFromAnthropic(body["messages"]));

 const out: Json = { model, messages, stream: body["stream"] === true };

 const maxTokens = body["max_tokens"];
 if (typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens > 0) out["max_tokens"] = maxTokens;
 for (const key of ["temperature", "top_p"]) {
  const value = body[key];
  if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
 }
 const stop = body["stop_sequences"];
 if (Array.isArray(stop) && stop.length > 0) out["stop"] = stop;

 const tools = chatToolsFromAnthropic(body["tools"]);
 if (tools !== undefined) out["tools"] = tools;
 const toolChoice = chatToolChoiceFromAnthropic(body["tool_choice"]);
 if (toolChoice !== undefined) out["tool_choice"] = toolChoice;
 if (out["stream"] === true) out["stream_options"] = { include_usage: true };
 return out;
}

/** Anthropic stop_reason for a Chat Completions finish_reason. */
export function anthropicStopReason(finish: unknown, hasToolUse: boolean): string {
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

function anthropicUsageFromChat(usage: unknown): Json {
 const rec = isRecord(usage) ? usage : {};
 const input = typeof rec["prompt_tokens"] === "number" ? rec["prompt_tokens"] : 0;
 const output = typeof rec["completion_tokens"] === "number" ? rec["completion_tokens"] : 0;
 return { input_tokens: input, output_tokens: output };
}

/** Parse a Chat Completions `tool_calls[].function.arguments` string. */
function parsedToolInput(raw: unknown): Json {
 if (typeof raw !== "string" || raw.trim() === "") return {};
 try {
  const parsed: unknown = JSON.parse(raw);
  return isRecord(parsed) ? parsed : {};
 } catch {
  return {};
 }
}

/** Anthropic Messages response for a Chat Completions response. */
export function anthropicMessageFromChat(chat: Json, model: string): Json {
 const choices = Array.isArray(chat["choices"]) ? chat["choices"] : [];
 const choice = isRecord(choices[0]) ? (choices[0] as Json) : {};
 const message = isRecord(choice["message"]) ? (choice["message"] as Json) : {};
 const content = message["content"];
 const text = typeof content === "string" ? content : anthropicText(content);
 const blocks: Json[] = [];
 if (text !== "") blocks.push({ type: "text", text });
 const calls = Array.isArray(message["tool_calls"]) ? message["tool_calls"] : [];
 for (const call of calls) {
  if (!isRecord(call)) continue;
  const fn = isRecord(call["function"]) ? (call["function"] as Json) : {};
  const name = typeof fn["name"] === "string" ? fn["name"] : "";
  if (!name) continue;
  blocks.push({
   type: "tool_use",
   id: typeof call["id"] === "string" && call["id"] !== "" ? call["id"] : `toolu_${blocks.length}`,
   name,
   input: parsedToolInput(fn["arguments"]),
  });
 }
 if (blocks.length === 0) blocks.push({ type: "text", text: "" });
 const hasToolUse = blocks.some((block) => block["type"] === "tool_use");
 return {
  id: typeof chat["id"] === "string" && chat["id"] !== "" ? chat["id"] : "msg_gateway",
  type: "message",
  role: "assistant",
  model,
  content: blocks,
  stop_reason: anthropicStopReason(choice["finish_reason"], hasToolUse),
  stop_sequence: null,
  usage: anthropicUsageFromChat(chat["usage"]),
 };
}

/** Anthropic error body for a local failure, mapped from an HTTP status. */
export function anthropicErrorBody(status: number, message: string, errorType?: string): Json {
 const type =
  errorType ??
  (status === 400
   ? "invalid_request_error"
   : status === 401
    ? "authentication_error"
    : status === 403
     ? "permission_error"
     : status === 404
      ? "not_found_error"
      : status === 429
       ? "rate_limit_error"
       : status === 529
        ? "overloaded_error"
        : "api_error");
 return { type: "error", error: { type, message } };
}

/** Rough token estimate for `/v1/messages/count_tokens` (4 chars ≈ 1 token). */
export function anthropicCountTokens(body: Json): number {
 let chars = anthropicText(body["system"]).length;
 const messages = Array.isArray(body["messages"]) ? body["messages"] : [];
 for (const message of messages) {
  if (!isRecord(message)) continue;
  const content = message["content"];
  chars += typeof content === "string" ? content.length : JSON.stringify(content ?? "").length;
  chars += 8;
 }
 const tools = Array.isArray(body["tools"]) ? body["tools"] : [];
 for (const tool of tools) chars += JSON.stringify(tool ?? "").length;
 return Math.max(1, Math.ceil(chars / 4));
}
