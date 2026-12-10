// The keeper: a Descant HTTP server on this computer that outlives the chat's own server. A chat that starts Descant
// over stdio (T3 Code, Claude Code, Claude Desktop) stops that process when it releases its session (T3 does after
// about two idle minutes), and with it every save the view sends through the chat. The keeper answers the view's
// door instead (http://127.0.0.1:<port>/v1/d/<key>), so the writer's words reach their space whether or not the
// chat's session is running. One keeper per port; it serves one space, and ends itself after a day with no request.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { PACKAGE_DIR } from "./config.ts";

export const KEEPER_PORT = 8797;

/** Is a Descant server for this space at that origin ("ours"), something else ("other"), or nothing ("none")? */
export async function whoIsAt(origin: string, where: string): Promise<"ours" | "other" | "none"> {
  try {
    const r = await fetch(origin + "/v1/health", { signal: AbortSignal.timeout(800) });
    if (!r.ok) return "other";
    const d = (await r.json()) as { descant?: boolean; space?: string; links?: boolean };
    return d.descant && !d.links && d.space === createHash("sha256").update(where).digest("hex").slice(0, 16) ? "ours" : "other";
  } catch {
    return "none";
  }
}

/**
 * The keeper's origin for this space: the one already running, or one started now (detached, so it outlives this
 * process). Null when the port holds something else, or the keeper did not come up: the view then saves through the
 * chat only, as before.
 */
export async function ensureKeeper(where: string, port = KEEPER_PORT, env: NodeJS.ProcessEnv = process.env, identity = where): Promise<string | null> {
  const origin = `http://127.0.0.1:${port}`;
  const now = await whoIsAt(origin, identity);
  if (now !== "none") return now === "ours" ? origin : null;
  // Started through a launcher that exits at once, so the keeper's parent is the system, not this process: a chat that
  // ends its server by killing every descendant (Claude Code walks `ps` for them) does not end the keeper with it. It
  // also has its own session and process group, so a kill of this process's group does not reach it either.
  const keeper = [join(PACKAGE_DIR, "src", "http.ts"), "--port", String(port), "--keeper"];
  const launch = "const{spawn}=require('node:child_process');spawn(process.execPath,JSON.parse(process.argv[1]),{detached:true,stdio:'ignore'}).unref()";
  const child = spawn(process.execPath, ["-e", launch, JSON.stringify(keeper)], {
    detached: true,
    stdio: "ignore",
    env: { ...env, DESCANT_SPACE: where, DESCANT_PUBLIC_URL: "", DESCANT_LINKS: "", DESCANT_RPC_LOG: "", DESCANT_LISTEN: "127.0.0.1" },
  });
  child.unref();
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 100));
    const s = await whoIsAt(origin, identity);
    if (s !== "none") return s === "ours" ? origin : null;
  }
  return null;
}
