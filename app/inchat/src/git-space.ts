// A writing space in a local git folder: the prototype of the one-button setup. The first use makes the folder,
// runs `git init` and commits Descant's layout; later uses find it and change nothing. A commit carries only the
// files it names (`git commit -- <paths>`), so words the writer changed elsewhere in the folder stay theirs,
// uncommitted, as they left them.
// With a home (any git URL, see git-home.ts), every commit is also pushed there after it is made, in the background
// and never forced; a push that fails is tried again with the next commit, and the words are safe here meanwhile.
// moveHome() switches homes: it pushes the whole history to the new one and checks it arrived before switching.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { pushHome, type GitHome, type HomeRules } from "./git-home.ts";
import { exclusive, lockPathFor } from "./lock.ts";
import { layoutFiles, safePath, type SetupReport, type Writer, type WritingSpace } from "./space.ts";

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
    const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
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

  async read(path: string): Promise<string | null> {
    const full = join(this.where, safePath(path));
    return existsSync(full) ? readFileSync(full, "utf8") : null;
  }

  async list(dir: string): Promise<string[]> {
    const full = join(this.where, safePath(dir));
    if (!existsSync(full)) return [];
    return readdirSync(full).filter((n) => n !== ".DS_Store").sort();
  }

  async commit(files: Record<string, string>, message: string, writer: Writer): Promise<string> {
    const changed: string[] = [];
    for (const [p, text] of Object.entries(files)) {
      const full = join(this.where, safePath(p));
      if (existsSync(full) && readFileSync(full, "utf8") === text && !(await this.untracked(p))) continue;
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, text, "utf8");
      changed.push(p);
    }
    if (!changed.length) return (await this.head()) ?? "";
    await this.git(["add", "--", ...changed]);
    await this.git(["commit", "-q", "-m", message, "--", ...changed], writer);
    this.sendHome();
    return (await this.head())!;
  }

  private async untracked(path: string): Promise<boolean> {
    return (await this.git(["ls-files", "--", path])).trim() === "";
  }

  private async head(): Promise<string | null> {
    try {
      return (await this.git(["rev-parse", "--short=12", "HEAD"])).trim();
    } catch {
      return null;
    }
  }
}
