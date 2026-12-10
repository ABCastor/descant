// What a Descant server answers besides MCP, as plain functions of the request, so the local server (http.ts, Node) and
// a server on the writer's own cloud account (cloud/worker.ts, a Cloudflare Worker) answer the same way:
//   the view's door      /v1/d/<key>    GET reads the draft, POST {tool, arguments} runs one of the view's calls
//                        /v1/d/<key>/versions reads and records passage versions for that same draft
//   a shared piece       /s/<token>     GET, the piece read-only
//   the server's key     /mcp needs DESCANT_KEY when the server has one: "Authorization: Bearer <key>", or /mcp/<key>
//                                       for a chat whose connector form has no field for a key
// No Node API here.
import { z } from "zod";
import type { Desk } from "./desk.ts";
import { sharePage } from "./share.ts";
import { VIEW_SHAPES, versionResponse, viewCalls, type ServerOptions, type ViewTool } from "./server.ts";

export const DOOR = /^\/v1\/d\/([A-Za-z0-9._-]{1,200})(\/versions)?$/;
export const SHARE = /^\/s\/([A-Za-z0-9_-]{22})$/;
export const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "content-type", "access-control-max-age": "600", "access-control-allow-private-network": "true" };
export const SECRET_HEADERS = { "cache-control": "no-store", "referrer-policy": "no-referrer", "x-robots-tag": "noindex, nofollow, noarchive", "x-content-type-options": "nosniff" };
export const PAGE_CSP = "default-src 'none'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; form-action 'none'; base-uri 'none'; frame-ancestors 'none'";
/** The shortest key a server on the internet takes: anything shorter is guessable over time. */
export const MIN_KEY = 24;

export interface Answer {
  status: number;
  body: string;
  headers: Record<string, string>;
}
const jsonAnswer = (status: number, body: unknown, headers: Record<string, string> = {}): Answer =>
  ({ status, body: JSON.stringify(body), headers: { "content-type": "application/json; charset=utf-8", ...SECRET_HEADERS, ...headers } });

/** Equal strings, compared in time that does not depend on where they differ. */
export function sameKey(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
}

/** The request headers a key may come in: the ones Claude's "API key" sign-in offers (Send as). */
export const KEY_HEADERS = ["authorization", "x-api-key", "x-auth-token"] as const;

/**
 * Is this an MCP request, and may it pass? `path` is the URL's path; `creds` the values of KEY_HEADERS (or the
 * Authorization header alone). With no key set every /mcp request passes (a server only this computer reaches). With
 * one, the key must come in one of those headers, with or without "Bearer ", or as the path's last part (/mcp/<key>);
 * a wrong or missing key is refused.
 */
export function mcpGate(path: string, creds: string | null | undefined | readonly (string | null | undefined)[], key: string | null | undefined): "pass" | "refuse" | "not-mcp" {
  if (path !== "/mcp" && !path.startsWith("/mcp/")) return "not-mcp";
  if (!key) return path === "/mcp" ? "pass" : "not-mcp";
  const inPath = path.startsWith("/mcp/") ? decodeURIComponent(path.slice(5)) : "";
  if (inPath && sameKey(inPath, key)) return "pass";
  const given = (Array.isArray(creds) ? creds : [creds]).map((v) => String(v || "").trim().replace(/^Bearer\s+/i, "").trim());
  return given.some((v) => v && sameKey(v, key)) ? "pass" : "refuse";
}

/** The answer to a refused MCP request: 401, naming the kind of key wanted, never the key. */
export const refused = (): Answer => ({ status: 401, body: "This Descant server needs its key: send it as Authorization: Bearer <key> (or in X-API-Key), or end the address with /mcp/<key>.", headers: { "content-type": "text/plain; charset=utf-8", "www-authenticate": 'Bearer realm="descant"', ...SECRET_HEADERS } });

/**
 * The view's door. `key` is the door key from the path; `body` the POST body's text (null for GET). The key opens that
 * one draft; any origin may knock, because a chat's frame has its own origin or none, and no cookie is ever read.
 */
export async function doorAnswer(opts: ServerOptions, key: string, method: string, body: string | null, allowWrite: (key: string) => boolean = () => true, versions = false): Promise<Answer> {
  if (method === "OPTIONS") return { status: 204, body: "", headers: CORS };
  const id = opts.drafts.fromDoor(key);
  if (!id) return jsonAnswer(404, { error: "No draft has that door." }, CORS);
  if (versions) {
    let action: Record<string, unknown> | null = null;
    if (method === "POST") {
      if (!allowWrite(key)) return jsonAnswer(429, { error: "Too many saves; wait a little." }, CORS);
      try {
        const parsed: unknown = JSON.parse(body ?? "");
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
        action = parsed as Record<string, unknown>;
      } catch {
        return jsonAnswer(400, { error: "Send one passage version action as JSON." }, CORS);
      }
    } else if (method !== "GET") return { status: 405, body: "", headers: { allow: "GET, POST, OPTIONS", ...CORS } };
    const r = await versionResponse(opts.drafts, id, action);
    return jsonAnswer(r.status, r.body, CORS);
  }
  let tool: ViewTool = "read_draft", args: Record<string, unknown> = {};
  if (method === "POST") {
    try {
      const parsed = JSON.parse(body ?? "") as { tool?: string; arguments?: Record<string, unknown> };
      if (!parsed.tool || !(parsed.tool in VIEW_SHAPES)) return jsonAnswer(400, { error: "Not a call this door takes." }, CORS);
      tool = parsed.tool as ViewTool;
      args = parsed.arguments ?? {};
    } catch {
      return jsonAnswer(400, { error: "Not JSON." }, CORS);
    }
    if (tool !== "read_draft" && !allowWrite(key)) return jsonAnswer(429, { error: "Too many saves; wait a little." }, CORS);
  } else if (method !== "GET") return { status: 405, body: "", headers: { allow: "GET, POST, OPTIONS", ...CORS } };
  const parsed = z.object(VIEW_SHAPES[tool]).safeParse({ ...args, draft_id: id });
  if (!parsed.success) return jsonAnswer(400, { error: "Those arguments do not fit " + tool + "." }, CORS);
  return jsonAnswer(200, await viewCalls(opts)[tool](parsed.data), CORS);
}

/** A shared piece, read only: its page while it is shared, the same "not shared" for a wrong, unknown or stopped link. */
export async function shareAnswer(drafts: Desk, token: string, method: string): Promise<Answer> {
  if (method !== "GET" && method !== "HEAD") return { status: 405, body: "Read only.", headers: { allow: "GET, HEAD", "content-type": "text/plain; charset=utf-8" } };
  const d = drafts.fromShare ? await drafts.fromShare(token) : null;
  if (!d) return { status: 404, body: "This piece is not shared (or no longer).", headers: { "content-type": "text/plain; charset=utf-8", ...SECRET_HEADERS } };
  return { status: 200, body: sharePage(d.title, d.markdown), headers: { "content-type": "text/html; charset=utf-8", ...SECRET_HEADERS, "content-security-policy": PAGE_CSP } };
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/**
 * The server's front page: what it is and how a chat connects, for the writer who just made it. It names no secret and
 * nothing of the writer's (not their home, not their pieces); `problem` says what is missing before it can work.
 */
export function homePage(origin: string, problem: string | null, words = "Your words live in your git home, and this server keeps no copy of its own."): string {
  const body = problem
    ? `<h1>Not ready yet</h1><p class="lead">${esc(problem)}</p>`
    : `<h1>Your Descant server</h1>
<p class="lead">It is running. ${esc(words)}</p>
<p>To use it in a chat, add a connector (in Claude: Customize, Connectors, Add custom connector; in ChatGPT on the web: Plugins, Add custom MCP server) with this address:</p>
<p><code>${esc(origin)}/mcp/</code><em>your key</em></p>
<p>Your key is the one you chose when you set this server up (DESCANT_KEY). Where the chat offers an "API key" sign-in, you can give the address <code>${esc(origin)}/mcp</code> and the key there instead.</p>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark"><meta name="robots" content="noindex, nofollow"><meta name="referrer" content="no-referrer"><title>Descant</title>
<link rel="stylesheet" href="/descant.css">
<style>body.auth .brand .name { display: inline-flex; align-items: center; min-height: 44px; color: var(--ink); font-family: Word, Georgia, serif; font-weight: 560; font-size: 22px; letter-spacing: -.02em; }
body.auth .brand .ast { color: var(--human); margin-left: 1px; } body.auth main code { overflow-wrap: anywhere; }</style></head>
<body class="auth"><header class="brand"><span class="name">Descant<span class="ast">*</span></span></header>
<main>${body}</main></body></html>`;
}
