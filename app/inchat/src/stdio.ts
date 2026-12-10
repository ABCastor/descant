// Descant's chat server over stdio, for a chat app that starts it on this computer (Claude Desktop, T3 Code).
// Stdout is the protocol channel: nothing else may print to it.
// DESCANT_RPC_LOG, when set, names a file that gets every JSON-RPC message in and out, one JSON line each
// ({at, dir: "in" | "out", message}): the record of a session with a real chat app.
// For a writing space in a folder or on a Descant server it also makes sure a keeper runs (keeper.ts; DESCANT_KEEPER=0 turns it off,
// DESCANT_KEEPER_PORT moves it), so the view can save while this process is gone.
import { appendFileSync } from "node:fs";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { fromEnv, viewFromFile } from "./config.ts";
import { GitFolderSpace } from "./git-space.ts";
import { HubDesk } from "./hub-desk.ts";
import { ensureKeeper, KEEPER_PORT } from "./keeper.ts";
import { createServer } from "./server.ts";

const { drafts, where, space } = fromEnv(process.env, { door: true });
const doorOrigin = (space instanceof GitFolderSpace || drafts instanceof HubDesk) && process.env.DESCANT_KEEPER !== "0"
  ? (await ensureKeeper(where, Number(process.env.DESCANT_KEEPER_PORT) || KEEPER_PORT, process.env,
    drafts instanceof HubDesk ? drafts.keeperIdentity : where)) ?? undefined
  : undefined;
const transport = new StdioServerTransport();
await createServer({ drafts, where, view: viewFromFile(), doorOrigin }).connect(transport);

const log = process.env.DESCANT_RPC_LOG;
if (log) {
  // The view document is megabytes: the log keeps its size, not its text.
  const key = drafts instanceof HubDesk ? process.env.DESCANT_SERVER_KEY : undefined;
  const short = (_: string, v: unknown) => typeof v !== "string" ? v
    : v.length > 20000 ? `[${v.length} characters]` : key ? v.replaceAll(key, "[redacted]") : v;
  const line = (dir: "in" | "out", message: unknown) => {
    try {
      const record = JSON.stringify({ at: new Date().toISOString(), dir, message }, short);
      appendFileSync(log, (key ? record.replaceAll(key, "[redacted]") : record) + "\n");
    } catch {
      /* the log is a record, never a reason to fail */
    }
  };
  const receive = transport.onmessage;
  transport.onmessage = (message: JSONRPCMessage) => {
    line("in", message);
    receive?.(message);
  };
  const send = transport.send.bind(transport);
  transport.send = (message: JSONRPCMessage) => {
    line("out", message);
    return send(message);
  };
}
