// Passage data from either the writer API or the writing space. Stems are stable; letters are display order.
import type { Suggestion } from "./drafts.ts";

interface PassageVersion {
  stem: string;
  letter: string;
  text: string;
  by: string;
  kind: "human" | "agent";
  created: string;
  hidden: boolean;
  archived: boolean;
}

interface Passage {
  id: string;
  kept: string;
  span: { start: number; end: number } | null;
  anchor: { quote: string; prefix: string; suffix: string };
  choices: { kind: string; a: string }[];
  versions: PassageVersion[];
}

interface PassageComment {
  passage: string;
  on: string[] | "all";
}

export interface PassageData extends Record<string, unknown> {
  articleSha: string;
  passages: Passage[];
  threads?: PassageComment[];
}

export interface VersionReply {
  status: number;
  body: Record<string, unknown>;
}

export type Proposal = ({ quote: string } | { passage: string }) & { text: string };

export const NO_PASSAGES = "Passage versions are unavailable for private-link drafts.";

export function outcome(reply: VersionReply): Record<string, unknown> {
  if (reply.status >= 400) throw new Error(String(reply.body.error || "The passage version request failed."));
  return reply.body;
}

export function records(body: Record<string, unknown>): PassageData {
  if (!Array.isArray(body?.passages)) throw new Error("The writing home did not return the passage versions.");
  return body as PassageData;
}

/** The writer API uses offsets in the whole file; the chat editor has only the Markdown body. */
export function bodyPassages(data: PassageData, front: string, markdown: string): PassageData {
  return {
    ...data, articleText: markdown,
    passages: data.passages.map((p) => {
      if (!p.span || p.span.start < front.length) return { ...p, span: null };
      const span = { start: p.span.start - front.length, end: p.span.end - front.length };
      const prefix = span.start ? p.anchor.prefix.slice(-span.start) : "";
      return { ...p, span, anchor: { ...p.anchor, prefix } };
    }),
  };
}

export function versionOffsets(body: Record<string, unknown>, offset: number): Record<string, unknown> {
  const { start, end, ...action } = body;
  return {
    ...action,
    ...(start === undefined ? {} : { start: typeof start === "number" && start >= 0 ? start + offset : null }),
    ...(end === undefined ? {} : { end: typeof end === "number" && end >= 0 ? end + offset : null }),
  };
}

/** A text-only chat can still address an agent's version as a suggestion. The card uses the passage itself. */
export function passageSuggestions(data: PassageData, markdown: string): Suggestion[] {
  return data.passages.flatMap((p) => {
    const span = p.span && p.span.start >= 0 && p.span.end <= markdown.length ? p.span : null;
    const anchor = span ? {
      quote: markdown.slice(span.start, span.end),
      prefix: markdown.slice(Math.max(0, span.start - 32), span.start),
      suffix: markdown.slice(span.end, span.end + 32),
    } : p.anchor;
    return p.versions.filter((v) => v.kind === "agent").map((v) => ({
      id: p.id + ":" + v.stem, ...anchor, replace: v.text, note: "", by: v.by.split(", for ")[0]!,
      created: v.created, passageVersion: true, serverAnchored: !!span,
      status: p.kept === v.stem ? "accepted" : v.archived || v.hidden ? "rejected"
        : p.choices.some((c) => c.kind === "kept" && c.a === v.stem) ? "accepted" : "pending",
    }));
  });
}

export function newVersion(body: Record<string, unknown>) {
  const versions = records(body.versions as Record<string, unknown>);
  const p = versions.passages.find((p) => p.id === body.passage);
  const v = p?.versions.find((v) => v.stem === body.stem);
  if (!p || !v) throw new Error("The writing home did not confirm the new passage version.");
  return { passage: p, version: v };
}

export function listPassages(data: PassageData) {
  return data.passages.map((p) => {
    const threads = (data.threads ?? []).filter((t) => t.passage === p.id);
    return {
      id: p.id, quote: p.versions.find((v) => v.stem === p.kept)?.text ?? p.anchor.quote,
      kept: p.kept, comment_count: threads.length,
      versions: p.versions.map((v) => ({
        ...v, kept: v.stem === p.kept,
        comment_count: threads.filter((t) => Array.isArray(t.on) && t.on.includes(v.stem)).length,
      })),
    };
  });
}
