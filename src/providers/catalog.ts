import type { ModelSpec } from "./types.ts";

/**
 * The model catalog. Plain data — edit this to add/remove models.
 * Pricing is Anthropic first-party list price per million tokens (2026-09). Bedrock bills
 * separately; first-party rates stand in for it so the per-turn cost guard can actually trip.
 */
export const CATALOG: readonly ModelSpec[] = [
  {
    id: "claude-fable-5",
    provider: "anthropic",
    displayName: "Claude Fable 5",
    contextWindow: 200_000,
    maxOutputTokens: 64_000,
    pricing: { inputPerMTok: 10, outputPerMTok: 50 },
    capabilities: { tools: true, streaming: true, vision: true, promptCache: true },
  },
  {
    id: "claude-opus-4-8",
    provider: "anthropic",
    displayName: "Claude Opus 4.8",
    contextWindow: 200_000,
    maxOutputTokens: 32_000,
    pricing: { inputPerMTok: 5, outputPerMTok: 25 },
    capabilities: { tools: true, streaming: true, vision: true, promptCache: true },
  },
  {
    id: "claude-haiku-4-5-20251001",
    provider: "anthropic",
    displayName: "Claude Haiku 4.5",
    contextWindow: 200_000,
    maxOutputTokens: 32_000,
    pricing: { inputPerMTok: 1, outputPerMTok: 5 },
    capabilities: { tools: true, streaming: true, vision: false, promptCache: true },
  },

  // ─── Bedrock (Converse API, IAM auth) ───
  // Verified ACTIVE as a global cross-region inference profile.
  {
    id: "global.anthropic.claude-sonnet-5",
    provider: "bedrock",
    displayName: "Claude Sonnet 5 (Bedrock)",
    contextWindow: 200_000,
    maxOutputTokens: 8_192,
    pricing: { inputPerMTok: 2, outputPerMTok: 10 },
    capabilities: { tools: true, streaming: true, vision: true, promptCache: true },
  },
  // Claude Sonnet 5.5 — successor to Sonnet 5 at the same list price ($2 / $10 per MTok; cache
  // reads $0.10). Limits kept equal to the Sonnet 5 entry so switching changes the model, not the
  // turn budgets. Alil sends no temperature/top_p (Sonnet 5.5 rejects non-default sampling) and no
  // thinking config (it runs adaptive by default).
  {
    id: "global.anthropic.claude-sonnet-5-5",
    provider: "bedrock",
    displayName: "Claude Sonnet 5.5 (Bedrock)",
    contextWindow: 200_000,
    maxOutputTokens: 8_192,
    pricing: { inputPerMTok: 2, outputPerMTok: 10, cacheReadPerMTok: 0.1 },
    capabilities: { tools: true, streaming: true, vision: true, promptCache: true },
  },
];

export function getModel(id: string): ModelSpec | undefined {
  return CATALOG.find((m) => m.id === id);
}
