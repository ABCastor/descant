// Where a writer's words live, behind one interface. A home may be a folder on the writer's device, any forge (GitHub,
// GitLab, Forgejo, any git URL) or a Descant host, so everything above this file speaks only to WritingSpace: a tree
// of text files whose every change is one commit with a readable message. Adding a home means writing one more
// WritingSpace; nothing here knows about accounts or a particular forge. The Writer below only signs commits.
// Homes built: MemorySpace (tests), GitFolderSpace (a local git folder; a forge is this folder plus a remote) and
// GitHubSpace (a GitHub repository over its REST API, for a server with no disk, such as a Worker). A home on a
// Descant server (another writer's or a group's, reached over an HTTP writer API) is one more WritingSpace of the same
// shape as GitHubSpace: read and list from a copy, commit through the API, refresh() before each turn. Not built.
//
// The layout is the one Descant's own repository uses for a writer, so a space made here opens in the full app:
//   .descant/config.json                  the space's settings (each key optional; see design/app/space_config.py)
//   .descant/people.json                  {"<key>": "Name <email>", "_colors": {"<key>": "#hex"}}
//   articles/<NN-slug>/article.md         front matter, then the article's Markdown
//   articles/<NN-slug>/drafts/<key>/      versions beside the article (empty at first: .gitkeep)
//   articles/<NN-slug>/review/            comment threads, NNN-slug.md in serve.py's grammar (empty at first: .gitkeep)
//   articles/<NN-slug>/review/suggestions.json   edits an assistant proposed, each pending, accepted or rejected

/** The person whose words these are. `key` names them in paths and front matter, never their name. */
export interface Writer {
  key: string;
  name: string;
  email: string;
}

/** Who made one change: the writer typing, or an assistant (named by its client, e.g. "claude-ai"). */
export interface Actor {
  kind: "human" | "agent";
  /** For an agent, its client name; for the writer, empty. */
  name?: string;
}

export interface SetupReport {
  /** Files written by this call; empty when the space was already set up. */
  created: string[];
  /** The commit that recorded them, or null when nothing was created. */
  commit: string | null;
}

export interface SpaceCommit {
  id: string;
  message: string;
  parents: string[];
}

export interface SpaceChange {
  path: string;
  deleted: boolean;
}

/** Serialize operations on a single in-process copy of a writing space. */
export function spaceQueue() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const next = tail.then(work);
    tail = next.catch(() => undefined);
    return next;
  };
}

export class UnsafeSpacePath extends Error {}

export interface WritingSpace {
  readonly kind: string;
  /** Where it lives, for people: a folder path, or "memory". */
  readonly where: string;
  /** Make the layout if it is missing. Idempotent; never changes a file that exists. */
  setup(writer: Writer): Promise<SetupReport>;
  /** A file's text, or null when it does not exist. */
  read(path: string): Promise<string | null>;
  /** The names directly inside a folder (files and folders), sorted; [] when it does not exist. */
  list(dir: string): Promise<string[]>;
  /**
   * Write or remove these files (path -> text or null) as one commit, signed by the writer, with this message, and return the
   * commit's id. A path whose text is unchanged is left out; with nothing changed no commit is made and the
   * current head is returned. requireClean asks a working-copy adapter to refuse pending work on these paths.
   */
  commit(files: Record<string, string | null>, message: string, writer: Writer, options?: { requireClean?: boolean }): Promise<string>;
  /** Reachable commits touching this file or directory, newest first. */
  history(path: string): AsyncIterable<SpaceCommit>;
  /** Paths changed by a single-parent commit. */
  changes(id: string): Promise<SpaceChange[]>;
  /** File as recorded in a commit (defaults to HEAD, even when the working copy is dirty). */
  recorded(path: string, id?: string): Promise<string | null>;
  /** Whether a working directory has staged, unstaged or untracked changes under this path. */
  dirty?(path: string): Promise<boolean>;
  /** Paths deleted anywhere in history, including manual Git deletions when available. */
  deletedPaths?(path: string): Promise<string[]>;
  /**
   * Run work with no other process changing this space meanwhile (a home that more than one process can write, such
   * as a folder, has one; a space only this process holds needs none).
   */
  exclusive?<T>(work: () => Promise<T>): Promise<T>;
  /**
   * Bring this copy up to date with a home other hands can change (a forge reached over its API, or a Descant server
   * reached over HTTP): called before each read or change. A home only this process writes needs none.
   */
  refresh?(): Promise<void>;
}

/** The space's first files: what setup() writes when they are missing. */
export function layoutFiles(writer: Writer): Record<string, string> {
  return {
    ".descant/config.json": JSON.stringify({ sites: [], agentPolicy: ["AGENTS.md"] }, null, 2) + "\n",
    ".descant/people.json": JSON.stringify({ [writer.key]: `${writer.name} <${writer.email}>`, _colors: { [writer.key]: "#8d5031" } }, null, 2) + "\n",
    "AGENTS.md":
      "# This folder\n\nA writing space for Descant. Articles live in `articles/<folder>/article.md`, one paragraph per line; each save is a commit signed by the writer. Comments are in `review/`, an assistant's proposed edits in `review/suggestions.json`. Write a rewrite beside the article, as `articles/<folder>/drafts/<writer>/<YYYY-MM-DD>-<slug>.md`, never over it.\n",
    ".gitignore": ".DS_Store\n.descant/app/\n",
  };
}

/** A safe relative path inside the space: no absolute path, no "..", no empty part. */
export function safePath(path: string): string {
  const parts = path.split("/");
  if (!path || path.startsWith("/") || parts.some((p) => p === "" || p === "." || p === ".." || p.toLowerCase() === ".git" || p.includes("\\") || p.includes("\0"))) {
    throw new Error(`Not a path inside the writing space: ${JSON.stringify(path)}`);
  }
  return path;
}
