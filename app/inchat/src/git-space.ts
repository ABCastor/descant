// A writing space in a local git folder: the prototype of the one-button setup. The first use makes the folder,
// runs `git init` and commits Descant's layout; later uses find it and change nothing. A commit carries only the
// files it names (`git commit -- <paths>`), so words the writer changed elsewhere in the folder stay theirs,
// uncommitted, as they left them.
// With a home (any git URL, see git-home.ts), every commit is also pushed there after it is made, in the background
// and never forced; a push that fails is tried again with the next commit, and the words are safe here meanwhile.
// moveHome() switches homes: it pushes the whole history to the new one and checks it arrived before switching.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { pushHome, type GitHome, type HomeRules } from "./git-home.ts";
import { exclusive, lockPathFor } from "./lock.ts";
import { layoutFiles, safePath, UnsafeSpacePath, type SpaceCommit, type SpaceChange, type SetupReport, type Writer, type WritingSpace } from "./space.ts";

const run = promisify(execFile);

export interface HomeState {
  url: string | null;
  /** The commit the home last took, or null. */
  pushed: string | null;
  /** Why the last push failed, or null. */
  error: string | null;
}

export class GitFolderSpace implements WritingSpace {
  readonly kind = "git folder";
  readonly where: string;
  private home: GitHome | null;
  private readonly rules: HomeRules;
  private pushing: Promise<void> = Promise.resolve();
  readonly homeState: HomeState = { url: null, pushed: null, error: null };

  constructor(folder: string, opts: { home?: GitHome | null; rules?: HomeRules } = {}) {
    this.where = resolve(folder);
    this.home = opts.home ?? null;
    this.rules = opts.rules ?? {};
    this.homeState.url = this.home?.url ?? null;
  }

  /** Push to the home after this commit, after any push still going; the words are already safe here. */
  private sendHome(): void {
    if (!this.home) return;
    const home = this.home;
    this.pushing = this.pushing.then(async () => {
      if (this.home !== home) return;
      try {
        this.homeState.pushed = await pushHome(this.where, home, this.rules);
        this.homeState.error = null;
      } catch (e) {
        this.homeState.error = (e as Error).message;
      }
    });
  }

  /** Wait for every push asked so far; the home's state after them. */
  async flushHome(): Promise<HomeState> {
    await this.pushing;
    return { ...this.homeState };
  }

  /**
   * Make another git URL this folder's home: push every commit there, check it has them all, then switch. Until it
   * has, the old home stays the home. The remote URL (never a token) is recorded as the folder's "home" remote.
   */
  async moveHome(next: GitHome): Promise<HomeState> {
    await this.pushing;
    const pushed = await pushHome(this.where, next, this.rules);
    this.home = next;
    this.homeState.url = next.url;
    this.homeState.pushed = pushed;
    this.homeState.error = null;
    const remotes = (await this.git(["remote"])).split("\n");
    await this.git(remotes.includes("home") ? ["remote", "set-url", "home", next.url] : ["remote", "add", "home", next.url]);
    return { ...this.homeState };
  }

  private async git(args: string[], writer?: Writer): Promise<string> {
    const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_LITERAL_PATHSPECS: "1" };
    if (writer) Object.assign(env, { GIT_AUTHOR_NAME: writer.name, GIT_AUTHOR_EMAIL: writer.email, GIT_COMMITTER_NAME: writer.name, GIT_COMMITTER_EMAIL: writer.email });
    const { stdout } = await run("git", args, { cwd: this.where, env, maxBuffer: 64 * 1024 * 1024 });
    return stdout;
  }

  exclusive<T>(work: () => Promise<T>): Promise<T> {
    return exclusive(lockPathFor(this.where), work);
  }

  async setup(writer: Writer): Promise<SetupReport> {
    mkdirSync(this.where, { recursive: true });
    if (!existsSync(join(this.where, ".git"))) {
      await this.git(["init", "-q"]);
      await this.git(["symbolic-ref", "HEAD", "refs/heads/main"]);
    }
    const missing = Object.fromEntries(Object.entries(layoutFiles(writer)).filter(([p]) => !existsSync(join(this.where, p))));
    const created = Object.keys(missing);
    if (!created.length) return { created: [], commit: null };
    return { created, commit: await this.commit(missing, "Start my writing space", writer) };
  }

  private path(path: string): string {
    let full = this.where;
    for (const part of safePath(path).split("/")) {
      full = join(full, part);
      if (lstatSync(full, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new UnsafeSpacePath("That passage or review file leaves the article folder.");
      }
    }
    return full;
  }

  async read(path: string): Promise<string | null> {
    const full = this.path(path);
    return existsSync(full) ? readFileSync(full, "utf8") : null;
  }

  async list(dir: string): Promise<string[]> {
    const full = this.path(dir);
    if (!lstatSync(full, { throwIfNoEntry: false })?.isDirectory()) return [];
    return readdirSync(full).filter((n) => n !== ".DS_Store").sort();
  }

  async commit(files: Record<string, string | null>, message: string, writer: Writer, options?: { requireClean?: boolean }): Promise<string> {
    const changed: { path: string; before: string | null; after: string | null }[] = [];
    for (const [path, after] of Object.entries(files)) {
      const before = await this.read(path);
      if (before === after && (after === null || !await this.untracked(path))) continue;
      if (after === null && await this.untracked(path)) continue;
      changed.push({ path, before, after });
    }
    const head = await this.head();
    if (!changed.length) return head ?? "";
    const paths = changed.map(({ path }) => path);
    if (options?.requireClean && (!head ||
        await this.git(["status", "--porcelain", "--untracked-files=all", "--", ...Object.keys(files)]))) {
      throw new Error("A passage or review file has local changes. Record them first.");
    }

    const written: typeof changed = [];
    let staging = false;
    try {
      for (const change of changed) {
        this.write(change.path, change.after);
        written.push(change);
      }
      staging = true;
      await this.git(["add", "--", ...paths]);
      await this.git(["commit", "-q", "-m", message, "--", ...paths], writer);
    } catch (error) {
      // Only a checked passage transaction can be rolled back. Preserve unrelated work and a
      // candidate a different process has already changed or committed.
      if (options?.requireClean && head && await this.head() === head &&
          (await Promise.all(written.map(async ({ path, after }) => await this.read(path) === after))).every(Boolean)) {
        if (staging) await this.git(["restore", "--staged", "--source", head, "--", ...paths]);
        for (const { path, before } of written) this.write(path, before);
      }
      throw error;
    }
    this.sendHome();
    return (await this.head())!;
  }

  private write(path: string, text: string | null): void {
    const full = this.path(path);
    if (text === null) {
      if (existsSync(full)) unlinkSync(full);
    } else {
      const folder = dirname(full);
      mkdirSync(folder, { recursive: true });
      const temporary = join(folder, ".descant-" + randomUUID());
      try {
        writeFileSync(temporary, text, { encoding: "utf8", flag: "wx", mode: lstatSync(full, { throwIfNoEntry: false })?.mode });
        renameSync(temporary, full);
      } finally {
        if (existsSync(temporary)) unlinkSync(temporary);
      }
    }
  }

  async *history(path: string): AsyncIterable<SpaceCommit> {
    safePath(path);
    if (!await this.head()) return;
    const raw = await this.git(["log", "--full-history", "--format=%H%x00%P%x00%B", "-z", "--", path]);
    const fields = raw.split("\0");
    for (let i = 0; i + 2 < fields.length; i += 3) {
      yield { id: fields[i]!, parents: fields[i + 1]!.split(" ").filter(Boolean), message: fields[i + 2]! };
    }
  }

  async changes(id: string): Promise<SpaceChange[]> {
    this.checkRevision(id);
    const raw = await this.git(["diff-tree", "--no-commit-id", "--name-status", "--no-renames", "-r", "-z", id]);
    const fields = raw.split("\0");
    const changes: SpaceChange[] = [];
    for (let i = 0; i + 1 < fields.length; i += 2) {
      changes.push({ path: fields[i + 1]!, deleted: fields[i] === "D" });
    }
    return changes;
  }

  async recorded(path: string, id = "HEAD"): Promise<string | null> {
    safePath(path);
    if (id !== "HEAD") this.checkRevision(id);
    else if (!await this.head()) return null;
    const entry = await this.git(["ls-tree", "-z", id, "--", path]);
    if (!entry) return null;
    if (!/^100(?:644|755) blob /.test(entry)) throw new Error("A recorded path is not a regular file.");
    return this.git(["show", id + ":" + path]);
  }

  async dirty(path: string): Promise<boolean> {
    return Boolean(await this.git(["status", "--porcelain", "--untracked-files=all", "--", safePath(path)]));
  }

  async deletedPaths(path: string): Promise<string[]> {
    safePath(path);
    if (!await this.head()) return [];
    const raw = await this.git(["log", "--diff-filter=D", "--no-renames", "--format=", "--name-only", "-z", "--", path]);
    return raw.split("\0").filter(Boolean);
  }

  private checkRevision(id: string): void {
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id)) throw new Error("Choose a full commit ID.");
  }

  private async untracked(path: string): Promise<boolean> {
    return (await this.git(["ls-files", "--", path])).trim() === "";
  }

  private async head(): Promise<string | null> {
    try {
      return (await this.git(["rev-parse", "HEAD"])).trim();
    } catch {
      return null;
    }
  }
}
