// The chat's path to the server dies mid-edit, then the chat rebuilds the card: no word may be lost. This is what T3
// Code does (it releases an idle provider session after about two minutes, and its frames have no storage), and what
// Claude and ChatGPT do when they rebuild a view from the original tool result. The card here has no storage either
// (a sandboxed frame with no allow-same-origin), and its Content-Security-Policy is made from the view's declared
// domains, as T3's is. So the words can survive only by reaching the Descant server some other way than the chat.
//   PW=<playwright package> node test/session.browser.mjs --engine chromium|webkit --out <dir>
// Needs the view built (python3 ../build.py --inchat). Starts its own server on a fresh temporary space.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const pw = require(process.env.PW || "playwright");
const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : fallback; };
const engine = arg("--engine", "chromium");
const out = arg("--out", mkdtempSync(join(tmpdir(), "inchat-session-")));
const port = Number(arg("--port", engine === "webkit" ? "18789" : "18788"));
const here = dirname(fileURLToPath(import.meta.url));
// --links: the server holds drafts with no account (private links), as a server whose owner switched them on does.
const links = process.argv.includes("--links");
mkdirSync(out, { recursive: true });

const space = mkdtempSync(join(tmpdir(), "inchat-space-"));
const server = spawn(process.execPath, [join(here, "..", "src", "http.ts"), "--port", String(port)], {
  env: { ...process.env, ...(links ? { DESCANT_LINKS: space } : { DESCANT_SPACE: space }), DESCANT_WRITER_NAME: "Ada Test", DESCANT_WRITER_EMAIL: "ada@example.invalid" },
  stdio: ["ignore", "pipe", "pipe"],
});
await new Promise((ok, no) => { server.stdout.once("data", ok); server.once("exit", (c) => no(new Error("server exited " + c))); });

const browser = await (engine === "webkit" ? pw.webkit.launch() : pw.chromium.launch(process.env.CHROMIUM_EXECUTABLE ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {}));
const page = await browser.newPage({ viewport: { width: 820, height: 1000 } });
const problems = [];
page.on("pageerror", (e) => problems.push("pageerror: " + e.message));
const steps = [];
let shot = 0;
const snap = async (name, el) => { const file = join(out, `${String(++shot).padStart(2, "0")}-${name}.png`); await (el || page).screenshot({ path: file }); steps.push({ step: name, file }); };
const record = (step, detail) => { steps.push({ step, ...detail }); console.log(`ok ${steps.filter((s) => !s.file).length} ${step}`); };

try {
  await page.goto(`http://127.0.0.1:${port}/standin`);
  const essay = "Most people think a beaver plans its dam. It does not.\n\nThe dam is a side effect of a dislike.";
  const opened = await page.evaluate((essay) => window.assistant.call("open_draft", { title: "Session", markdown: essay }), essay);
  const id = opened.structuredContent.draft.id;
  // A link draft's folder is named by a hash of its key, never the key: find its one article.
  const folder = links ? join(space, readdirSync(space)[0], "folder") : space;
  const file = links ? join(folder, "articles", readdirSync(join(folder, "articles"))[0], "article.md") : join(folder, "articles", id, "article.md");
  if (links) {
    assert.match(id, /^[A-Za-z0-9_-]{32}$/, "the draft's id is its private link key");
    assert.ok(!readdirSync(space).includes(id));
  }
  const frame = async () => (await (await page.$$("iframe.view"))[0].contentFrame());
  let f = await frame();
  await f.waitForFunction(() => window.Castor && Castor.editor && document.querySelector(".inchat-save")?.dataset.state === "saved", null, { timeout: 20000 });
  assert.equal(await f.evaluate(() => window.origin), "null", "the card has an opaque origin, so no storage of its own");
  record("open_draft: the card is up, with no storage, as in T3");

  // The space's file, polled: does it come to hold these words within the time?
  async function inFile(re, ms = 15000) {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) if (re.test(readFileSync(file, "utf8"))) return true;
    return false;
  }
  async function typeAtEnd(words) {
    const card = (await page.$$("iframe.view"))[0];
    await card.scrollIntoViewIfNeeded();
    const fb = await card.boundingBox();
    const r = await f.evaluate(() => {
      const ps = document.querySelectorAll("#page-article p");
      const last = ps[ps.length - 1];
      const range = document.createRange();
      range.selectNodeContents(last);
      const rects = range.getClientRects();
      const b = rects[rects.length - 1];
      return { x: b.right, y: b.top + b.height / 2 };
    });
    await page.mouse.click(fb.x + r.x - 2, fb.y + r.y);
    await page.waitForTimeout(250);
    await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowRight" : "End");
    await page.keyboard.type(words, { delay: 20 });
  }

  // 1. The writer types while the session is alive: saved as before.
  await typeAtEnd(" Beavers hate noise.");
  assert.ok(await inFile(/Beavers hate noise\./), "saved to the space");
  await f.waitForFunction(() => document.querySelector(".inchat-save").dataset.state === "saved", null, { timeout: 15000 });
  record("typed with the session alive: saved");

  // 2. The chat's session stops (T3's idle release). The writer keeps typing.
  await page.check("#session-stopped");
  await typeAtEnd(" They build to silence it.");
  await page.waitForTimeout(2500);
  await snap("typed-after-session-stopped", (await page.$$("iframe.view"))[0]);
  const stateAfter = await f.evaluate(() => document.querySelector(".inchat-save").dataset.state);
  steps.push({ step: "state after typing with the session stopped", state: stateAfter });

  // 3. The chat rebuilds the card from the original tool result, the session still stopped.
  await page.evaluate(() => window.assistant.reload(0));
  await page.waitForTimeout(400);
  f = await frame();
  const back = await f.waitForFunction(() => window.Castor && Castor.editor && Castor.editor.getCurrentSource().includes("They build to silence it."), null, { timeout: 15000 }).then(() => true, () => false);
  await snap("after-reload", (await page.$$("iframe.view"))[0]);
  assert.ok(back, "after the card is rebuilt, the words typed with the session stopped are in the editor");
  assert.ok(await inFile(/They build to silence it\./, 3000), "and they are in the writer's space");
  record("session stopped, card rebuilt: the words typed are in the editor and in the space");

  // 4. Typed, and the card rebuilt at once (before the pause that saves): the words go with the page as it leaves.
  await f.waitForFunction(() => document.querySelector(".inchat-save")?.dataset.state === "saved", null, { timeout: 15000 });
  await page.waitForTimeout(500);
  await typeAtEnd(" Ever since.");
  await page.waitForTimeout(150);
  await page.evaluate(() => window.assistant.reload(0));
  await page.waitForTimeout(400);
  f = await frame();
  const quick = await f.waitForFunction(() => window.Castor && Castor.editor && Castor.editor.getCurrentSource().includes("Ever since."), null, { timeout: 15000 }).then(() => true, () => false);
  assert.ok(quick, "words typed 150 ms before the card was rebuilt are in the editor after it");
  assert.ok(await inFile(/Ever since\./, 3000), "and in the space");
  record("typed and rebuilt within 150 ms: the words are kept");

  // 5. The next turn wakes the session; the assistant reads every word.
  await page.uncheck("#session-stopped");
  const read = await page.evaluate((id) => window.assistant.call("read_draft", { draft_id: id }), id);
  assert.match(read.structuredContent.draft.markdown, /Beavers hate noise\. They build to silence it\. Ever since\.\n$/);
  record("read_draft after the session is back: every word", { markdown: read.structuredContent.draft.markdown });
  if (links) {
    // No account, and "Keep it" is in the bar: it opens the link's page, where the folder downloads.
    assert.equal(await f.locator("#inchat-keep").count(), 1, "Keep it is in the bar");
    const linkPage = read.structuredContent.draft.page;
    assert.ok(linkPage && linkPage.endsWith("/d/" + id));
    const r = await fetch(linkPage + "/folder.zip");
    assert.equal(r.status, 200);
    record("no account: the draft is a private link, and its folder downloads from the link's page", { page: linkPage.replace(id, "<key>"), zipBytes: (await r.arrayBuffer()).byteLength });
  }
  const log = execFileSync("git", ["log", "--format=%s"], { cwd: folder, encoding: "utf8" });
  record("the space's history", { log: log.trim().split("\n") });
} catch (e) {
  problems.push("FAILED: " + (e.stack || e.message));
  await snap("failure").catch(() => {});
} finally {
  const rpc = await page.evaluate(() => window.rpcLog).catch(() => []);
  writeFileSync(join(out, "rpc-log.json"), JSON.stringify(rpc, null, 1));
  writeFileSync(join(out, "journey.json"), JSON.stringify({ engine, steps, problems }, null, 1));
  await browser.close();
  server.kill();
  rmSync(space, { recursive: true, force: true });
}
console.log(problems.length ? "PROBLEMS\n" + problems.join("\n") : `session ${engine}: all ${steps.filter((s) => !s.file).length} steps passed`);
process.exit(problems.some((p) => p.startsWith("FAILED") || p.startsWith("pageerror")) ? 1 : 0);
