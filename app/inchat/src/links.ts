// Drafts with no account: each one is its own Descant folder (git + Markdown, the same layout as a writer's space),
// reached only by a private link whose key is the only key. The key is 192 random bits; the server keeps only a hash
// of it as the folder's name, so its disk does not hold the links. Nothing lists the drafts: a key that is wrong,
// unknown or expired gets the same "no draft has that link".
// A draft lives `days` (one setting, 30 by default) from the last time it was opened or changed, then it is deleted
// with its folder. Before that the writer keeps it for good: download the folder as a zip, or send it to a git home.
// Limits: the size of one draft's folder, and how many drafts the server holds at once.
import { createHash, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Desk } from "./desk.ts";
import { Drafts, type Draft, type DraftSummary, type Edit, type SaveResult, type Thread } from "./drafts.ts";
import { pushHome, type GitHome, type HomeRules } from "./git-home.ts";
import { GitFolderSpace } from "./git-space.ts";
import type { Actor, Writer } from "./space.ts";
import { zipFolder } from "./zip.ts";

const run = promisify(execFile);
const DAY = 86_400_000;
const KEY_RE = /^[A-Za-z0-9_-]{32}$/;
/** The writer of a draft with no account: their saves are signed with no name and no address of theirs. */
const NOBODY: Writer = { key: "writer", name: "Writer", email: "writer@example.invalid" };

export interface LinkOptions {
  /** The folder that holds every link draft's folder. */
  root: string;
  /** Days a draft lives without being opened or changed. */
  days?: number;
  /** Most bytes one draft's folder (its history included) may hold. */
  maxBytes?: number;
  /** Most drafts held at once. */
  maxDrafts?: number;
  /** For tests: the clock. */
  now?: () => number;
  /** Where a draft may be sent (see git-home.ts). */
  homeRules?: HomeRules;
}

interface Meta {
  created: number;
  touched: number;
}

export class NoSuchLink extends Error {
  constructor() {
    super("No draft has that link (it may have expired).");
  }
}

export class LinkDrafts implements Desk {
  readonly links = true;
  readonly where = "a private link";
  readonly person = { key: NOBODY.key, name: "You" };
  readonly days: number;
  readonly maxBytes: number;
  readonly maxDrafts: number;
  private readonly root: string;
  private readonly now: () => number;
  private readonly homeRules: HomeRules;
  private readonly open = new Map<string, { drafts: Drafts; space: GitFolderSpace }>();

  constructor(opts: LinkOptions) {
    this.root = opts.root;
    this.days = opts.days ?? 30;
    this.maxBytes = opts.maxBytes ?? 20 * 1024 * 1024;
    this.maxDrafts = opts.maxDrafts ?? 10_000;
    this.now = opts.now ?? Date.now;
    this.homeRules = opts.homeRules ?? {};
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
  }

  private dir(key: string): string {
    return join(this.root, createHash("sha256").update("link:" + key).digest("hex").slice(0, 40));
  }

  private readMeta(dir: string): Meta | null {
    try {
      return JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"));
    } catch {
      return null;
    }
  }

  private expired(m: Meta): boolean {
    return this.now() - m.touched > this.days * DAY;
  }

  /** Delete every draft that has expired; returns how many. */
  sweep(): number {
    let n = 0;
    for (const name of readdirSync(this.root)) {
      const dir = join(this.root, name);
      const m = this.readMeta(dir);
      if (!m || this.expired(m)) {
        // A folder with no meta is one whose making failed half way, or not ours: neither is anyone's draft.
        if (!m && this.now() - statSync(dir).mtimeMs < 60_000) continue;
        rmSync(dir, { recursive: true, force: true });
        this.open.forEach((v, k) => { if (this.dir(k) === dir) this.open.delete(k); });
        n++;
      }
    }
    return n;
  }

  /** The draft's folder and its single article, renewing its life; throws NoSuchLink for anything else. */
  private reach(key: string): { drafts: Drafts; space: GitFolderSpace } {
    if (!KEY_RE.test(key)) throw new NoSuchLink();
    const dir = this.dir(key);
    const m = this.readMeta(dir);
    if (!m) throw new NoSuchLink();
    if (this.expired(m)) {
      rmSync(dir, { recursive: true, force: true });
      this.open.delete(key);
      throw new NoSuchLink();
    }
    // Renewed on every open; written at most once a minute.
    if (this.now() - m.touched > 60_000) writeFileSync(join(dir, "meta.json"), JSON.stringify({ ...m, touched: this.now() }));
    let held = this.open.get(key);
    if (!held) {
      const space = new GitFolderSpace(join(dir, "folder"));
      held = { space, drafts: new Drafts(space, NOBODY, { privateLink: true }) };
      this.open.set(key, held);
    }
    return held;
  }

  private async article(space: GitFolderSpace): Promise<string> {
    const names = await space.list("articles");
    if (!names[0]) throw new NoSuchLink();
    return names[0];
  }

  private bytes(dir: string): number {
    let n = 0;
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const s = statSync(full);
      n += s.isDirectory() ? this.bytes(full) : s.size;
    }
    return n;
  }

  private roomFor(key: string, more: number): void {
    if (this.bytes(this.dir(key)) + more > this.maxBytes) throw new Error(`This draft is at its size limit (${Math.round(this.maxBytes / 1048576)} MB with its history). Keep it (download it, or send it to a git home) to go on.`);
  }

  private as(key: string, d: Draft): Draft {
    return { ...d, id: key };
  }

  async create(input: { title: string; markdown: string }, by: Actor): Promise<Draft> {
    if (readdirSync(this.root).length >= this.maxDrafts) {
      this.sweep();
      if (readdirSync(this.root).length >= this.maxDrafts) throw new Error("Descant holds as many drafts as it can just now; try again later.");
    }
    const key = randomBytes(24).toString("base64url");
    const dir = this.dir(key);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      const space = new GitFolderSpace(join(dir, "folder"));
      const drafts = new Drafts(space, NOBODY, { privateLink: true });
      const d = await drafts.create(input, by);
      writeFileSync(join(dir, "meta.json"), JSON.stringify({ created: this.now(), touched: this.now() } satisfies Meta));
      this.open.set(key, { space, drafts });
      return this.as(key, d);
    } catch (e) {
      rmSync(dir, { recursive: true, force: true });
      throw e;
    }
  }

  async get(key: string): Promise<Draft | null> {
    try {
      const r = this.reach(key);
      const d = await r.drafts.get(await this.article(r.space));
      return d && this.as(key, d);
    } catch (e) {
      if (e instanceof NoSuchLink) return null;
      throw e;
    }
  }

  async list(): Promise<DraftSummary[] | null> {
    return null;
  }

  async saveText(key: string, input: { base: string; markdown: string }, by: Actor): Promise<SaveResult> {
    const r = this.reach(key);
    this.roomFor(key, input.markdown.length);
    const s = await r.drafts.saveText(await this.article(r.space), input, by);
    return { ...s, draft: this.as(key, s.draft) } as SaveResult;
  }

  async suggest(key: string, input: { edits: Edit[] }, by: Actor) {
    const r = this.reach(key);
    this.roomFor(key, JSON.stringify(input).length);
    const s = await r.drafts.suggest(await this.article(r.space), input, by);
    return { ...s, draft: this.as(key, s.draft) };
  }

  async decide(key: string, input: { suggestion: string; decision: "accepted" | "rejected"; base: string; markdown?: string }, by: Actor): Promise<SaveResult> {
    const r = this.reach(key);
    this.roomFor(key, input.markdown?.length ?? 0);
    const s = await r.drafts.decide(await this.article(r.space), input, by);
    return { ...s, draft: this.as(key, s.draft) } as SaveResult;
  }

  async keepVersion(key: string, input: { markdown: string; name: string }, by: Actor) {
    const r = this.reach(key);
    this.roomFor(key, input.markdown.length);
    return r.drafts.keepVersion(await this.article(r.space), input, by);
  }

  async saveComments(key: string, input: { threads: Thread[] }, by: Actor): Promise<Draft> {
    const r = this.reach(key);
    this.roomFor(key, JSON.stringify(input).length);
    return this.as(key, await r.drafts.saveComments(await this.article(r.space), input, by));
  }

  door(key: string): string | null {
    return KEY_RE.test(key) ? key : null;
  }

  fromDoor(key: string): string | null {
    return KEY_RE.test(key) ? key : null;
  }

  /** When the draft expires if nobody opens it again (ms since the epoch), or null. */
  expires(key: string): number | null {
    if (!KEY_RE.test(key)) return null;
    const m = this.readMeta(this.dir(key));
    return m && !this.expired(m) ? m.touched + this.days * DAY : null;
  }

  /** The draft's whole folder, history included, as a zip, with the name to give it. */
  async zip(key: string): Promise<{ name: string; bytes: Buffer }> {
    const r = this.reach(key);
    const article = await this.article(r.space);
    const folder = join(this.dir(key), "folder");
    await r.space.exclusive(async () => {
      await run("git", ["gc", "--quiet", "--prune=now"], { cwd: folder });
    });
    const top = `descant-${article.replace(/^[0-9]+-/, "")}`;
    return { name: `${top}.zip`, bytes: zipFolder(folder, top) };
  }

  /** Push the draft's folder, every version and comment, to a git home. The token is used for this push only. */
  async sendHome(key: string, home: GitHome): Promise<{ url: string; commit: string }> {
    const r = this.reach(key);
    await this.article(r.space);
    const commit = await pushHome(join(this.dir(key), "folder"), home, this.homeRules);
    return { url: home.url, commit };
  }

  /** For tests: the folder a key's draft lives in. */
  folderOf(key: string): string | null {
    const dir = this.dir(key);
    return existsSync(join(dir, "meta.json")) ? join(dir, "folder") : null;
  }
}
