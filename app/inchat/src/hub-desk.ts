// The writer API is the only store for this desk. A draft revision here is the article's Git
// commit, as used by the full app. A view's door grants access to one piece, using a separate MAC.
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { Desk } from "./desk.ts";
import { wordCount } from "./drafts.ts";
import type { Draft, DraftSummary, Edit, SaveResult, Suggestion, Thread } from "./drafts.ts";
import type { Actor } from "./space.ts";
import { bodyPassages, newVersion, passageSuggestions, records, versionOffsets, type PassageData, type Proposal, type VersionReply } from "./passage-data.ts";

const ID = /^[0-9]{2,4}-[a-z0-9]+(?:-[a-z0-9]+)*$/;
const PIECE_PATH = /^articles\/([^/]+)\/article\.md$/;
const SHA = /^[a-f0-9]{40}$/;
const pathOf = (id: string) => {
  if (!ID.test(id)) throw new Error("Choose a piece from list_drafts.");
  return `articles/${id}/article.md`;
};
const idOf = (path: string) => {
  const id = PIECE_PATH.exec(path)?.[1];
  return id && ID.test(id) ? id : null;
};
const at = (route: string, path: string) => route + "?path=" + encodeURIComponent(path);

// Keep the fences, original line endings and the first separating blank line exactly as read.
function split(text: string) {
  const front = /^---(?:\r?\n)(?:[^\n]*\n)*?---(?:\r?\n|$)(?:\r?\n)?/.exec(text)?.[0] ?? "";
  return { front, body: text.slice(front.length) };
}

function refused(status: number, reason: string): Error {
  if (status === 401) return new Error("Your chat key was refused by the Descant server. Check Chat keys in the server dashboard.");
  if (status === 423) return new Error("This article is being written somewhere else, so it cannot be changed here.");
  if (reason === "busy") return new Error("Another save is still finishing on the Descant server.");
  if (reason === "changed-on-disk") return new Error("The file changed outside the Descant app. The server will not save over those changes.");
  if (reason === "founder-marker") return new Error("A line marked for a writer must stay exactly as it is.");
  if (status === 403) return new Error("The Descant server does not allow this action with the chat key.");
  return new Error(`The Descant server could not complete this action (HTTP ${status}).`);
}

interface Reply {
  ok?: boolean;
  reason?: string;
}
interface Piece extends Reply {
  markdown: string;
  title: string;
  versions: { sha: string }[];
}
interface PieceWrite extends Reply {
  sha?: string;
  markdown?: string;
}
type Passages = Reply & PassageData;
interface Snapshot {
  draft: Draft;
  piece: Piece;
  passages: Passages;
}
interface CreatedFile extends Reply {
  path?: string;
  saved?: boolean;
  sha?: string;
}

export class HubDesk implements Desk {
  readonly links = false;
  readonly hub = true;
  readonly where: string;
  readonly keeperIdentity: string;
  readonly #key: string;
  readonly #origin: string;
  readonly #doorSecret: string;
  #person = { key: "", name: "Writer" };

  constructor(origin: string, key: string, options: { door?: boolean } = {}) {
    this.#origin = origin;
    this.#key = key;
    this.where = origin;
    this.#doorSecret = options.door ? createHmac("sha256", key).update("descant-door:" + origin).digest("hex") : "";
    this.keeperIdentity = createHmac("sha256", key).update("descant-keeper:" + origin).digest("hex");
  }

  get person() { return this.#person; }

  door(id: string): string | null {
    if (!this.#doorSecret || !ID.test(id)) return null;
    return id + "." + createHmac("sha256", this.#doorSecret).update(id).digest("hex").slice(0, 32);
  }

  fromDoor(key: string): string | null {
    const id = key.slice(0, key.lastIndexOf("."));
    const expected = this.door(id);
    return expected && key.length === expected.length && Buffer.byteLength(key) === expected.length &&
      timingSafeEqual(Buffer.from(key), Buffer.from(expected)) ? id : null;
  }

  async #request<T extends Reply | unknown[]>(route: string, body?: object): Promise<{ status: number; data: T }> {
    const payload = body && JSON.stringify(body);
    if (payload && payload.includes(this.#key)) throw new Error("Remove the chat key from the text before sending it to Descant.");
    let response: Response;
    let raw: string;
    try {
      response = await fetch(this.#origin + "/write/api/" + route, {
        headers: {
          Authorization: "Bearer " + this.#key,
          Accept: "application/json",
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        ...(payload ? { method: "POST", body: payload } : {}),
        cache: "no-store",
        redirect: "manual",
        signal: AbortSignal.timeout(12_000),
      });
      raw = await response.text();
    } catch {
      throw new Error("The Descant server could not be reached. Try again when it answers.");
    }
    // Never pass through provider error text, URLs, request metadata or a reflected credential.
    try {
      const data = JSON.parse(raw);
      if (data && typeof data === "object") {
        if (!JSON.stringify(data).includes(this.#key)) return { status: response.status, data: data as T };
        // A refusal may reflect a header. Retain the reason code for our fixed messages.
        if (!response.ok) return { status: response.status, data: { reason: data.reason } as T };
      }
    } catch { /* an unparseable response has no usable data */ }
    return { status: response.ok ? 502 : response.status, data: {} as T };
  }

  #check<T extends Reply | unknown[]>({ status, data }: { status: number; data: T }): T {
    if (status >= 200 && status < 300 && (Array.isArray(data) || data.ok !== false)) return data;
    throw refused(status, Array.isArray(data) ? "" : data.reason ?? "");
  }

  async #identify(): Promise<string> {
    const result = await this.#request<Reply & { role?: string; id?: string; who?: string }>("whoami");
    const { role, id, who } = this.#check(result);
    if (role !== "founder" || !who || !/^[a-z][a-z0-9-]{0,23}$/.test(who) || id !== "founder:" + who) {
      throw new Error("The Descant server did not confirm the chat key's writer.");
    }
    this.#person = { key: who, name: who };
    return who;
  }

  async #piece(path: string): Promise<Piece | null> {
    const reply = await this.#request<Piece>(at("piece", path));
    if (reply.status === 404) return null;
    const piece = this.#check(reply);
    if (typeof piece.markdown !== "string" || !Array.isArray(piece.versions)) {
      throw new Error("The Descant server did not return this piece's Markdown and history.");
    }
    return piece;
  }

  #project(id: string, piece: Piece, passages: Passages, comments: Thread[], revision?: string): Draft {
    const { front, body } = split(piece.markdown);
    return { id, title: piece.title || id, markdown: body, revision: revision ?? piece.versions.at(-1)?.sha ?? "",
      comments, suggestions: passageSuggestions(bodyPassages(passages, front, body), body), passageCount: passages.passages.length };
  }

  async #snapshot(id: string, who: string): Promise<Snapshot | null> {
    const path = pathOf(id);
    const piece = await this.#piece(path);
    if (!piece) return null;
    const [comments, versions] = await Promise.all([
      this.#request<Reply & { threads: Thread[] }>(at("comments", path) + "&actions=1&who=" + encodeURIComponent(who)),
      this.#request<Passages>(at("versions", path)),
    ]);
    const threads = this.#check(comments).threads;
    const passages = this.#check(versions);
    if (!Array.isArray(threads) || !Array.isArray(passages.passages)) {
      throw new Error("The Descant server did not return this piece's comments and passage versions.");
    }
    return { draft: this.#project(id, piece, passages, threads), piece, passages };
  }

  async #must(id: string, who: string): Promise<Snapshot> {
    const found = await this.#snapshot(id, who);
    if (!found) throw new Error("This piece is no longer on the Descant server. list_drafts lists the available pieces.");
    return found;
  }

  async get(id: string): Promise<Draft | null> {
    return (await this.#snapshot(id, await this.#identify()))?.draft ?? null;
  }

  async list(): Promise<DraftSummary[]> {
    const who = await this.#identify();
    const pieces = this.#check(await this.#request<{ path: string }[]>("pieces"));
    if (!Array.isArray(pieces)) throw new Error("The Descant server did not return a piece list.");
    const out: DraftSummary[] = [];
    const ids = pieces.map((piece) => idOf(piece.path)).filter((id) => id !== null);
    // The list carries titles and paths. Read counts in small batches to keep requests bounded.
    for (let i = 0; i < ids.length; i += 4) {
      const batch = await Promise.all(ids.slice(i, i + 4).map((id) => this.#snapshot(id, who)));
      for (const item of batch) {
        if (!item) continue;
        const d = item.draft;
        out.push({ id: d.id, title: d.title, words: wordCount(d.markdown), revision: d.revision,
          openComments: d.comments.filter((c) => !c.done).length,
          pendingSuggestions: d.suggestions.filter((s) => s.status === "pending").length });
      }
    }
    return out;
  }

  async create(input: { title: string; markdown: string }, _by: Actor): Promise<Draft> {
    const who = await this.#identify();
    const { path, sha } = this.#check(await this.#request<CreatedFile>("pieces/new", { who, title: input.title }));
    const id = path && idOf(path);
    if (!id || !sha || !SHA.test(sha)) throw new Error("The Descant server did not confirm which new piece it created.");
    try {
      const current = await this.#must(id, who);
      const markdown = split(input.markdown).body;
      const result = await this.#save(id, who, current, { base: sha, markdown });
      if (result.ok) return result.draft;
      throw new Error("The article changed before the supplied text could be saved.");
    } catch (e) {
      throw new Error(`Descant created piece ${id}. ${(e as Error).message} The supplied text may still need to be saved there.`);
    }
  }

  async #save(id: string, who: string, current: Snapshot, input: { base: string; markdown: string }): Promise<SaveResult> {
    const { piece, draft } = current;
    if (!SHA.test(input.base)) throw new Error("Open this piece again to get its saved revision before saving.");
    const path = pathOf(id);
    const markdown = split(piece.markdown).front + input.markdown;
    const { status, data } = await this.#request<PieceWrite>("piece", { path, who, base: input.base, markdown });
    if (status === 409 && data.reason === "moved-under-you" && data.sha && SHA.test(data.sha) && typeof data.markdown === "string") {
      const newer = { ...draft, markdown: split(data.markdown).body, revision: data.sha };
      return data.markdown === markdown ? { ok: true, draft: newer } : { ok: false, conflict: true, draft: newer };
    }
    if ((status === 200 && data.ok === true || status === 400 && data.reason === "no-change") && data.sha && SHA.test(data.sha)) {
      return { ok: true, draft: { ...draft, markdown: input.markdown, revision: data.sha, commit: data.sha } };
    }
    throw refused(status, data.reason ?? "");
  }

  async saveText(id: string, input: { base: string; markdown: string }, _by: Actor): Promise<SaveResult> {
    const who = await this.#identify();
    return this.#save(id, who, await this.#must(id, who), input);
  }

  async saveComments(id: string, input: { threads: Thread[] }, _by: Actor): Promise<Draft> {
    const who = await this.#identify();
    const current = await this.#must(id, who);
    const data = this.#check(await this.#request<Reply & { threads: Thread[]; refused?: unknown[] }>("comments",
      { path: pathOf(id), who, threads: input.threads }));
    if (data.refused?.length) throw new Error("The Descant server could not save every comment. Open the piece in Descant to check those threads.");
    if (!Array.isArray(data.threads)) throw new Error("The Descant server did not confirm the saved comments.");
    return { ...current.draft, comments: data.threads };
  }

  async keepVersion(id: string, input: { markdown: string; name: string }, _by: Actor): Promise<{ path: string; commit: string }> {
    const who = await this.#identify();
    const path = pathOf(id);
    if (!(await this.#piece(path))) throw new Error("This piece is no longer on the Descant server.");
    const piece = path.slice(0, -"/article.md".length);
    // The full app creates a draft first. Arbitrary unsaved text can then be saved to that
    // draft with its own base, leaving article.md and its founder metadata alone.
    const made = this.#check(await this.#request<CreatedFile>("drafts", { action: "create", who, piece, title: input.name }));
    const draftPath = made.path;
    const parent = `${piece}/drafts/${who}/`;
    if (!draftPath || !draftPath.startsWith(parent) ||
        !/^\d{4}-\d{2}-\d{2}-[a-z0-9-]+\.md$/.test(draftPath.slice(parent.length)) ||
        !made.sha || !SHA.test(made.sha)) throw new Error("The Descant server did not confirm the new version's path.");
    try {
      const draft = await this.#piece(draftPath);
      if (!draft) throw new Error("The new version could not be opened.");
      const { status, data } = await this.#request<PieceWrite>("piece",
        { path: draftPath, who, base: made.sha, markdown: split(draft.markdown).front + input.markdown });
      const sha = this.#check(status === 400 && data.reason === "no-change" ? { status: 200, data: { sha: data.sha } } : { status, data }).sha;
      if (!sha || !SHA.test(sha)) throw new Error("The Descant server did not confirm the version's save.");
      return { path: draftPath, commit: sha };
    } catch (e) {
      throw new Error(`Descant created version ${draftPath}. ${(e as Error).message} The text may still need to be saved there.`);
    }
  }

  async versions(id: string, body: Record<string, unknown> | null, _by: Actor): Promise<VersionReply> {
    const who = await this.#identify();
    const path = pathOf(id);
    const piece = await this.#piece(path);
    if (!piece) return { status: 404, body: { error: "No draft has that id." } };
    const { front, body: markdown } = split(piece.markdown);
    if (!body) {
      const { status, data } = await this.#request<Passages>(at("versions", path));
      if (status >= 400) return { status, body: { ...data, error: data.error || refused(status, data.reason ?? "").message } };
      return { status, body: bodyPassages(records(data), front, markdown) };
    }
    const action = { ...versionOffsets(body, front.length), path, who };
    const { status, data } = await this.#request<Reply & Record<string, unknown> & { versions?: Passages }>("versions", action);
    if (status >= 400) return { status, body: { ...data, error: data.error || refused(status, data.reason ?? "").message } };
    const next = body.action === "keep" && typeof body.start === "number" && typeof body.end === "number"
      ? markdown.slice(0, body.start) + (data.versions?.passages.find((p) => p.id === body.passage)?.versions.find((v) => v.stem === body.stem)?.text ?? "") + markdown.slice(body.end)
      : markdown;
    return { status, body: data.versions ? { ...data, versions: bodyPassages(data.versions, front, next) } : data };
  }

  async proposeVersion(id: string, input: Proposal, by: Actor): Promise<VersionReply> {
    const who = await this.#identify();
    return this.#propose(pathOf(id), who, input, by);
  }

  async #propose(path: string, who: string, input: Proposal, by: Actor): Promise<VersionReply> {
    const rawActor = (by.name ?? "").replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "").slice(0, 80);
    const actor = !rawActor || ["human", "you", "both", who].includes(rawActor.toLowerCase()) ? "chat-assistant" : rawActor;
    const { status, data } = await this.#request<Reply & Record<string, unknown>>("agent/version", {
      ...input, path, who, principal: who, actor, basis: "instruction", request_id: randomUUID(),
    });
    return { status, body: status >= 400 ? { ...data, error: data.error || refused(status, data.reason ?? "").message } : data };
  }

  async suggest(id: string, input: { edits: Edit[] }, by: Actor): Promise<{ draft: Draft; added: Suggestion[]; refused: { find: string; reason: string }[] }> {
    const who = await this.#identify();
    const path = pathOf(id);
    const current = await this.#must(id, who);
    const addedIds: string[] = [];
    const skipped = [];
    for (const edit of input.edits) {
      const start = current.draft.markdown.indexOf(edit.find);
      if (!edit.find.trim() || start < 0 || current.draft.markdown.indexOf(edit.find, start + 1) >= 0) {
        skipped.push({ find: edit.find, reason: "The quoted words must occur exactly once in the piece." });
        continue;
      }
      if (edit.find === edit.replace || edit.note?.trim()) {
        skipped.push({ find: edit.find, reason: edit.find === edit.replace ? "The replacement is the same as the quote."
          : "The writer API cannot attach a reason to a passage proposal. Send this edit without a note." });
        continue;
      }
      const { status, body } = await this.#propose(path, who, { quote: edit.find, text: edit.replace }, by);
      if (status === 400 || status === 404 || status === 409 || status === 422) {
        skipped.push({ find: edit.find, reason: status === 409
          ? "The quoted words overlap a passage or the passage files changed. Open the piece again."
          : `The Descant server refused this passage proposal (HTTP ${status}). Check its quote, text and agent name.` });
        continue;
      }
      this.#check({ status, data: body });
      const { passage, version } = newVersion(body);
      addedIds.push(passage.id + ":" + version.stem);
    }
    const draft = addedIds.length ? (await this.#must(id, who)).draft : current.draft;
    return { draft, added: draft.suggestions.filter((s) => addedIds.includes(s.id)), refused: skipped };
  }

  async decide(id: string, input: { suggestion: string; decision: "accepted" | "rejected"; base: string; markdown?: string }, _by: Actor): Promise<SaveResult> {
    const who = await this.#identify();
    const { draft, piece, passages } = await this.#must(id, who);
    const suggestion = draft.suggestions.find((s) => s.id === input.suggestion);
    if (!suggestion) throw new Error("This passage suggestion is no longer available.");
    if (suggestion.status === input.decision && (input.markdown === undefined || input.markdown === draft.markdown)) {
      return { ok: true, draft };
    }
    if (draft.revision !== input.base) {
      return { ok: false, conflict: true, draft };
    }
    if (suggestion.status !== "pending") throw new Error("This passage suggestion has already been decided.");
    const [passage, stem] = suggestion.id.split(":");
    const record = passages.passages.find((p) => p.id === passage)!;
    const common = { path: pathOf(id), who, passage, stem };
    let nextMarkdown = piece.markdown;
    let action: object;
    if (input.decision === "accepted") {
      const span = record.span;
      if (!span) throw new Error("The passage lost its place in the article. Open the piece again.");
      const { start, end } = span;
      const { front } = split(piece.markdown);
      nextMarkdown = piece.markdown.slice(0, start) + suggestion.replace + piece.markdown.slice(end);
      if (start < front.length || input.markdown !== undefined && nextMarkdown !== front + input.markdown) {
        throw new Error("Keeping this suggestion would save different words than the view shows. Open the piece again.");
      }
      action = { action: "keep", articleBase: input.base, start, end, quote: piece.markdown.slice(start, end) };
    } else {
      action = { action: "archive", archived: true };
    }
    const result = await this.#request<Reply & { sha: string; versions: Passages }>("versions", { ...common, ...action });
    if (result.status === 409) {
      const fresh = (await this.#must(id, who)).draft;
      if (fresh.revision !== draft.revision) return { ok: false, conflict: true, draft: fresh };
      throw new Error("The passage or its review files changed. Open the piece again before deciding.");
    }
    const data = this.#check(result);
    if (!data.versions || !Array.isArray(data.versions.passages) || !SHA.test(data.sha)) {
      throw new Error("The Descant server did not confirm the passage decision.");
    }
    const revision = input.decision === "accepted" ? data.versions.articleSha : draft.revision;
    if (!SHA.test(revision)) throw new Error("The Descant server did not confirm the article revision.");
    return { ok: true, draft: { ...this.#project(id, { ...piece, markdown: nextMarkdown }, data.versions,
      draft.comments, revision), commit: data.sha } };
  }
}
