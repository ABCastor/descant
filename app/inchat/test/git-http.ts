// A git server over HTTP for tests, as a forge is one: git's own http-backend behind a check of the Authorization
// header, which must carry this token as its Basic password (as GitHub, GitLab, Gitea and Forgejo take one).
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";

export async function gitHttpServer(root: string, token: string): Promise<{ base: string; seen: string[]; close: () => Promise<void> }> {
  const seen: string[] = [];
  const server: Server = createServer((req, res) => {
    const auth = String(req.headers.authorization || "");
    const pass = auth.startsWith("Basic ") ? Buffer.from(auth.slice(6), "base64").toString("utf8").split(":").slice(1).join(":") : "";
    seen.push(req.headers.authorization ? "with token" : "without");
    if (pass !== token) return void res.writeHead(401, { "www-authenticate": 'Basic realm="git"' }).end("Unauthorized");
    const url = new URL(req.url || "/", "http://x");
    const cgi = spawn("git", ["http-backend"], {
      env: {
        ...process.env, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: "1", REMOTE_USER: "writer", REMOTE_ADDR: "127.0.0.1",
        PATH_INFO: decodeURIComponent(url.pathname), QUERY_STRING: url.search.slice(1), REQUEST_METHOD: req.method || "GET",
        CONTENT_TYPE: String(req.headers["content-type"] || ""), HTTP_CONTENT_ENCODING: String(req.headers["content-encoding"] || ""),
        GIT_PROTOCOL: String(req.headers["git-protocol"] || ""),
      },
    });
    req.pipe(cgi.stdin);
    let head = Buffer.alloc(0), started = false;
    cgi.stdout.on("data", (chunk: Buffer) => {
      if (started) return void res.write(chunk);
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) return;
      started = true;
      let status = 200;
      const headers: Record<string, string> = {};
      for (const line of head.subarray(0, end).toString("utf8").split("\r\n")) {
        const at = line.indexOf(":");
        const k = line.slice(0, at).trim(), v = line.slice(at + 1).trim();
        if (k.toLowerCase() === "status") status = Number(v.split(" ")[0]);
        else headers[k] = v;
      }
      res.writeHead(status, headers);
      res.write(head.subarray(end + 4));
    });
    cgi.on("close", () => res.end());
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const at = server.address();
  return { base: `http://127.0.0.1:${typeof at === "object" && at ? at.port : 0}`, seen, close: () => new Promise<void>((ok) => server.close(() => ok())) };
}
