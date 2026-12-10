// The one-button server, as deployed: the template folder the Deploy to Cloudflare button would copy (cloud/
// make-template.ts), run by Cloudflare's own dev tool (wrangler dev, the workerd runtime), against a stand-in for
// GitHub's API. Nothing is deployed and no account is used.
//   node test/cloud.wrangler.ts [--wrangler PATH] [--install] [--out DIR]
// --wrangler: a wrangler binary to use (default: env WRANGLER, else ../reviewers/node_modules/.bin/wrangler, else
// --install, which runs `npm install` in the template as the button's build would).
// Checks, in order: the server's page and health; MCP refused without the key, answered with it (Bearer and /mcp/<key>);
// open_draft makes a commit in the repository; the view's door saves the writer's edit there; a share link reads the
// piece and nothing else, and stops; a desk started from nothing (new state folder) reads every word from GitHub; an edit
// made on GitHub is what the next read returns.
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { makeTemplate } from "../cloud/make-template.ts";
import { FakeGitHub } from "./fake-github.ts";

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (name: string) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const outDir = resolve(arg("--out") ?? mkdtempSync(join(tmpdir(), "descant-cloud-")));
const template = makeTemplate(join(outDir, "template"));
let wrangler = arg("--wrangler") ?? process.env.WRANGLER ?? join(PKG, "..", "reviewers", "node_modules", ".bin", "wrangler");
if (process.argv.includes("--install") || !existsSync(wrangler)) {
  const r = spawnSync("npm", ["install", "--no-audit", "--no-fund"], { cwd: template, stdio: "inherit" });
  if (r.status !== 0) throw new Error("npm install in the template failed");
  wrangler = join(template, "node_modules", ".bin", "wrangler");
} else symlinkSync(join(PKG, "node_modules"), join(template, "node_modules"));

const KEY = "k".repeat(8) + "-correct-horse-battery-staple";
const gh = new FakeGitHub("ada/writing");
await gh.start();
writeFileSync(join(template, ".dev.vars"), [
  `DESCANT_KEY=${KEY}`, `DESCANT_GITHUB_TOKEN=${gh.token}`, `DESCANT_GITHUB_REPO=${gh.repo}`, `DESCANT_GITHUB_API=${gh.origin}`,
  "DESCANT_WRITER_NAME=Ada Test", "DESCANT_WRITER_EMAIL=ada@example.invalid",
].join("\n") + "\n");

const port = 8900 + Math.floor(Math.random() * 90);
const base = `http://127.0.0.1:${port}`;
const steps: { step: string; ok: boolean; detail?: string }[] = [];
const step = async (name: string, fn: () => Promise<string | void>) => {
  try {
    const detail = await fn();
    steps.push({ step: name, ok: true, ...(detail ? { detail } : {}) });
    console.log("ok   " + name + (detail ? `  (${detail})` : ""));
  } catch (e) {
    steps.push({ step: name, ok: false, detail: (e as Error).message });
    console.log("FAIL " + name + "\n     " + (e as Error).message);
  }
};

function start(state: string): ChildProcess {
  const child = spawn(wrangler, ["dev", "--ip", "127.0.0.1", "--port", String(port), "--persist-to", join(outDir, state), "--show-interactive-dev-session=false"], { cwd: template, detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" } });
  child.stdout!.on("data", (d) => process.env.DEBUG && process.stdout.write(d));
  child.stderr!.on("data", (d) => process.env.DEBUG && process.stderr.write(d));
  return child;
}
async function up(): Promise<void> {
  for (let i = 0; i < 120; i++) {
    if (child.exitCode !== null) throw new Error("wrangler dev ended (run with DEBUG=1 to see why)");
    try { if ((await fetch(base + "/v1/health")).ok) return; } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("wrangler dev did not answer in 60 s");
}
function stop(child: ChildProcess): Promise<void> {
  return new Promise((ok) => {
    child.once("exit", () => ok());
    try { process.kill(-child.pid!, "SIGTERM"); } catch { ok(); }
  });
}

let id = 1;
const rpc = async (method: string, params: unknown, auth: { bearer?: string; path?: string } = { bearer: KEY }) => {
  const r = await fetch(base + (auth.path ?? "/mcp"), { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(auth.bearer ? { authorization: `Bearer ${auth.bearer}` } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: id++, method, params }) });
  return { status: r.status, body: r.status === 200 ? ((await r.json()) as any) : await r.text() };
};
const call = async (name: string, args: Record<string, unknown>) => {
  const r = await rpc("tools/call", { name, arguments: args });
  assert.equal(r.status, 200, String(r.body).slice(0, 300));
  assert.ok(!r.body.result?.isError, JSON.stringify(r.body).slice(0, 400));
  return r.body.result;
};

let child = start("state-1");
let draft: any, shareLink = "";
try {
  await up();
  await step("the server's page says how to connect, with no secret in it", async () => {
    const html = await (await fetch(base + "/")).text();
    assert.match(html, /Your Descant server/);
    assert.ok(!html.includes(KEY) && !html.includes(gh.token) && !html.includes(gh.repo), "no key, token or repository on the page");
  });
  await step("MCP without the key, or with a wrong one, is refused", async () => {
    assert.equal((await rpc("tools/list", {}, {})).status, 401);
    assert.equal((await rpc("tools/list", {}, { bearer: "x".repeat(30) })).status, 401);
    assert.equal((await rpc("tools/list", {}, { path: "/mcp/" + "y".repeat(30) })).status, 401);
  });
  await step("MCP with the key, as a Bearer token and as /mcp/<key>", async () => {
    const init = await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "claude-ai", version: "1" } });
    assert.equal(init.status, 200);
    assert.equal(init.body.result.serverInfo.name, "descant");
    const list = await rpc("tools/list", {}, { path: "/mcp/" + KEY });
    assert.equal(list.status, 200);
    const names = list.body.result.tools.map((t: any) => t.name).sort();
    assert.ok(names.includes("share_draft") && names.includes("open_draft"), names.join(","));
    return `${names.length} tools`;
  });
  await step("the view resource is the editor, and its one network origin is this server", async () => {
    const r = await rpc("resources/read", { uri: "ui://descant/editor" });
    const c = r.body.result.contents[0];
    assert.ok(c.text.length > 1_000_000, "the built editor");
    assert.deepEqual(c._meta.ui.csp.connectDomains, [base]);
    return `${(c.text.length / 1e6).toFixed(2)} MB`;
  });
  await step("open_draft: the draft is a commit in the writer's GitHub repository", async () => {
    draft = (await call("open_draft", { title: "The beaver and the noise", markdown: "The beaver builds out of a dislike of running water." })).structuredContent.draft;
    assert.match(draft.door, new RegExp("^" + base + "/v1/d/"));
    const file = gh.files().get(`articles/${draft.id}/article.md`);
    assert.match(file ?? "", /a dislike of running water/);
    assert.match(gh.log()[0]!.message, /drafted in chat/);
  });
  await step("the view's door saves the writer's edit straight to the repository", async () => {
    const edited = draft.markdown.replace("dislike", "grudge");
    const r = await fetch(draft.door, { method: "POST", headers: { "content-type": "text/plain" }, body: JSON.stringify({ tool: "save_draft", arguments: { base_revision: draft.revision, markdown: edited } }) });
    const j = (await r.json()) as any;
    assert.equal(j.structuredContent.saved, true, JSON.stringify(j).slice(0, 300));
    assert.match(gh.files().get(`articles/${draft.id}/article.md`)!, /a grudge against running water|a grudge of running water/);
    assert.match(gh.log()[0]!.message, /the writer's edit\n\nPrincipal: ada\nActor: human/);
  });
  await step("a passage proposal and Keep reach the GitHub writing home through the same door", async () => {
    const proposed = await call("propose_version", { draft_id: draft.id, quote: "a grudge", text: "an aversion" });
    assert.equal(proposed.structuredContent.letter, "B");
    const url = draft.door + "/versions";
    const data = await (await fetch(url)).json() as any;
    const [passage] = data.passages;
    const response = await fetch(url, { method: "POST", headers: { "content-type": "text/plain" }, body: JSON.stringify({
      action: "keep", passage: passage.id, stem: passage.versions[1].stem, articleBase: data.articleSha, ...passage.span, quote: "a grudge",
    }) });
    assert.equal(response.status, 200, await response.clone().text());
    assert.match(gh.files().get(`articles/${draft.id}/article.md`)!, /an aversion of running water/);
    assert.equal((await call("list_versions", { draft_id: draft.id })).structuredContent.passages[0].versions[1].kept, true);
    // Keep the original wording for the share and restart checks below.
    const current = (await response.json() as any).versions;
    const p = current.passages[0];
    const undo = await fetch(url, { method: "POST", headers: { "content-type": "text/plain" }, body: JSON.stringify({
      action: "keep", passage: p.id, stem: p.versions[0].stem, articleBase: current.articleSha, ...p.span, quote: "an aversion",
    }) });
    assert.equal(undo.status, 200, await undo.clone().text());
  });
  await step("share_draft: a read-only link that shows the text and nothing else, and stops", async () => {
    const r = await call("share_draft", { draft_id: draft.id });
    shareLink = r.structuredContent.link;
    assert.match(shareLink, new RegExp("^" + base + "/s/[A-Za-z0-9_-]{22}$"));
    assert.equal(r.structuredContent.forge, `https://github.com/${gh.repo}/blob/main/articles/${draft.id}/article.md`);
    const page = await fetch(shareLink);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /grudge/);
    assert.equal((await fetch(shareLink, { method: "POST", body: "x" })).status, 405, "read only");
    assert.ok(gh.files().get(".descant/shares.json")?.includes(draft.id), "the share is kept in the repository");
  });
  // A desk with nothing of its own: wrangler dev again, with a new state folder.
  await stop(child);
  child = start("state-2");
  await up();
  await step("a desk started from nothing reads every word from the repository, and the share still opens", async () => {
    const r = await call("read_draft", { draft_id: draft.id });
    assert.match(r.structuredContent.draft.markdown, /grudge/);
    assert.equal((await fetch(shareLink)).status, 200);
  });
  await step("an edit made on GitHub is what the next read returns", async () => {
    const file = `articles/${draft.id}/article.md`;
    gh.external(file, gh.files().get(file)!.replace("running water", "moving water"));
    const r = await call("read_draft", { draft_id: draft.id });
    assert.match(r.structuredContent.draft.markdown, /moving water/);
  });
  await step("stopping the share: the link no longer opens", async () => {
    await call("share_draft", { draft_id: draft.id, stop: true });
    assert.equal((await fetch(shareLink)).status, 404);
  });
} finally {
  await stop(child);
  await gh.stop();
}
writeFileSync(join(outDir, "cloud.json"), JSON.stringify({ wrangler, template, steps }, null, 2));
const failed = steps.filter((s) => !s.ok).length;
console.log(`${steps.length - failed}/${steps.length} steps passed; ${join(outDir, "cloud.json")}`);
process.exit(failed ? 1 : 0);
