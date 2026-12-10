// Reading a tar archive (ustar, with the pax and GNU long-name records git and GitHub write): its regular files as
// path -> bytes. Enough for a forge's snapshot of a writing space; nothing is ever written back from here.
// No Node API: it runs in a Worker too.

const text = (b: Uint8Array, from: number, len: number) => {
  let end = from;
  while (end < from + len && b[end] !== 0) end++;
  return new TextDecoder().decode(b.subarray(from, end));
};
const octal = (b: Uint8Array, from: number, len: number) => parseInt(text(b, from, len).trim() || "0", 8);

/** A pax extended header's records, as key -> value ("path" is the one that matters here). */
function pax(data: Uint8Array): Record<string, string> {
  const out: Record<string, string> = {};
  const s = new TextDecoder().decode(data);
  let at = 0;
  while (at < s.length) {
    const sp = s.indexOf(" ", at);
    if (sp < 0) break;
    const len = Number(s.slice(at, sp));
    if (!len) break;
    const rec = s.slice(sp + 1, at + len - 1);
    const eq = rec.indexOf("=");
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    at += len;
  }
  return out;
}

export function untar(archive: Uint8Array): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  let at = 0;
  let longName: string | null = null;
  while (at + 512 <= archive.length) {
    const h = archive.subarray(at, at + 512);
    if (h.every((x) => x === 0)) break;
    const size = octal(h, 124, 12);
    const type = String.fromCharCode(h[156] || 48);
    const data = archive.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
    if (type === "x") { longName = pax(data).path ?? longName; continue; }
    if (type === "L") { longName = text(data, 0, data.length); continue; }
    if (type === "g") continue;
    const prefix = text(h, 345, 155);
    const name = longName ?? (prefix ? `${prefix}/${text(h, 0, 100)}` : text(h, 0, 100));
    longName = null;
    if (type === "0" || type === "\0" || type === "7") files.set(name, data.slice());
  }
  return files;
}
