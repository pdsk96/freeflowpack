/**
 * Standalone gateway entrypoint.
 *
 *   node src/gateway-main.ts [--port 28181] [--daemon-port 28180]
 *
 * Serves the Anthropic, Chat Completions and Responses dialects on one loopback
 * listener and forwards every turn to the FreeFlowPack daemon (started here when
 * it is not already running). This is what Claude Code, Codex and OpenClaw
 * point their base URL at; the OMP/Pi extension keeps using the daemon directly.
 */

import { gatewayPort, startGateway } from "./gateway/server.ts";
import { defaultGatewayModel, gatewayCatalog } from "./gateway/models.ts";

function flagNumber(name: string): number | undefined {
 const index = process.argv.indexOf(name);
 if (index === -1) return undefined;
 const value = Number(process.argv[index + 1]);
 return Number.isInteger(value) && value > 0 && value <= 65535 ? value : undefined;
}

const port = flagNumber("--port") ?? gatewayPort();
const daemonPort = flagNumber("--daemon-port");

if (process.argv.includes("--help") || process.argv.includes("-h")) {
 const base = `http://127.0.0.1:${port}`;
 console.log(`freeflowpack gateway — serve free models to Claude Code, Codex, and OpenClaw`);
 console.log(`Usage: node src/gateway-main.ts [--port 28181] [--daemon-port 28180]`);
 console.log(`Endpoints:`);
 console.log(`  GET  ${base}/health               — daemon connectivity check`);
 console.log(`  GET  ${base}/metrics              — Prometheus metrics`);
 console.log(`  GET  ${base}/v1/models            — model list (OpenAI format)`);
 console.log(`  GET  ${base}/v1/models?min_context=N  — filter by context window`);
 console.log(`  POST ${base}/v1/chat/completions  — OpenAI Chat Completions (OpenClaw)`);
 console.log(`  POST ${base}/v1/responses         — OpenAI Responses (Codex)`);
 console.log(`  POST ${base}/v1/messages          — Anthropic Messages (Claude Code)`);
 console.log(`  POST ${base}/v1/messages/count_tokens — Anthropic token estimate`);
 process.exit(0);
}
const handle = await startGateway({
 port,
 ...(daemonPort !== undefined ? { daemonPort } : {}),
});

const base = `http://127.0.0.1:${handle.port}`;
const catalog = gatewayCatalog();
const fallback = defaultGatewayModel() ?? "freeflow";
const line = "─".repeat(60);

console.log(line);
console.log(`freeflowpack gateway  ${base}`);
console.log(`models: ${catalog.length}   default: ${fallback}`);
console.log(line);
console.log("Claude Code / OpenClaw (Anthropic):");
console.log(`  export ANTHROPIC_BASE_URL=${base}`);
console.log("  export ANTHROPIC_AUTH_TOKEN=freeflow");
console.log(`  export ANTHROPIC_MODEL=${fallback}`);
console.log("Codex (Responses API):");
console.log(`  base_url = "${base}/v1"   wire_api = "responses"   env_key = "OPENAI_API_KEY"`);
console.log("OpenClaw (OpenAI compatible):");
console.log(`  baseUrl = "${base}/v1"   apiKey = "freeflow"`);
console.log(line);

const shutdown = async (): Promise<void> => {
	 console.error("shutdown: waiting for in-flight requests to finish...");
	 await handle.drain(15_000);
	 await handle.close();
	 process.exit(0);
	};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
