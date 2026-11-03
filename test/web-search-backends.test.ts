/**
 * web.search asks DuckDuckGo's HTML endpoint first and falls back to Bing. Bing answers scripted
 * requests for a multi-word query with results for the FIRST word only ("best Meghalaya tour
 * package…" → dictionary pages for "best"); such an off-topic page is an error, never passed off
 * as results — the model would otherwise keep searching (13 rounds on 2026-11-03).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { webSearch, __setSearchFetcher } from "../src/execution/tools/web-search.ts";

const pad = "x".repeat(1200);
function ddg(results: Array<{ url: string; title: string; snippet: string; ad?: boolean }>): string {
  return `<html><body>${pad}` + results.map((r) => `
    <div class="result results_links results_links_deep web-result${r.ad ? " result--ad" : ""} ">
      <h2 class="result__title"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent(r.url)}&amp;rut=abc">${r.title}</a></h2>
      <a class="result__snippet" href="//duckduckgo.com/l/?uddg=${encodeURIComponent(r.url)}">${r.snippet}</a>
    </div>`).join("") + "</body></html>";
}
function bing(results: Array<{ url: string; title: string; snippet: string }>): string {
  return `<html><body>${pad}` + results.map((r) => `<li class="b_algo"><h2><a href="${r.url}">${r.title}</a></h2><p>${r.snippet}</p></li>`).join("") + "</body></html>";
}

async function run(query: string, route: (url: string) => { status: number; body: string }) {
  const seen: string[] = [];
  const restore = __setSearchFetcher(async (url) => { seen.push(url); return route(url); });
  try {
    return { out: await webSearch.run({ query }, {} as never), seen };
  } finally {
    restore();
  }
}

const Q = "best Meghalaya tour package agency reviews";
const good = [
  { url: "https://www.tripcrafters.com/travel-agents/india/meghalaya", title: "Top <b>Meghalaya</b> Travel Agents", snippet: "Compare <b>Meghalaya</b> tour packages &amp; reviews" },
  { url: "https://www.tripadvisor.in/Attractions-g297628", title: "THE 10 BEST Meghalaya Private Tours (2026)", snippet: "Book tours with reviews" },
];

test("DuckDuckGo is asked first; its redirect links are decoded and ads skipped", async () => {
  const { out, seen } = await run(Q, () => ({ status: 200, body: ddg([{ url: "https://ads.example/x", title: "Ad", snippet: "buy", ad: true }, ...good]) }));
  assert.match(seen[0]!, /^https:\/\/html\.duckduckgo\.com\/html\/\?q=best\+Meghalaya/);
  const data = out.data as { results: { url: string; title: string; snippet: string }[]; engine: string };
  assert.equal(data.engine, "duckduckgo");
  assert.deepEqual(data.results.map((r) => r.url), good.map((g) => g.url));
  assert.equal(data.results[0]!.title, "Top Meghalaya Travel Agents");
  assert.match(data.results[0]!.snippet, /packages & reviews/);
  assert.equal(seen.length, 1, "no fallback needed");
  assert.equal(out.provenance?.origin, "ingested", "results stay untrusted");
});

test("when DuckDuckGo gives nothing usable, Bing is tried", async () => {
  const { __setSearchRetryMs } = await import("../src/execution/tools/web-search.ts");
  const restore = __setSearchRetryMs(1);
  try {
    const { out, seen } = await run(Q, (url) => url.includes("duckduckgo")
      ? { status: 202, body: "<html>challenge</html>" }
      : { status: 200, body: bing(good) });
    assert.deepEqual(seen.map((u) => new URL(u).hostname), ["html.duckduckgo.com", "html.duckduckgo.com", "www.bing.com"], "one polite retry, then Bing");
    assert.equal((out.data as { engine: string }).engine, "bing");
  } finally {
    restore();
  }
});

test("Bing's first-word-only page is rejected as off-topic, not returned as results", async () => {
  const offTopic = [
    { url: "https://www.merriam-webster.com/dictionary/best", title: "BEST Definition &amp; Meaning", snippet: "best: excelling all others" },
    { url: "https://dictionary.cambridge.org/dictionary/english/best", title: "BEST | English meaning", snippet: "of the highest quality" },
  ];
  await assert.rejects(
    run(Q, (url) => url.includes("duckduckgo") ? { status: 200, body: "<html>" + pad + "</html>" } : { status: 200, body: bing(offTopic) }),
    /off-topic|search failed/,
  );
});

test("a short query is not judged off-topic (nothing to compare)", async () => {
  const { out } = await run("weather", (url) => url.includes("duckduckgo") ? { status: 500, body: "" } : { status: 200, body: bing([{ url: "https://w.example", title: "Forecast", snippet: "rain" }]) });
  assert.equal((out.data as { results: unknown[] }).results.length, 1);
});

test("both engines failing is an honest error naming both", async () => {
  await assert.rejects(run(Q, () => ({ status: 503, body: "" })), (e: Error) => /duckduckgo/i.test(e.message) && /bing/i.test(e.message));
});

test("a DuckDuckGo 202 is retried once after a pause, then succeeds", async () => {
  const { __setSearchRetryMs } = await import("../src/execution/tools/web-search.ts");
  const restore = __setSearchRetryMs(1);
  let ddgCalls = 0;
  try {
    const { out } = await run(Q, (url) => {
      if (!url.includes("duckduckgo")) return { status: 500, body: "" };
      ddgCalls++;
      return ddgCalls === 1 ? { status: 202, body: "<html></html>" } : { status: 200, body: ddg(good) };
    });
    assert.equal(ddgCalls, 2);
    assert.equal((out.data as { engine: string }).engine, "duckduckgo");
  } finally {
    restore();
  }
});

test("with BRAVE_SEARCH_API_KEY set, the Brave API is asked first and its key goes only there", async () => {
  process.env.BRAVE_SEARCH_API_KEY = "test-key";
  const headersSeen: Array<{ url: string; headers: Record<string, string> }> = [];
  const restore = __setSearchFetcher(async (url, opts) => {
    headersSeen.push({ url, headers: opts.headers });
    return { status: 200, body: JSON.stringify({ web: { results: [{ title: "Top <strong>Meghalaya</strong> agents", url: "https://agents.example/meghalaya", description: "tour package reviews" }] } }) };
  });
  try {
    const out = await webSearch.run({ query: Q }, {} as never);
    const data = out.data as { engine: string; results: { title: string }[] };
    assert.equal(data.engine, "brave");
    assert.equal(data.results[0]!.title, "Top Meghalaya agents");
    assert.equal(headersSeen.length, 1);
    assert.match(headersSeen[0]!.url, /^https:\/\/api\.search\.brave\.com\//);
    assert.equal(headersSeen[0]!.headers["x-subscription-token"], "test-key");
  } finally {
    restore();
    delete process.env.BRAVE_SEARCH_API_KEY;
  }
});

test("without a Brave key no request goes to Brave", async () => {
  delete process.env.BRAVE_SEARCH_API_KEY;
  const { seen } = await run(Q, () => ({ status: 200, body: ddg(good) }));
  assert.equal(seen.some((u) => u.includes("brave")), false);
});
