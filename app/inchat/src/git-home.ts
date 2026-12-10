// A git home: any git URL the writer chooses (GitHub, GitLab, Codeberg/Forgejo, a self-hosted Gitea, any server that
// speaks git over HTTPS), with a token when it needs one. Switching homes is pushing the same history to another URL:
// the folder, its commits and their ids stay the same, so nothing is lost and nothing needs converting.
// The token is used for the one command that needs it and is never written anywhere: not into the URL, not into
// .git/config, not into a credential store. It rides in the environment as an http.extraHeader (GIT_CONFIG_*), which
// other users' processes cannot read, rather than on the command line, which they can.
import { execFile } from "node:child_process";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { promisify } from "node:util";

const run = promisify(execFile);

export interface GitHome {
  /** The remote: https://host/owner/repo.git, or (when the rules allow it) a folder or file:// URL on this computer. */
  url: string;
  /** The name to send with the token. Forges ignore it for most tokens; GitLab's OAuth tokens want "oauth2". */
  username?: string;
  token?: string;
}

export interface HomeRules {
  /** Allow http://, file:// and folders, and hosts on private or loopback addresses: tests, or a home on this computer. */
  allowPrivate?: boolean;
}

/** The URL checked: https only (unless the rules allow local ones), and no name or token inside it. */
export function homeUrl(raw: string, rules: HomeRules = {}): string {
  const url = String(raw || "").trim();
  if (!url) throw new Error("A git home needs its URL.");
  if (url.startsWith("/") || url.startsWith("file://")) {
    if (!rules.allowPrivate) throw new Error("A git home must be an https:// URL.");
    return url;
  }
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error("That is not a URL a git home can have (https://host/owner/repo.git).");
  }
  if (u.protocol !== "https:" && !(rules.allowPrivate && u.protocol === "http:")) throw new Error("A git home must be an https:// URL.");
  if (u.username || u.password) throw new Error("Put the token in its own field, not inside the URL.");
  return url;
}

const privateV4 = (ip: string) => {
  const [a = 0, b = 0] = ip.split(".").map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
};
const privateV6 = (ip: string) => {
  const x = ip.toLowerCase();
  if (x.startsWith("::ffff:")) return privateV4(x.slice(7));
  return x === "::1" || x === "::" || x.startsWith("fc") || x.startsWith("fd") || x.startsWith("fe80");
};

/**
 * A home on the internet, not on the server's own network: a server that pushes for anyone must not be pointed at
 * its neighbours. (A name that resolves differently between this check and git's own lookup is not caught here.)
 */
export async function checkReachable(url: string, rules: HomeRules = {}): Promise<void> {
  if (rules.allowPrivate || url.startsWith("/") || url.startsWith("file://")) return;
  const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
  const addrs = isIP(host) ? [{ address: host, family: isIP(host) }] : await lookup(host, { all: true });
  if (!addrs.length) throw new Error(`${host} has no address.`);
  for (const a of addrs) if (a.family === 4 ? privateV4(a.address) : privateV6(a.address)) throw new Error(`${host} is on a private network; a git home must be on the internet.`);
}

/** The environment for one git command against this home: its token as a header, nothing asked, nothing stored. */
export function homeEnv(home: GitHome, rules: HomeRules = {}): Record<string, string> {
  const config: [string, string][] = [
    ["credential.helper", ""],
    ["http.followRedirects", "false"],
    ["protocol.file.allow", rules.allowPrivate ? "always" : "never"],
  ];
  if (home.token) {
    const basic = Buffer.from(`${home.username || "descant"}:${home.token}`).toString("base64");
    config.push(["http.extraHeader", `Authorization: Basic ${basic}`]);
  }
  const env: Record<string, string> = {
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "false",
    GIT_ALLOW_PROTOCOL: rules.allowPrivate ? "https:http:file" : "https",
    GIT_CONFIG_COUNT: String(config.length),
  };
  config.forEach(([k, v], i) => { env[`GIT_CONFIG_KEY_${i}`] = k; env[`GIT_CONFIG_VALUE_${i}`] = v; });
  return env;
}

/** git, in this folder, with the home's environment; its error text never carries the token. */
export async function gitWithHome(folder: string, args: string[], home: GitHome, rules: HomeRules = {}): Promise<string> {
  try {
    const { stdout } = await run("git", args, { cwd: folder, env: { ...process.env, ...homeEnv(home, rules) }, maxBuffer: 64 * 1024 * 1024, timeout: 120_000 });
    return stdout;
  } catch (e) {
    const err = e as { stderr?: string; message: string };
    let text = String(err.stderr || err.message || "git failed");
    if (home.token) text = text.split(home.token).join("[token]");
    if (/non-fast-forward|fetch first|rejected/.test(text)) throw new Error("The home already has other history there; nothing was overwritten. Choose an empty repository, or one this folder came from.");
    if (/Authentication failed|401|403|could not read Username/i.test(text)) throw new Error("The home refused the token.");
    throw new Error("Could not reach the git home: " + text.trim().split("\n").slice(-2).join(" ").slice(0, 300));
  }
}

/** The commit a home's main branch points at, or null when it has none yet. */
export async function remoteHead(folder: string, home: GitHome, rules: HomeRules = {}, branch = "main"): Promise<string | null> {
  const out = await gitWithHome(folder, ["ls-remote", homeUrl(home.url, rules), `refs/heads/${branch}`], home, rules);
  return out.trim().split(/\s+/)[0] || null;
}

/**
 * Push every commit of this folder's main branch to the home, never forcing: a home with history this folder does not
 * have refuses, and nothing there is lost. Returns the commit the home now has.
 */
export async function pushHome(folder: string, home: GitHome, rules: HomeRules = {}, branch = "main"): Promise<string> {
  const url = homeUrl(home.url, rules);
  await checkReachable(url, rules);
  await gitWithHome(folder, ["push", "--quiet", url, `refs/heads/${branch}:refs/heads/${branch}`], home, rules);
  const local = (await run("git", ["rev-parse", `refs/heads/${branch}`], { cwd: folder })).stdout.trim();
  const there = await remoteHead(folder, home, rules, branch);
  if (there !== local) throw new Error("The home did not take every commit.");
  return local;
}
