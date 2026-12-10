// A writing space in a GitHub repository, reached over GitHub's REST API: the home for a Descant server that has no disk
// of its own (a Worker on the writer's Cloudflare account). The repository is the writing: plain Markdown in Descant's
// layout, every change one commit signed by the writer, never a force-push. This object only keeps a copy in memory.
//   refresh()  asks which commit the branch is at (one request) and, when it moved, takes a snapshot of the whole
//              repository at that commit (a tarball: two requests however many files)
//   commit()   one tree with the changed files on top of the copy's commit, one commit, then moves the branch, never
//              forced: when the branch moved meanwhile (the writer edited on GitHub), nothing is written and the change
//              is refused, so the next turn starts from the newer text
// An empty repository takes its first file through the contents API (git's own API has nothing to build on yet).
// The token needs "Contents: read and write" on this one repository; it is sent only to the API and never stored.
// No Node API here: it runs in a Worker and in Node alike.
import { untar } from "./tar.ts";
import { layoutFiles, safePath, spaceQueue, type SpaceCommit, type SpaceChange, type SetupReport, type Writer, type WritingSpace } from "./space.ts";

export interface GitHubHome {
  /** "owner/name" */
  repo: string;
  token: string;
  branch?: string;
  /** The API's origin: https://api.github.com, or a stand-in in tests. */
  api?: string;
}

export class HomeMoved extends Error {
  constructor() {
    super("Your git home changed meanwhile (an edit made there); nothing was overwritten. Try again: the newer text is here now.");
  }
}

const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

function base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export class GitHubSpace implements WritingSpace {
  readonly kind = "github";
  readonly where: string;
  readonly exclusive = spaceQueue();
  private readonly home: Required<GitHubHome>;
  private readonly fetcher: typeof fetch;
  private files = new Map<string, string>();
  private head: string | null = null;
  private tree: string | null = null;
  /** The repository has no commit at all yet. */
  private empty = false;
  private known = false;

  constructor(home: GitHubHome, opts: { fetch?: typeof fetch } = {}) {
    if (!REPO_RE.test(home.repo)) throw new Error("A GitHub home is named owner/name.");
    if (!home.token) throw new Error("A GitHub home needs a token that may write its contents.");
    this.home = { branch: "main", api: "https://api.github.com", ...home };
    this.where = `https://github.com/${home.repo}`;
    this.fetcher = opts.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  }

  /** The commit the copy is at (for people and tests). */
  get at(): string | null {
    return this.head;
  }

  private async call(method: string, path: string, body?: unknown, accept = "application/vnd.github+json"): Promise<Response> {
    return this.fetcher(`${this.home.api}/repos/${this.home.repo}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.home.token}`,
        accept,
        "x-github-api-version": "2022-11-28",
        "user-agent": "descant",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  private async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const r = await this.call(method, path, body);
    if (!r.ok) throw await this.failure(r);
    return (await r.json()) as T;
  }

  private async failure(r: Response): Promise<Error> {
    let said = "";
    try { said = String(((await r.json()) as { message?: string }).message ?? ""); } catch { /* no body */ }
    if (r.status === 401) return new Error("GitHub refused the token (it may have expired).");
    if (r.status === 403 || r.status === 404) return new Error(`GitHub did not let this token reach ${this.home.repo}${said ? ` (${said})` : ""}: it needs "Contents: read and write" on that repository.`);
    return new Error(`GitHub answered ${r.status}${said ? `: ${said}` : ""}.`);
  }

  async refresh(): Promise<void> {
    const r = await this.call("GET", `/git/ref/heads/${encodeURIComponent(this.home.branch)}`);
    if (r.status === 409) {
      // "Git Repository is empty."
      this.empty = true;
      this.head = this.tree = null;
      this.files = new Map();
      this.known = true;
      return;
    }
    if (r.status === 404 && (await this.call("GET", "")).ok) {
      // The repository exists without this branch: the first commit starts it.
      this.empty = false;
      this.head = this.tree = null;
      this.files = new Map();
      this.known = true;
      return;
    }
    if (!r.ok) throw await this.failure(r);
    const sha = ((await r.json()) as { object: { sha: string } }).object.sha;
    this.empty = false;
    if (sha === this.head && this.known) return;
    await this.load(sha);
  }

  private async load(sha: string): Promise<void> {
    const commit = await this.json<{ tree: { sha: string } }>("GET", `/git/commits/${sha}`);
    const r = await this.call("GET", `/tarball/${sha}`);
    if (!r.ok || !r.body) throw await this.failure(r);
    const archive = new Uint8Array(await new Response(r.body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
    const files = new Map<string, string>();
    const decode = new TextDecoder("utf-8", { ignoreBOM: true });
    for (const [name, bytes] of untar(archive)) {
      const path = name.slice(name.indexOf("/") + 1); // the archive's top folder is <owner>-<repo>-<sha>
      if (path) files.set(path, decode.decode(bytes));
    }
    this.files = files;
    this.head = sha;
    this.tree = commit.tree.sha;
    this.known = true;
  }

  private async ready(): Promise<void> {
    if (!this.known) await this.refresh();
  }

  async setup(writer: Writer): Promise<SetupReport> {
    await this.ready();
    const missing = Object.fromEntries(Object.entries(layoutFiles(writer)).filter(([p]) => !this.files.has(p)));
    const created = Object.keys(missing);
    if (!created.length) return { created: [], commit: null };
    return { created, commit: await this.commit(missing, "Start my writing space", writer) };
  }

  async read(path: string): Promise<string | null> {
    await this.ready();
    return this.files.get(safePath(path)) ?? null;
  }

  async list(dir: string): Promise<string[]> {
    await this.ready();
    const prefix = safePath(dir) + "/";
    const names = new Set<string>();
    for (const p of this.files.keys()) if (p.startsWith(prefix)) names.add(p.slice(prefix.length).split("/")[0]!);
    names.delete(".DS_Store");
    return [...names].sort();
  }

  async commit(files: Record<string, string | null>, message: string, writer: Writer): Promise<string> {
    await this.ready();
    const changed = Object.entries(files).filter(([p, text]) => (this.files.get(safePath(p)) ?? null) !== text);
    if (!changed.length) return this.head ?? "";
    const who = { name: writer.name, email: writer.email, date: new Date().toISOString() };
    let rest = changed;
    if (this.empty) {
      // git's API cannot build on an empty repository; the contents API makes its first commit from one file.
      const [path, text] = changed[0]!;
      if (text === null) throw new Error("An empty home has no file to remove.");
      const made = await this.json<{ commit: { sha: string; tree: { sha: string } } }>("PUT", `/contents/${path.split("/").map(encodeURIComponent).join("/")}`, {
        message, content: base64(text), branch: this.home.branch, author: who, committer: who,
      });
      this.files.set(path, text);
      this.head = made.commit.sha;
      this.tree = made.commit.tree.sha;
      this.empty = false;
      rest = changed.slice(1);
      if (!rest.length) return this.head;
    }
    const tree = await this.json<{ sha: string }>("POST", "/git/trees", {
      ...(this.tree ? { base_tree: this.tree } : {}),
      tree: rest.map(([path, content]) => ({ path, mode: "100644", type: "blob", ...(content === null ? { sha: null } : { content }) })),
    });
    const commit = await this.json<{ sha: string }>("POST", "/git/commits", { message, tree: tree.sha, parents: this.head ? [this.head] : [], author: who, committer: who });
    const r = this.head
      ? await this.call("PATCH", `/git/refs/heads/${encodeURIComponent(this.home.branch)}`, { sha: commit.sha, force: false })
      : await this.call("POST", "/git/refs", { ref: `refs/heads/${this.home.branch}`, sha: commit.sha });
    if (r.status === 422 || r.status === 409) {
      this.known = false; // the next turn takes the home's newer commit first
      throw new HomeMoved();
    }
    if (!r.ok) throw await this.failure(r);
    for (const [p, text] of rest) {
      if (text === null) this.files.delete(p);
      else this.files.set(p, text);
    }
    this.head = commit.sha;
    this.tree = tree.sha;
    return commit.sha;
  }

  async *history(path: string): AsyncIterable<SpaceCommit> {
    safePath(path);
    await this.ready();
    if (!this.head) return;
    const query = new URLSearchParams({ sha: this.head, path, per_page: "100" });
    type Entry = { sha: string; commit: { message: string }; parents: { sha: string }[] };
    for (let page = 1; ; page++) {
      query.set("page", String(page));
      const entries = await this.json<Entry[]>("GET", "/commits?" + query);
      for (const entry of entries) {
        yield { id: entry.sha, message: entry.commit.message, parents: entry.parents.map((parent) => parent.sha) };
      }
      if (entries.length < 100) break;
    }
  }

  async changes(id: string): Promise<SpaceChange[]> {
    const changes: SpaceChange[] = [];
    for (let page = 1; ; page++) {
      type Result = { files: { filename: string; status: string; previous_filename?: string }[] };
      const { files } = await this.json<Result>("GET", `/commits/${encodeURIComponent(id)}?per_page=100&page=${page}`);
      for (const file of files) {
        changes.push({ path: file.filename, deleted: file.status === "removed" });
        if (file.previous_filename) changes.push({ path: file.previous_filename, deleted: true });
      }
      if (files.length < 100) return changes;
    }
  }

  async recorded(path: string, id?: string): Promise<string | null> {
    safePath(path);
    await this.ready();
    if (!id || id === this.head) return this.read(path);
    const url = path.split("/").map(encodeURIComponent).join("/");
    const response = await this.call("GET", `/contents/${url}?ref=${encodeURIComponent(id)}`, undefined, "application/vnd.github.raw+json");
    if (response.status === 404) return null;
    if (!response.ok) throw await this.failure(response);
    return new TextDecoder("utf-8", { ignoreBOM: true, fatal: true }).decode(await response.arrayBuffer());
  }
}
