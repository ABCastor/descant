// Sharing a piece from a server the writer runs: a read-only link per piece, and the forge's own link when the space's
// home is a forge. Nothing here is a Descant service: the link is the writer's own server's, and it opens only while that
// server runs and the piece stays shared.
// A share is a random token kept in the space itself (.descant/shares.json, {"shares": {"<token>": "<draft id>"}}), so it
// moves with the folder, outlives the server's process and survives a server that keeps no disk; stopping a share is a
// commit that removes the token. The page shows the article as a reader sees it: the writer's notes (%%…%% and
// [NAME: …]), comments and suggestions never leave the space.
// No Node API here: the same code runs in the local server and in a Worker.

export const SHARES_FILE = ".descant/shares.json";
export const SHARE_RE = /^[A-Za-z0-9_-]{22}$/;

/** A new share token: 128 random bits, URL-safe. */
export function newShareToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The shares file read leniently: a broken file shares nothing rather than failing every read. */
export function parseShares(raw: string | null): Record<string, string> {
  if (!raw) return {};
  try {
    const s = JSON.parse(raw)?.shares;
    if (!s || typeof s !== "object") return {};
    return Object.fromEntries(Object.entries(s).filter(([k, v]) => SHARE_RE.test(k) && typeof v === "string")) as Record<string, string>;
  } catch {
    return {};
  }
}

export const sharesFile = (shares: Record<string, string>) => JSON.stringify({ shares }, null, 2) + "\n";

/**
 * Where a forge shows one file of the home's main branch, for the forges whose address shape is known; null for any
 * other home. Others can open it only when the repository is public.
 */
export function forgeLink(home: string | null | undefined, path: string, branch = "main"): string | null {
  if (!home) return null;
  let u: URL;
  try {
    u = new URL(home);
  } catch {
    return null;
  }
  if (u.protocol !== "https:") return null;
  const parts = u.pathname.replace(/\.git$/, "").split("/").filter(Boolean);
  if (parts.length < 2) return null;
  const repo = `${u.origin}/${parts.join("/")}`;
  const file = path.split("/").map(encodeURIComponent).join("/");
  const host = u.hostname.toLowerCase();
  if (host === "github.com") return parts.length === 2 ? `${repo}/blob/${branch}/${file}` : null;
  if (host === "gitlab.com") return `${repo}/-/blob/${branch}/${file}`;
  if (host === "codeberg.org") return parts.length === 2 ? `${repo}/src/branch/${branch}/${file}` : null;
  return null;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** What a reader sees of the Markdown: the writer's notes and HTML comments taken out. */
export function readerText(markdown: string): string {
  return markdown
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/%%[\s\S]*?%%/g, "")
    .replace(/\[[A-Z][A-Z0-9 ]+:[^\]]*\]/g, "");
}

function inline(text: string): string {
  let s = esc(text);
  s = s.replace(/`([^`]+)`/g, "<code>$1</code>");
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>").replace(/__([^_]+)__/g, "<strong>$1</strong>");
  s = s.replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?!\*)/g, "$1<em>$2</em>").replace(/(^|[^_\w])_([^_\s][^_]*?)_(?!\w)/g, "$1<em>$2</em>");
  s = s.replace(/~~([^~]+)~~/g, "<del>$1</del>");
  // Links keep their words; only web and mail addresses become links.
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, words: string, href: string) => {
    const raw = href.replace(/&amp;/g, "&");
    return /^(https?:|mailto:)/i.test(raw) ? `<a href="${esc(raw)}" rel="noopener noreferrer nofollow">${words}</a>` : words;
  });
  return s;
}

/** The piece as plain reading HTML: headings, paragraphs, quotes, lists, rules. Nothing in it runs. */
export function readerHtml(markdown: string): string {
  const out: string[] = [];
  const blocks = readerText(markdown).replace(/\r\n?/g, "\n").split(/\n{2,}/);
  for (const block of blocks) {
    const b = block.trim();
    if (!b) continue;
    const h = /^(#{1,6})\s+(.*)$/.exec(b);
    if (h && !b.includes("\n")) {
      const n = h[1]!.length;
      out.push(`<h${n}>${inline(h[2]!)}</h${n}>`);
    } else if (/^(-{3,}|\*{3,}|_{3,})$/.test(b)) out.push("<hr>");
    else if (b.split("\n").every((l) => /^>\s?/.test(l))) out.push(`<blockquote><p>${b.split("\n").map((l) => inline(l.replace(/^>\s?/, ""))).join("<br>")}</p></blockquote>`);
    else if (b.split("\n").every((l) => /^\s*[-*+]\s+/.test(l))) out.push(`<ul>${b.split("\n").map((l) => `<li>${inline(l.replace(/^\s*[-*+]\s+/, ""))}</li>`).join("")}</ul>`);
    else if (b.split("\n").every((l) => /^\s*\d+[.)]\s+/.test(l))) out.push(`<ol>${b.split("\n").map((l) => `<li>${inline(l.replace(/^\s*\d+[.)]\s+/, ""))}</li>`).join("")}</ol>`);
    else out.push(`<p>${b.split("\n").map(inline).join("<br>")}</p>`);
  }
  return out.join("\n");
}

/** The read-only page of one shared piece, in Descant's own pages' look (descant.css and its two faces). */
export function sharePage(title: string, markdown: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark"><meta name="theme-color" content="#F7F4EC" media="(prefers-color-scheme: light)"><meta name="theme-color" content="#000000" media="(prefers-color-scheme: dark)">
<meta name="robots" content="noindex, nofollow"><meta name="referrer" content="no-referrer"><title>${esc(title)}</title>
<link rel="stylesheet" href="/descant.css">
<style>
/* The sign-in pages' paper, ink and name, with a reading column: wider than their 440 px, set at the top, not centred. */
body.auth.reading .brand, body.auth.reading main { max-width: 688px; }
body.auth.reading main { margin-block: 0; padding: clamp(24px, 7vh, 72px) 24px 48px; }
body.auth .brand .name { display: inline-flex; align-items: center; min-height: 44px; color: var(--ink); font-family: Word, Georgia, serif; font-weight: 560; font-size: 22px; letter-spacing: -.02em; }
body.auth .brand .ast { color: var(--human); margin-left: 1px; }
.piece { font-family: Word, Georgia, serif; font-size: 19px; line-height: 1.6; color: var(--ink); overflow-wrap: anywhere; }
body.auth .piece h1 { margin: 0 0 24px; font: 600 34px/1.15 Title, Georgia, serif; letter-spacing: -.01em; }
.piece h2, .piece h3, .piece h4, .piece h5, .piece h6 { margin: 1.7em 0 .45em; padding: 0; border: 0; font-family: Title, Georgia, serif; font-weight: 600; line-height: 1.25; }
.piece h2 { font-size: 25px; } .piece h3 { font-size: 21px; } .piece h4, .piece h5, .piece h6 { font-size: 19px; }
.piece p, .piece ul, .piece ol, .piece blockquote { margin: 0 0 1em; }
.piece ul, .piece ol { padding-left: 1.3em; }
.piece blockquote { padding-left: 18px; border-left: 2px solid var(--rule); color: var(--ink-2); }
.piece hr { border: 0; border-top: 1px solid var(--rule); margin: 2em 0; }
.piece code { font-size: .88em; }
body.auth .piece a { display: inline; padding: 0; margin: 0; color: inherit; text-underline-offset: .15em; }
footer.shared { width: 100%; max-width: 688px; margin: 0 auto; padding: 24px 24px 40px; color: var(--ink-3); font-size: 13px; }
</style></head>
<body class="auth reading"><header class="brand"><span class="name">Descant<span class="ast">*</span></span></header>
<main class="piece">
${readerHtml(markdown)}
</main>
<footer class="shared">Shared by its writer from their own Descant. Read only.</footer>
</body></html>`;
}
