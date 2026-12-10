// Descant's chat server as a Cloudflare Worker on the writer's own free account: the same tools, view, door and share
// links as the server on their computer (../src), with their words in their own GitHub repository (GitHubSpace) and
// nothing kept here. Made with one button (README.md, "Your own server in the cloud"); nobody else runs it.
//   /v1/health           whether this is a Descant server
//   /                    what this server is and how a chat connects (no secret, nothing of the writer's)
//   /mcp, /mcp/<key>     MCP for chats, with the server's key (DESCANT_KEY): a Bearer token, or the path's last part
//   /v1/d/<key>          the view's door (the key opens one draft)
//   /s/<token>           a piece the writer shared, read only
//   /descant.css, /fonts/*, /view.html   static files (the editor is the open-source one; no words in it)
// Every request but the static ones goes to one Durable Object, the writer's desk, so changes take turns as they do on
// one computer. It keeps no storage: a desk that starts again reads everything from the repository.
// Settings (wrangler.jsonc vars, and secrets the Deploy button asks for):
//   DESCANT_KEY            secret: the key a chat's connector sends (at least 24 characters)
//   DESCANT_GITHUB_TOKEN   secret: a GitHub token with "Contents: read and write" on the writing repository only
//   DESCANT_GITHUB_REPO    owner/name of that repository (it may be empty; it becomes a Descant writing space)
//   DESCANT_WRITER_NAME, DESCANT_WRITER_EMAIL   who signs each save
//   DESCANT_GITHUB_BRANCH  default main; DESCANT_GITHUB_API only for tests (a stand-in for GitHub's API)
import { DurableObject } from "cloudflare:workers";
import { createHmac } from "node:crypto";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { Drafts } from "../src/drafts.ts";
import { GitHubSpace } from "../src/github-space.ts";
import { DOOR, doorAnswer, homePage, KEY_HEADERS, MIN_KEY, mcpGate, refused, SECRET_HEADERS, SHARE, shareAnswer, type Answer } from "../src/routes.ts";
import { createServer, type ServerOptions } from "../src/server.ts";

export interface Env {
  DESK: DurableObjectNamespace;
  ASSETS: { fetch(request: Request | string): Promise<Response> };
  DESCANT_KEY?: string;
  DESCANT_GITHUB_TOKEN?: string;
  DESCANT_GITHUB_REPO?: string;
  DESCANT_GITHUB_BRANCH?: string;
  DESCANT_GITHUB_API?: string;
  DESCANT_WRITER_NAME?: string;
  DESCANT_WRITER_EMAIL?: string;
}

/** What is missing before this server can hold a writer's words, in the writer's words; null when nothing is. */
export function problemOf(env: Env): string | null {
  if (!env.DESCANT_KEY || env.DESCANT_KEY.length < MIN_KEY) return `Add a key of at least ${MIN_KEY} characters as the secret DESCANT_KEY (in Cloudflare: your Worker, Settings, Variables and Secrets). Your chat sends the same key.`;
  if (!env.DESCANT_GITHUB_REPO || !/^[^/\s]+\/[^/\s]+$/.test(env.DESCANT_GITHUB_REPO)) return "Name the GitHub repository your writing lives in as DESCANT_GITHUB_REPO (owner/name; an empty one is fine).";
  if (!env.DESCANT_GITHUB_TOKEN) return "Add a GitHub token that may read and write that repository's contents as the secret DESCANT_GITHUB_TOKEN.";
  return null;
}

const respond = (a: Answer) => new Response(a.status === 204 ? null : a.body, { status: a.status, headers: a.headers });
const page = (html: string, status = 200) => new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8", ...SECRET_HEADERS, "content-security-policy": "default-src 'none'; style-src 'self' 'unsafe-inline'; font-src 'self'; base-uri 'none'; frame-ancestors 'none'" } });

export class DescantDesk extends DurableObject<Env> {
  private desk: { drafts: Drafts; home: string; view: () => Promise<string> } | null = null;

  private ready(): { drafts: Drafts; home: string; view: () => Promise<string> } {
    if (this.desk) return this.desk;
    const env = this.env;
    const space = new GitHubSpace({ repo: env.DESCANT_GITHUB_REPO!, token: env.DESCANT_GITHUB_TOKEN!, branch: env.DESCANT_GITHUB_BRANCH || "main", ...(env.DESCANT_GITHUB_API ? { api: env.DESCANT_GITHUB_API } : {}) });
    const name = (env.DESCANT_WRITER_NAME || "Writer").replace(/[<>\r\n]/g, "").trim().slice(0, 60) || "Writer";
    const first = (name.split(/\s+/)[0] ?? "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9-]/g, "").slice(0, 24);
    const writer = { key: /^[a-z]/.test(first) ? first : "writer", name, email: (env.DESCANT_WRITER_EMAIL || "writer@example.invalid").replace(/[<>\s]/g, "").slice(0, 120) };
    // Doors outlive this object: their secret comes from the server's key, not from anything kept here.
    const doorSecret = createHmac("sha256", env.DESCANT_KEY!).update("descant door").digest("hex");
    let view: Promise<string> | null = null;
    this.desk = {
      drafts: new Drafts(space, writer, { doorSecret }),
      home: `https://github.com/${env.DESCANT_GITHUB_REPO}.git`,
      view: () => (view ??= env.ASSETS.fetch("https://assets.invalid/view.html").then((r) => r.text())),
    };
    return this.desk;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const desk = this.ready();
    const opts: ServerOptions = { drafts: desk.drafts, where: desk.home.replace(/\.git$/, ""), view: desk.view, doorOrigin: url.origin, home: desk.home, reachable: true };
    const door = DOOR.exec(url.pathname);
    if (door) return respond(await doorAnswer(opts, door[1]!, request.method, request.method === "POST" ? await request.text() : null, undefined, !!door[2]));
    const shared = SHARE.exec(url.pathname);
    if (shared) return respond(await shareAnswer(desk.drafts, shared[1]!, request.method));
    // /mcp: the Worker let it through with the key. Stateless, as on the writer's computer: one server per request.
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
    const server = createServer(opts);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    const plain = new Request(new URL("/mcp", url.origin), { method: "POST", headers: request.headers, body: await request.text() });
    return transport.handleRequest(plain);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/v1/health") return Response.json({ descant: true, ready: !problemOf(env) }, { headers: { "cache-control": "no-store" } });
    const problem = problemOf(env);
    if (request.method === "GET" && url.pathname === "/") return page(homePage(url.origin, problem));
    if (problem) return new Response(problem, { status: 503, headers: { "content-type": "text/plain; charset=utf-8", ...SECRET_HEADERS } });
    const gate = mcpGate(url.pathname, KEY_HEADERS.map((h) => request.headers.get(h)), env.DESCANT_KEY);
    if (gate === "refuse") return respond(refused());
    // A page on another site must not reach the writer's words through their browser: chats call /mcp from their own
    // servers, with no Origin.
    const origin = request.headers.get("origin");
    if (gate === "pass" && origin && origin !== url.origin) return new Response("Not from this server's own pages.", { status: 403 });
    if (gate === "pass" || DOOR.test(url.pathname) || SHARE.test(url.pathname)) return env.DESK.get(env.DESK.idFromName("desk")).fetch(request);
    return new Response("Not found.", { status: 404 });
  },
};
