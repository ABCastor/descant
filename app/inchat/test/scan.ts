// Which paths under a folder hold a text, in their name or their bytes: for "this secret is written nowhere". A file
// removed while it is read (git packs in the background) is skipped.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export function holding(root: string, needle: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const full = join(d, n);
      if (n.includes(needle)) out.push(full);
      try {
        if (statSync(full).isDirectory()) walk(full);
        else if (readFileSync(full).includes(needle)) out.push(full);
      } catch { /* removed meanwhile */ }
    }
  };
  walk(root);
  return out;
}
