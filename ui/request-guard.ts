import { randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Request authentication for the browser channel. Every caller of this server acts as the
 * operator, so binding to loopback is not enough on its own: any web page the operator visits can
 * send requests to 127.0.0.1, and a DNS-rebound page becomes same-origin with it. Three checks:
 *
 *   • Host must be one this server answers to — defeats DNS rebinding (the page's Host is its own name).
 *   • /api/* must carry the per-launch token, which only the served page knows (a cross-site page
 *     cannot read it, and the custom header forces a CORS preflight this server never grants).
 *   • A POST body must be declared JSON — no form or text/plain "simple" requests.
 */
export const TOKEN_HEADER = "x-alil-token";

export interface GuardConfig {
  token: string;
  allowedHosts: Set<string>;
}

export interface GuardRequest {
  method: string;
  path: string;
  host: string | undefined;
  token: string | undefined;
  contentType: string | undefined;
}

export function newToken(): string {
  return randomBytes(24).toString("hex");
}

/** Host headers this server answers to: loopback names on its port, plus operator-named extras. */
export function allowedHosts(port: number, extra: string[] = []): Set<string> {
  const names = ["localhost", "127.0.0.1", "[::1]", ...extra.map((h) => h.trim().toLowerCase()).filter(Boolean)];
  return new Set(names.flatMap((n) => (n.includes(":") && !n.startsWith("[") ? [n] : [`${n}:${port}`, ...(port === 80 ? [n] : [])])));
}

/** Null when the request may proceed, else the status and reason to refuse it with. */
export function checkRequest(req: GuardRequest, cfg: GuardConfig): { code: number; error: string } | null {
  if (!req.host || !cfg.allowedHosts.has(req.host.toLowerCase())) {
    return { code: 421, error: "unrecognized Host" };
  }
  if (!req.path.startsWith("/api/")) return null; // the page itself (it carries the token)
  if (req.method === "GET" && req.path === "/api/health") return null; // readiness probe; no operator data
  if (!req.token || !sameToken(req.token, cfg.token)) {
    return { code: 403, error: "missing or wrong session token" };
  }
  if (req.method === "POST" && !/^application\/json\b/i.test(req.contentType ?? "")) {
    return { code: 415, error: "POST body must be application/json" };
  }
  return null;
}

function sameToken(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The index page with the session token embedded for the page's own script to send back. */
export function withToken(html: string, token: string): string {
  return html.replace("</head>", `  <meta name="alil-token" content="${token}">\n</head>`);
}
