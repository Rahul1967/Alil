import type {
  Provider,
  ModelInvocation,
  ModelResponse,
  ModelSpec,
  ModelToolCall,
  StopReason,
} from "./types.ts";
import { ProviderError } from "./types.ts";
import { networkDetail, isRetryableStatus, parseRetryAfter } from "../reliability/transient.ts";
import { sanitizeToolName, buildNameMap, canonicalName } from "./tool-names.ts";

const MESSAGES_URL = "https://api.anthropic.com/v1/messages";
const API_VERSION = "2023-06-01";

/**
 * Anthropic provider — dependency-free `fetch` against the Messages API.
 * Streaming is deferred (v1); see TODO below.
 */
export class AnthropicProvider implements Provider {
  readonly name = "anthropic";
  readonly #apiKey: string;

  constructor(apiKey: string = process.env.ANTHROPIC_API_KEY ?? "") {
    this.#apiKey = apiKey;
  }

  supports(modelId: string): boolean {
    return modelId.startsWith("claude-");
  }

  async invoke(inv: ModelInvocation, spec: ModelSpec, signal?: AbortSignal): Promise<ModelResponse> {
    if (!this.#apiKey) {
      throw new ProviderError("ANTHROPIC_API_KEY is not set", false);
    }

    // Cache breakpoints (3 of the 4 allowed): tools, system, and the last message block.
    const cache = inv.cache === true && spec.capabilities.promptCache === true;
    const ephemeral = cache ? { cache_control: { type: "ephemeral" } } : {};
    const messages = toAnthropicMessages(inv, spec.capabilities.vision);
    if (cache) markLastBlock(messages);
    const tools = (inv.tools ?? []).map((t, i, all) => ({
      name: sanitizeToolName(t.name),
      description: t.description,
      input_schema: t.parameters,
      ...(i === all.length - 1 ? ephemeral : {}),
    }));
    const body = {
      model: inv.model,
      max_tokens: inv.maxOutputTokens ?? spec.maxOutputTokens,
      ...(inv.system ? { system: cache ? [{ type: "text", text: inv.system, ...ephemeral }] : inv.system } : {}),
      ...(inv.temperature !== undefined ? { temperature: inv.temperature } : {}),
      messages,
      ...(tools.length > 0 ? { tools } : {}),
      // TODO(streaming): set stream:true and consume SSE once the loop supports partials.
    };

    let res: Response;
    try {
      res = await fetch(MESSAGES_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": this.#apiKey,
          "anthropic-version": API_VERSION,
        },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      });
    } catch (err) {
      // Abort is caller-initiated cancellation — terminal for the turn, never retried.
      if (signal?.aborted || (err as { name?: string }).name === "AbortError") {
        throw new ProviderError("anthropic request aborted", false);
      }
      // Network-level failure (DNS, connection reset) — transient, retryable.
      throw new ProviderError(`can't reach the Anthropic API (network: ${networkDetail(err) ?? "error"}): ${String(err)}`, true, undefined, "NetworkError");
    }

    if (!res.ok) {
      // 408/409/429/5xx (incl. 529 overloaded) are transient; other 4xx are terminal (bad
      // request, auth). The server's retry-after is honoured by the loop; the request id goes in
      // the message so a persistent failure can be reported with it.
      const detail = await safeText(res);
      const retryAfterMs = parseRetryAfter(res.headers?.get?.("retry-after"));
      const requestId = res.headers?.get?.("request-id") ?? undefined;
      throw new ProviderError(`anthropic ${res.status}: ${detail}`, isRetryableStatus(res.status), res.status, undefined, {
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        ...(requestId ? { requestId } : {}),
      });
    }

    const json = (await res.json()) as AnthropicResponse;
    const requestId = res.headers?.get?.("request-id"); // tolerate minimal fetch stubs
    return { ...mapResponse(json, buildNameMap(inv.tools)), ...(requestId ? { requestId } : {}) };
  }
}

// ─── request mapping ───
interface AnthropicMsg {
  role: "user" | "assistant";
  content: unknown;
}

function toAnthropicMessages(inv: ModelInvocation, vision: boolean): AnthropicMsg[] {
  return inv.messages.map((m): AnthropicMsg => {
    if (m.role === "tool") {
      // A turn's results are already one message; map its blocks 1:1. A result carrying images
      // (from a vision read tool) emits native image blocks BEFORE its text — Anthropic performs
      // best image-then-text — but only when the target model is vision-capable; otherwise the
      // bytes are dropped and the text placeholder stands so a non-vision model degrades cleanly.
      return {
        role: "user",
        content: (m.toolResults ?? []).map((r) => {
          const hasImages = vision && (r.images?.length ?? 0) > 0;
          if (!hasImages) {
            return { type: "tool_result", tool_use_id: r.toolCallId, content: r.content, ...(r.isError ? { is_error: true } : {}) };
          }
          const blocks: unknown[] = [];
          for (const img of r.images ?? []) {
            blocks.push({
              type: "image",
              source: { type: "base64", media_type: img.mediaType, data: img.data },
            });
          }
          blocks.push({ type: "text", text: r.content });
          return { type: "tool_result", tool_use_id: r.toolCallId, content: blocks, ...(r.isError ? { is_error: true } : {}) };
        }),
      };
    }
    if (m.role === "assistant") {
      const blocks: unknown[] = [];
      if (m.content) blocks.push({ type: "text", text: m.content });
      for (const tc of m.toolCalls ?? []) {
        blocks.push({ type: "tool_use", id: tc.id, name: sanitizeToolName(tc.tool), input: tc.args });
      }
      return { role: "assistant", content: blocks };
    }
    return { role: "user", content: m.content ?? "" };
  });
}

/** Put a cache breakpoint on the final content block of the last message (string → block). */
function markLastBlock(messages: AnthropicMsg[]): void {
  const last = messages.at(-1);
  if (!last) return;
  if (typeof last.content === "string") last.content = [{ type: "text", text: last.content }];
  const blocks = last.content as Array<Record<string, unknown>>;
  const end = blocks.at(-1);
  if (end) end["cache_control"] = { type: "ephemeral" };
}

// ─── response mapping ───
interface AnthropicResponse {
  content?: Array<
    | { type: "text"; text: string }
    | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  >;
  stop_reason?: string;
  usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
}

function mapResponse(json: AnthropicResponse, names: Map<string, string>): ModelResponse {
  let text: string | undefined;
  const toolCalls: ModelToolCall[] = [];

  for (const block of json.content ?? []) {
    if (block.type === "text") {
      text = (text ?? "") + block.text;
    } else if (block.type === "tool_use") {
      toolCalls.push({ id: block.id, tool: canonicalName(names, block.name), args: block.input ?? {} });
    }
  }

  return {
    ...(text !== undefined ? { text } : {}),
    toolCalls,
    stopReason: mapStop(json.stop_reason, toolCalls.length > 0),
    ...(json.stop_reason ? { rawStopReason: json.stop_reason } : {}),
    usage: {
      inputTokens: json.usage?.input_tokens ?? 0,
      outputTokens: json.usage?.output_tokens ?? 0,
      ...(json.usage?.cache_read_input_tokens !== undefined ? { cacheReadTokens: json.usage.cache_read_input_tokens } : {}),
      ...(json.usage?.cache_creation_input_tokens !== undefined ? { cacheWriteTokens: json.usage.cache_creation_input_tokens } : {}),
    },
  };
}

function mapStop(reason: string | undefined, hasTools: boolean): StopReason {
  if (reason === "refusal") return "refusal";
  if (reason === "model_context_window_exceeded") return "context_overflow";
  if (reason === "max_tokens") return "max_tokens"; // a cut-off tool call is never run
  if (reason === "tool_use" || hasTools) return "tool_use";
  return "end"; // end_turn, stop_sequence, pause_turn (no server tools are used)
}

async function safeText(res: Response): Promise<string> {
  try {
    return (await res.text()).slice(0, 500);
  } catch {
    return "<no body>";
  }
}
