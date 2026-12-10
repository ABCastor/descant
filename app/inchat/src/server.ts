// Descant's MCP server for chats: an assistant opens a draft, the writer edits it word by word in the Descant
// editor the chat shows (an MCP App view, extension io.modelcontextprotocol/ui), the assistant reads their exact
// Markdown and comments back and proposes edits the writer accepts or rejects in the editor.
// The editor saves through app-only tools or its door, so it needs no model turn. Each model tool also answers in
// text for chats that cannot display the editor.
// The view's door: when this server answers over HTTP(S), each draft the view gets carries a door, a URL with a key
// that opens that draft alone, and the view resource declares the door's origin (_meta.ui.csp.connectDomains). The
// view then saves straight there, and only falls back to the chat's tool calls; a chat whose session for this server
// has stopped (T3 Code releases an idle one) or a card the chat rebuilt loses nothing that reached the door.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { wordCount, type Draft, type SaveResult, type Thread } from "./drafts.ts";
import type { Desk } from "./desk.ts";
import { forgeLink } from "./share.ts";
import type { Actor } from "./space.ts";
import { NO_PASSAGES, listPassages, newVersion, outcome, records, type VersionReply } from "./passage-data.ts";

export const VIEW_URI = "ui://descant/editor";
export const SERVER_VERSION = "0.1.0";

// Facts about the tools and when each one applies, as both directories ask (Anthropic's Software Directory Policy 2A-2E,
// OpenAI's plugin guidelines 3.3, 6.1): never a request to prefer Descant, and no trigger wider than the person's intent.
export const INSTRUCTIONS =
  "Descant shows a draft in an editor inside this chat, where the person changes the words, formats and comments themselves; the editor saves each change. " +
  "open_draft opens a piece in it, for a person who wants to edit a text themselves or asks for Descant. " +
  "read_draft returns their exact current Markdown, comments and whether it has passage versions. " +
  "list_versions reads the lettered wordings of each passage. propose_version adds an alternative wording when the person asks for one. " +
  "suggest_edits proposes replacements for exact words. On a home with passage versions, they appear beside the passage. " +
  "decide_suggestion records the person's explicit choice when the chat has no editor.";

export interface ServerOptions {
  drafts: Desk;
  /** The view document (design/app/build.py --inchat writes it). */
  view: () => string | Promise<string>;
  /** Where the words are kept, for the person: a folder, or "memory". */
  where: string;
  /** The origin of this server's door for views (http://127.0.0.1:8797, https://draft.example), when it has one. */
  doorOrigin?: string;
  /** The git home's URL, when the space has one: a piece shared from a forge home also gets the forge's own link. */
  home?: string | null;
  /** Others reach this server (it is on the internet), so a share link made here opens for them. Default: its origin is not this computer's. */
  reachable?: boolean;
}

/** An origin only this computer reaches: a link there opens nowhere else. */
export const isLocalOrigin = (origin?: string) => !origin || /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(origin);

/** The view resource's network rule: its door's origin, nothing else. */
export const cspFor = (doorOrigin?: string) => ({ connectDomains: doorOrigin ? [doorOrigin] : [], resourceDomains: [] as string[] });

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
// A save is never destructive: the text it replaces stays in the space's history.
const writes = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const writesSame = { ...writes, idempotentHint: true };
const forModel = { ui: { resourceUri: VIEW_URI, visibility: ["model", "app"] as ("model" | "app")[] } };
const dataOnly = { ui: { visibility: ["model", "app"] as ("model" | "app")[] } };
const viewOnly = { ui: { visibility: ["app"] as ("app")[] } };

const anchor = z.object({ quote: z.string(), prefix: z.string().optional(), suffix: z.string().optional(), blockText: z.string().optional(), version: z.string().optional() }).passthrough();
const reply = z.object({ id: z.string().optional(), author: z.string(), by: z.string().optional(), text: z.string(), created: z.string().optional() }).passthrough();
const thread = z.object({
  id: z.string(), number: z.string().optional(), clientId: z.string().optional(), anchor, author: z.string(), by: z.string().optional(), text: z.string(),
  created: z.string().optional(), status: z.string().optional(), done: z.boolean().optional(), replies: z.array(reply).optional(),
}).passthrough();

/** Every tool's human name also sits in its annotations (annotations.title), where app directories read it. */
function titled<C extends { title: string; annotations: Record<string, unknown> }>(config: C): C {
  return { ...config, annotations: { title: config.title, ...config.annotations } };
}

type Result = { content: { type: "text"; text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };
const answer = (text: string, structured?: Record<string, unknown>): Result => ({ content: [{ type: "text", text }], ...(structured ? { structuredContent: structured } : {}) });
function guarded<A>(fn: (args: A) => Promise<Result>) {
  return async (args: A): Promise<Result> => {
    try {
      return await fn(args);
    } catch (e) {
      return { content: [{ type: "text", text: (e as Error).message }], isError: true };
    }
  };
}

/** What the model reads: the exact Markdown, then the comments and the suggestions, each on one line. */
export function draftText(d: Draft): string {
  const open = d.comments.filter((c) => !c.done);
  const comment = (c: Thread) => `- ${c.anchor.quote ? `“${c.anchor.quote}”: ` : ""}${c.text}${c.replies.length ? ` (${c.replies.map((r) => `${r.author}: ${r.text}`).join("; ")})` : ""}${c.done ? ` [${c.status}]` : ""}`;
  const parts = [
    `Draft ${d.id}, “${d.title}”, ${wordCount(d.markdown)} words, revision ${d.revision}. Its exact Markdown:`,
    "", "````markdown", d.markdown.replace(/\n$/, ""), "````",
    "", open.length ? `Open comments from the writer (${open.length}):` : "No open comments.", ...open.map(comment),
  ];
  const done = d.comments.filter((c) => c.done);
  if (done.length) parts.push("", `Closed comments (${done.length}):`, ...done.map(comment));
  if (d.passageCount) parts.push("", `${d.passageCount} passage${d.passageCount === 1 ? " has" : "s have"} versions. list_versions returns their letters and wordings.`);
  if (d.suggestions.length) {
    parts.push("", "Your suggestions:");
    for (const s of d.suggestions) parts.push(`- ${s.id} “${s.quote}” → “${s.replace}”: ${s.status}`);
  }
  return parts.join("\n");
}


type Args = Record<string, unknown>;
type Call = (args: Args) => Promise<Result>;

/** What the view and the door may ask, with their argument shapes: the same answers through the chat or the door. */
export const VIEW_SHAPES = {
  read_draft: { draft_id: z.string().describe("The draft's id, from open_draft or list_drafts.") },
  save_draft: {
    draft_id: z.string(), base_revision: z.string(), markdown: z.string().max(400_000),
    if_conflict: z.enum(["refuse", "keep"]).optional().describe("keep: when the draft changed meanwhile, keep this text as a version beside it."),
  },
  save_comments: { draft_id: z.string(), threads: z.array(thread).max(500) },
  decide_suggestion: { draft_id: z.string(), suggestion_id: z.string(), decision: z.enum(["accepted", "rejected"]), base_revision: z.string(), markdown: z.string().max(400_000).optional() },
  keep_version: { draft_id: z.string(), markdown: z.string().max(400_000), name: z.string().max(80).optional() },
};
export type ViewTool = keyof typeof VIEW_SHAPES;

/** The same status and engine payload through the keyed door and through MCP. */
export async function versionResponse(drafts: Desk, id: string, body: Args | null): Promise<VersionReply> {
  if (!drafts.versions) return { status: 501, body: { error: NO_PASSAGES } };
  try {
    return await drafts.versions(id, body, { kind: "human" });
  } catch (e) {
    return { status: 500, body: { error: (e as Error).message } };
  }
}

/** The view's calls over one desk, for the MCP tools and for the door alike. */
export function viewCalls(opts: ServerOptions): Record<ViewTool, Call> & { data: (d: Draft) => Record<string, unknown> } {
  const { drafts } = opts;
  const writer: Actor = { kind: "human" };
  const data = (d: Draft) => {
    const key = opts.doorOrigin ? drafts.door(d.id) : null;
    return {
      id: d.id, title: d.title, revision: d.revision, markdown: d.markdown, comments: d.comments.filter((c) => !c.passage),
      suggestions: d.suggestions, writer: drafts.person, passageVersions: !!drafts.versions,
      ...(drafts.hub ? { serverPiece: drafts.where } : {}),
      ...(key ? { door: `${opts.doorOrigin}/v1/d/${key}` } : {}),
      ...(key && drafts.links ? { page: `${opts.doorOrigin}/d/${key}` } : {}),
    };
  };
  const saveData = (r: SaveResult) => ({ saved: r.ok, conflict: !r.ok, draft: data(r.draft) });
  const must = async (id: string) => {
    const d = await drafts.get(id);
    if (!d) throw new Error(`No draft is called "${id.slice(0, 60)}". list_drafts names them.`);
    return d;
  };
  return {
    data,
    read_draft: guarded(async (a: Args) => {
      const d = await must(String(a.draft_id));
      return answer(draftText(d), { draft: data(d) });
    }),
    save_draft: guarded(async (a: Args) => {
      const { draft_id, base_revision, markdown, if_conflict } = a as { draft_id: string; base_revision: string; markdown: string; if_conflict?: string };
      const r = await drafts.saveText(draft_id, { base: base_revision, markdown }, writer);
      if (!r.ok && if_conflict === "keep") {
        // The view is going away with words the draft has not got: they go beside it, never over it, never nowhere.
        const v = await drafts.keepVersion(draft_id, { markdown, name: "kept from the chat" }, writer);
        return answer(`Not saved over the newer text; kept beside the article as ${v.path}.`, { ...saveData(r), kept: v.path });
      }
      return answer(r.ok ? `Saved, revision ${r.draft.revision}.` : `Not saved: the draft changed since revision ${base_revision}; it is now ${r.draft.revision}.`, saveData(r));
    }),
    save_comments: guarded(async (a: Args) => {
      // saveComments takes every field as text and fills what is missing, so the view's threads go as they are.
      const d = await drafts.saveComments(String(a.draft_id), { threads: a.threads as Thread[] }, writer);
      return answer(`Kept ${d.comments.length} comment thread${d.comments.length === 1 ? "" : "s"}.`, { draft: data(d) });
    }),
    decide_suggestion: guarded(async (a: Args) => {
      const { draft_id, suggestion_id, decision, base_revision, markdown } = a as { draft_id: string; suggestion_id: string; decision: "accepted" | "rejected"; base_revision: string; markdown?: string };
      const r = await drafts.decide(draft_id, { suggestion: suggestion_id, decision, base: base_revision, markdown }, writer);
      return answer(r.ok ? `Suggestion ${suggestion_id} ${decision}.` : "Not saved: the draft changed meanwhile.", saveData(r));
    }),
    keep_version: guarded(async (a: Args) => {
      const { draft_id, markdown, name } = a as { draft_id: string; markdown: string; name?: string };
      const v = await drafts.keepVersion(draft_id, { markdown, name: name || "kept" }, writer);
      return answer(`Kept beside the article as ${v.path}.`, { path: v.path });
    }),
  };
}

export function createServer(opts: ServerOptions): McpServer {
  const server = new McpServer({ name: "descant", title: "Descant", version: SERVER_VERSION }, { instructions: INSTRUCTIONS });
  const { drafts } = opts;
  const calls = viewCalls(opts);
  const draftData = calls.data;
  // Who acted: the assistant, named by the chat it runs in.
  const assistant = (): Actor => ({ kind: "agent", name: server.server.getClientVersion()?.name || "assistant" });
  const csp = cspFor(opts.doorOrigin);
  const days = drafts.days;

  registerAppResource(server, "Descant editor", VIEW_URI, {
    title: "Descant editor",
    description: opts.doorOrigin
      ? `The Descant editor for one draft: its text to edit, its comments, and suggested edits to accept or reject. It saves to ${opts.doorOrigin} only.`
      : "The Descant editor for one draft: its text to edit, its comments, and suggested edits to accept or reject. Makes no network request.",
    mimeType: RESOURCE_MIME_TYPE,
    _meta: { ui: { prefersBorder: false, csp } },
  }, async (uri) => ({
    contents: [{ uri: uri.href, mimeType: RESOURCE_MIME_TYPE, text: await opts.view(), _meta: { ui: { prefersBorder: false, csp } } }],
  }));

  registerAppTool(server, "open_draft", titled({
    title: "Open a draft in Descant",
    description: drafts.links
      ? "Use when the person wants to edit a text themselves in an editor here, or asks for Descant. Makes a new draft from a title and Markdown text and shows it in the Descant editor in the chat, where the person edits words, formats and comments. Or, with draft_id alone, shows an existing draft. Stores the text on this server with no account: the draft's id is a private link key, the only way to reach it; it is never listed and is deleted after " + (days ?? 30) + " days without being opened. Returns the id, the revision and the link. A chat that shows no editor gets the text and the link."
      : drafts.hub
        ? "Opens one of the writer's Descant pieces on their server in the editor in this chat. Give its draft_id, or give a title and Markdown to create a piece on the server. Returns its id and saved revision."
        : "Use when the person wants to edit a text themselves in an editor here, or asks for Descant. Makes a new draft from a title and Markdown text and shows it in the Descant editor in the chat, where the person edits words, formats and comments. Or, with draft_id alone, shows an existing draft. Stores the text in the person's writing space, each change a git commit. Returns the draft's id and revision. A chat that shows no editor gets the text.",
    inputSchema: {
      title: z.string().max(200).optional().describe("The piece's title. Needed for a new draft."),
      markdown: z.string().max(400_000).optional().describe("The text in Markdown, one paragraph per line. Needed for a new draft."),
      draft_id: z.string().optional().describe("Show this existing draft instead (list_drafts names them)."),
    },
    annotations: writes,
    _meta: forModel,
  }), guarded(async ({ title, markdown, draft_id }: { title?: string; markdown?: string; draft_id?: string }) => {
    let d: Draft;
    if (draft_id) {
      const found = await drafts.get(draft_id);
      if (!found) throw new Error(drafts.links ? "No draft has that link (it may have expired)." : `No draft is called "${draft_id}". list_drafts names them.`);
      d = found;
    } else {
      if (!title || markdown === undefined) throw new Error("A new draft needs a title and its Markdown text (or give draft_id to show an existing one).");
      d = await drafts.create({ title, markdown }, assistant());
    }
    const data = draftData(d);
    const text = drafts.hub
      ? `Opened “${d.title}” (${d.id}) from the writer's Descant pieces on their server. The editor saves there. read_draft returns the current Markdown and comments.`
      : drafts.links
      ? `Opened “${d.title}” in the Descant editor as draft ${d.id} (${wordCount(d.markdown)} words). There is no account: the draft is a private link${data.page ? `, ${data.page}` : ""}; whoever has it can open and change the draft, and nobody else can find it. It expires after ${days ?? 30} days without being opened. The person can change words, format and comment directly in the editor, which saves by itself, and keep the draft for good from the link's page (download the folder, or send it to a git home). read_draft with draft_id "${d.id}" returns their current text.`
      : `Opened “${d.title}” in the Descant editor as draft ${d.id} (${wordCount(d.markdown)} words). The person can now change words, format and comment directly in the editor; it saves by itself to ${opts.where}. read_draft with draft_id "${d.id}" returns their current text.`;
    return answer(drafts.links ? text + " " + NO_PASSAGES : text, { draft: data, where: opts.where });
  }));

  registerAppTool(server, "read_draft", titled({
    title: "Read a draft",
    description: "Use before discussing or revising a draft that is open in Descant. Returns its exact saved Markdown, the writer's comments, the state of suggested edits and whether passages have versions. Changes nothing.",
    inputSchema: VIEW_SHAPES.read_draft,
    annotations: readOnly,
    _meta: dataOnly,
  }), calls.read_draft);

  registerAppTool(server, "suggest_edits", titled({
    title: "Suggest edits",
    description: "Use to propose changes to a draft that is open in Descant. Each edit names words that appear exactly once in its current Markdown (copy them exactly, Markdown marks included) and their replacement. " +
      (drafts.versions ? "This home records each as an agent passage version. Omit the note for this home. " : "An optional one-line reason is shown to the person. ") +
      "The text does not change until the person accepts a suggestion in the editor. Words not found, or found more than once, are refused and named.",
    inputSchema: {
      draft_id: z.string(),
      edits: z.array(z.object({
        find: z.string().min(1).max(4000).describe("The exact words to replace, as they appear once in the draft."),
        replace: z.string().max(8000).describe("What to put in their place (may be empty to cut them)."),
        note: z.string().max(300).optional().describe(drafts.versions ? "Unavailable for this home." : "Why, in one line, shown to the person."),
      })).min(1).max(50),
    },
    annotations: writes,
    _meta: forModel,
  }), guarded(async ({ draft_id, edits }: { draft_id: string; edits: { find: string; replace: string; note?: string }[] }) => {
    const r = await drafts.suggest(draft_id, { edits }, assistant());
    const lines = [
      r.added.length ? `Suggested ${r.added.length} edit${r.added.length === 1 ? "" : "s"} on “${r.draft.title}”. ${drafts.versions ? "Each appears as a passage version the writer can keep or archive." : "The writer can accept or reject each in the editor."}`
        : "No edit was suggested.",
      ...r.added.map((s) => `- ${s.id} “${s.quote}” → “${s.replace}”`),
      ...r.refused.map((x) => `Refused “${x.find.slice(0, 80)}”: ${x.reason}`),
    ];
    return answer(lines.join("\n"), { draft: draftData(r.draft), added: r.added, refused: r.refused });
  }));

  registerAppTool(server, "list_versions", titled({
    title: "List passage versions",
    description: "Use when the person asks to see alternative wordings of a Descant piece. Returns each passage, its lettered versions, who wrote them, which is kept, and which are hidden or archived, with comment counts. Changes nothing.",
    inputSchema: VIEW_SHAPES.read_draft,
    annotations: readOnly,
    _meta: dataOnly,
  }), guarded(async ({ draft_id }: { draft_id: string }) => {
    if (!drafts.versions) return answer(NO_PASSAGES, { available: false, passages: [] });
    const passages = listPassages(records(outcome(await versionResponse(drafts, draft_id, null))));
    const lines = passages.flatMap((p) => [
      `Passage ${p.id}, “${p.quote}” (${p.comment_count} comment threads)`,
      ...p.versions.map((v) => `- ${v.letter} · ${v.by} (${v.kind})${v.kept ? " · kept" : ""}${v.hidden ? " · hidden" : ""}${v.archived ? " · archived" : ""} · ${v.comment_count} comment threads\n  ${v.text || "(left out)"}`),
    ]);
    return answer(lines.length ? lines.join("\n") : "This piece has no passage versions.", { available: true, passages });
  }));

  registerAppTool(server, "propose_version", titled({
    title: "Propose a passage version",
    description: "Use when the person asks for another wording of a Descant passage. Give its exact quote or its passage id from list_versions, and the new wording. Adds an agent version and returns its letter. The writer's kept words stay as they are.",
    inputSchema: {
      draft_id: z.string(),
      quote: z.string().min(1).max(400_000).optional().describe("Exact Markdown of the passage, occurring once."),
      passage_id: z.string().regex(/^[0-9]{3,}$/).optional().describe("The passage id from list_versions."),
      text: z.string().max(400_000).describe("New wording in Markdown. Empty text proposes leaving out the passage."),
    },
    annotations: writes,
    _meta: forModel,
  }), guarded(async ({ draft_id, quote, passage_id, text }: { draft_id: string; quote?: string; passage_id?: string; text: string }) => {
    if (!drafts.proposeVersion) return answer(NO_PASSAGES, { available: false });
    if ((quote === undefined) === (passage_id === undefined)) throw new Error("Give one exact quote or one passage id.");
    const proposal = quote !== undefined ? { quote, text } : { passage: passage_id!, text };
    const { passage, version } = newVersion(outcome(await drafts.proposeVersion(draft_id, proposal, assistant())));
    const d = await drafts.get(draft_id).catch(() => null);
    return answer(`Added version ${version.letter} to passage ${passage.id}, “${passage.anchor.quote}”. The writer can keep or archive it in the editor.`,
      { passage_id: passage.id, letter: version.letter, suggestion_id: passage.id + ":" + version.stem, ...(d ? { draft: draftData(d) } : {}) });
  }));

  registerAppTool(server, "share_draft", titled({
    title: "Share a piece read-only",
    description: drafts.hub ? "Sharing of these pieces is managed from the Descant app."
      : "Use when the person asks for a link others can read a piece at, or to stop sharing it. Makes a read-only link to the piece on the person's own Descant server (whoever has the link reads the text; they cannot change it or see comments or notes), or with stop removes every such link. Also gives the piece's address in the person's git home when that is a forge (others can open it only if that repository is public). Records the share in the person's writing space. On a server only this computer reaches, it makes no link.",
    inputSchema: {
      draft_id: z.string(),
      stop: z.boolean().optional().describe("true: stop sharing the piece; its links stop opening."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    _meta: dataOnly,
  }), guarded(async ({ draft_id, stop }: { draft_id: string; stop?: boolean }) => {
    if (drafts.hub) return answer("Manage sharing from the Descant app.", { shared: false });
    if (drafts.links || !drafts.share) return answer("A draft here has no separate read-only link: its private link is the draft itself, and whoever has it can change it.", { shared: false });
    const forge = forgeLink(opts.home, `articles/${draft_id}/article.md`);
    if (stop) {
      const r = await drafts.share(draft_id, { stop: true }, assistant());
      return answer(`“${r.draft.title}” is no longer shared: its read-only links stop opening.${forge ? ` Its copy in the git home (${forge}) is as public as that repository.` : ""}`, { shared: false, forge });
    }
    if (!(opts.reachable ?? !isLocalOrigin(opts.doorOrigin))) {
      const d = await drafts.get(draft_id);
      if (!d) throw new Error(`No draft is called "${draft_id.slice(0, 60)}". list_drafts names them.`);
      return answer(forge
        ? `“${d.title}” is in the person's git home at ${forge}; others can open it there if that repository is public. This Descant runs on this computer only, so it makes no read-only link of its own.`
        : `“${d.title}” cannot be shared from here: this Descant runs on this computer only, and the writing space has no git home on a forge. A git home, or the person's own Descant server, gives a link.`, { shared: false, forge });
    }
    const r = await drafts.share(draft_id, {}, assistant());
    const link = `${opts.doorOrigin}/s/${r.token}`;
    return answer(`Read-only link to “${r.draft.title}”: ${link} . Whoever has it reads the current text (no comments, no notes) and cannot change it; it works while the person's server runs, until they stop sharing.${forge ? ` In the git home: ${forge} (open to others only if that repository is public).` : ""}`, { shared: true, link, forge });
  }));

  registerAppTool(server, "list_drafts", titled({
    title: "List drafts",
    description: drafts.links
      ? "Says how drafts are found here: each is a private link and none is ever listed. Changes nothing."
      : drafts.hub
        ? "Lists the writer's Descant pieces on their server with id, title, word count, open comments and pending suggestions."
        : "Use to find a draft by name. Lists the drafts in the person's writing space: id, title, words, open comments and pending suggestions. Changes nothing.",
    inputSchema: {},
    annotations: readOnly,
    _meta: dataOnly,
  }), guarded(async () => {
    const list = await drafts.list();
    if (list === null) return answer("Drafts made here have no account: each is a private link, and none is ever listed. open_draft with the draft's id (its link key) opens one.", { drafts: [], listed: false });
    const text = list.length
      ? list.map((d) => `- ${d.id}: “${d.title}”, ${d.words} words, ${d.openComments} open comments, ${d.pendingSuggestions} pending suggestions`).join("\n")
      : "No drafts yet. open_draft makes one.";
    return answer(drafts.hub ? `The writer's Descant pieces on their server.\n${text}` : text, { drafts: list, where: opts.where });
  }));

  // ---- the view's own tools ------------------------------------------------------------------------------------

  registerAppTool(server, "passage_versions", titled({
    title: "Passage versions in the editor",
    description: "For the Descant editor: reads the current piece's passage versions, or records one of the writer's version actions.",
    inputSchema: { draft_id: z.string(), body: z.record(z.string(), z.unknown()).nullable() },
    annotations: { ...writes, destructiveHint: true },
    _meta: viewOnly,
  }), async ({ draft_id, body }) => {
    const r = await versionResponse(drafts, draft_id, body);
    return answer(r.status < 400 ? (body ? "Recorded the version action." : "Read passage versions.") : String(r.body.error), { status: r.status, body: r.body });
  });

  registerAppTool(server, "save_draft", titled({
    title: "Save the writer's text",
    description: "For the Descant editor: saves the writer's Markdown if the draft is still at base_revision; otherwise saves nothing and returns the newer text as a conflict.",
    inputSchema: VIEW_SHAPES.save_draft,
    annotations: writesSame,
    _meta: viewOnly,
  }), calls.save_draft);

  registerAppTool(server, "save_comments", titled({
    title: "Save the writer's comments",
    description: "For the Descant editor: keeps the writer's comment threads as the draft's review files. Threads it does not send are left as they are.",
    inputSchema: VIEW_SHAPES.save_comments,
    annotations: writesSame,
    _meta: viewOnly,
  }), calls.save_comments);

  registerAppTool(server, "decide_suggestion", titled({
    title: "Accept or reject a suggestion",
    description: "Use to record the writer's explicit decision to accept or reject one suggested edit. Give its suggestion id and the current base revision. Accepting saves the text with the edit if the draft still matches that revision.",
    inputSchema: VIEW_SHAPES.decide_suggestion,
    annotations: writes,
    _meta: dataOnly,
  }), calls.decide_suggestion);

  registerAppTool(server, "keep_version", titled({
    title: "Keep the writer's text beside the article",
    description: "For the Descant editor: keeps the writer's Markdown as a version beside the draft (drafts/<writer>/<date>-<name>.md) without changing the draft.",
    inputSchema: VIEW_SHAPES.keep_version,
    annotations: writes,
    _meta: viewOnly,
  }), calls.keep_version);

  return server;
}
