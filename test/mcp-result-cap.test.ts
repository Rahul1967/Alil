/**
 * A large MCP result (a crawled page can be 150k chars) is cut to the server's cap before it reaches
 * the model, with a note saying so and how to narrow it; small results pass through untouched.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { McpRegistry, DEFAULT_MAX_RESULT_CHARS } from "../src/execution/mcp/registry.ts";
import { mcpCall } from "../src/execution/tools/mcp-call.ts";
import type { McpTransport, McpToolDef } from "../src/execution/mcp/types.ts";

function registry(text: string, maxResultChars?: number) {
  const def = { server: "crawl4ai", name: "md", description: "page as markdown", inputSchema: {}, readOnlyHint: true } as McpToolDef;
  const t = { connect: async () => {}, connected: () => true, close: async () => {}, listTools: async () => [def], callTool: async () => ({ isError: false, text }) } as unknown as McpTransport;
  return new McpRegistry({ configs: [{ name: "crawl4ai", transport: "stdio", command: "x", ...(maxResultChars ? { maxResultChars } : {}) } as never], transportFactory: () => t });
}
const call = (reg: McpRegistry) => mcpCall.run({ server: "crawl4ai", name: "md", args: {} }, { mcp: { registry: reg } } as never);

test("a result over the cap is cut, flagged, and says how to narrow it", async () => {
  const out = await call(registry("a".repeat(150_000)));
  const data = out.data as { text: string; truncated: boolean; fullChars: number };
  assert.equal(data.truncated, true);
  assert.equal(data.fullChars, 150_000);
  assert.ok(data.text.length < DEFAULT_MAX_RESULT_CHARS + 400);
  assert.match(data.text, /truncated by Alil: showing the first 20000 of 150000/);
  assert.match(out.summary, /cut to 20000/);
  assert.equal(out.provenance?.origin, "ingested", "still untrusted");
});

test("a small result passes through unchanged", async () => {
  const out = await call(registry("short page"));
  assert.deepEqual(out.data, { isError: false, text: "short page" });
});

test("a server can set its own cap", async () => {
  const out = await call(registry("b".repeat(5_000), 1_000));
  assert.match((out.data as { text: string }).text, /first 1000 of 5000/);
});
