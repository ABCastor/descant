// One change at a time across processes. A chat's own server (stdio) and the keeper that saves for its view (http)
// may write the same writing space; a read-check-commit in one must never interleave with one in the other, or a
// save could pass its revision check and still overwrite. The lock is a file made with O_EXCL; a lock whose process
// is gone, or older than a minute, is taken over.
import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const STALE_MS = 60_000;
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

export function lockPathFor(where: string): string {
  return join(tmpdir(), `descant-${createHash("sha256").update(where).digest("hex").slice(0, 20)}.lock`);
}

export async function exclusive<T>(path: string, work: () => Promise<T>, waitMs = 30_000): Promise<T> {
  const until = Date.now() + waitMs;
  for (;;) {
    try {
      const fd = openSync(path, "wx", 0o600);
      writeSync(fd, `${process.pid} ${Date.now()}`);
      closeSync(fd);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let seen = "";
      try {
        seen = readFileSync(path, "utf8");
      } catch {
        continue; // it was just released: try again
      }
      const [pid, at] = seen.split(" ").map(Number);
      // An empty lock is one being written, or one whose process died between making and writing it.
      const emptyAndOld = !seen && (() => { try { return Date.now() - statSync(path).mtimeMs > 5000; } catch { return false; } })();
      if (emptyAndOld || (seen && (!pid || !alive(pid) || Date.now() - (at || 0) > STALE_MS))) {
        // Take over only the lock that was seen stale, not one another process made since.
        try { if (readFileSync(path, "utf8") === seen) unlinkSync(path); } catch { /* gone already */ }
        continue;
      }
      if (!seen) {
        await new Promise((r) => setTimeout(r, 15));
        continue;
      }
      if (Date.now() > until) throw new Error("The writing space is busy; try again.");
      await new Promise((r) => setTimeout(r, 15));
    }
  }
  try {
    return await work();
  } finally {
    try { unlinkSync(path); } catch { /* already gone */ }
  }
}
