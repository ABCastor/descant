// What the tools and the view's door need from where drafts are kept, whichever it is: the writer's own space (Drafts,
// one writer, drafts named NN-slug) or private links (LinkDrafts, no account: each draft is its own folder, found
// only by its unguessable link). An id here is what the assistant holds: a draft's name in a space, or a link key.
import type { Draft, DraftSummary, Edit, SaveResult, Suggestion, Thread } from "./drafts.ts";
import type { Actor } from "./space.ts";
import type { Proposal, VersionReply } from "./passage-data.ts";

export interface Desk {
  /** Drafts are private links: never listed, each one found only by its key. */
  readonly links: boolean;
  /** Pieces live in a Descant server and use its Git commit revisions. */
  readonly hub?: boolean;
  /** Where the words are kept, for people. */
  readonly where: string;
  /** For private links: the days a draft lives without being opened. */
  readonly days?: number;
  /** Who the words belong to, as the view names them. */
  readonly person: { key: string; name: string };
  create(input: { title: string; markdown: string }, by: Actor): Promise<Draft>;
  get(id: string): Promise<Draft | null>;
  /** Every draft, or null when drafts are never listed. */
  list(): Promise<DraftSummary[] | null>;
  saveText(id: string, input: { base: string; markdown: string }, by: Actor): Promise<SaveResult>;
  suggest(id: string, input: { edits: Edit[] }, by: Actor): Promise<{ draft: Draft; added: Suggestion[]; refused: { find: string; reason: string }[] }>;
  decide(id: string, input: { suggestion: string; decision: "accepted" | "rejected"; base: string; markdown?: string }, by: Actor): Promise<SaveResult>;
  /** null reads the passage versions; a body applies one writer action. */
  versions?(id: string, body: Record<string, unknown> | null, by: Actor): Promise<VersionReply>;
  proposeVersion?(id: string, input: Proposal, by: Actor): Promise<VersionReply>;
  keepVersion(id: string, input: { markdown: string; name: string }, by: Actor): Promise<{ path: string; commit: string }>;
  saveComments(id: string, input: { threads: Thread[] }, by: Actor): Promise<Draft>;
  /** The key a view holds to reach this draft straight at the server (its door), or null when there is none. */
  door(id: string): string | null;
  /** The draft a door key opens, or null. */
  fromDoor(key: string): string | null;
  /**
   * Sharing, where the desk has it (a writer's own space): the piece's read-only share token, made on first asking, or
   * with `stop` removed (null). A desk of private links has no separate share: its link is the draft.
   */
  share?(id: string, input: { stop?: boolean }, by: Actor): Promise<{ token: string | null; draft: Draft }>;
  /** The piece a share token opens while it is shared, or null. */
  fromShare?(token: string): Promise<Draft | null>;
}
