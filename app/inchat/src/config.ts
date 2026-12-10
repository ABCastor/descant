// Where the words go and whose they are, from the environment, so one setting changes the home:
//   DESCANT_SERVER       the writer's Descant HTTPS origin (HTTP loopback for tests); takes precedence over other homes
//   DESCANT_SERVER_KEY   its founder chat key, injected by the launcher
//   DESCANT_SPACE         a folder (a local git writing space, made on first use), or "memory" (default ~/Descant)
//   DESCANT_WRITER_NAME   the name that signs each save (default "Writer")
//   DESCANT_WRITER_EMAIL  the email each save carries (default writer@example.invalid)
//   DESCANT_WRITER_KEY    the writer's key in paths and front matter (default: from the name)
//   DESCANT_HOME          a git URL the space is pushed to after every save (any forge; see git-home.ts)
//   DESCANT_HOME_USER, DESCANT_HOME_TOKEN   its user name and token (inject the token; it is never written down)
// Or, for a server anyone may use with no account:
//   DESCANT_LINKS         a folder for private-link drafts (each draft its own folder, found only by its link)
//   DESCANT_LINK_DAYS     days a link draft lives without being opened (default 30)
//   DESCANT_LINK_MAX_MB   most megabytes one draft's folder may hold, history included (default 20)
//   DESCANT_LINK_MAX_DRAFTS  most drafts held at once (default 10000)
//   DESCANT_PUBLIC_URL    the https origin it is reached at, behind a TLS proxy (the views' door is there)
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Desk } from "./desk.ts";
import { Drafts } from "./drafts.ts";
import type { GitHome } from "./git-home.ts";
import { GitFolderSpace } from "./git-space.ts";
import { HubDesk } from "./hub-desk.ts";
import { LinkDrafts } from "./links.ts";
import { MemorySpace } from "./memory-space.ts";
import type { Writer, WritingSpace } from "./space.ts";

export const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const VIEW_FILE = join(PACKAGE_DIR, "build", "view.html");

export function writerFromEnv(env = process.env): Writer {
  const name = (env.DESCANT_WRITER_NAME || "Writer").replace(/[<>\r\n]/g, "").trim().slice(0, 60) || "Writer";
  const email = (env.DESCANT_WRITER_EMAIL || "writer@example.invalid").replace(/[<>\s]/g, "").slice(0, 120);
  const fromName = (name.split(/\s+/)[0] ?? "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9-]/g, "").slice(0, 24);
  const key = env.DESCANT_WRITER_KEY && /^[a-z][a-z0-9-]{0,23}$/.test(env.DESCANT_WRITER_KEY) ? env.DESCANT_WRITER_KEY : /^[a-z]/.test(fromName) ? fromName : "writer";
  return { key, name, email };
}

export function homeFromEnv(env = process.env): GitHome | null {
  return env.DESCANT_HOME ? { url: env.DESCANT_HOME, username: env.DESCANT_HOME_USER || undefined, token: env.DESCANT_HOME_TOKEN || undefined } : null;
}

export function spaceFromEnv(env = process.env): WritingSpace {
  const raw = env.DESCANT_SPACE || join(homedir(), "Descant");
  if (raw === "memory") return new MemorySpace();
  // The writer's own computer pushes where its writer says, their own network included; only a server that pushes
  // for anyone (private links) keeps to https on the internet.
  return new GitFolderSpace(raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw, { home: homeFromEnv(env), rules: { allowPrivate: true } });
}

/**
 * The space's door secret: made once, kept in .descant/app/ (which git ignores), readable by this user only. The
 * chat's own server and the keeper that saves for its views read the same one, so a door one made the other opens.
 */
export function doorSecret(space: WritingSpace): string {
  if (!(space instanceof GitFolderSpace)) return randomBytes(32).toString("hex");
  const dir = join(space.where, ".descant", "app");
  const file = join(dir, "door-secret");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    const fd = openSync(file, "wx", 0o600);
    writeSync(fd, randomBytes(32).toString("hex"));
    closeSync(fd);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  for (let i = 0; i < 50; i++) {
    const s = readFileSync(file, "utf8").trim();
    if (s.length === 64) return s;
  }
  throw new Error("The space's door secret could not be read.");
}

const positive = (v: string | undefined, fallback: number) => (v && Number(v) > 0 ? Number(v) : fallback);

function serverOrigin(value: string): string {
  const error = "DESCANT_SERVER must be an HTTPS origin (HTTP is allowed for 127.0.0.1 or localhost).";
  if (!/^https?:\/\/[^/?#\s\\]+\/?$/.test(value)) throw new Error(error);
  let url: URL;
  try { url = new URL(value); } catch { throw new Error(error); }
  if (value.includes("@") || url.protocol !== "https:" && !["127.0.0.1", "localhost"].includes(url.hostname)) throw new Error(error);
  return url.origin;
}

/** The Descant server, private links, or the writer's space, in that order. */
export function fromEnv(env = process.env, opts: { door?: boolean } = {}): { drafts: Desk; where: string; space: WritingSpace | null; publicUrl: string | null } {
  const publicUrl = env.DESCANT_PUBLIC_URL ? new URL(env.DESCANT_PUBLIC_URL).origin : null;
  if (env.DESCANT_SERVER !== undefined) {
    const key = env.DESCANT_SERVER_KEY;
    if (!key || !/^dsk_[A-Za-z0-9_-]{43}$/.test(key)) throw new Error("DESCANT_SERVER_KEY must be a Descant chat key. Get it from Chat keys in the server dashboard.");
    const drafts = new HubDesk(serverOrigin(env.DESCANT_SERVER), key, opts);
    return { drafts, where: drafts.where, space: null, publicUrl };
  }
  if (env.DESCANT_LINKS) {
    const drafts = new LinkDrafts({
      root: env.DESCANT_LINKS.startsWith("~/") ? join(homedir(), env.DESCANT_LINKS.slice(2)) : env.DESCANT_LINKS,
      days: positive(env.DESCANT_LINK_DAYS, 30),
      maxBytes: positive(env.DESCANT_LINK_MAX_MB, 20) * 1024 * 1024,
      maxDrafts: positive(env.DESCANT_LINK_MAX_DRAFTS, 10_000),
      homeRules: { allowPrivate: env.DESCANT_ALLOW_PRIVATE_HOMES === "1" },
    });
    return { drafts, where: drafts.where, space: null, publicUrl };
  }
  const space = spaceFromEnv(env);
  const writer = writerFromEnv(env);
  const drafts = new Drafts(space, writer, opts.door ? { doorSecret: doorSecret(space) } : {});
  return { drafts, where: space.where, space, publicUrl };
}

const NOT_BUILT = "<!doctype html><meta charset=utf-8><title>Descant</title><p style=\"font:15px system-ui;margin:24px\">The Descant editor is not built yet. The draft's text is in the answer above.</p>";

/** The view document, read again whenever it changes on disk (so a rebuild needs no restart). */
export function viewFromFile(file = VIEW_FILE): () => string {
  let cached = "", stamp = "";
  return () => {
    if (!existsSync(file)) return NOT_BUILT;
    const text = readFileSync(file, "utf8");
    const now = String(text.length) + text.slice(-64);
    if (now !== stamp) { cached = text; stamp = now; }
    return cached;
  };
}
