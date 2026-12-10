// Drafts: what the tools and the view do with a writer's words, over any WritingSpace. One draft is one Descant
// article folder. Its revision is a hash of its Markdown, so a save names the text it started from and a save from
// an older text is refused as a conflict instead of overwriting (a retry of the very same text is not a conflict).
// The front matter is the server's: the view and the assistant change only the Markdown under it.
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { Desk } from "./desk.ts";
import { NO_PASSAGES, bodyPassages, newVersion, outcome, passageSuggestions, records, versionOffsets, type Proposal, type VersionReply } from "./passage-data.ts";
import { PassageStore } from "./passage-store.ts";
import { newShareToken, parseShares, SHARE_RE, SHARES_FILE, sharesFile } from "./share.ts";
import type { Actor, Writer, WritingSpace } from "./space.ts";

export interface Anchor {
  quote: string;
  prefix: string;
  suffix: string;
  blockText?: string;
  version?: string;
  [key: string]: unknown;
}

export interface Reply {
  id?: string;
  author: string;
  by: "human" | "agent" | "";
  text: string;
  created: string;
}

/** A comment thread in the shape the Descant engine's comments.js keeps it. `number` is its review file's. */
export interface Thread {
  id: string;
  number?: string;
  clientId?: string;
  anchor: Anchor;
  author: string;
  by: "human" | "agent" | "";
  text: string;
  created: string;
  status: string;
  done: boolean;
  replies: Reply[];
  passage?: string;
}

export interface Suggestion {
  id: string;
  quote: string;
  prefix: string;
  suffix: string;
  replace: string;
  note: string;
  by: string;
  created: string;
  status: "pending" | "accepted" | "rejected";
  /** The writer API's passage can be kept even if it spans more than one editor block. */
  serverAnchored?: boolean;
  passageVersion?: boolean;
  decided?: string;
}

export interface Draft {
  id: string;
  title: string;
  /** The article's Markdown under its front matter, exactly as saved. */
  markdown: string;
  revision: string;
  comments: Thread[];
  suggestions: Suggestion[];
  passageCount?: number;
  /** The space's commit for the last change, when known. */
  commit?: string;
}

export interface DraftSummary {
  id: string;
  title: string;
  words: number;
  openComments: number;
  pendingSuggestions: number;
  revision: string;
}

export type SaveResult = { ok: true; draft: Draft } | { ok: false; conflict: true; draft: Draft };

export interface Edit {
  find: string;
  replace: string;
  note?: string;
}

const ID_RE = /^[0-9]{2,4}-[a-z0-9]+(?:-[a-z0-9]+)*$/;
const REVIEW_RE = /^([0-9]{3,})-.*\.md$/;

export const revisionOf = (markdown: string) => "r" + createHash("sha256").update(markdown, "utf8").digest("hex").slice(0, 16);

export function slugify(title: string): string {
  const words = title.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().match(/[a-z0-9]+/g) ?? [];
  return words.slice(0, 6).join("-").slice(0, 60).replace(/-+$/, "") || "draft";
}

export const wordCount = (markdown: string) => markdown.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;

/** The file's front matter block (with its fences) and the Markdown under it. */
export function splitArticle(text: string): { front: string; body: string } {
  const t = text.replace(/\r\n?/g, "\n");
  if (!t.startsWith("---\n")) return { front: "", body: t };
  const end = t.indexOf("\n---\n", 3);
  if (end < 0) return { front: "", body: t };
  const front = t.slice(0, end + 5);
  let body = t.slice(end + 5);
  if (body.startsWith("\n")) body = body.slice(1);
  return { front, body };
}

function articlePrefix(file: string, markdown: string): string {
  const source = file.replace(/\r\n?/g, "\n");
  return source.slice(0, source.length - markdown.length);
}

const yamlValue = (v: string) => (/^[\w][\w .,'!?()-]*$/.test(v) && !/^(true|false|null|yes|no|~)$/i.test(v) && !/^\d/.test(v) ? v : JSON.stringify(v));
function frontValue(front: string, key: string): string {
  const m = new RegExp(`^${key}:\\s*(.*)$`, "m").exec(front);
  if (!m) return "";
  const raw = m[1]!.trim();
  if (raw.startsWith('"')) {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  return raw;
}

function frontFor(title: string, slug: string, order: number, owner: string): string {
  return `---\ntitle: ${yamlValue(title)}\nslug: ${slug}\norder: ${order}\nstatus: candidate\nphase: draft\nowner: ${owner}\nlanguage: en\npublished: false\n---\n`;
}

const firstHeading = (body: string) => /^\s*# (.+)$/m.exec(body.split("\n").find((l) => l.trim()) ?? "")?.[1]?.trim() ?? "";

/** Where `find` sits in `body`, with enough words around it to find it again after other edits. */
export function anchorIn(body: string, find: string): { quote: string; prefix: string; suffix: string } {
  if (!find) throw new Error("The words to change are empty.");
  const at = body.indexOf(find);
  if (at < 0) throw new Error(`"${clip(find)}" is not in the draft (copy the words exactly, Markdown marks included).`);
  let count = 0;
  for (let i = at; i >= 0; i = body.indexOf(find, i + 1)) count++;
  if (count > 1) throw new Error(`"${clip(find)}" appears ${count} times in the draft; include a few more words so it names one place.`);
  const lineStart = body.lastIndexOf("\n", at - 1) + 1;
  const lineEnd = body.indexOf("\n", at + find.length);
  return {
    quote: find,
    prefix: body.slice(Math.max(lineStart, at - 32), at),
    suffix: body.slice(at + find.length, Math.min(lineEnd < 0 ? body.length : lineEnd, at + find.length + 32)),
  };
}

/** The body with the anchored words replaced, or null when they cannot be found exactly once. */
export function applyEdit(body: string, a: { quote: string; prefix: string; suffix: string }, replace: string): string | null {
  const hits: number[] = [];
  for (let i = body.indexOf(a.quote); i >= 0; i = body.indexOf(a.quote, i + 1)) hits.push(i);
  if (!hits.length) return null;
  const fits = (i: number) => body.slice(i - a.prefix.length, i) === a.prefix && body.slice(i + a.quote.length, i + a.quote.length + a.suffix.length) === a.suffix;
  const exact = hits.filter(fits);
  const at = exact.length === 1 ? exact[0]! : hits.length === 1 ? hits[0]! : null;
  if (at === null) return null;
  return body.slice(0, at) + replace + body.slice(at + a.quote.length);
}

const clip = (s: string) => (s.length > 60 ? s.slice(0, 57) + "..." : s);
const q = (s: unknown) => JSON.stringify(String(s ?? ""));

/** One thread as a review file in the grammar design/app/serve.py writes (render_comment), so Descant reads it. */
export function renderReview(t: Thread, slug: string): string {
  const a = t.anchor;
  const lines = [
    "---", `thread: ${t.number}`, `slug: ${slug}`, `status: ${t.status || "open"}`, `author: ${t.author}`, `by: ${t.by || "human"}`, `created: ${t.created}`, "source: chat",
    ...(t.clientId ? [`client_id: ${q(t.clientId)}`] : []),
    "anchor:", `  quote: ${q(a.quote)}`, `  prefix: ${q(a.prefix)}`, `  suffix: ${q(a.suffix)}`, `  block: ${q(a.blockText)}`, `  version: ${q(a.version)}`,
    "---", "", `# ${t.number}. ${slug.replace(/-/g, " ")}`,
    "", `**${t.author}**, ${t.created.slice(0, 10)}:`, "", t.text,
  ];
  for (const r of t.replies) lines.push("", `**${r.author}**, ${r.created} (${[r.by || "human", ...(r.id ? ["reply:" + r.id] : [])].join(", ")}):`, "", r.text);
  return lines.join("\n").trimEnd() + "\n";
}

const SIGNATURE = /^\*\*(.+?)\*\*, (\S+)(?: \(([^)]*)\))?:$/;

/** A review file read back: the inverse of renderReview for what it writes. */
export function parseReview(text: string): Thread {
  const { front, body } = splitArticle(text);
  const scalar = (key: string, indent = "") => {
    const m = new RegExp(`^${indent}${key}: (.*)$`, "m").exec(front);
    if (!m) return "";
    const v = m[1]!;
    if (v.startsWith('"')) {
      try {
        return String(JSON.parse(v));
      } catch {
        return v;
      }
    }
    return v;
  };
  const messages: { author: string; when: string; quals: string[]; text: string[] }[] = [];
  for (const line of body.split("\n")) {
    const sig = SIGNATURE.exec(line);
    if (sig) messages.push({ author: sig[1]!, when: sig[2]!, quals: sig[3] ? sig[3].split(", ") : [], text: [] });
    else if (messages.length) messages.at(-1)!.text.push(line);
  }
  const textOf = (m: { text: string[] }) => m.text.join("\n").replace(/^\n+|\n+$/g, "");
  const [first, ...rest] = messages;
  const number = scalar("thread");
  const status = scalar("status") || "open";
  return {
    id: number, number, clientId: scalar("client_id") || undefined,
    ...(scalar("passage") ? { passage: scalar("passage") } : {}),
    anchor: { quote: scalar("quote", "  "), prefix: scalar("prefix", "  "), suffix: scalar("suffix", "  "), blockText: scalar("block", "  "), version: scalar("version", "  ") },
    author: scalar("author") || first?.author || "You", by: (scalar("by") === "agent" ? "agent" : "human"), text: first ? textOf(first) : "",
    created: scalar("created"), status, done: status !== "open",
    replies: rest.map((m) => ({ author: m.author, by: m.quals[0] === "agent" ? "agent" : "human", text: textOf(m), created: m.when, ...(m.quals.find((x) => x.startsWith("reply:")) ? { id: m.quals.find((x) => x.startsWith("reply:"))!.slice(6) } : {}) })),
  };
}

const trailers = (writer: Writer, by: Actor) => `\n\nPrincipal: ${writer.key}\nActor: ${by.kind === "agent" ? by.name || "agent" : "human"}\nBasis: instruction`;

export interface DraftsOptions {
  /**
   * The secret that makes each draft's door: the key a view holds to save that draft, and only that draft, straight
   * to this space's server when the chat cannot carry its calls. Without one, drafts have no door.
   */
  doorSecret?: string;
  /** Anonymous link drafts retain their original review-file suggestions. */
  privateLink?: boolean;
}

export class Drafts implements Desk {
  readonly links = false;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly space: WritingSpace;
  private readonly writer: Writer;
  private readonly doorSecret: string;
  private readonly passageStore: PassageStore | null;

  constructor(space: WritingSpace, writer: Writer, opts: DraftsOptions = {}) {
    this.space = space;
    this.writer = writer;
    this.doorSecret = opts.doorSecret ?? "";
    // Drafts already holds the space lock and refreshes once per turn, including batches of proposals.
    this.passageStore = opts.privateLink ? null : new PassageStore({
      kind: space.kind, where: space.where, setup: space.setup.bind(space), read: space.read.bind(space),
      list: space.list.bind(space), commit: space.commit.bind(space), history: space.history.bind(space),
      recorded: space.recorded.bind(space), changes: space.changes.bind(space),
      dirty: space.dirty?.bind(space), deletedPaths: space.deletedPaths?.bind(space),
    }, writer);
  }

  get where(): string {
    return this.space.where;
  }

  /** The draft's door key, `<id>.<mac>` (128 bits), or null when this space has no door secret. */
  door(id: string): string | null {
    if (!this.doorSecret || !ID_RE.test(id)) return null;
    return `${id}.${createHmac("sha256", this.doorSecret).update("door:" + id).digest("hex").slice(0, 32)}`;
  }

  /** The draft a door key opens, or null. */
  fromDoor(key: string): string | null {
    const at = key.lastIndexOf(".");
    if (at < 0) return null;
    const id = key.slice(0, at);
    const want = this.door(id);
    if (!want) return null;
    const a = Buffer.from(want), b = Buffer.from(key);
    return a.length === b.length && timingSafeEqual(a, b) ? id : null;
  }

  /** Who the words belong to, as the view names them: the key and the first name, never the email. */
  get person(): { key: string; name: string } {
    return { key: this.writer.key, name: this.writer.name };
  }

  /**
   * One change at a time: a read-modify-commit never interleaves with another, in this process or (through the
   * space's own lock) in another one that writes the same space.
   */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    // A home that others can change too (a forge reached over its API) is brought up to date before each turn.
    const fresh = async () => { await this.space.refresh?.(); return work(); };
    const run = () => (this.space.exclusive ? this.space.exclusive(fresh) : fresh());
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private ready = false;
  private async setup(): Promise<void> {
    if (this.ready) return;
    await this.space.setup(this.writer);
    this.ready = true;
  }

  private path(id: string, file = "article.md"): string {
    if (!ID_RE.test(id)) throw new Error(`No draft is called "${clip(id)}". list_drafts names them.`);
    return `articles/${id}/${file}`;
  }

  /** The article file as it is, front matter included, or null. */
  async file(id: string): Promise<string | null> {
    return this.space.read(this.path(id));
  }

  create(input: { title: string; markdown: string }, by: Actor): Promise<Draft> {
    return this.serial(async () => {
      await this.setup();
      const title = input.title.replace(/\s+/g, " ").trim().slice(0, 140) || "Untitled";
      const numbers = (await this.space.list("articles")).map((n) => /^([0-9]+)-/.exec(n)?.[1]).filter(Boolean).map(Number);
      const order = (numbers.length ? Math.max(...numbers) : 0) + 1;
      const slug = slugify(title);
      const id = `${String(order).padStart(2, "0")}-${slug}`;
      let body = input.markdown.replace(/\r\n?/g, "\n").replace(/^\n+/, "");
      body = splitArticle(body).body;
      if (firstHeading(body) !== title) body = `# ${title}\n\n${body}`;
      if (!body.endsWith("\n")) body += "\n";
      const commit = await this.space.commit({
        [this.path(id)]: frontFor(title, slug, order, this.writer.key) + "\n" + body,
        [this.path(id, `drafts/${this.writer.key}/.gitkeep`)]: "",
        [this.path(id, "review/.gitkeep")]: "",
      }, `${title}: drafted in chat${trailers(this.writer, by)}`, this.writer);
      return { ...(await this.load(id))!, commit };
    });
  }

  /** In turn with the changes, so a read made just after a save sees it. */
  get(id: string): Promise<Draft | null> {
    return this.serial(() => this.load(id));
  }

  private async load(id: string): Promise<Draft | null> {
    const text = await this.space.read(this.path(id));
    if (text === null) return null;
    const { front, body } = splitArticle(text);
    const suggestions = await this.suggestions(id);
    const versions = this.passageStore && (await this.space.list(this.path(id, "versions"))).length && await this.passageStore.get(id);
    const data = versions && versions.status === 200 ? bodyPassages(records(versions.body), articlePrefix(text, body), body) : null;
    if (data) suggestions.push(...passageSuggestions(data, body));
    return { id, title: frontValue(front, "title") || firstHeading(body) || id, markdown: body, revision: revisionOf(body),
      comments: await this.threads(id), suggestions, passageCount: data?.passages.length };
  }

  private async must(id: string): Promise<Draft> {
    const d = await this.load(id);
    if (!d) throw new Error(`No draft is called "${clip(id)}". list_drafts names them.`);
    return d;
  }

  async list(): Promise<DraftSummary[]> {
    const out: DraftSummary[] = [];
    for (const name of await this.space.list("articles")) {
      if (!ID_RE.test(name)) continue;
      const d = await this.load(name);
      if (!d) continue;
      out.push({ id: d.id, title: d.title, words: wordCount(d.markdown), openComments: d.comments.filter((c) => !c.done).length, pendingSuggestions: d.suggestions.filter((s) => s.status === "pending").length, revision: d.revision });
    }
    return out;
  }

  /** Save the writer's Markdown, if the draft is still at `base`. The front matter stays the server's. */
  saveText(id: string, input: { base: string; markdown: string }, by: Actor): Promise<SaveResult> {
    return this.serial(async () => {
      const current = await this.must(id);
      const body = splitArticle(input.markdown).body;
      if (body === current.markdown) return { ok: true, draft: current };
      if (input.base !== current.revision) return { ok: false, conflict: true, draft: current };
      const commit = await this.writeBody(id, body, `${current.title}: the writer's edit${trailers(this.writer, by)}`);
      return { ok: true, draft: { ...(await this.must(id)), commit } };
    });
  }

  private async writeBody(id: string, body: string, message: string, extra: Record<string, string> = {}): Promise<string> {
    const text = (await this.space.read(this.path(id)))!;
    let { front } = splitArticle(text);
    const heading = firstHeading(body);
    if (front && heading && heading !== frontValue(front, "title")) front = front.replace(/^title:.*$/m, `title: ${yamlValue(heading)}`);
    return this.space.commit({ [this.path(id)]: (front ? front + "\n" : "") + body, ...extra }, message, this.writer);
  }

  // ---- sharing ----------------------------------------------------------------------------------------------

  /**
   * The piece's read-only share token, made on first asking; with `stop`, every token of the piece is removed and null
   * returned. The tokens live in the space (.descant/shares.json), so a share moves with the folder.
   */
  share(id: string, input: { stop?: boolean }, by: Actor): Promise<{ token: string | null; draft: Draft }> {
    return this.serial(async () => {
      const d = await this.must(id);
      const shares = parseShares(await this.space.read(SHARES_FILE));
      const mine = Object.keys(shares).filter((t) => shares[t] === id);
      if (input.stop) {
        if (mine.length) {
          for (const t of mine) delete shares[t];
          await this.space.commit({ [SHARES_FILE]: sharesFile(shares) }, `${d.title}: no longer shared${trailers(this.writer, by)}`, this.writer);
        }
        return { token: null, draft: d };
      }
      if (mine.length) return { token: mine[0]!, draft: d };
      const token = newShareToken();
      shares[token] = id;
      await this.space.commit({ [SHARES_FILE]: sharesFile(shares) }, `${d.title}: shared by a read-only link${trailers(this.writer, by)}`, this.writer);
      return { token, draft: d };
    });
  }

  /** The piece a share token opens, while it is shared; null otherwise. */
  fromShare(token: string): Promise<Draft | null> {
    if (!SHARE_RE.test(token)) return Promise.resolve(null);
    return this.serial(async () => {
      const id = parseShares(await this.space.read(SHARES_FILE))[token];
      return id && ID_RE.test(id) ? this.load(id) : null;
    });
  }

  // ---- suggestions -------------------------------------------------------------------------------------------

  versions(id: string, body: Record<string, unknown> | null, _by: Actor): Promise<VersionReply> {
    return this.serial(async () => {
      if (!this.passageStore) return { status: 501, body: { error: NO_PASSAGES } };
      const file = await this.file(id);
      if (file === null) return { status: 404, body: { error: "No draft has that id." } };
      const { body: markdown } = splitArticle(file);
      const front = articlePrefix(file, markdown);
      const action = body && versionOffsets(body, front.length);
      if (action && "articleBase" in action) {
        if (action.articleBase !== revisionOf(markdown)) {
          return { status: 409, body: { error: "The article changed. Open the passage again.", conflict: true } };
        }
        const latest = await this.passageStore.get(id);
        if (latest.status >= 400) return latest;
        action.articleBase = latest.body.articleSha;
      }
      const reply = action ? await this.passageStore.act(id, action) : await this.passageStore.get(id);
      if (reply.status >= 400) return reply;
      if (!action) return { ...reply, body: { ...bodyPassages(records(reply.body), front, markdown), articleSha: revisionOf(markdown) } };
      if (!reply.body.versions) return reply;
      const updated = action.action === "keep" ? await this.file(id) : file;
      const next = splitArticle(updated ?? file).body;
      return { ...reply, body: { ...reply.body, versions: { ...bodyPassages(records(reply.body.versions as Record<string, unknown>),
        front, next), articleSha: revisionOf(next) } } };
    });
  }

  proposeVersion(id: string, input: Proposal, by: Actor): Promise<VersionReply> {
    return this.serial(() => this.propose(id, input, by));
  }

  private propose(id: string, input: Proposal, by: Actor): Promise<VersionReply> {
    if (!this.passageStore) return Promise.resolve({ status: 501, body: { error: NO_PASSAGES } });
    this.path(id);
    return this.passageStore.agent(id, { ...input, request_id: randomUUID() }, by);
  }

  private async suggestions(id: string): Promise<Suggestion[]> {
    const raw = await this.space.read(this.path(id, "review/suggestions.json"));
    if (!raw) return [];
    try {
      const list = JSON.parse(raw)?.suggestions;
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  private suggestionsFile(list: Suggestion[]): string {
    return JSON.stringify({ suggestions: list }, null, 2) + "\n";
  }

  /** Propose edits; each names words in the draft exactly once. Nothing in the text changes. */
  suggest(id: string, input: { edits: Edit[] }, by: Actor): Promise<{ draft: Draft; added: Suggestion[]; refused: { find: string; reason: string }[] }> {
    return this.serial(async () => {
      const d = await this.must(id);
      const list = d.suggestions.filter((s) => !s.passageVersion);
      let n = list.reduce((m, s) => Math.max(m, Number(s.id.slice(1)) || 0), 0);
      const added: Suggestion[] = [];
      const refused: { find: string; reason: string }[] = [];
      const now = new Date().toISOString();
      for (const e of input.edits) {
        try {
          if (e.find === e.replace) throw new Error("The replacement is the same as the words.");
          const a = anchorIn(d.markdown, e.find);
          if (this.passageStore) {
            if (e.note?.trim()) throw new Error("This home cannot attach a reason to a passage proposal. Send this edit without a note.");
            const result = outcome(await this.propose(id, { quote: e.find, text: e.replace }, by));
            const { passage, version } = newVersion(result);
            added.push({ id: passage.id + ":" + version.stem, ...a, replace: version.text, note: "", by: version.by,
              created: version.created, status: "pending", passageVersion: true });
            continue;
          }
          const s: Suggestion = { id: "s" + ++n, ...a, replace: e.replace, note: (e.note ?? "").trim(), by: by.name || "agent", created: now, status: "pending" };
          list.push(s);
          added.push(s);
        } catch (err) {
          refused.push({ find: e.find, reason: (err as Error).message });
        }
      }
      if (added.length && !this.passageStore) {
        const what = added.length === 1 ? "one edit" : `${added.length} edits`;
        await this.space.commit({ [this.path(id, "review/suggestions.json")]: this.suggestionsFile(list) }, `${d.title}: ${what} suggested${trailers(this.writer, by)}`, this.writer);
      }
      return { draft: await this.must(id), added, refused };
    });
  }

  /**
   * The writer's decision on one suggestion. Accepting changes the text: the view sends the text it made (with the
   * edit applied where its undo can take it back), or the server applies the edit itself. Rejecting changes nothing.
   */
  decide(id: string, input: { suggestion: string; decision: "accepted" | "rejected"; base: string; markdown?: string }, by: Actor): Promise<SaveResult> {
    return this.serial(async () => {
      const d = await this.must(id);
      const s = d.suggestions.find((x) => x.id === input.suggestion);
      if (!s) throw new Error(`No suggestion ${clip(input.suggestion)} on this draft.`);
      if (s.passageVersion && this.passageStore) {
        if (input.base !== d.revision) return { ok: false, conflict: true, draft: d };
        if (s.status === input.decision && (input.markdown === undefined || input.markdown === d.markdown)) return { ok: true, draft: d };
        if (s.status !== "pending") throw new Error(`That suggestion is already ${s.status}.`);
        const [passage, stem] = s.id.split(":");
        const common = { passage, stem };
        if (input.decision === "accepted") {
          const current = records(outcome(await this.passageStore.get(id)));
          const span = current.passages.find((p) => p.id === passage)?.span;
          const file = (await this.file(id))!.replace(/\r\n?/g, "\n");
          if (!span) throw new Error("The passage lost its place in the article. Open the piece again.");
          const next = file.slice(0, span.start) + s.replace + file.slice(span.end);
          if (input.markdown !== undefined && splitArticle(next).body !== input.markdown) {
            throw new Error("Keeping this suggestion would save different words than the view shows. Open the piece again.");
          }
          const reply = await this.passageStore.act(id, { ...common, action: "keep", start: span.start, end: span.end,
            quote: file.slice(span.start, span.end), articleBase: current.articleSha });
          outcome(reply);
        } else {
          outcome(await this.passageStore.act(id, { ...common, action: "archive", archived: true }));
        }
        return { ok: true, draft: await this.must(id) };
      }
      if (s.status !== "pending") throw new Error(`That suggestion is already ${s.status}.`);
      s.status = input.decision;
      s.decided = new Date().toISOString();
      const list = d.suggestions.filter((s) => !s.passageVersion);
      const file = { [this.path(id, "review/suggestions.json")]: this.suggestionsFile(list) };
      const label = `“${clip(s.quote)}” → “${clip(s.replace)}”`;
      if (input.decision === "rejected") {
        await this.space.commit(file, `${d.title}: suggestion rejected, ${label}${trailers(this.writer, by)}`, this.writer);
        return { ok: true, draft: await this.must(id) };
      }
      const sent = input.markdown !== undefined ? splitArticle(input.markdown).body : null;
      // The text with the edit is already saved (the view saved it, then lost the answer): record the decision.
      if (sent !== null && sent === d.markdown) {
        await this.space.commit(file, `${d.title}: suggestion accepted, ${label}${trailers(this.writer, by)}`, this.writer);
        return { ok: true, draft: await this.must(id) };
      }
      if (input.base !== d.revision) return { ok: false, conflict: true, draft: d };
      const body = sent ?? applyEdit(d.markdown, s, s.replace);
      if (body === null) throw new Error("The words that suggestion changes are no longer in the draft.");
      await this.writeBody(id, body, `${d.title}: suggestion accepted, ${label}${trailers(this.writer, by)}`, file);
      return { ok: true, draft: await this.must(id) };
    });
  }

  /** The writer's words as a version beside the article (drafts/<writer>/<date>-<slug>.md), never over it. */
  keepVersion(id: string, input: { markdown: string; name: string }, by: Actor): Promise<{ path: string; commit: string }> {
    return this.serial(async () => {
      const d = await this.must(id);
      const name = input.name.replace(/\s+/g, " ").trim().slice(0, 80) || "kept";
      const day = new Date().toISOString().slice(0, 10);
      const folder = `articles/${id}/drafts/${this.writer.key}`;
      const taken = new Set(await this.space.list(folder));
      let file = `${day}-${slugify(name)}.md`;
      for (let n = 2; taken.has(file); n++) file = `${day}-${slugify(name)}-${n}.md`;
      const path = `${folder}/${file}`;
      const who = by.kind === "agent" ? `${by.name || "agent"}, for ${this.writer.key}` : `${this.writer.name}, in the chat`;
      const body = splitArticle(input.markdown).body;
      const text = `---\ntitle: ${yamlValue(name)}\nby: ${yamlValue(who)}\nbase: ${d.revision}\n---\n\n${body.endsWith("\n") ? body : body + "\n"}`;
      const commit = await this.space.commit({ [path]: text }, `${d.title}: a version kept beside the article${trailers(this.writer, by)}`, this.writer);
      return { path, commit };
    });
  }

  // ---- comments ----------------------------------------------------------------------------------------------

  private async threads(id: string): Promise<Thread[]> {
    const out: Thread[] = [];
    for (const name of await this.space.list(`articles/${id}/review`)) {
      if (!REVIEW_RE.test(name)) continue;
      const text = await this.space.read(this.path(id, "review/" + name));
      if (text) out.push(parseReview(text));
    }
    return out;
  }

  /**
   * Keep the view's threads as review files. A thread is matched to its file by its client id (the view's own id)
   * or its number; a new one gets the next number. A thread the view no longer sends is left as it is.
   */
  saveComments(id: string, input: { threads: Thread[] }, by: Actor): Promise<Draft> {
    return this.serial(async () => {
      const d = await this.must(id);
      const known = d.comments;
      let n = known.reduce((m, t) => Math.max(m, Number(t.number) || 0), 0);
      const files: Record<string, string> = {};
      const existingNames = new Map<string, string>();
      for (const name of await this.space.list(`articles/${id}/review`)) {
        const m = REVIEW_RE.exec(name);
        if (m) existingNames.set(m[1]!.padStart(3, "0"), name);
      }
      for (const t of input.threads.slice(0, 500)) {
        const clientId = String(t.clientId || t.id || "").slice(0, 80);
        const prior = known.find((k) => (clientId && k.clientId === clientId) || (t.number && k.number === t.number) || k.number === t.id);
        if (prior?.passage) continue; // Keeping a version can move an ordinary comment to its stack in another card.
        const number = prior?.number ?? String(++n).padStart(3, "0");
        const thread: Thread = {
          id: number, number, clientId: prior?.clientId || (/^[A-Za-z0-9_-]{1,80}$/.test(clientId) ? clientId : undefined),
          anchor: { quote: String(t.anchor?.quote ?? ""), prefix: String(t.anchor?.prefix ?? ""), suffix: String(t.anchor?.suffix ?? ""), blockText: String(t.anchor?.blockText ?? ""), version: String(t.anchor?.version ?? "") },
          author: oneLine(t.author) || "You", by: t.by === "agent" ? "agent" : "human", text: String(t.text ?? ""),
          created: prior?.created || String(t.created || new Date().toISOString()),
          status: statusOf(t), done: statusOf(t) !== "open",
          replies: (t.replies ?? []).slice(0, 200).map((r) => ({ ...(r.id ? { id: String(r.id).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 80) } : {}), author: oneLine(r.author) || "You", by: r.by === "agent" ? "agent" : "human", text: String(r.text ?? ""), created: String(r.created || "") })),
        };
        const slug = prior ? (existingNames.get(number)?.replace(/^[0-9]+-|\.md$/g, "") ?? commentSlug(thread.text)) : commentSlug(thread.text);
        const name = existingNames.get(number) ?? `${number}-${slug}.md`;
        files[`articles/${id}/review/${name}`] = renderReview(thread, slug);
        existingNames.set(number, name);
      }
      if (Object.keys(files).length) await this.space.commit(files, `${d.title}: comments${trailers(this.writer, by)}`, this.writer);
      return this.must(id);
    });
  }
}

const oneLine = (s: unknown) => String(s ?? "").replace(/[\r\n*]+/g, " ").trim().slice(0, 80);
const commentSlug = (text: string) => (String(text).toLowerCase().match(/[a-z0-9]+/g) ?? []).slice(0, 7).join("-") || "comment";
function statusOf(t: Thread): string {
  const raw = String(t.status || "").toLowerCase();
  if (["open", "done", "withdrawn", "answered"].includes(raw)) return raw === "open" && t.done ? "done" : raw;
  return t.done ? "done" : "open";
}
