/**
 * Anthropic Messages <-> Chat Completions wire translation.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { anthropicCountTokens, anthropicMessageFromChat, chatBodyFromAnthropic } from "../src/gateway/anthropic.ts";
import { AnthropicStreamTranslator } from "../src/gateway/anthropic-stream.ts";

const MODEL = "nemotron-3.5-super-vl-free";

test("anthropic request becomes a chat body with system, tools and tool results", () => {
	const body = {
		model: "freeflow/x",
		max_tokens: 512,
		system: [{ type: "text", text: "be terse" }],
		messages: [
			{ role: "user", content: [{ type: "text", text: "read a" }] },
			{ role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "a" } }] },
			{
				role: "user",
				content: [
					{ type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "text", text: "A" }] },
					{ type: "text", text: "next" },
				],
			},
		],
		tools: [{ name: "Read", description: "read a file", input_schema: { type: "object", properties: { file_path: { type: "string" } } } }],
		tool_choice: { type: "tool", name: "Read" },
		stop_sequences: ["END"],
	};
	const chat = chatBodyFromAnthropic(body, MODEL);
	assert.equal(chat["model"], MODEL);
	assert.equal(chat["stream"], false);
	assert.equal(chat["max_tokens"], 512);
	assert.deepEqual(chat["stop"], ["END"]);
	assert.deepEqual(chat["tool_choice"], { type: "function", function: { name: "Read" } });
	const messages = chat["messages"] as Array<Record<string, unknown>>;
	assert.deepEqual(messages[0], { role: "system", content: "be terse" });
	assert.deepEqual(messages[1], { role: "user", content: "read a" });
	assert.equal((messages[2]["tool_calls"] as unknown[]).length, 1);
	assert.deepEqual(messages[3], { role: "tool", tool_call_id: "toolu_1", content: "A" });
	assert.deepEqual(messages[4], { role: "user", content: "next" });
	const fn = (chat["tools"] as Array<Record<string, unknown>>)[0]["function"] as Record<string, unknown>;
	assert.equal(fn["name"], "Read");
	assert.equal(fn["description"], "read a file");
	assert.deepEqual(fn["parameters"], { type: "object", properties: { file_path: { type: "string" } } });
});

test("streaming request asks for usage and stream_options", () => {
	const chat = chatBodyFromAnthropic({ model: "m", max_tokens: 8, messages: [{ role: "user", content: "hi" }], stream: true }, MODEL);
	assert.equal(chat["stream"], true);
	assert.deepEqual(chat["stream_options"], { include_usage: true });
});

test("text answer maps to a text block with usage and end_turn", () => {
	const msg = anthropicMessageFromChat(
		{ id: "chatcmpl-9", choices: [{ message: { role: "assistant", content: "hello" }, finish_reason: "stop" }], usage: { prompt_tokens: 7, completion_tokens: 2 } },
		MODEL,
	);
	assert.equal(msg["type"], "message");
	assert.equal(msg["role"], "assistant");
	assert.equal(msg["model"], MODEL);
	assert.equal(msg["stop_reason"], "end_turn");
	assert.deepEqual(msg["usage"], { input_tokens: 7, output_tokens: 2 });
	assert.deepEqual(msg["content"], [{ type: "text", text: "hello" }]);
});

test("tool_calls map to tool_use blocks and stop_reason tool_use", () => {
	const msg = anthropicMessageFromChat(
		{
			choices: [
				{
					message: { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "Read", arguments: '{"file_path":"a"}' } }] },
					finish_reason: "tool_calls",
				},
			],
		},
		MODEL,
	);
	const content = msg["content"] as Array<Record<string, unknown>>;
	assert.equal(content.length, 1);
	assert.equal(content[0]["type"], "tool_use");
	assert.equal(content[0]["id"], "call_1");
	assert.equal(content[0]["name"], "Read");
	assert.deepEqual(content[0]["input"], { file_path: "a" });
	assert.equal(msg["stop_reason"], "tool_use");
});

test("stream translator emits message_start, text deltas and message_stop", () => {
	const tr = new AnthropicStreamTranslator(MODEL, 11);
	const first = tr.push("data: " + JSON.stringify({ choices: [{ delta: { content: "he" } }] }) + "\n\n");
	const second = tr.push("data: " + JSON.stringify({ choices: [{ delta: { content: "y" }, finish_reason: "stop" }] }) + "\n\n");
	const tail = tr.push("data: [DONE]\n\n");
	const all = first + second + tail;
	const events = all.split("\n\n").filter((b) => b.startsWith("event: ")).map((b) => b.split("\n")[0].slice(7));
	assert.deepEqual(events, ["message_start", "content_block_start", "content_block_delta", "content_block_delta", "content_block_stop", "message_delta", "message_stop"]);
	assert.ok(all.includes('"text":"he"'));
	assert.ok(all.includes('"text":"y"'));
});

test("stream translator closes text before a tool block and forwards arguments", () => {
	const tr = new AnthropicStreamTranslator(MODEL, 3);
	const a = tr.push("data: " + JSON.stringify({ choices: [{ delta: { content: "checking" } }] }) + "\n\n");
	const b = tr.push("data: " + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "Read", arguments: '{"file_path":' } }] } }] }) + "\n\n");
	const c = tr.push("data: " + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"a"}' } }] }, finish_reason: "tool_calls" }], usage: { completion_tokens: 9 } }) + "\n\n");
	const all = a + b + c + tr.end();
	assert.ok(all.includes('"type":"tool_use"'));
	assert.ok(all.includes('"stop_reason":"tool_use"'));
	assert.ok(all.includes('"output_tokens":9'));
	assert.ok(all.indexOf("content_block_stop") < all.indexOf("tool_use"));
});

test("count_tokens estimates from system, messages and tools", () => {
	const body = { system: "abc", messages: [{ role: "user", content: "defg" }], tools: [{ name: "Read", input_schema: { type: "object" } }] };
	const tokens = anthropicCountTokens(body);
	assert.ok(tokens > 0);
	assert.ok(tokens > anthropicCountTokens({ messages: [] }));
});
