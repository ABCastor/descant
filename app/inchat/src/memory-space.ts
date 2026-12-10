// A writing space in memory, for tests and for trying the server without a folder. It keeps every commit, so a
// test can read the history as it would read git's.
import { layoutFiles, safePath, type SetupReport, type Writer, type WritingSpace } from "./space.ts";

export interface MemoryCommit {
  id: string;
  message: string;
  author: string;
  files: Record<string, string>;
}

export class MemorySpace implements WritingSpace {
  readonly kind = "memory";
  readonly where = "memory";
  readonly files = new Map<string, string>();
  readonly log: MemoryCommit[] = [];

  async setup(writer: Writer): Promise<SetupReport> {
    const missing = Object.fromEntries(Object.entries(layoutFiles(writer)).filter(([p]) => !this.files.has(p)));
    const created = Object.keys(missing);
    if (!created.length) return { created: [], commit: null };
    return { created, commit: await this.commit(missing, "Start my writing space", writer) };
  }

  async read(path: string): Promise<string | null> {
    return this.files.get(safePath(path)) ?? null;
  }

  async list(dir: string): Promise<string[]> {
    const prefix = safePath(dir) + "/";
    const names = new Set<string>();
    for (const p of this.files.keys()) if (p.startsWith(prefix)) names.add(p.slice(prefix.length).split("/")[0]!);
    return [...names].sort();
  }

  async commit(files: Record<string, string>, message: string, writer: Writer): Promise<string> {
    const changed = Object.fromEntries(Object.entries(files).filter(([p, t]) => this.files.get(safePath(p)) !== t));
    if (!Object.keys(changed).length) return this.log.at(-1)?.id ?? "";
    for (const [p, t] of Object.entries(changed)) this.files.set(p, t);
    const id = "m" + String(this.log.length + 1).padStart(6, "0");
    this.log.push({ id, message, author: `${writer.name} <${writer.email}>`, files: changed });
    return id;
  }
}
