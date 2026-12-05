/**
 * Aggregate a Chat Completions SSE stream into one completion object.
 *
 * The Zen lane answers every request with a stream (the daemon asks upstream
 * for SSE even when the caller sent `stream: false`), so a non-streaming
 * Anthropic client needs the frames collapsed back into a single message.
 */

type Json = Record<string, unknown>;
interface ToolCall {
	id: string;
	name: string;
	args: string;
}

export interface AggregatedCompletion {
	content: string;
	toolCalls: ToolCall[];
	finishReason: string;
	usage: { prompt_tokens: number; completion_tokens: number };
}
export function aggregateChatSse(text: string): AggregatedCompletion {
	let content = "";
	let finishReason = "stop";
	let promptTokens = 0;
	let completionTokens = 0;
	const callMap = new Map<number, ToolCall>();
	for (const block of text.split("\n\n")) {
		const data: string[] = [];
		for (const line of block.split("\n")) {
			if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
		}
		if (data.length === 0) continue;
		const payload = data.join("\n");
		if (payload === "[DONE]") continue;
		let json: Json = {};
		try {
			const parsed: unknown = JSON.parse(payload);
			if (typeof parsed === "object" && parsed !== null) json = parsed as Json;
		} catch {
			continue;
		}
		const choices = json["choices"];
		if (!Array.isArray(choices) || choices.length === 0) continue;
		const choice = choices[0] as Json;
		const delta = choice["delta"];
		if (typeof delta === "object" && delta !== null) {
			const text = delta["content"];
			if (typeof text === "string") content += text;
			const calls = delta["tool_calls"];
			if (Array.isArray(calls)) {
				for (const call of calls) {
					if (typeof call !== "object" || call === null) continue;
					const rec = call as Json;
					const rawKey = rec["index"];
					const key = typeof rawKey === "number" ? rawKey : 0;
					const fn = typeof rec["function"] === "object" && rec["function"] !== null ? (rec["function"] as Json) : {};
					const existing = callMap.get(key);
					if (!existing) {
						const rawId = rec["id"];
						const id = typeof rawId === "string" ? rawId : `toolu_${key}`;
						const rawName = fn["name"];
						const name = typeof rawName === "string" ? rawName : "tool";
						callMap.set(key, { id, name, args: "" });
					}
					const rawArgs = fn["arguments"];
					const cur = callMap.get(key);
					if (cur && typeof rawArgs === "string") cur.args += rawArgs;
				}
			}
		}
		const finish = choice["finish_reason"];
		if (typeof finish === "string" && finish !== "") finishReason = finish;
		const usage = json["usage"];
		if (typeof usage === "object" && usage !== null) {
			const u = usage as Json;
			if (typeof u["prompt_tokens"] === "number") promptTokens = u["prompt_tokens"];
			if (typeof u["completion_tokens"] === "number") completionTokens = u["completion_tokens"];
		}
	}

	const toolCalls: ToolCall[] = [];
	for (const [idx] of [...callMap.entries()].sort((a, b) => a[0] - b[0])) toolCalls.push(callMap[idx]);
	return { content, toolCalls, finishReason, usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens } };
}
