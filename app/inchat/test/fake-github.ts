// A stand-in for the part of GitHub's REST API a GitHubSpace uses, on 127.0.0.1: refs, commits, trees, the contents
// API's first commit into an empty repository, and the tarball (redirected, as GitHub redirects it to codeload, with a
// token in the query). Commits form a real chain: moving the branch to a commit that does not follow it is refused
// (422) unless forced, as on GitHub. Used by test/github-space.test.ts and test/cloud.wrangler.mjs.
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { gzipSync } from "node:zlib";

interface Commit { sha: string; tree: string; parents: string[]; message: string; author: { name: string; email: string } }

export class FakeGitHub {
  readonly repo: string;
  readonly token: string;
  readonly branch = "main";
  private trees = new Map<string, Map<string, string>>();
  private commits = new Map<string, Commit>();
  head: string | null = null;
  /** Requests seen, "METHOD path" each (for tests that count them). */
  readonly seen: string[] = [];
  /** Set to see what a forced or refused ref move does. */
  forcedMoves = 0;
  private server: Server | null = null;
  origin = "";

  constructor(repo = "ada/writing", token = "ghp_test_token_0123456789") {
    this.repo = repo;
    this.token = token;
  }

  private hash(kind: string, value: unknown) {
    return createHash("sha1").update(kind + JSON.stringify(value) + Math.random()).digest("hex");
  }

  private putTree(files: Map<string, string>): string {
    const sha = this.hash("tree", [...files]);
    this.trees.set(sha, files);
    return sha;
  }

  /** The files at the branch's head. */
  files(): Map<string, string> {
    return this.head ? new Map(this.trees.get(this.commits.get(this.head)!.tree)!) : new Map();
  }

  /** Every commit from the head back, newest first. */
  log(): Commit[] {
    const out: Commit[] = [];
    for (let at = this.head; at; at = this.commits.get(at)!.parents[0] ?? null) out.push(this.commits.get(at)!);
    return out;
  }

  /** A change made on GitHub itself (the writer editing a file in the browser). */
  external(path: string, text: string, message = `Update ${path}`): string {
    const files = this.files();
    files.set(path, text);
    const sha = this.hash("commit", message);
    this.commits.set(sha, { sha, tree: this.putTree(files), parents: this.head ? [this.head] : [], message, author: { name: "On GitHub", email: "web@example.invalid" } });
    this.head = sha;
    return sha;
  }

  private tarball(sha: string): Buffer {
    const files = this.trees.get(this.commits.get(sha)!.tree)!;
    const top = `${this.repo.replace("/", "-")}-${sha.slice(0, 7)}`;
    const blocks: Buffer[] = [];
    const header = (name: string, size: number, type: string) => {
      const h = Buffer.alloc(512);
      h.write(name.slice(0, 100), 0, "utf8");
      h.write("0000644\0", 100); h.write("0000000\0", 108); h.write("0000000\0", 116);
      h.write(size.toString(8).padStart(11, "0") + "\0", 124);
      h.write("00000000000\0", 136);
      h.write("        ", 148);
      h.write(type, 156);
      h.write("ustar\0" + "00", 257);
      let sum = 0;
      for (const b of h) sum += b;
      h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
      return h;
    };
    const entry = (name: string, data: Buffer, type = "0") => {
      blocks.push(header(name, data.length, type), data, Buffer.alloc((512 - (data.length % 512)) % 512));
    };
    const paxRecord = (k: string, v: string) => {
      const body = ` ${k}=${v}\n`;
      let len = body.length + 1;
      while (String(len).length + body.length !== len) len = String(len).length + body.length;
      return `${len}${body}`;
    };
    entry("pax_global_header", Buffer.from(paxRecord("comment", sha)), "g");
    entry(top + "/", Buffer.alloc(0), "5");
    for (const [path, text] of files) {
      const name = `${top}/${path}`;
      if (Buffer.byteLength(name) > 100) entry("PaxHeader", Buffer.from(paxRecord("path", name)), "x");
      entry(name, Buffer.from(text, "utf8"));
    }
    blocks.push(Buffer.alloc(1024));
    return gzipSync(Buffer.concat(blocks));
  }

  /** The same stand-in used over a real port or an in-process fetch, for sandboxed tests. */
  fetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const response = await this.respond(request);
    if (response.status === 302) return this.respond(new Request(response.headers.get("location")!));
    return response;
  };

  private async respond(req: Request): Promise<Response> {
    const raw = await req.text();
    const body = raw ? JSON.parse(raw) : {};
    const url = new URL(req.url);
    const path = url.pathname;
    this.seen.push(`${req.method} ${path}`);
    const send = (status: number, value?: unknown, headers: Record<string, string> = {}) =>
      new Response(value === undefined ? null : JSON.stringify(value), { status, headers: { "content-type": "application/json", ...headers } });
    const codeload = new RegExp(`^/codeload/${this.repo}/([0-9a-f]{40})$`).exec(path);
    if (codeload) {
      if (url.searchParams.get("token") !== "tmp") return send(404, { message: "Not Found" });
      return new Response(new Uint8Array(this.tarball(codeload[1]!)), { headers: { "content-type": "application/x-gzip" } });
    }
    if (req.headers.get("authorization") !== `Bearer ${this.token}`) return send(401, { message: "Bad credentials" });
    const base = `/repos/${this.repo}`;
    if (!path.startsWith(base)) return send(404, { message: "Not Found" });
    const p = path.slice(base.length);
    if (req.method === "GET" && p === "") return send(200, { full_name: this.repo });
    if (req.method === "GET" && p === `/git/ref/heads/${this.branch}`) {
      if (!this.commits.size) return send(409, { message: "Git Repository is empty." });
      return this.head ? send(200, { ref: `refs/heads/${this.branch}`, object: { sha: this.head, type: "commit" } }) : send(404, { message: "Not Found" });
    }
    let m = /^\/git\/commits\/([0-9a-f]{40})$/.exec(p);
    if (req.method === "GET" && m) {
      const c = this.commits.get(m[1]!);
      return c ? send(200, { sha: c.sha, tree: { sha: c.tree }, parents: c.parents.map((sha) => ({ sha })), message: c.message }) : send(404, { message: "Not Found" });
    }
    m = /^\/tarball\/([0-9a-f]{40})$/.exec(p);
    if (req.method === "GET" && m) return send(302, undefined, { location: `${url.origin}/codeload/${this.repo}/${m[1]}?token=tmp` });
    if (req.method === "POST" && p === "/git/trees") {
      const files = new Map(body.base_tree ? this.trees.get(body.base_tree) ?? [] : []);
      for (const e of body.tree) {
        if (e.sha === null) files.delete(e.path);
        else files.set(e.path, e.content);
      }
      return send(201, { sha: this.putTree(files) });
    }
    if (req.method === "POST" && p === "/git/commits") {
      if (!this.trees.has(body.tree)) return send(422, { message: "Tree not found" });
      const sha = this.hash("commit", body.message);
      this.commits.set(sha, { sha, tree: body.tree, parents: body.parents, message: body.message, author: body.author });
      return send(201, { sha, tree: { sha: body.tree } });
    }
    if (req.method === "PATCH" && p === `/git/refs/heads/${this.branch}`) {
      const c = this.commits.get(body.sha);
      if (!c) return send(422, { message: "Object does not exist" });
      if (!body.force && this.head && !c.parents.includes(this.head)) return send(422, { message: "Update is not a fast forward" });
      if (body.force) this.forcedMoves++;
      this.head = body.sha;
      return send(200, { object: { sha: body.sha } });
    }
    if (req.method === "POST" && p === "/git/refs") {
      if (this.head) return send(422, { message: "Reference already exists" });
      this.head = body.sha;
      return send(201, { object: { sha: body.sha } });
    }
    const filesAt = (id: string | undefined) => id ? this.trees.get(this.commits.get(id)?.tree ?? "") : undefined;
    const diff = (id: string) => {
      const commit = this.commits.get(id)!;
      const before = filesAt(commit.parents[0]) ?? new Map<string, string>();
      const after = filesAt(id)!;
      return [...new Set([...before.keys(), ...after.keys()])].filter((path) => before.get(path) !== after.get(path))
        .map((filename) => ({ filename, status: !after.has(filename) ? "removed" : before.has(filename) ? "modified" : "added" }));
    };
    const perPage = Number(url.searchParams.get("per_page") || "30"), page = Number(url.searchParams.get("page") || "1");
    const paginate = <T>(list: T[]) => list.slice((page - 1) * perPage, page * perPage);
    if (req.method === "GET" && p === "/commits") {
      const path = url.searchParams.get("path") ?? "";
      const entries: Commit[] = [];
      for (let at = url.searchParams.get("sha") || this.head; at; at = this.commits.get(at)?.parents[0] ?? null) {
        if (diff(at).some((file) => file.filename === path || file.filename.startsWith(path + "/"))) entries.push(this.commits.get(at)!);
      }
      return send(200, paginate(entries).map((commit) => ({ sha: commit.sha, commit: { message: commit.message },
        parents: commit.parents.map((sha) => ({ sha })) })));
    }
    m = /^\/commits\/([0-9a-f]{40})$/.exec(p);
    if (req.method === "GET" && m && this.commits.has(m[1]!)) return send(200, { files: paginate(diff(m[1]!)) });
    m = /^\/contents\/(.+)$/.exec(p);
    if (req.method === "GET" && m) {
      const text = filesAt(url.searchParams.get("ref") ?? undefined)?.get(decodeURIComponent(m[1]!));
      if (text === undefined) return send(404, { message: "Not Found" });
      return req.headers.get("accept") === "application/vnd.github.raw+json" ? new Response(text)
        : send(200, { type: "file", encoding: "base64", content: Buffer.from(text).toString("base64") });
    }
    if (req.method === "PUT" && m) {
      if (this.commits.size) return send(422, { message: "this stand-in takes contents only into an empty repository" });
      const files = new Map([[decodeURIComponent(m[1]!), Buffer.from(body.content, "base64").toString("utf8")]]);
      const tree = this.putTree(files);
      const sha = this.hash("commit", body.message);
      this.commits.set(sha, { sha, tree, parents: [], message: body.message, author: body.author });
      this.head = sha;
      return send(201, { content: {}, commit: { sha, tree: { sha: tree } } });
    }
    return send(404, { message: "Not Found" });
  }

  async start(): Promise<string> {
    this.server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks).toString("utf8");
      const response = await this.respond(new Request(this.origin + req.url, {
        method: req.method, headers: new Headers(Object.entries(req.headers).flatMap(([k, v]) => v === undefined ? [] : [[k, String(v)]])),
        ...(body ? { body } : {}),
      }));
      res.writeHead(response.status, Object.fromEntries(response.headers)).end(Buffer.from(await response.arrayBuffer()));
    });
    await new Promise<void>((ok, fail) => {
      this.server!.once("error", fail);
      this.server!.listen(0, "127.0.0.1", () => { this.server!.off("error", fail); ok(); });
    });
    const at = this.server.address();
    this.origin = `http://127.0.0.1:${typeof at === "object" && at ? at.port : 0}`;
    return this.origin;
  }

  stop(): Promise<void> {
    return new Promise((ok) => (this.server ? this.server.close(() => ok()) : ok()));
  }
}
