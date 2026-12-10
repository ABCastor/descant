// Descant's chat server over HTTP: POST /mcp, stateless, each request answered as JSON (no sessions, no stream), as
// Borgo's remote server is. Besides MCP it serves:
//   /v1/d/<key>            the view's door: GET reads the draft, POST {tool, arguments} runs one of the view's calls.
//                          The key opens that one draft; any origin may use it (a chat's frame has its own, or none),
//                          so no cookie or ambient right is ever read here.
//   /d/<key>               private-link drafts only: the link's page, to keep the draft for good
//   /d/<key>/folder.zip    the draft's whole folder, history included
//   /d/<key>/home          POST {url, username?, token?}: push the folder to a git home
//   /s/<token>             a piece its writer shared, read only (a writer's space; see share.ts)
//   /                      what this server is and how a chat connects to it (no secret, nothing of the writer's)
//   /standin               on this computer only: a page that shows the real view the way a chat does
//   /v1/health             whether this is a Descant server, and for which space
//   node src/http.ts [--port 8797] [--keeper]
// It answers on 127.0.0.1. Behind a TLS proxy on the internet, DESCANT_PUBLIC_URL names its https origin; that host
// is then answered too, and is the origin of every door. Such a server is the writer's own and holds their words, so it
// takes MCP requests only with its key (DESCANT_KEY; routes.ts says how a chat sends it) and will not start without
// one. See README.md, "Your own server".
import { createHash } from "node:crypto";
import { createServer as createHttp, type IncomingMessage, type ServerResponse } from "node:http";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { fromEnv, PACKAGE_DIR, viewFromFile } from "./config.ts";
import { GitFolderSpace } from "./git-space.ts";
import { HubDesk } from "./hub-desk.ts";
import type { Desk } from "./desk.ts";
import { LinkDrafts, NoSuchLink } from "./links.ts";
import { CORS, DOOR, doorAnswer, homePage, KEY_HEADERS, MIN_KEY, mcpGate, refused, SECRET_HEADERS, SHARE, shareAnswer, type Answer } from "./routes.ts";
import { createServer } from "./server.ts";

export const MAX_BODY = 1_000_000;

export interface Limits {
  /** Requests per minute from one address (every route). */
  perMinute: number;
  /** New drafts per hour from one address (private links only). */
  newPerHour: number;
  /** Writes per minute through one door. */
  doorWritesPerMinute: number;
}
export const DEFAULT_LIMITS: Limits = { perMinute: 600, newPerHour: 120, doorWritesPerMinute: 240 };

/** A count per key over a sliding window: take() says whether one more fits. */
export class Window {
  private readonly hits = new Map<string, number[]>();
  private readonly ms: number;
  constructor(ms: number) {
    this.ms = ms;
  }
  take(key: string, limit: number, now = Date.now()): boolean {
    const list = (this.hits.get(key) ?? []).filter((t) => now - t < this.ms);
    if (list.length >= limit) {
      this.hits.set(key, list);
      return false;
    }
    list.push(now);
    this.hits.set(key, list);
    if (this.hits.size > 50_000) for (const [k, v] of this.hits) if (!v.length || now - v[v.length - 1]! > this.ms) this.hits.delete(k);
    return true;
  }
}

export interface HandlerOptions {
  drafts: Desk;
  where: string;
  view: () => string;
  /** This server's own origin as views reach it (its door): http://127.0.0.1:<port>, or the public https one. */
  doorOrigin?: string;
  limits?: Partial<Limits>;
  /** Behind a proxy: read the client's address from X-Forwarded-For. */
  trustProxy?: boolean;
  /** Called on every request (the keeper's idle clock). */
  onRequest?: () => void;
  /** The key MCP requests must carry (DESCANT_KEY), or none for a server only this computer reaches. */
  key?: string | null;
  /** The space's git home URL, for a shared piece's forge link. */
  home?: string | null;
}

const LOOPBACK = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;
const LOCAL_ORIGIN = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;
const LINK = /^\/d\/([A-Za-z0-9_-]{32})(\/folder\.zip|\/home)?$/;
const send = (res: ServerResponse, a: Answer) => void res.writeHead(a.status, a.headers).end(a.body);

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...SECRET_HEADERS, ...headers }).end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) return null;
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/* The link's page wears Descant's own pages' look (the sign-in pages of K1-A: Folio paper and ink, Newsreader titles,
   one 440 px column under the name), from their stylesheet and fonts, served here as they are there. */
const SITE_DIR = join(PACKAGE_DIR, "..", "reviewers", "public");
const SITE_FILES: Record<string, { file: string; type: string }> = {
  "/descant.css": { file: "descant.css", type: "text/css; charset=utf-8" },
  "/fonts/newsreader.woff2": { file: "fonts/newsreader.woff2", type: "font/woff2" },
  "/fonts/literata.woff2": { file: "fonts/literata.woff2", type: "font/woff2" },
};
const siteCache = new Map<string, Buffer | null>();
function siteFile(path: string): Buffer | null {
  if (!siteCache.has(path)) {
    let bytes: Buffer | null = null;
    try { bytes = readFileSync(join(SITE_DIR, SITE_FILES[path]!.file)); } catch { /* the page still reads, in the system's faces */ }
    siteCache.set(path, bytes);
  }
  return siteCache.get(path)!;
}

/** A day as Descant writes one: "29 Dec", with the year only when it is not this one. */
export function dayWords(at: number, now = Date.now()): string {
  const d = new Date(at), months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${d.getUTCDate()} ${months[d.getUTCMonth()]}${d.getUTCFullYear() === new Date(now).getUTCFullYear() ? "" : " " + d.getUTCFullYear()}`;
}

/** The link's page: what the draft is, how long it stays, and the two ways to keep it. The first screen speaks a
 *  writer's words; a git home's address and access key are asked for only once the writer chooses to send it there. */
export function linkPage(path: string, title: string, words: number, expires: number, days: number): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark"><meta name="theme-color" content="#F7F4EC" media="(prefers-color-scheme: light)"><meta name="theme-color" content="#000000" media="(prefers-color-scheme: dark)">
<meta name="robots" content="noindex, nofollow"><meta name="referrer" content="no-referrer"><title>${esc(title)} · Descant</title>
<link rel="stylesheet" href="/descant.css">
<style>
body.auth .brand .name { display: inline-flex; align-items: center; min-height: 44px; color: var(--ink); font-family: Word, Georgia, serif; font-weight: 560; font-size: 22px; letter-spacing: -.02em; }
body.auth .brand .ast { color: var(--human); margin-left: 1px; }
body.auth h1 { overflow-wrap: anywhere; }
/* The stylesheet draws text, email, password and number fields; an address field is drawn the same. */
body.auth .stack input[type="url"] { font: inherit; color: var(--ink); background: var(--surface); border: 1px solid var(--rule); border-radius: 6px; }
.keep { display: grid; gap: 12px; }
.keep a.primary { display: flex; align-items: center; justify-content: center; min-height: 48px; margin: 0; padding: 0 16px; border-radius: 999px; background: var(--ink); color: var(--paper); font-size: 16px; font-weight: 500; text-decoration: none; }
.keep a.primary:active { background: var(--wash); color: var(--ink); }
.keep button.quiet-button { justify-self: stretch; min-height: 48px; font-size: 16px; color: var(--ink); background: transparent; border-color: var(--rule); }
.keep button.quiet-button[aria-expanded="true"] { background: var(--wash); border-color: var(--wash); }
.note { margin: 0 0 12px; color: var(--ink-2); font-size: 14px; }
#home { margin-top: 12px; }
#home label small { color: var(--ink-3); font-size: 13px; }
#said { min-height: 1.55em; margin: 0; color: var(--ink-2); }
#said[data-state="sent"] { color: var(--ink); }
#said[data-state="refused"] { color: var(--err); }
</style></head>
<body class="auth"><header class="brand"><span class="name">Descant<span class="ast">*</span></span></header>
<main>
<h1>${esc(title)}</h1>
<p class="lead">${words} ${words === 1 ? "word" : "words"}. Anyone with this link can open and change this draft. It is kept until ${dayWords(expires)}, and each opening keeps it ${days} days more.</p>
<div class="keep">
<a class="primary" href="${esc(path)}/folder.zip" download>Download the folder</a>
<p class="note">Your text, every version and every comment, as plain files you can open anywhere.</p>
<button type="button" class="quiet-button" id="to-home" aria-expanded="false" aria-controls="home">Send it to a git home</button>
<p class="note">A git home is a place online that keeps every version of your writing, on a site you choose.</p>
</div>
<form id="home" class="stack" hidden aria-label="Send it to a git home">
<p class="note">Make an empty project there first. Then paste its address and an access key from that site; the key is used for this one send and kept nowhere.</p>
<label>Address of the empty project <input name="url" type="url" required inputmode="url" placeholder="https://…/you/my-essay.git" autocomplete="off" autocapitalize="off" spellcheck="false"></label>
<label><span>User name <small>(if the site asks for one)</small></span><input name="username" autocomplete="off" autocapitalize="off" spellcheck="false"></label>
<label><span>Access key <small>(some sites call it a token)</small></span><input name="token" type="password" autocomplete="off"></label>
<button type="submit">Send it there</button>
<p id="said" role="status" aria-live="polite"></p>
</form>
</main>
<script>
const form = document.getElementById("home"), open = document.getElementById("to-home"), said = document.getElementById("said");
open.addEventListener("click", () => { form.hidden = false; open.setAttribute("aria-expanded", "true"); form.querySelector("input").focus(); form.scrollIntoView({ block: "nearest", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" }); });
form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const send = form.querySelector("button[type=submit]");
  send.disabled = true; send.setAttribute("aria-busy", "true"); send.textContent = "Sending…"; said.dataset.state = ""; said.textContent = "";
  try {
    const r = await fetch(location.pathname.replace(/\\/$/, "") + "/home", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(Object.fromEntries(new FormData(form))) });
    const d = await r.json();
    said.dataset.state = r.ok ? "sent" : "refused";
    said.textContent = r.ok ? "Sent. Your git home has this draft with every version." : d.error;
  } catch { said.dataset.state = "refused"; said.textContent = "Could not send it; nothing changed. Try again in a moment."; }
  send.disabled = false; send.removeAttribute("aria-busy"); send.textContent = "Send it there";
});
</script>
</body></html>`;
}

/**
 * Why this server must not start as configured, or null. A server on the internet that holds a writer's space needs a
 * key long enough not to be guessed; one that serves drafts with no account (DESCANT_LINKS) is open by its owner's
 * choice, with or without a key.
 */
export function serverProblem(c: { publicUrl: string | null; key: string | null; links: boolean }): string | null {
  if (!c.publicUrl || c.links) return null;
  if (!c.key) return "This server answers on the internet (DESCANT_PUBLIC_URL) and holds your writing: set DESCANT_KEY to a key of at least " + MIN_KEY + " characters, then give the same key to your chat's connector.";
  if (c.key.length < MIN_KEY) return `DESCANT_KEY is too short to keep your writing yours: use at least ${MIN_KEY} characters.`;
  return null;
}

const homeBody = z.object({ url: z.string().min(1).max(2000), username: z.string().max(200).optional(), token: z.string().max(4000).optional() });

/** The handler, answering 500 instead of throwing: one bad request never ends the server (or the keeper). */
export function safe(h: (req: IncomingMessage, res: ServerResponse) => Promise<void>, onError: (e: unknown) => void = () => {}) {
  return (req: IncomingMessage, res: ServerResponse) => {
    h(req, res).catch((e) => {
      onError(e);
      try {
        if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
        res.end("The server could not do that.");
      } catch { /* the connection is gone */ }
    });
  };
}

export function handler(opts: HandlerOptions) {
  const limits = { ...DEFAULT_LIMITS, ...opts.limits };
  const perMinute = new Window(60_000), perHour = new Window(3_600_000), doorWrites = new Window(60_000);
  const publicHost = opts.doorOrigin && !LOCAL_ORIGIN.test(opts.doorOrigin) ? new URL(opts.doorOrigin).host : null;
  const spaceId = createHash("sha256").update(opts.drafts instanceof HubDesk ? opts.drafts.keeperIdentity : opts.where).digest("hex").slice(0, 16);
  const links = opts.drafts instanceof LinkDrafts ? opts.drafts : null;
  const serverOpts = { drafts: opts.drafts, where: opts.where, view: opts.view, doorOrigin: opts.doorOrigin, home: opts.home ?? null };

  return async (req: IncomingMessage, res: ServerResponse) => {
    opts.onRequest?.();
    const url = new URL(req.url || "/", "http://127.0.0.1");
    // Whether this is a Descant server: answered whatever the host name, as a platform's health check asks it.
    if (req.method === "GET" && url.pathname === "/v1/health") return json(res, 200, { descant: true, space: spaceId, links: !!links, ...(LOOPBACK.test(String(req.headers.host || "")) ? { pid: process.pid } : {}) });
    const host = String(req.headers.host || "");
    const local = LOOPBACK.test(host);
    if (!local && host !== publicHost) return void res.writeHead(403).end("Not a host this server answers.");
    const ip = (opts.trustProxy && String(req.headers["x-forwarded-for"] || "").split(",")[0]!.trim()) || req.socket.remoteAddress || "?";
    if (!perMinute.take(ip, limits.perMinute)) return void res.writeHead(429, { "retry-after": "30" }).end("Too many requests; wait a little.");
    const origin = req.headers.origin;

    // ---- the view's door: any origin, the key is the right ----------------------------------------------------
    const door = DOOR.exec(url.pathname);
    if (door) {
      let body: string | null = null;
      if (req.method === "POST") {
        const raw = await readBody(req);
        if (!raw) return json(res, 413, { error: "Too large." }, CORS);
        body = raw.toString("utf8");
      }
      return send(res, await doorAnswer(serverOpts, door[1]!, req.method || "GET", body, (k) => doorWrites.take(k, limits.doorWritesPerMinute), !!door[2]));
    }

    // ---- a piece its writer shared, read only ------------------------------------------------------------------
    const shared = SHARE.exec(url.pathname);
    if (shared && !links) return send(res, await shareAnswer(opts.drafts, shared[1]!, req.method || "GET"));

    if (req.method === "GET" && SITE_FILES[url.pathname]) {
      const bytes = siteFile(url.pathname);
      if (!bytes) return void res.writeHead(404).end("Not found.");
      return void res.writeHead(200, { "content-type": SITE_FILES[url.pathname]!.type, "cache-control": "public, max-age=3600", "x-content-type-options": "nosniff" }).end(bytes);
    }
    if (req.method === "GET" && url.pathname === "/" && !links) {
      const words = opts.drafts.hub ? "This chat server saves to the writer's Descant server."
        : opts.home ? "Your words are in its writing folder, one commit per save, and go on to your git home."
        : "Your words are in its writing folder, one commit per save.";
      return void res.writeHead(200, { "content-type": "text/html; charset=utf-8", ...SECRET_HEADERS, "content-security-policy": "default-src 'none'; style-src 'self' 'unsafe-inline'; font-src 'self'; base-uri 'none'; frame-ancestors 'none'" }).end(homePage(opts.doorOrigin || `http://${host}`, null, words));
    }
    // ---- a private link's page, its zip, sending it home -------------------------------------------------------
    const link = LINK.exec(url.pathname);
    if (link && links) {
      const key = link[1]!;
      try {
        if (!link[2] && req.method === "GET") {
          const d = await links.get(key);
          if (!d) throw new NoSuchLink();
          const words = d.markdown.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
          return void res.writeHead(200, { "content-type": "text/html; charset=utf-8", ...SECRET_HEADERS, "content-security-policy": "default-src 'none'; style-src 'self' 'unsafe-inline'; font-src 'self'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'" }).end(linkPage(`/d/${key}`, d.title, words, links.expires(key) ?? Date.now(), links.days));
        }
        if (link[2] === "/folder.zip" && req.method === "GET") {
          const z = await links.zip(key);
          return void res.writeHead(200, { "content-type": "application/zip", "content-disposition": `attachment; filename="${z.name}"`, ...SECRET_HEADERS }).end(z.bytes);
        }
        if (link[2] === "/home" && req.method === "POST") {
          // A browser on another site must not push someone's draft: only the link's own page, or no browser at all.
          if (origin && origin !== opts.doorOrigin && !(local && LOCAL_ORIGIN.test(origin))) return json(res, 403, { error: "Not from the link's page." });
          const raw = await readBody(req);
          if (!raw) return json(res, 413, { error: "Too large." });
          let home;
          try {
            home = homeBody.parse(JSON.parse(raw.toString("utf8")));
          } catch {
            return json(res, 400, { error: "A git home needs its URL (and a token, if it asks for one)." });
          }
          if (!perHour.take("home:" + ip, 60)) return json(res, 429, { error: "Too many pushes; wait a little." });
          try {
            const sent = await links.sendHome(key, { url: home.url, username: home.username || undefined, token: home.token || undefined });
            return json(res, 200, sent);
          } catch (e) {
            if (e instanceof NoSuchLink) throw e;
            return json(res, 400, { error: (e as Error).message });
          }
        }
        return void res.writeHead(405).end();
      } catch (e) {
        if (e instanceof NoSuchLink) return void res.writeHead(404, { "content-type": "text/plain; charset=utf-8", ...SECRET_HEADERS }).end("No draft has that link (it may have expired).");
        throw e;
      }
    }

    if (req.method === "GET" && url.pathname === "/standin" && local) {
      return void res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(readFileSync(join(PACKAGE_DIR, "standin", "standin-host.html")));
    }
    const gate = mcpGate(url.pathname, KEY_HEADERS.map((h) => req.headers[h] as string | undefined), opts.key);
    if (gate === "not-mcp") return void res.writeHead(404).end("Not found.");
    if (gate === "refuse") return send(res, refused());

    // ---- MCP: a chat's server-to-server calls, or a page on this computer ---------------------------------------
    // Refused: a page on another site, and "null" (a sandboxed frame on any site sends it). A remote chat calls
    // from its own servers, with no Origin.
    if (origin && !(local && LOCAL_ORIGIN.test(origin)) && origin !== opts.doorOrigin) return void res.writeHead(403).end("Not from this computer.");
    if (req.method !== "POST") return void res.writeHead(405, { allow: "POST" }).end();
    const raw = await readBody(req);
    if (!raw) return void res.writeHead(413).end("Too large.");
    let body: unknown;
    try {
      body = JSON.parse(raw.toString("utf8"));
    } catch {
      return void res.writeHead(400).end("Not JSON.");
    }
    if (links) {
      const calls = ([] as unknown[]).concat(body) as { method?: string; params?: { name?: string; arguments?: { draft_id?: string } } }[];
      const creates = calls.filter((m) => m && m.method === "tools/call" && m.params?.name === "open_draft" && !m.params.arguments?.draft_id).length;
      for (let i = 0; i < creates; i++) if (!perHour.take("new:" + ip, limits.newPerHour)) return void res.writeHead(429, { "retry-after": "600" }).end("Too many new drafts from here; wait a little.");
    }
    const server = createServer(serverOpts);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  };
}

if (import.meta.main) {
  const at = process.argv.indexOf("--port");
  const port = at > 0 ? Number(process.argv[at + 1]) : Number(process.env.DESCANT_PORT || 8797);
  const keeper = process.argv.includes("--keeper");
  const { drafts, where, publicUrl, space } = fromEnv(process.env, { door: true });
  const doorOrigin = publicUrl || `http://127.0.0.1:${port}`;
  const key = process.env.DESCANT_KEY || null;
  const problem = serverProblem({ publicUrl, key, links: drafts instanceof LinkDrafts });
  if (problem) {
    console.error(problem);
    process.exit(1);
  }
  let last = Date.now();
  if (drafts instanceof LinkDrafts) setInterval(() => drafts.sweep(), 3_600_000).unref();
  // A keeper (started by a chat's stdio server to save for its views) ends after a day with no request.
  const idleMs = Number(process.env.DESCANT_KEEPER_IDLE_HOURS || 24) * 3_600_000;
  if (keeper) setInterval(() => { if (Date.now() - last > idleMs) process.exit(0); }, 60_000).unref();
  // A keeper has no terminal: what goes wrong is written to its space's .descant/app/keeper.log (git ignores it).
  const logFile = keeper && space instanceof GitFolderSpace ? join(where, ".descant", "app", "keeper.log") : null;
  const report = (e: unknown) => {
    const line = `${new Date().toISOString()} ${(e as Error)?.stack || String(e)}\n`;
    if (logFile) try { appendFileSync(logFile, line); } catch { /* nowhere to say it */ }
    else process.stderr.write(line);
  };
  process.on("unhandledRejection", report);
  const listen = process.env.DESCANT_LISTEN || "127.0.0.1";
  const home = space instanceof GitFolderSpace ? space.homeState.url : null;
  const server = createHttp(safe(handler({ drafts, where, view: viewFromFile(), doorOrigin, key, home, trustProxy: process.env.DESCANT_TRUST_PROXY === "1", onRequest: () => { last = Date.now(); } }), report)).listen(port, listen, () => {
    console.log(`Descant chat server on http://${listen}:${port}/mcp, words in ${where}${publicUrl ? `, answering ${publicUrl}` : ""}${key ? ", with its key" : ""}. Stand-in host: http://127.0.0.1:${port}/standin`);
    if (drafts instanceof LinkDrafts && publicUrl && !key) console.log("Drafts with no account are on: anyone with this server's address can make drafts here, each kept under its own private link.");
  });
  // A platform stops a server with SIGTERM: what is still on its way to the git home goes first.
  process.on("SIGTERM", () => {
    server.close();
    const flush = space instanceof GitFolderSpace ? space.flushHome() : Promise.resolve();
    void flush.finally(() => process.exit(0));
  });
}
