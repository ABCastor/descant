// The chat writer's passage versions, using the full app's Markdown records and commit trailers.
import { HomeMoved } from "./github-space.ts";
import { anchorKeys, context, creditClass, kind, makeAnchor, offset, recredit, resolveAnchor, type Anchor, type Credit, type Span } from "./passage-anchor.ts";
import { safePath, UnsafeSpacePath, type Actor, type Writer, type WritingSpace } from "./space.ts";

export interface VersionsAnswer { status: number; body: Record<string, unknown> }
type Fields = Record<string, unknown>;
interface Choice { at: string; who: string; kind: string; a: string; b: string }
interface Words { by: string; text: string; credit: string; stem: string }
interface Version extends Words {
  created: string;
  from: string;
  hidden: boolean;
  archived: boolean;
  sha: string;
  letter: string;
}
interface Passage {
  id: string;
  slug: string;
  title: string;
  created: string;
  anchor: Anchor;
  kept: string;
  choices: Choice[];
  folder: string;
  versions: Version[];
  span: Span | null;
}

const slugPattern = "[a-z0-9]+(?:-[a-z0-9]+)*";
const folderPattern = new RegExp("^([0-9]{3,})-(" + slugPattern + ")$");
const stemPattern = new RegExp("^[0-9]{4}-[0-9]{2}-[0-9]{2}-" + slugPattern + "(?![\\s\\S])");
const validStem = (value: unknown): value is string => typeof value === "string" && value.length <= 160 && stemPattern.test(value);
const numberId = (value: number) => String(value).padStart(3, "0");
const validId = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9]{3,12}$/.test(value) && Number(value) > 0 && numberId(Number(value)) === value;
const lastPart = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const datedStem = (date: string, by: string) => date.slice(0, 10) + "-" +
  by.split(", for ", 1)[0]!.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 80).replace(/-$/, "");
const slug = (text: string) => (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).slice(0, 7).join("-") || "comment";
const articleHeader = (text: string) => /^---\n[\s\S]*?\n---\n/.exec(text)?.[0] ?? "";
const jsonLine = (key: string, value: unknown) => key + ": " + JSON.stringify(value);
const lineBreak = /\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/;
const deletionNote = /^was on [A-Z]+, deleted$/;

const intersects = (a: Span, b: Span) => a.start === b.start && a.end === b.end || a.start < b.end && b.start < a.end;
const blockBreak = /\n[ \t]*\n(?:[ \t]*\n)*/;
const wordRuns = /[\p{L}\p{N}]+/gu;
const sentenceEnd = /[.!?]["’”')\]]*\s*$/;
const codePoints = (s: string) => [...s].length;

function recover(source: string, { anchor: { quote, prefix, suffix }, versions }: Passage, bodyStart: number): Span | null {
  const body = source.slice(bodyStart);
  if (!quote || body.includes(quote) || blockBreak.test(quote)) return null;

  const before = [...prefix.replace(/[ \t]+$/, "")].slice(-16).join("");
  const after = [...suffix.replace(/^[ \t]+/, "")].slice(0, 16).join("");
  const usable = (s: string) => codePoints(s) === 16 && (s.match(wordRuns)?.length ?? 0) >= 2;
  const contextMatches = ({ start, end }: Span) =>
    usable(before) && [...source.slice(Math.max(0, start - 256), start)].slice(-128).join("").replace(/[ \t]+$/, "").endsWith(before) ||
    usable(after) && [...source.slice(end, end + 256)].slice(0, 128).join("").replace(/^[ \t]+/, "").startsWith(after);
  const texts = new Set(versions.map((v) => v.text.trim()).filter(Boolean));
  const words = (s: string) => {
    const tokens = s.toLowerCase().match(wordRuns) ?? [];
    const counts = new Map<string, number>();
    for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
    return { counts, length: tokens.length };
  };
  const known = [...texts, quote].map(words);
  const exact = new Map<string, Span>(), similar = new Map<string, Span>();
  const add = (places: Map<string, Span>, span: Span) => places.set(`${span.start}:${span.end}`, span);
  const isWord = (s: string) => /[\p{L}\p{N}]/u.test(s);
  const blocks = new RegExp(String.raw`\S[\s\S]*?(?=${blockBreak.source}|(?![\s\S]))`, "g");
  let fence = "";
  for (const block of body.matchAll(blocks)) {
    const paragraph = block[0].trimEnd(), offset = bodyStart + block.index!;
    let inCode = !!fence;
    for (const marker of paragraph.matchAll(/^ {0,3}(`{3,}|~{3,})([^\n]*)/gm)) {
      inCode = true;
      if (!fence) fence = marker[1]!;
      else if (marker[1]!.startsWith(fence) && !marker[2]!.trim()) fence = "";
    }
    if (inCode || /^(?:[#>`~]|(?:[-*+]|\d+[.)])[ \t])/.test(paragraph)) continue;
    for (const text of texts) {
      if (blockBreak.test(text)) continue;
      for (let hit = paragraph.indexOf(text); hit >= 0; hit = paragraph.indexOf(text, hit + 1)) {
        const end = hit + text.length;
        if (isWord([...paragraph.slice(Math.max(0, hit - 2), hit)].at(-1) ?? "") && isWord([...text][0]!) ||
            isWord([...paragraph.slice(end, end + 2)][0] ?? "") && isWord([...text].at(-1)!)) continue;
        const span = { start: offset + hit, end: offset + end };
        if (contextMatches(span)) add(exact, span);
      }
    }
    const spans: Span[] = [];
    if ((!prefix || new RegExp(blockBreak.source + "[ \\t]*$").test(prefix)) &&
        (!suffix || new RegExp("^[ \\t]*" + blockBreak.source).test(suffix))) {
      spans.push({ start: offset, end: offset + paragraph.length });
    }
    if (sentenceEnd.test(quote)) {
      let start = 0;
      const ends = [...paragraph.matchAll(/[.!?]["’”')\]]*(?=[ \t]+[A-Z])/g)].map((m) => m.index! + m[0].length);
      for (const end of [...ends, paragraph.length]) {
        spans.push({ start: offset + end - paragraph.slice(start, end).trimStart().length, end: offset + end });
        start = end;
      }
    }
    for (const span of spans) {
      if (!contextMatches(span)) continue;
      const candidate = words(source.slice(span.start, span.end));
      if (known.some((wording) => {
        let shared = 0;
        for (const [word, count] of wording.counts) shared += Math.min(count, candidate.counts.get(word) ?? 0);
        return shared >= 6 && 8 * shared >= 3 * (wording.length + candidate.length);
      })) add(similar, span);
    }
  }
  const matches = [...exact.values()];
  const candidates = matches.concat([...similar.values()].filter((span) =>
    !matches.some((match) => span.start <= match.start && match.end <= span.end)));
  if (candidates.length !== 1) return null;
  const { start, end } = candidates[0]!;
  const confirmed = resolveAnchor(source, makeAnchor(source, { start, end }));
  return confirmed?.start === start && confirmed.end === end ? confirmed : null;
}
const whitespace = /[\p{White_Space}\x1c-\x1f]+/u;

let lastStamp = 0;
function now(): string {
  lastStamp = Math.max(lastStamp + 1, Date.now() * 1000);
  return new Date(Math.floor(lastStamp / 1000)).toISOString().replace("Z", String(lastStamp % 1000).padStart(3, "0") + "Z");
}

function timestamp(value: string): number {
  const ms = /(?:Z|[+-]\d\d:\d\d)$/.test(value) ? Date.parse(value) : NaN;
  if (!Number.isFinite(ms)) return -1;
  return ms * 1000 + Number((/\.(\d{3})(\d{1,3})/.exec(value)?.[2] ?? "").padEnd(3, "0"));
}

async function hash(text: string, algorithm = "SHA-256"): Promise<string> {
  const bytes = await crypto.subtle.digest(algorithm, new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const blob = (raw: string) => hash("blob " + new TextEncoder().encode(raw).length + "\0" + raw, "SHA-1");
const articleRevision = (raw: string) => hash(raw);

class Refusal extends Error {
  readonly answer: VersionsAnswer;

  constructor(status: number, error: string, fields: Fields = {}) {
    super(error);
    this.answer = { status, body: { ok: false, error, ...fields } };
  }
}

function moved(error: string, fields: Fields = {}): never {
  throw new Refusal(409, error, { conflict: true, ...fields });
}

function passageText(value: unknown): string {
  if (typeof value !== "string" || /\0|[\uD800-\uDFFF]/u.test(value)) throw new Error("Passage text must be a Markdown string.");
  return value;
}

function readFields(markdown: string): { fields: Fields; anchor: Fields; body: string } {
  const header = /^---\n([\s\S]*?)\n---\n/.exec(markdown);
  if (!header) throw new Error("A passage record needs a Markdown header.");
  const fields: Fields = {}, anchor: Fields = {};
  let insideAnchor = false;
  for (const line of header[1]!.split("\n")) {
    if (line === "anchor:") { insideAnchor = true; continue; }
    const match = /^(  )?([a-z]+): (.*)$/s.exec(line);
    if (!match) continue;
    if (!match[1]) insideAnchor = false;
    let value: unknown = match[3]!;
    try { value = JSON.parse(match[3]!); } catch { /* a plain scalar */ }
    (insideAnchor ? anchor : fields)[match[2]!] = value;
  }
  return { fields, anchor, body: markdown.slice(header[0].length) };
}

function stringField(fields: Fields, key: string): string {
  const value = Object.hasOwn(fields, key) ? fields[key] : "";
  if (typeof value !== "string") throw new Error("A passage record has an invalid " + key + " field.");
  return value;
}

function parsePassage(raw: string): Omit<Passage, "folder" | "versions" | "span"> {
  const { fields, anchor, body } = readFields(raw);
  const id = stringField(fields, "passage"), slug = stringField(fields, "slug"), kept = stringField(fields, "kept");
  const title = validId(id) && new RegExp("^# " + id + "\\. (.+)$", "m").exec(body)?.[1];
  if (!title || !folderPattern.test(id + "-" + slug) || !validStem(kept)) {
    throw new Error("A passage README needs a number, slug, title and kept version.");
  }
  const choices: Choice[] = [];
  const heading = "\n## Choices\n";
  const section = body.indexOf(heading);
  if (section >= 0) {
    for (const row of body.slice(section + heading.length).split(lineBreak)) {
      const match = /^- (\S+) (\S+): (?:kept (\S+)|(\S+) (over|same as) (\S+))$/.exec(row);
      if (match) {
        const [, at, who, marked, a, kind, b] = match;
        choices.push({ at: at!, who: who!, kind: marked ? "kept" : kind!.split(" ")[0]!, a: marked || a!, b: b ?? "" });
      }
    }
  }
  return { id, slug, title, kept, created: stringField(fields, "created"), choices,
    anchor: { quote: stringField(anchor, "quote"), prefix: stringField(anchor, "prefix"), suffix: stringField(anchor, "suffix") } };
}

function renderPassage(passage: Passage): string {
  const { id, title, slug, kept, created, anchor, choices } = passage;
  const lines = ["---", jsonLine("passage", id), jsonLine("slug", slug), jsonLine("kept", kept), jsonLine("created", created),
    "anchor:", ...anchorKeys.map((key) => "  " + jsonLine(key, anchor[key])), "---", "",
    "# " + id + ". " + title, "", "The article reads the kept version. Each file here holds one version, named by day and author.",
    "", "## Choices"];
  if (choices.length) lines.push("");
  for (const { at, who, kind, a, b } of choices) {
    lines.push("- " + at + " " + who + ": " + (kind === "kept" ? "kept " + a : a + (kind === "same" ? " same as " : " over ") + b));
  }
  return lines.join("\n") + "\n";
}

async function parseVersion(raw: string, stem: string): Promise<Version> {
  const { fields, body } = readFields(raw);
  return { stem, by: stringField(fields, "by"), created: stringField(fields, "created"), from: stringField(fields, "from"),
    credit: stringField(fields, "credit"), hidden: fields.hidden === true, archived: fields.archived === true,
    text: body.endsWith("\n") ? body.slice(0, -1) : body, sha: await blob(raw), letter: "" };
}

function renderVersion(version: Version): string {
  const lines = ["---"];
  for (const key of ["by", "created", "from", "credit", "hidden", "archived"] as const) {
    if (version[key]) lines.push(jsonLine(key, version[key]));
  }
  return lines.join("\n") + "\n---\n" + version.text + "\n";
}

function letter(index: number): string {
  let result = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) result = String.fromCharCode(65 + (n - 1) % 26) + result;
  return result;
}

function withWords(version: Version, text: string, writer: Credit): Version {
  return version.text === text ? version : {
    ...version, text, credit: recredit(version.text, version.credit, creditClass(version.by), text, writer),
  };
}

interface Message {
  author: string;
  created: string;
  by: "" | "human" | "agent";
  text: string;
  id?: string;
  messageRef?: string;
  writer?: string;
  principal?: string;
  model?: string;
  color?: string;
}

interface Reply extends Message { basis: string; offer: null }
interface Thread extends Message {
  id: string;
  anchor: Anchor & { blockText: string; version: string; more?: unknown[]; chosenPlace?: Fields };
  replies: Reply[];
  done: boolean;
  status: string;
  note: string;
  reanchoredFrom: string;
  refersTo: string;
  passage?: string;
  on?: string[] | "all";
  statusRev?: number;
  clientId?: string;
}

interface ReviewDocument { path: string; slug: string; source: string; preamble: string; thread: Thread }

const signature = /^\*\*(.+?)\*\*,\s*(\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?)(?:\s+\((.*?)\))?:\s*$/;
const byKind = (value: unknown) => value === "agent" ? "agent" : value === "human" ? "human" : "";
const replyId = /^[A-Za-z0-9_-]{1,80}(?![\s\S])/;
const reviewName = /^([0-9]+)-(.*)\.md$/;

// Python emits spaces in arrays and objects. Keep the same bytes in review fields and agent request fingerprints.
function pythonJson(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(pythonJson).join(", ") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.entries(value).map(([key, item]) => JSON.stringify(key) + ": " + pythonJson(item)).join(", ") + "}";
  }
  return JSON.stringify(value ?? null);
}

function association(passage: unknown, on: unknown): Pick<Thread, "passage" | "on"> {
  if (passage == null && on == null) return {};
  if (!validId(passage) || !(on === "all" ||
      Array.isArray(on) && on.length && on.every(validStem) && new Set(on).size === on.length)) {
    throw new Error("A version thread needs its passage and a list of versions or all.");
  }
  return { passage, on };
}

function display(fields: Fields): Pick<Message, "principal" | "model" | "color"> {
  const { principal, model, color } = fields;
  return {
    ...(typeof principal === "string" && /^[a-z0-9_-]+$/i.test(principal) ? { principal } : {}),
    ...(typeof model === "string" && /^[A-Za-z0-9._:/+-]{1,80}$/.test(model) ? { model } : {}),
    ...(typeof color === "string" && /^#[0-9a-f]{6}$/i.test(color) ? { color } : {}),
  };
}

function commentScalar(text: string): unknown {
  const value = text.trim();
  if (value.startsWith('"')) { try { return JSON.parse(value); } catch { /* a plain scalar */ } }
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replace(/''/g, "'");
  return value;
}

function readAnnotation(value: unknown): unknown {
  if (typeof value !== "string") return undefined;
  try { return JSON.parse(value); } catch { return undefined; }
}

function chosenPlace(value: unknown): Fields | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { blockId, blockText, start, end, docHash } = value as Fields;
  if (typeof blockId === "string" && typeof blockText === "string" && typeof start === "number" &&
      typeof end === "number" && Number.isInteger(start) && Number.isInteger(end) &&
      start >= 0 && end > start && end <= blockText.length) {
    return { blockId, blockText, start, end, ...(Number.isInteger(docHash) ? { docHash } : {}) };
  }
  return undefined;
}

function anchorParts(value: unknown): Fields[] {
  return Array.isArray(value) ? value.filter((part) => typeof part?.quote === "string" && part.quote).slice(0, 10)
    .map(({ quote, suffix, blockText }) => ({ quote, suffix: typeof suffix === "string" ? suffix : "",
      blockText: typeof blockText === "string" ? blockText : "" })) : [];
}

function parseReview(path: string, raw: string): ReviewDocument {
  const lines = raw.split(lineBreak);
  if (lines[0] !== "---") throw new Error("comment file has no frontmatter");
  const end = lines.indexOf("---", 1);
  if (end < 0) throw new Error("comment frontmatter is not closed");
  const meta: Fields = {}, anchor: Fields = {};
  let insideAnchor = false;
  for (const line of lines.slice(1, end)) {
    if (line === "anchor:") { insideAnchor = true; continue; }
    const match = /^(  )?([a-z_]+):\s*(.*)$/.exec(line);
    if (!match) continue;
    const [, indent, key, scalar] = match;
    if (!indent) insideAnchor = false;
    const value = commentScalar(scalar!);
    if (indent && insideAnchor) anchor[key!] = value;
    else if (!indent) meta[key!] = key === "on" && typeof value === "string" && value.startsWith("[") ? JSON.parse(value) : value;
  }
  const name = reviewName.exec(lastPart(path))!;
  const id = String(meta.thread || "");
  if (id !== name[1]) throw new Error("the review filename and thread ID disagree");
  const body = lines.slice(end + 1);
  const heading = body.findIndex((line) => line.startsWith("# "));
  const starts = body.flatMap((line, at) => {
    const match = signature.exec(line);
    return match ? [{ at, match }] : [];
  });
  if (heading < 0 || !starts.length) throw new Error("comment file has no heading or person block");
  let note = "";
  const messages = starts.map(({ at, match }, index): Reply => {
    const content = body.slice(at + 1, starts[index + 1]?.at);
    const kept = content.filter((line) => {
      const trimmed = line.trim();
      if (trimmed.startsWith("_Re-anchored ") && trimmed.endsWith("_")) {
        note = trimmed.slice(1, -1);
        return false;
      }
      return !(trimmed === "---" && content.some((item) => item.trim().startsWith("_Re-anchored ")));
    });
    const tags = (match[3] ?? "").split(",").map((part) => part.trim()).filter(Boolean);
    const optional = (key: string) => tags.find((value) => value.startsWith(key + ":"))?.slice(key.length + 1);
    const id = optional("reply"), messageRef = optional("message"), writer = optional("writer");
    if (id !== undefined && !replyId.test(id)) throw new Error("a reply id must be 1 to 80 letters, numbers, underscores or hyphens");
    return { ...(id ? { id } : {}), ...(messageRef === undefined ? {} : { messageRef }), ...(writer === undefined ? {} : { writer }),
      ...display({ principal: optional("principal"), model: optional("model"), color: optional("color") }),
      author: match[1]!, created: match[2]!, by: tags.includes("agent") ? "agent" : "human", text: kept.join("\n").trim(),
      basis: tags.filter((word) => !/^(?:agent$|human$|(?:reply|message|writer|principal|model|color):)/.test(word)).join(", "), offer: null };
  });
  const first = messages[0]!;
  const status = String(meta.status || "open");
  const chosen = chosenPlace(readAnnotation(anchor.chosen_place));
  const parts = anchorParts(readAnnotation(anchor.more));
  return {
    path, slug: String(meta.slug || name[2]), source: String(meta.source || "castor-writing-app"),
    preamble: body.slice(heading + 1, starts[0]!.at).join("\n").trim(),
    thread: {
      id, ...display(meta), ...association(meta.passage, meta.on),
      ...(/^\d+$/.test(String(meta.status_rev || "")) ? { statusRev: Number(meta.status_rev) } : {}),
      anchor: { quote: String(anchor.quote || ""), prefix: String(anchor.prefix || ""), suffix: String(anchor.suffix || ""),
        blockText: String(anchor.block || ""), version: String(anchor.version || ""),
        ...(parts.length ? { more: parts } : {}), ...(chosen ? { chosenPlace: chosen } : {}) },
      author: String(meta.author || first.author || "You"), by: byKind(meta.by), text: first.text,
      created: String(meta.created || first.created), replies: messages.slice(1), done: status !== "open", status,
      note: String(meta.deleted_note || note), reanchoredFrom: String(anchor.reanchored_from || ""), refersTo: String(anchor.refers_to || ""),
      ...(meta.message_ref ? { messageRef: String(meta.message_ref) } : {}), ...(meta.writer ? { writer: String(meta.writer) } : {}),
      ...(meta.client_id ? { clientId: String(meta.client_id) } : {}),
    },
  };
}

const commentQuote = (value: string) => JSON.stringify(value).replace(/[\x85\u2028\u2029]/g, (char) =>
  "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"));

function renderReview(doc: ReviewDocument, thread: Thread): string {
  const { anchor, note } = thread;
  const lines = ["---", "thread: " + thread.id, "slug: " + doc.slug, "status: " + thread.status, "author: " + thread.author,
    "by: " + (thread.by || "human"), "created: " + thread.created, "source: " + doc.source];
  for (const [key, value] of Object.entries(display({ ...thread }))) lines.push(key + ": " + commentQuote(value));
  for (const [key, value] of [["message_ref", thread.messageRef], ["writer", thread.writer], ["client_id", thread.clientId]]) {
    if (value) lines.push(key + ": " + commentQuote(value));
  }
  for (const [key, value] of Object.entries(association(thread.passage, thread.on))) lines.push(key + ": " + pythonJson(value));
  if (thread.statusRev) lines.push("status_rev: " + thread.statusRev);
  if (deletionNote.test(note)) lines.push("deleted_note: " + commentQuote(note));
  lines.push("anchor:");
  for (const [key, value] of [["quote", anchor.quote], ["prefix", anchor.prefix], ["suffix", anchor.suffix],
    ["block", anchor.blockText], ["version", anchor.version]] as const) {
    lines.push("  " + key + ": " + commentQuote(value));
  }
  if (anchor.chosenPlace) lines.push("  chosen_place: " + commentQuote(pythonJson(anchor.chosenPlace)));
  if (anchor.more) lines.push("  more: " + commentQuote(pythonJson(anchor.more)));
  if (thread.reanchoredFrom) lines.push("  reanchored_from: " + commentQuote(thread.reanchoredFrom));
  if (thread.refersTo) lines.push("  refers_to: " + commentQuote(thread.refersTo));
  lines.push("---", "", "# " + thread.id + ". " + doc.slug.replace(/-/g, " "));
  if (doc.preamble) lines.push("", doc.preamble);
  lines.push("", "**" + thread.author + "**, " + thread.created.slice(0, 10) + ":", "", thread.text);
  if (note && !deletionNote.test(note)) lines.push("", "---", "", "_" + note + "_");
  for (const reply of thread.replies) {
    const tags: string[] = [reply.by || "human"];
    for (const [key, value] of [["reply", reply.id], ["message", reply.messageRef], ["writer", reply.writer],
      ...Object.entries(display({ ...reply })), ["", reply.basis]]) {
      if (value) tags.push(key ? key + ":" + value : value);
    }
    lines.push("", "**" + reply.author + "**, " + (reply.created || thread.created) + " (" + tags.join(", ") + "):", "", reply.text);
  }
  return lines.join("\n").trimEnd() + "\n";
}

function commentText(body: Fields): string {
  const text = passageText(body.text).trim();
  if (!text || [...text].length > 30_000 || text.split(lineBreak).some((line) => signature.test(line))) {
    throw new Error("Write a comment of up to 30,000 characters, without a comment signature.");
  }
  return text;
}

function ordinary(thread: Thread, anchor?: Anchor): Thread {
  const { passage: _passage, on: _on, ...result } = thread;
  return anchor ? { ...result, anchor: { ...anchor, blockText: "", version: "" } } : result;
}

interface CommentEvent { thread: string; slot: string; rev: number; state: Fields }
function projectThread(thread: Thread, events: CommentEvent[]): Record<string, unknown> {
  const slots = new Map<string, CommentEvent>();
  for (const event of events) {
    if (event.thread === thread.id && event.rev > (slots.get(event.slot)?.rev ?? 0)) slots.set(event.slot, event);
  }
  const status = slots.get("status");
  const applyStatus = status && !thread.passage && status.rev > (thread.statusRev ?? 0);
  const messages = [thread, ...thread.replies].map((message, index) => {
    const ref = message.messageRef || (index ? "local-reply:" + (message.id || index) : "local-root:" + thread.id);
    const event = slots.get("message:" + ref);
    const withdrawn = Boolean(event?.state.withdrawn);
    const count = [...slots].filter(([key, item]) => key.startsWith("reaction:" + ref + ":") && key.endsWith(":agree") && item.state.active).length;
    return { ...message, messageRef: ref, text: event ? (withdrawn ? "Comment withdrawn." : event.state.text) : message.text,
      actions: { messageRef: ref, rev: event?.rev ?? 0, withdrawn, permissions: { edit: false, withdraw: false, react: false },
        reactions: { agree: { count, active: false, rev: 0 } } } };
  });
  return { ...messages[0], ...(applyStatus ? status.state : {}), replies: messages.slice(1),
    statusActions: { rev: status?.rev ?? 0, canResolve: false } };
}

export class PassageStore {
  readonly #space: WritingSpace;
  readonly #writer: Writer;

  constructor(space: WritingSpace, writer: Writer) {
    this.#space = space;
    this.#writer = writer;
  }

  get(articleId: string): Promise<VersionsAnswer> {
    return this.#run(articleId, true, (article) => article.payload());
  }

  act(articleId: string, body: Fields): Promise<VersionsAnswer> {
    return this.#run(articleId, false, (article) => article.act(body));
  }

  agent(articleId: string, body: Fields, actor: Actor): Promise<VersionsAnswer> {
    return this.#run(articleId, false, (article) => article.agent(body, actor));
  }

  async #run(articleId: string, reading: boolean, work: (article: ArticlePassages) => Promise<Fields>): Promise<VersionsAnswer> {
    const run = async () => {
      await this.#space.refresh?.();
      const article = await ArticlePassages.load(this.#space, this.#writer, articleId);
      return { status: 200, body: await work(article) };
    };
    try {
      return await (this.#space.exclusive ? this.#space.exclusive(run) : run());
    } catch (error) {
      if (error instanceof Refusal) return error.answer;
      if (error instanceof UnsafeSpacePath) return { status: 403, body: { ok: false, error: error.message } };
      if (error instanceof HomeMoved) return { status: 409, body: { ok: false, error: error.message, conflict: true } };
      return { status: reading ? 422 : 400, body: { ok: false, error: (error instanceof Error ? error.message : String(error)).slice(0, 800) } };
    }
  }
}

class ArticlePassages {
  readonly path: string;
  readonly root: string;
  readonly bodyStart: number;
  readonly records = new Map<string, Passage>();
  readonly edits = new Map<string, string | null>();
  #review?: { documents: ReviewDocument[]; held: string[] };
  #events?: { any: boolean; committed: CommentEvent[] };
  #deleted?: Set<string>;

  readonly space: WritingSpace;
  readonly writer: Writer;
  readonly folder: string;
  readonly source: string;

  constructor(space: WritingSpace, writer: Writer, folder: string, source: string) {
    this.space = space;
    this.writer = writer;
    this.folder = folder;
    this.source = source;
    this.path = folder + "/article.md";
    this.root = folder + "/versions";
    this.bodyStart = articleHeader(source).length;
  }

  static async load(space: WritingSpace, writer: Writer, id: string): Promise<ArticlePassages> {
    if (typeof id !== "string" || !id.trim() || /[\x00-\x1f/]/.test(id)) throw new Refusal(404, "Choose an existing article.");
    const folder = "articles/" + id;
    try { safePath(folder); } catch { throw new Refusal(404, "Choose an existing article."); }
    const source = await space.read(folder + "/article.md");
    if (source === null) throw new Refusal(404, "Choose an existing article.");
    const result = new ArticlePassages(space, writer, folder, source);
    for (const name of await space.list(result.root)) {
      const match = folderPattern.exec(name);
      if (!match || !validId(match[1])) continue;
      const folder = result.root + "/" + name;
      const files = await space.list(folder);
      if (!files.includes("README.md")) continue;
      const readme = await space.read(folder + "/README.md");
      if (readme === null) continue;
      const record = parsePassage(readme);
      if (record.id !== match[1] || record.slug !== match[2] || result.records.has(record.id)) {
        throw new Error("Passage folders must have unique numbers and match their README.");
      }
      const versions = await Promise.all(files.filter((file) => file.endsWith(".md") && validStem(file.slice(0, -3)))
        .map(async (file) => {
          const raw = await space.read(folder + "/" + file);
          if (raw === null) throw new Error("A passage version file moved while it was read.");
          return parseVersion(raw, file.slice(0, -3));
        }));
      if (!versions.some((version) => version.stem === record.kept)) {
        throw new Error("Passage " + record.id + " is missing its kept version file.");
      }
      versions.sort((a, b) => timestamp(a.created) - timestamp(b.created) || (a.stem < b.stem ? -1 : 1));
      versions.forEach((value, i) => { value.letter = letter(i); });
      const span = resolveAnchor(source, record.anchor);
      result.records.set(record.id, { ...record, folder, versions, span: span && span.start >= result.bodyStart ? span : null });
    }
    return result;
  }

  async payload(): Promise<Fields> {
    const recoveries = this.recoveries();
    const passages = [...this.records.values()].sort((a, b) => Number(a.id) - Number(b.id)).map((record) => ({
      ...record, versions: record.versions.map((version) => ({ ...this.liveVersion(record, version), kind: kind(version.by) })),
      ...(recoveries.has(record.id) ? { recovered: recoveries.get(record.id) } : {}),
    }));
    const { documents } = await this.review();
    const { any, committed } = await this.events();
    const threads = documents.map(({ thread }) => thread).filter((thread) => thread.passage);
    return { path: this.path, articleSha: await articleRevision(this.source), passages,
      threads: any ? threads.map((thread) => projectThread(thread, committed)) : threads };
  }

  private recoveries(): Map<string, Anchor> {
    const records = [...this.records.values()];
    const pending = new Map<string, Span>();
    for (const record of records) {
      if (record.span) continue;
      const span = recover(this.source, record, this.bodyStart);
      if (span && !records.some((other) => other.span && intersects(span, other.span))) pending.set(record.id, span);
    }
    const result = new Map<string, Anchor>();
    for (const [id, span] of pending) {
      if (![...pending].some(([other, place]) => other !== id && intersects(span, place))) {
        result.set(id, makeAnchor(this.source, span));
      }
    }
    return result;
  }

  private liveVersion(record: Passage, version: Version): Version {
    return version.stem === record.kept && record.span
      ? withWords(version, this.source.slice(record.span.start, record.span.end), "h")
      : version;
  }

  private record(id: unknown): Passage {
    const record = validId(id) && this.records.get(id);
    if (!record) throw new Refusal(404, "There is no such passage in this article.");
    return record;
  }

  private variant(record: Passage, stem: unknown): Version {
    const found = record.versions.find((version) => version.stem === stem);
    if (!found) throw new Refusal(404, "There is no such version in this passage.");
    return found;
  }

  private async articleBase(base: unknown): Promise<void> {
    if (base !== await articleRevision(this.source) || await this.space.recorded(this.path) !== this.source) {
      moved("The article changed. Open the passage again.");
    }
  }

  private writerSpan(record: Passage, body: Fields): void {
    if (!("start" in body || "end" in body || "quote" in body)) return;
    let start: number, end: number;
    try { start = offset(this.source, body.start); end = offset(this.source, body.end); }
    catch (error) { moved((error as Error).message); }
    if (end < start || start < this.bodyStart || typeof body.quote !== "string") moved("Choose the passage again.");
    if (passageText(body.quote) !== this.source.slice(start, end)) moved("The words no longer match the passage. Open it again.");
    record.span = { start, end };
  }

  private span(record: Passage): Span {
    if (!record.span) moved("This passage lost its place in the article.", { passage: record.id });
    this.checkOverlap(record.span, record.id);
    return record.span;
  }

  private checkOverlap(span: Span, except?: string): Passage | undefined {
    for (const other of this.records.values()) {
      if (other.id === except || !other.span) continue;
      const equal = span.start === other.span.start && span.end === other.span.end;
      if (equal && !except) return other;
      if (equal || span.start < other.span.end && other.span.start < span.end) {
        throw new Refusal(409, "The selection overlaps passage " + other.id + ".", { passage: other.id });
      }
    }
    return undefined;
  }

  private async clean(path: string): Promise<void> {
    if (await this.space.dirty?.(path) || await this.space.read(path) !== await this.space.recorded(path)) {
      moved("A passage or review file has local changes. Record them first.");
    }
  }

  private async deletedPaths(): Promise<Set<string>> {
    if (this.#deleted) return this.#deleted;
    if (this.space.deletedPaths) return this.#deleted = new Set(await this.space.deletedPaths(this.root));
    const paths = new Set<string>();
    for await (const commit of this.space.history(this.root)) {
      if (!commit.message.split("\n").includes("Passage-Action: delete")) continue;
      for (const change of await this.space.changes(commit.id)) if (change.deleted) paths.add(change.path);
    }
    return this.#deleted = paths;
  }

  private writeVersion(record: Passage, version: Version): void {
    this.edits.set(record.folder + "/" + version.stem + ".md", renderVersion(version));
  }

  private async newVersion(record: Passage, by: string, text: string, origin?: Words): Promise<string> {
    const created = now(), name = datedStem(created, by);
    const deleted = await this.deletedPaths();
    let stem = name, attempt = 1;
    while (true) {
      const path = record.folder + "/" + stem + ".md";
      if (!deleted.has(path) && !this.edits.has(path) && await this.space.read(path) === null) break;
      stem = name + "-" + ++attempt;
    }
    const credit = origin ? recredit(origin.text, origin.credit, creditClass(origin.by), text, creditClass(by)) : "";
    this.writeVersion(record, { stem, by, created, text, credit, from: origin?.stem ?? "", hidden: false, archived: false, sha: "", letter: "" });
    return stem;
  }

  private async add(record: Passage, body: Fields, by: string): Promise<string> {
    let origin: Version | undefined;
    if ("from" in body || !("text" in body)) {
      const version = this.variant(record, "from" in body ? body.from : record.kept);
      if (version.stem === record.kept) this.span(record);
      origin = this.liveVersion(record, version);
    }
    return this.newVersion(record, by, "text" in body ? passageText(body.text) : origin!.text, origin);
  }

  private async create(span: Span, body: Fields, by: string): Promise<[string, string]> {
    if (span.start < this.bodyStart || span.end <= span.start || !this.source.slice(span.start, span.end).trim()) {
      throw new Error("Select some words in the article body, outside its front matter.");
    }
    const existing = this.checkOverlap(span);
    if (existing) return [existing.id, await this.add(existing, body, by)];
    const anchor = makeAnchor(this.source, span);
    const words = anchor.quote.split(whitespace).filter(Boolean).join(" ");
    const title = [...words].slice(0, 80).join("").trim() || "Passage";
    const name = slug(title);
    const names = await this.space.list(this.root);
    for (const path of await this.deletedPaths()) if (path.endsWith("/README.md")) names.push(path.split("/").at(-2)!);
    let largest = 0;
    for (const folder of names) {
      const id = folder.split("-", 1)[0];
      if (validId(id)) largest = Math.max(largest, Number(id));
    }
    const id = numberId(largest + 1);
    const record: Passage = { id, slug: name, title, created: now(), anchor, kept: "", choices: [], folder: this.root + "/" + id + "-" + name,
      versions: [], span };
    const who = this.writer.key;
    record.kept = await this.newVersion(record, who, anchor.quote);
    const stem = "text" in body ? await this.newVersion(record, by, passageText(body.text))
      : await this.newVersion(record, by, anchor.quote, { stem: record.kept, by: who, text: anchor.quote, credit: "" });
    this.edits.set(record.folder + "/README.md", renderPassage(record));
    return [id, stem];
  }

  private async review(writing = false): Promise<{ documents: ReviewDocument[]; held: string[] }> {
    if (!this.#review) {
      const folder = this.folder + "/review";
      const names = await this.space.list(folder);
      const documents: ReviewDocument[] = [], held: string[] = [];
      const grouped = new Map<string, string[]>();
      for (const name of names) {
        const id = reviewName.exec(name)?.[1];
        if (!id) continue;
        if (!grouped.has(id)) grouped.set(id, []);
        grouped.get(id)!.push(name);
      }
      for (const [id, paths] of grouped) {
        if (!validId(id) || paths.length !== 1) { held.push(id); continue; }
        const path = folder + "/" + paths[0]!;
        const text = await this.space.read(path);
        if (text === null) { held.push(id); continue; }
        try { documents.push(parseReview(path, text)); } catch { held.push(id); }
      }
      documents.sort((a, b) => Number(a.thread.id) - Number(b.thread.id));
      this.#review = { documents, held };
    }
    if (writing && this.#review.held.length) throw new Refusal(409, "A review file is held. Repair it before moving passage comments.");
    return this.#review;
  }

  private async events(): Promise<{ any: boolean; committed: CommentEvent[] }> {
    if (this.#events) return this.#events;
    const folder = this.folder + "/review/actions";
    const names = (await this.space.list(folder)).filter((name) => name.endsWith(".md"));
    const committed: CommentEvent[] = [];
    for (const name of names) {
      const path = folder + "/" + name;
      const text = await this.space.read(path);
      const raw = text && /\x60\x60\x60json\n([\s\S]*)\n\x60\x60\x60/.exec(text);
      if (!raw) throw new Error("a comment action record is unreadable");
      const event = JSON.parse(raw[1]!);
      if (!event || event.path !== this.path || event.id !== name.slice(0, -3) || typeof event.slot !== "string" ||
          !Number.isInteger(event.resultRev) || event.resultRev < 1 || !event.state || event.threadId == null) {
        throw new Error("a comment action record is unreadable");
      }
      if (text === await this.space.recorded(path)) {
        committed.push({ thread: event.localThreadId ?? event.threadId, slot: event.localSlot ?? event.slot,
          rev: event.resultRev, state: event.state });
      }
    }
    return this.#events = { any: names.length > 0, committed };
  }

  private async statusRev(id: string): Promise<number> {
    const { committed } = await this.events();
    return Math.max(0, ...committed.filter((event) => event.thread === id && event.slot === "status").map((event) => event.rev));
  }

  private writeThread(doc: ReviewDocument, thread: Thread): Thread {
    const text = renderReview(doc, thread);
    const parsed = parseReview(doc.path, text).thread;
    for (const key of ["text", "replies", "note", "status", "passage", "on"] as const) {
      // The parser and the mutation may put keys in a different order.
      if (canonicalJson(parsed[key]) !== canonicalJson(thread[key])) throw new Error("The comment would not read back as written.");
    }
    this.edits.set(doc.path, text);
    return parsed;
  }

  private async comment(record: Passage, body: Fields): Promise<Thread> {
    const fields = association(record.id, body.on);
    const versions = Array.isArray(fields.on) ? fields.on.map((stem) => this.variant(record, stem)) : [];
    const selected = versions.length === 1 ? versions[0] : undefined;
    const anchor = record.span ? makeAnchor(this.source, record.span) : record.anchor;
    const text = commentText(body);
    const { documents, held } = await this.review();
    const id = numberId(1 + Math.max(0, ...documents.map((doc) => Number(doc.thread.id)), ...held.map(Number)));
    const who = this.writer.key, name = slug(text);
    const thread: Thread = { id, ...fields,
      anchor: { ...anchor, ...(selected ? { quote: this.liveVersion(record, selected).text } : {}), blockText: "", version: "" },
      text, author: this.writer.name, by: "human", writer: "founder:" + who, messageRef: "froot:" + id, created: now().replace("Z", "+00:00"),
      replies: [], done: false, status: "open", note: "", reanchoredFrom: "", refersTo: "" };
    return this.writeThread({ path: this.folder + "/review/" + id + "-" + name + ".md", thread, slug: name,
      source: "castor-writing-app", preamble: "" }, thread);
  }

  private async threadAction(action: "reply" | "close" | "reopen", body: Fields): Promise<[string, Thread]> {
    const { documents } = await this.review();
    const doc = documents.find(({ thread }) => thread.id === body.thread && thread.passage);
    if (!doc) throw new Refusal(404, "There is no such version comment in this article.");
    const thread = doc.thread;
    if (action === "reply") {
      const reply: Reply = { text: commentText(body), by: "human", author: this.writer.name, created: now(), writer: "founder:" + this.writer.key,
        messageRef: "freply:" + thread.id + ":" + thread.replies.length, basis: "", offer: null };
      return [thread.passage!, this.writeThread(doc, { ...thread, replies: [...thread.replies, reply] })];
    }
    if (action === "reopen" && deletionNote.test(thread.note)) throw new Refusal(409, "Restore the version before reopening this comment.");
    const done = action === "close";
    return [thread.passage!, this.writeThread(doc, { ...thread, done, status: done ? "done" : "open", statusRev: await this.statusRev(thread.id) })];
  }
  private choice(record: Passage, kind: string, a: string, b = ""): void {
    record.choices.push({ at: now(), who: this.writer.key, kind, a, b });
    this.edits.set(record.folder + "/README.md", renderPassage(record));
  }

  private async moveThreads(record: Passage, outgoing: string, incoming: string, span: Span, revised: string): Promise<void> {
    const { committed } = await this.events();
    for (const doc of (await this.review(true)).documents) {
      const thread = doc.thread;
      const on = thread.passage === record.id ? thread.on : undefined;
      if (Array.isArray(on) && on.length === 1 && on[0] === incoming) {
        const local = resolveAnchor(record.anchor.quote, thread.anchor);
        const anchor = local ? makeAnchor(revised, { start: span.start + local.start, end: span.start + local.end }) : record.anchor;
        this.writeThread(doc, ordinary(thread, anchor));
      } else if (on === "all" || on && on.length > 1) {
        this.writeThread(doc, { ...thread, anchor: { ...record.anchor, blockText: "", version: "" } });
      } else if (!thread.on && thread.anchor.quote && this.source.slice(span.start, span.end).includes(thread.anchor.quote) &&
          !projectThread(thread, committed).done) {
        const place = resolveAnchor(this.source, thread.anchor);
        if (place && span.start <= place.start && place.start < place.end && place.end <= span.end) {
          this.writeThread(doc, { ...thread, passage: record.id, on: [outgoing], status: "open", done: false });
        }
      }
    }
  }

  private async splice(span: Span, words: string): Promise<string> {
    const revised = this.source.slice(0, span.start) + words + this.source.slice(span.end);
    if (articleHeader(this.source) !== articleHeader(revised)) throw new Error("Choose a passage in the article body.");
    const peopleRaw = await this.space.read(".descant/people.json");
    let people: Fields = {};
    if (peopleRaw) { try { people = JSON.parse(peopleRaw) ?? {}; } catch { /* use the current writer */ } }
    const names = [this.writer.key, this.writer.name.split(/\s+/)[0]!,
      ...Object.entries(people).filter(([, value]) => typeof value === "string")
        .flatMap(([key, value]) => [key, String(value).split(/\s+/)[0]!])].filter(Boolean)
      .map((name) => name.toUpperCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const marker = new RegExp("\\[(?:" + names.join("|") + ")(?=[:\\s—]|\\](?!\\())");
    const counts = (text: string) => {
      const counts = new Map<string, number>();
      for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
        if (marker.test(line)) counts.set(line, (counts.get(line) ?? 0) + 1);
      }
      return counts;
    };
    const after = counts(revised);
    for (const [line, count] of counts(this.source)) {
      if ((after.get(line) ?? 0) < count) throw new Error("Choose a passage in the article body.");
    }
    return revised;
  }

  private async switch(record: Passage, body: Fields, fork: boolean): Promise<string> {
    await this.articleBase(body.articleBase);
    this.writerSpan(record, body);
    const span = this.span(record), outgoing = record.kept;
    const old = this.liveVersion(record, this.variant(record, outgoing));
    let incoming: string;
    if (fork) {
      if (passageText(body.text) !== old.text) moved("The words no longer match the kept passage.");
      incoming = await this.newVersion(record, this.writer.key, old.text, old);
      record.anchor = makeAnchor(this.source, span);
    } else {
      const chosen = this.variant(record, body.stem);
      incoming = chosen.stem;
      if (incoming === outgoing) return incoming;
      await this.clean(record.folder + "/" + chosen.stem + ".md");
      if (chosen.hidden || chosen.archived) this.writeVersion(record, { ...chosen, hidden: false, archived: false });
      const revised = await this.splice(span, chosen.text);
      record.anchor = makeAnchor(revised, { start: span.start, end: span.start + chosen.text.length });
      await this.moveThreads(record, outgoing, incoming, span, revised);
      this.edits.set(this.path, revised);
    }
    this.writeVersion(record, old);
    record.kept = incoming;
    if (fork) this.edits.set(record.folder + "/README.md", renderPassage(record));
    else this.choice(record, "kept", incoming);
    return incoming;
  }

  private async deleteVersion(record: Passage, version: Version): Promise<void> {
    this.edits.set(record.folder + "/" + version.stem + ".md", null);
    const remaining = record.versions.filter(({ stem }) => stem !== version.stem);
    const dissolve = remaining.length === 1 && !remaining[0]!.archived;
    if (dissolve) {
      this.edits.set(record.folder + "/README.md", null);
      this.edits.set(record.folder + "/" + remaining[0]!.stem + ".md", null);
    }
    for (const doc of (await this.review(true)).documents) {
      const thread = doc.thread;
      if (thread.passage !== record.id) continue;
      const on = thread.on!, stem = version.stem;
      if (on === "all") {
        if (dissolve) this.writeThread(doc, ordinary(thread));
      } else if (on.length === 1 && on[0] === stem) {
        const closed = { ...thread, status: "done", done: true, note: "was on " + version.letter + ", deleted",
          statusRev: await this.statusRev(thread.id) };
        this.writeThread(doc, dissolve ? ordinary(closed) : closed);
      } else if (on.includes(stem) || dissolve && on.length === 1 && on[0] === record.kept) {
        const keep = on.filter((item) => item !== stem);
        const changed = { ...thread, on: keep };
        if (keep.length === 1) {
          const anchor = record.span ? makeAnchor(this.source, record.span) : record.anchor;
          const kept = this.liveVersion(record, this.variant(record, keep[0]));
          changed.anchor = { ...anchor, quote: kept.text, blockText: "", version: "" };
        }
        this.writeThread(doc, dissolve && keep.length === 1 && keep[0] === record.kept ? ordinary(changed) : changed);
      }
    }
  }

  private async undelete(id: unknown): Promise<string> {
    if (typeof id !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64}|m[0-9]{6,})$/.test(id)) {
      throw new Error("Choose the exact deletion commit to undo.");
    }
    for await (const commit of this.space.history(this.folder)) {
      if (commit.id !== id) continue;
      const passage = /^Passage: ([0-9]{3,})$/m.exec(commit.message)?.[1];
      if (!validId(passage) || commit.parents.length !== 1 || !commit.message.split("\n").includes("Passage-Action: delete")) {
        throw new Error("Only a passage version deletion can be undone here.");
      }
      const paths = (await this.space.changes(id)).map(({ path }) => path);
      const prefix = this.folder + "/";
      const permitted = new RegExp("^(?:versions/" + passage + "-" + slugPattern + "/[^/]+\\.md|review/[0-9]+-[^/]+\\.md)$");
      if (!paths.length || paths.some((path) => !path.startsWith(prefix) || !permitted.test(path.slice(prefix.length)))) {
        moved("That delete changed files outside this article’s passage.");
      }
      for (const path of paths) {
        for await (const last of this.space.history(path)) {
          if (last.id !== id) moved("A file changed after the delete. Its previous words stay in history.");
          break;
        }
        const raw = await this.space.recorded(path, commit.parents[0]!);
        if (raw === null) throw new Error("Git could not recover the file that the delete changed.");
        if (path.startsWith(this.root + "/") && path.endsWith("/README.md")) {
          const span = resolveAnchor(this.source, parsePassage(raw).anchor);
          if (span) this.checkOverlap(span, passage);
        }
        this.edits.set(path, raw);
      }
      return passage;
    }
    moved("That delete is not in this article’s current history.");
  }

  private async anchor(record: Passage, body: Fields): Promise<void> {
    await this.articleBase(body.articleBase);
    const anchor = { quote: passageText(body.quote), prefix: passageText(body.prefix), suffix: passageText(body.suffix) };
    if ([...anchor.prefix].length > context || [...anchor.suffix].length > context) {
      throw new Error("Anchor context is limited to 64 characters on each side.");
    }
    if (anchorKeys.every((key) => anchor[key] === record.anchor[key])) return;
    if ("previousAnchor" in body) {
      const previous = body.previousAnchor as Partial<Anchor> | null;
      if (!previous || Object.keys(previous).length !== anchorKeys.length ||
          anchorKeys.some((key) => previous[key] !== record.anchor[key])) {
        moved("This passage already moved. Open its versions again.");
      }
    }
    if (body.recover === true) {
      const candidate = this.recoveries().get(record.id);
      if (!candidate || anchorKeys.some((key) => candidate[key] !== anchor[key])) {
        moved("This passage no longer has one clear match.");
      }
    }
    const span = resolveAnchor(this.source, anchor);
    if (!span || span.start < this.bodyStart) moved("The proposed passage anchor is not at a unique place.");
    const actual = makeAnchor(this.source, span);
    if (actual.quote !== anchor.quote || !actual.prefix.endsWith(anchor.prefix) || !actual.suffix.startsWith(anchor.suffix)) {
      moved("The proposed passage anchor does not match the article.");
    }
    this.checkOverlap(span, record.id);
    record.anchor = anchor;
    this.edits.set(record.folder + "/README.md", renderPassage(record));
  }

  async act(body: Fields): Promise<Fields> {
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("The body must be one version action.");
    const { action } = body;
    let id: string;
    const fields: Fields = {};
    switch (action) {
      case "create": {
        await this.articleBase(body.articleBase);
        [id, fields.stem] = await this.create({ start: offset(this.source, body.start), end: offset(this.source, body.end) }, body, this.writer.key);
        break;
      }
      case "undelete":
        id = await this.undelete(body.commit);
        break;
      case "reply": case "close": case "reopen":
        [id, fields.thread] = await this.threadAction(action, body);
        break;
      case "add": case "edit": case "keep": case "fork-kept": case "hide": case "archive": case "delete":
      case "choice": case "anchor": case "comment": {
        const record = this.record(body.passage);
        id = record.id;
        switch (action) {
          case "add": fields.stem = await this.add(record, body, this.writer.key); break;
          case "keep": case "fork-kept": fields.stem = await this.switch(record, body, action === "fork-kept"); break;
          case "anchor": await this.anchor(record, body); break;
          case "comment": fields.thread = await this.comment(record, body); break;
          case "choice": {
            const a = this.variant(record, body.a).stem, b = this.variant(record, body.b).stem, winner = body.winner;
            if (a === b || winner !== a && winner !== b && winner !== "same") throw new Error("Choose one of two different versions, or same.");
            this.choice(record, winner === "same" ? "same" : "over", winner === b ? b : a, winner === b ? a : b);
            break;
          }
          default: {
            if (action === "archive" && "stems" in body) {
              if (!Array.isArray(body.stems) || !body.stems.length || typeof body.archived !== "boolean") {
                throw new Error("Choose versions to archive or restore.");
              }
              if (body.archived && record.span) moved("This passage has a place again. Open its versions to archive them.");
              for (const stem of body.stems) {
                const version = this.variant(record, stem);
                if (stem === record.kept) throw new Refusal(409, "The kept words are in the article; choose another version.");
                if (version.archived !== body.archived) this.writeVersion(record, { ...version, archived: body.archived });
              }
              break;
            }
            const version = this.variant(record, body.stem);
            if (version.stem === record.kept) throw new Refusal(409, "The kept words are in the article; choose another version.");
            if (action === "edit") {
              if (body.base !== version.sha) moved("This version changed. Save your words as a new version instead.");
              this.writeVersion(record, withWords(version, passageText(body.text), "h"));
            } else if (action === "delete") {
              await this.deleteVersion(record, version);
            } else {
              const flag = action === "hide" ? "hidden" : "archived";
              if (typeof body[flag] !== "boolean") throw new Error(flag + " must be true or false.");
              this.writeVersion(record, { ...version, [flag]: body[flag] });
            }
          }
        }
        break;
      }
      default: throw new Error("Unknown passage version action.");
    }
    const extra = action === "keep" && body.why
      ? ["Passage-Why: " + [...passageText(body.why).split(whitespace).filter(Boolean).join(" ")].slice(0, 500).join("")]
      : [];
    const sha = await this.commit(id, action, "human", "instruction", extra);
    if (action === "delete") fields.undo = sha;
    return this.answer(id, sha, fields);
  }

  async agent(body: Fields, actor: Actor): Promise<Fields> {
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("The body must be one version action.");
    const who = this.writer.key, by = actor.name;
    if (actor.kind !== "agent" || !by || !/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,79}(?![\s\S])/.test(by) ||
        ["human", "you", "both", who.toLowerCase(), this.writer.name.toLowerCase()].includes(by.toLowerCase())) {
      throw new Error("actor must name the agent, never a human");
    }
    if ("model" in body && body.model !== by) throw new Error("model must exactly match the declared actor");
    if (typeof body.request_id !== "string") throw new Error("request_id is required for safe retries");
    if (!replyId.test(body.request_id)) throw new Error("a reply id must be 1 to 80 letters, numbers, underscores or hyphens");
    const basis = "basis" in body ? body.basis : "instruction";
    if (basis !== "instruction" && basis !== "review" && basis !== "autonomous") {
      throw new Error("basis must be instruction, review or autonomous");
    }
    const allowed = ["path", "quote", "passage", "text", "actor", "principal", "basis", "model", "request_id"];
    if (Object.keys(body).some((key) => !allowed.includes(key)) || ("quote" in body) === ("passage" in body)) {
      throw new Error("Give either a quote or a passage. Agents can only add versions.");
    }
    const text = passageText(body.text);
    const tag = "Passage-Request: " + await hash(body.request_id) + " ";
    const fingerprint = await hash(pythonJson([by, who, basis, body.quote, body.passage, text]));
    for await (const commit of this.space.history(this.root)) {
      const line = commit.message.split("\n").find((line) => line.startsWith(tag));
      if (!line) continue;
      const id = /^Passage: ([0-9]{3,})$/m.exec(commit.message)?.[1];
      const receipt = line.slice(tag.length).trim().split(/\s+/);
      if (!id || receipt.length !== 2 || receipt[0] !== fingerprint) {
        throw new Refusal(409, "This request_id already holds different words, target or attribution.", { reason: "request-conflict" });
      }
      return this.answer(id, commit.id, { stem: receipt[1] });
    }
    if (await this.space.dirty?.(this.root)) {
      moved("The passage folder has retained changes. Record them before proposing another version.");
    }
    const credit = by + ", for " + who;
    let id: string, stem: string;
    if ("passage" in body) {
      const record = this.record(body.passage);
      id = record.id;
      stem = await this.add(record, { text }, credit);
    } else {
      const quote = passageText(body.quote);
      if (!quote.trim()) throw new Error("Quote the exact words to propose a version for.");
      const start = this.source.indexOf(quote);
      if (start < this.bodyStart || this.source.indexOf(quote, start + 1) >= 0) {
        throw new Error("Quote must occur exactly once, in the article body.");
      }
      await this.articleBase(await articleRevision(this.source));
      [id, stem] = await this.create({ start, end: start + quote.length }, { text }, credit);
    }
    const sha = await this.commit(id, "propose", by, basis, [tag + fingerprint + " " + stem]);
    return this.answer(id, sha, { stem });
  }

  private async commit(id: string, action: string, actor: string, basis: string, extra: string[]): Promise<string> {
    await this.events();
    for (const path of this.edits.keys()) await this.clean(path);
    const message = [action[0]!.toUpperCase() + action.slice(1) + " passage version in " + lastPart(this.folder), "",
      "Principal: " + this.writer.key, "Actor: " + actor, "Basis: " + basis, "Passage: " + id, "Passage-Action: " + action, ...extra].join("\n");
    try {
      return await this.space.commit(Object.fromEntries(this.edits), message, this.writer, { requireClean: true });
    } catch (error) {
      if (error instanceof HomeMoved) throw error;
      throw new Refusal(422, error instanceof Error ? error.message : "The server could not record the passage change.");
    }
  }

  private async answer(id: string, sha: string, fields: Fields): Promise<Fields> {
    const updated = await ArticlePassages.load(this.space, this.writer, lastPart(this.folder));
    return { ok: true, sha, passage: id, ...fields, versions: await updated.payload() };
  }
}

function canonicalJson(value: unknown): string | undefined {
  return JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]])) : item);
}
