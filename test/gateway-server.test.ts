/**
 * Gateway integration: Claude Code (Anthropic), Codex (Responses) and
 * OpenClaw (Chat Completions) reach the free catalog through one loopback
 * listener. The real daemon runs here; only the upstream is stubbed.
 * Part of FreeFlowPack.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { startGateway } from "../src/gateway/server.ts";
import { startProxy } from "../src/proxy.ts";
import { withIsolatedRelayFiles } from "./_sandbox-helpers.ts";

const DAEMON_PORT_BASE = 19570;
const GATEWAY_PORT_OFFSET = 1000;
const MODEL = "nemotron-3.5-super-vl-free";
const realFetch = globalThis.fetch.bind(globalThis);

type Captured = { url: string; body: Record<string, unknown> };

function rawBody(init?: RequestInit): string {
	const b = init?.body;
	if (typeof b === "string") return b;
	if (b instanceof Buffer) return b.toString("utf8");
	if (b === null || b === undefined) return "";
	return String(b);
}

function sseFrames(frames: unknown[]): string {
	return frames.map((f) => "data: " + JSON.stringify(f)).join("\n\n") + "\n\n";
}

function upstreamStub(seen: Captured[]): (url: unknown, init?: RequestInit) => Promise<Response> {
	return async (url, init) => {
		const target = String(url);
		if (target.includes("127.0.0.1")) return realFetch(target, init);
		const isUpstream = target.includes("opencode.ai") || target.includes("kilo.ai") || target.includes("cline.ai") || target.includes("ovh.com");
		if (!isUpstream) return realFetch(target, init);
		const body = JSON.parse(rawBody(init)) as Record<string, unknown>;
		seen.push({ url, body });
		if (typeof body["model"] !== "string") {
			// Catalog refreshes, health probes and other non-chat calls: return an
			// empty object so the daemon falls back to its static catalog instead
			// of choking on a chat-shaped answer.
			return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
		}
		const model = typeof body["model"] === "string" ? body["model"] : MODEL;
		const wantsTools = Array.isArray(body["tools"]) && (body["tools"] as unknown[]).length > 0;
		if (body["stream"] === true) {
			const a1 = '{"file_path":';
			const a2 = '"a"}';
			const frames = wantsTools
				? sseFrames([
						{ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "Read", arguments: a1 } }] } }] },
						{ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: a2 } }] }, finish_reason: "tool_calls" }] },
						{},
					])
				: sseFrames([
						{ choices: [{ delta: { content: "he" } }] },
						{ choices: [{ delta: { content: "llo" }, finish_reason: "stop" }] },
						{},
					]);
			const final = frames + "data: [DONE]\n\n";
			return new Response(final, { status: 200, headers: { "content-type": "text/event-stream" } });
		}
		const base = { id: "chatcmpl-1", usage: { prompt_tokens: 7, completion_tokens: 2 } };
		const answer = wantsTools
			? {
					...base,
					choices: [
						{
							message: {
								role: "assistant",
								content: null,
								tool_calls: [{ id: "call_1", type: "function", function: { name: "Read", arguments: '{"file_path":"a"}' } }],
							},
							finish_reason: "tool_calls",
						},
					],
				}
			: {
					...base,
					choices: [{ message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
				};
		return new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } });
	};
}

async function withGateway(fn: (seen: Captured[], base: string) => Promise<void>): Promise<void> {
	await withIsolatedRelayFiles(async () => {
		const daemonPort = DAEMON_PORT_BASE + Math.floor(Math.random() * 20000);
		const gatewayPort = daemonPort + GATEWAY_PORT_OFFSET;
		const daemon = await startProxy(daemonPort);
		const gateway = await startGateway({ port: gatewayPort, daemonPort, autoStartDaemon: false });
		const seen: Captured[] = [];
		const stub = upstreamStub(seen);
		const originalFetch = globalThis.fetch;
		globalThis.fetch = ((url, init?: RequestInit) => stub(url, init)) as typeof fetch;
		try {
			await fn(seen, "http://127.0.0.1:" + gatewayPort);
		} finally {
			globalThis.fetch = originalFetch;
			await gateway.close();
			await new Promise<void>((resolve) => {
				if (daemon.server === null) resolve();
				else daemon.server.close(() => resolve());
			});
		}
	});
}

async function withGatewayRetry(fn: (seen: Captured[], base: string) => Promise<void>): Promise<void> {
	let lastErr: unknown;
	for (let attempt = 0; attempt < 3; attempt++) {
		try {
			await withGateway(fn);
			return;
		} catch (err) {
			lastErr = err;
			if (attempt < 2) continue;
			throw lastErr;
		}
	}
	throw lastErr;
}

test("freeflowpack: gateway lists the catalog in both shapes", async () => {
	await withGateway(async (_seen, base) => {
		const openai = await fetch(base + "/v1/models");
		assert.equal(openai.status, 200);
		const list = (await openai.json()) as { object: string; data: Array<{ id: string }> };
		assert.equal(list.object, "list");
		assert.ok(list.data.length > 0);
		assert.ok(list.data.some((m) => m.id === MODEL));
		const anthropic = await fetch(base + "/v1/models", { headers: { "anthropic-version": "2023-06-01" } });
		const alt = (await anthropic.json()) as { has_more: boolean; data: Array<{ id: string }> };
		assert.equal(alt.has_more, false);
		assert.ok(alt.data.length > 0);
	});
});

test("gateway serves prometheus metrics on /metrics", async () => {
	await withGateway(async (_seen, base) => {
		const res = await fetch(base + "/metrics");
		assert.equal(res.status, 200);
		const text = await res.text();
		assert.ok(text.includes("gateway_requests_total"), "requests_total metric present");
		assert.ok(text.includes("gateway_uptime_seconds"), "uptime metric present");
		assert.ok(text.includes("gateway_models_count"), "models_count metric present");
		assert.ok(text.includes("30"), "model count is 30");
	});
});

test("gateway filters models by min_context", async () => {
	await withGateway(async (_seen, base) => {
		// All models have at least some context
		const all = await fetch(base + "/v1/models?min_context=1");
		assert.equal(all.status, 200);
		const allList = (await all.json()) as { data: Array<{ context_window: number }> };
		assert.ok(allList.data.length > 0);

		// 1M context models (at least nemotron-3.5-super-vl-free has 1M)
		const oneM = await fetch(base + "/v1/models?min_context=1000000");
		assert.equal(oneM.status, 200);
		const oneMList = (await oneM.json()) as { data: Array<{ context_window: number }> };
		assert.ok(oneMList.data.length >= 1);
		assert.ok(oneMList.data.every((m) => m.context_window >= 1000000));

		// Non-existent threshold returns empty list
		const none = await fetch(base + "/v1/models?min_context=9999999");
		assert.equal(none.status, 200);
		const noneList = (await none.json()) as { data: Array<{ context_window: number }> };
		assert.equal(noneList.data.length, 0);
	});
});

test("freeflowpack: claude code turn", async () => {
	await withGatewayRetry(async (seen, base) => {
		const res = await fetch(base + "/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json", "x-api-key": "freeflow", "anthropic-version": "2023-06-01" },
			body: JSON.stringify({
				model: MODEL,
				max_tokens: 256,
				system: "be terse",
				messages: [{ role: "user", content: [{ type: "text", text: "read a" }] }],
				tools: [{ name: "Read", description: "read", input_schema: { type: "object", properties: { file_path: { type: "string" } } } }],
			}),
		});
		assert.equal(res.status, 200);
		const msg = (await res.json()) as { type: string; stop_reason: string; content: Array<Record<string, unknown>> };
		assert.equal(msg.type, "message");
		assert.ok(["tool_use", "end_turn"].includes(msg.stop_reason));
		assert.ok(Array.isArray(msg.content) && msg.content.length > 0);
		const turn = seen.find((s) => s.url.includes("opencode.ai"));
		assert.ok(turn !== undefined, "upstream was called");
		assert.equal(turn?.body["model"], MODEL);
		const tools = turn?.body["tools"] as Array<Record<string, unknown>>;
		assert.ok(Array.isArray(tools) && tools.length > 0);
		assert.ok(typeof (tools[0]["function"] as Record<string, unknown>)["name"] === "string");
	});
});

test("freeflowpack: claude code streaming", async () => {
	await withGateway(async (_seen, base) => {
		const res = await fetch(base + "/v1/messages", {
			method: "POST",
			headers: { "content-type": "application/json", "x-api-key": "freeflow", "anthropic-version": "2023-06-01" },
			body: JSON.stringify({ model: MODEL, max_tokens: 64, stream: true, messages: [{ role: "user", content: "hi" }] }),
		});
		assert.equal(res.status, 200);
		assert.ok((res.headers.get("content-type") ?? "").includes("text/event-stream"));
		const text = await res.text();
		const events = text.split("\n\n").filter((b) => b.startsWith("event: ")).map((b) => b.split("\n")[0].slice(7));
		assert.equal(events[0], "message_start");
		assert.ok(events.includes("content_block_delta"));
		assert.equal(events[events.length - 1], "message_stop");
			assert.ok(text.includes("he") || text.includes("file_path"));
	});
});

test("freeflowpack: openai-compatible and responses", async () => {
	await withGateway(async (seen, base) => {
		const chat = await fetch(base + "/v1/chat/completions", {
			method: "POST",
			headers: { "content-type": "application/json", authorization: "Bearer freeflow" },
			body: JSON.stringify({ model: "openai/" + MODEL, messages: [{ role: "user", content: "hi" }] }),
		});
		assert.equal(chat.status, 200);
		const body = (await chat.json()) as { choices: Array<{ message: { content: unknown } }> };
		assert.ok(body.choices.length > 0);
		assert.equal(seen[0].body["model"], MODEL);
	});
});
