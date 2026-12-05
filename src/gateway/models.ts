/**
 * Catalog view for the gateway front-end.
 *
 * Three jobs: resolve a client-supplied model alias onto a live catalog id,
 * pick the default when a client asks for a model this package does not carry
 * (Claude Code sends `claude-*` names by default), and render the two model
 * listing shapes clients poll at startup.
 */

import { ALL_MODELS, MODEL_MAP, getModelUpstream, resolveCanonicalModelId } from "../models.ts";
import { getAliveCatalog } from "../catalog.ts";
import type { RegisteredModel } from "../types.ts";

const PREFIXES = [
 "freeflow/",
 "pi-freeflow/",
 "freeflow:",
 "openai/",
 "anthropic/",
 "opencode/",
 "kilo/",
 "kilocode/",
 "cline/",
 "ovh/",
];

/** Live catalog when the daemon has one, reviewed static catalog otherwise. */
export function gatewayCatalog(): RegisteredModel[] {
 const alive = getAliveCatalog();
 if (alive.length > 0) return alive;
 return ALL_MODELS.map((m) => ({ ...m, source: getModelUpstream(m.id) }));
}

/** Catalog id for a requested alias, or null when nothing matches. */
export function resolveGatewayModel(requested: unknown): string | null {
 if (typeof requested !== "string") return null;
 let id = requested.trim();
 if (id === "") return null;
 const lower = id.toLowerCase();
 for (const prefix of PREFIXES) {
  if (lower.startsWith(prefix)) {
   id = id.slice(prefix.length);
   break;
  }
 }
 if (id === "") return null;
 const canonical = resolveCanonicalModelId(id);
 const catalog = gatewayCatalog();
 const exact = (want: string): boolean => catalog.some((m) => m.id === want);
 if (exact(id)) return id;
 if (exact(canonical)) return canonical;
 const loose = id.toLowerCase();
 const fuzzy = catalog.find((m) => m.id.toLowerCase() === loose);
 if (fuzzy !== undefined) return fuzzy.id;
 return MODEL_MAP.has(id) ? id : null;
}

/** First live text model — the fallback for clients that ask for `claude-*`. */
export function defaultGatewayModel(): string | null {
 const catalog = gatewayCatalog();
 const preferred = catalog.find((m) => m.reasoning === true && m.contextWindow >= 200_000);
 return (preferred ?? catalog[0])?.id ?? null;
}

/** OpenAI `/v1/models` body. */
export function openAiModelList(catalog: RegisteredModel[]): Record<string, unknown> {
 return {
  object: "list",
  data: catalog.map((m) => ({
   id: m.id,
   object: "model",
   created: 0,
   owned_by: m.source,
   display_name: m.name,
   context_window: m.contextWindow,
   max_output_tokens: m.maxTokens,
   supports_reasoning: m.reasoning === true,
  })),
 };
}

/** Anthropic `/v1/models` body. */
export function anthropicModelList(catalog: RegisteredModel[]): Record<string, unknown> {
 const ids = catalog.map((m) => ({
  type: "model",
  id: m.id,
  display_name: m.name,
  created_at: "1970-01-01T00:00:00Z",
 }));
 return {
  data: ids,
  has_more: false,
  first_id: catalog[0]?.id ?? null,
  last_id: catalog[catalog.length - 1]?.id ?? null,
 };
}
