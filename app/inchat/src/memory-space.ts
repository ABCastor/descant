// A writing space in memory, for tests and for trying the server without a folder. It keeps every commit, so a
// test can read the history as it would read git's.
import { layoutFiles, safePath, spaceQueue, type SpaceCommit, type SpaceChange, type SetupReport, type Writer, type WritingSpace } from "./space.ts";

export interface MemoryCommit {
  id: string;
  message: string;
  author: string;
  files: Record<string, string | null>;
}

export class MemorySpace implements WritingSpace {
  readonly kind = "memory";
  readonly where = "memory";
  readonly files = new Map<string, string>();
  readonly log: MemoryCommit[] = [];

  readonly exclusive = spaceQueue();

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

  async commit(files: Record<string, string | null>, message: string, writer: Writer): Promise<string> {
    const changed = Object.fromEntries(Object.entries(files).filter(([p, t]) => (this.files.get(safePath(p)) ?? null) !== t));
    if (!Object.keys(changed).length) return this.log.at(-1)?.id ?? "";
    for (const [p, t] of Object.entries(changed)) {
      if (t === null) this.files.delete(p);
      else this.files.set(p, t);
    }
    const id = "m" + String(this.log.length + 1).padStart(6, "0");
    this.log.push({ id, message, author: `${writer.name} <${writer.email}>`, files: changed });
    return id;
  }

  async *history(path: string): AsyncIterable<SpaceCommit> {
    const prefix = safePath(path) + "/";
    for (let i = this.log.length - 1; i >= 0; i--) {
      const commit = this.log[i]!;
      if (Object.keys(commit.files).some((file) => file === path || file.startsWith(prefix))) {
        yield { id: commit.id, message: commit.message, parents: i ? [this.log[i - 1]!.id] : [] };
      }
    }
  }

  async changes(id: string): Promise<SpaceChange[]> {
    const commit = this.log.find((item) => item.id === id);
    if (!commit) throw new Error("The commit is no longer in this writing space.");
    return Object.entries(commit.files).map(([path, text]) => ({ path, deleted: text === null }));
  }

  async deletedPaths(path: string): Promise<string[]> {
    const prefix = safePath(path) + "/";
    return [...new Set(this.log.flatMap(({ files }) => Object.entries(files)
      .filter(([name, text]) => text === null && (name === path || name.startsWith(prefix))).map(([name]) => name)))];
  }

  async recorded(path: string, id = this.log.at(-1)?.id): Promise<string | null> {
    safePath(path);
    for (let i = this.log.findIndex((item) => item.id === id); i >= 0; i--) {
      const { files } = this.log[i]!;
      if (Object.hasOwn(files, path)) return files[path]!;
    }
    return null;
  }
}
