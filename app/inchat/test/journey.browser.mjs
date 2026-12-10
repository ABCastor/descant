// The finish line, driven in a real browser against the real server and the real built view, inside the stand-in
// chat (standin/standin-host.html): the assistant opens a draft; the writer deletes a word and types another,
// bolds a phrase and leaves a comment in the editor; the assistant reads exactly that Markdown and the comment;
// it suggests edits; the writer accepts one and rejects one in the editor; the next read has the accepted edit.
// Then word safety: typing while the server is unreachable is kept and saved when it answers, and a draft changed
// outside since the writer's base is never overwritten.
//   PW=<playwright package> node test/journey.browser.mjs --engine chromium|webkit --out <dir>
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
const out = arg("--out", mkdtempSync(join(tmpdir(), "inchat-journey-")));
const port = Number(arg("--port", engine === "webkit" ? "18799" : "18798"));
const storage = process.argv.includes("--storage");
const here = dirname(fileURLToPath(import.meta.url));
mkdirSync(out, { recursive: true });

const space = mkdtempSync(join(tmpdir(), "inchat-space-"));
const server = spawn(process.execPath, [join(here, "..", "src", "http.ts"), "--port", String(port)], {
  env: { ...process.env, DESCANT_SPACE: space, DESCANT_WRITER_NAME: "Ada Test", DESCANT_WRITER_EMAIL: "ada@example.invalid" },
  stdio: ["ignore", "pipe", "pipe"],
});
await new Promise((ok, no) => { server.stdout.once("data", ok); server.once("exit", (c) => no(new Error("server exited " + c))); });

const launch = engine === "webkit" ? pw.webkit.launch() : pw.chromium.launch(process.env.CHROMIUM_EXECUTABLE ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {});
const browser = await launch;
const page = await browser.newPage({ viewport: { width: 820, height: 1000 } });
const problems = [];
page.on("pageerror", (e) => problems.push("pageerror: " + e.message));
// The offline steps make the view's own requests fail on purpose (net::ERR_INTERNET_DISCONNECTED): not a problem.
page.on("console", (m) => { if (m.type() === "error" && !/ERR_INTERNET_DISCONNECTED/.test(m.text())) problems.push("console: " + m.text().slice(0, 200)); });
const steps = [];
let shot = 0;
async function snap(name, el) {
  const file = join(out, `${String(++shot).padStart(2, "0")}-${name}.png`);
  await (el || page).screenshot({ path: file });
  steps.push({ step: name, file });
}
// The server out of reach: for the chat (its switch) and for the view's own door (the frame's requests fail), as when
// the device is offline.
async function offline(on) {
  if (on) { await page.check("#offline"); await page.route("**/v1/d/**", (r) => r.abort("internetdisconnected")); }
  else { await page.unroute("**/v1/d/**"); await page.uncheck("#offline"); }
}
const record = (step, detail) => { steps.push({ step, ...detail }); console.log(`ok ${steps.length} ${step}`); };

try {
  await page.goto(`http://127.0.0.1:${port}/standin${storage ? "?storage=1" : ""}`);
  const essay = "Most people think a beaver plans its dam. It does not. It hears running water and objects to the sound.\n\nThe dam is a side effect of a dislike. The river is not an enemy; it is the material.\n\nWhat we build to stop a noise can outlast the noise by centuries.";
  const opened = await page.evaluate((essay) => window.assistant.call("open_draft", { title: "The beaver and the noise", markdown: essay }), essay);
  const id = opened.structuredContent.draft.id;
  const cards = () => page.$$("iframe.view");
  const frameOf = async (n) => (await (await cards())[n].contentFrame());
  let f = await frameOf(0);
  await f.waitForFunction(() => document.documentElement.classList.contains("inchat") && window.Castor && Castor.editor && document.querySelector(".inchat-save")?.dataset.state === "saved");
  record("open_draft shows the editor in the chat", { id });
  const card0 = (await cards())[0];
  await card0.scrollIntoViewIfNeeded();
  await snap("opened", card0);

  // Where words are on screen, in the page's coordinates.
  async function box(frame, words, which = 0) {
    await (await frame.frameElement()).scrollIntoViewIfNeeded();
    const frameBox = await (await frame.frameElement()).boundingBox();
    const r = await frame.evaluate(([words, which]) => {
      const page = document.getElementById("page-article");
      const walker = document.createTreeWalker(page, NodeFilter.SHOW_TEXT);
      let n, seen = 0;
      while ((n = walker.nextNode())) {
        let at = -1;
        while ((at = n.nodeValue.indexOf(words, at + 1)) >= 0) {
          if (seen++ !== which) continue;
          const range = document.createRange();
          range.setStart(n, at); range.setEnd(n, at + words.length);
          const rect = range.getBoundingClientRect();
          return { x: rect.left, y: rect.top, w: rect.width, h: rect.height };
        }
      }
      return null;
    }, [words, which]);
    assert.ok(r, `"${words}" is on the page`);
    return { x: frameBox.x + r.x, y: frameBox.y + r.y, w: r.w, h: r.h };
  }
  async function select(frame, words) {
    const b = await box(frame, words);
    await page.mouse.move(b.x + 1, b.y + b.h / 2);
    await page.mouse.down();
    await page.mouse.move(b.x + b.w / 2, b.y + b.h / 2, { steps: 4 });
    await page.mouse.move(b.x + b.w - 1, b.y + b.h / 2, { steps: 4 });
    await page.mouse.up();
    await page.waitForTimeout(350);
  }
  const typed = () => f.evaluate(() => Castor.editor.getCurrentSource());

  // 1. The writer deletes one word and types another.
  const word = await box(f, "dislike");
  await page.mouse.click(word.x + word.w - 1, word.y + word.h / 2);
  await page.waitForTimeout(250);
  for (let i = 0; i < "dislike".length; i++) await page.keyboard.press("Backspace");
  await page.keyboard.type("grudge", { delay: 30 });
  await page.waitForTimeout(300);
  assert.match(await typed(), /a side effect of a grudge\./);
  record("the writer replaced “dislike” with “grudge” by typing");
  await snap("word-replaced", card0);

  // 2. The writer bolds a phrase with the selection menu.
  await select(f, "outlast the noise");
  await f.getByRole("button", { name: "Bold", exact: true }).click();
  await page.waitForTimeout(300);
  assert.match(await typed(), /can \*\*outlast the noise\*\* by centuries/);
  record("the writer bolded “outlast the noise”");
  await snap("bolded", card0);

  // 3. The writer leaves a comment on a phrase.
  await select(f, "running water");
  await snap("selection-menu", card0);
  await f.getByRole("button", { name: "Comment", exact: true }).click();
  await page.waitForTimeout(400);
  await page.keyboard.type("Is this the right image?", { delay: 15 });
  await snap("comment-typed", card0);
  await page.keyboard.press("Enter");
  await f.waitForFunction(() => Castor.comments.list().some((t) => t.text === "Is this the right image?"));
  record("the writer commented on “running water”");

  // Saved: the view saved it itself, with no model turn (through its door, the chat's tool calls only if that fails),
  // and the comment is a review file in the writer's space.
  await f.waitForFunction(() => document.querySelector(".inchat-save").dataset.state === "saved" && !document.querySelector(".castor-composer textarea, .cw-field:focus"), null, { timeout: 15000 }).catch(() => {});
  const reviewDir = join(space, "articles", id, "review");
  const hasComment = () => { try { return readdirSync(reviewDir).some((n) => n.endsWith(".md") && readFileSync(join(reviewDir, n), "utf8").includes("Is this the right image?")); } catch { return false; } };
  for (const end = Date.now() + 15000; !hasComment() && Date.now() < end; ) await page.waitForTimeout(100);
  assert.ok(hasComment(), "the comment is a review file in the space");
  assert.ok(!(await page.evaluate(() => window.rpcLog.some((x) => x.dir === "view->host" && x.msg.method === "tools/call" && /^save_/.test(x.msg.params.name)))), "with its door up, the view needed no chat tool call to save");
  await f.waitForFunction(() => document.querySelector(".inchat-save").dataset.state === "saved", null, { timeout: 15000 });
  await snap("saved-with-comment", card0);
  const expected = "# The beaver and the noise\n\nMost people think a beaver plans its dam. It does not. It hears running water and objects to the sound.\n\nThe dam is a side effect of a grudge. The river is not an enemy; it is the material.\n\nWhat we build to stop a noise can **outlast the noise** by centuries.\n";

  // 4. The assistant reads exactly the new Markdown and the comment.
  const read1 = await page.evaluate((id) => window.assistant.call("read_draft", { draft_id: id }), id);
  assert.equal(read1.structuredContent.draft.markdown, expected);
  const c = read1.structuredContent.draft.comments.find((t) => t.text === "Is this the right image?");
  assert.ok(c, "the comment is read back");
  assert.equal(c.anchor.quote, "running water");
  assert.ok(read1.content[0].text.includes(expected.trimEnd()), "the model's text carries the exact Markdown");
  record("read_draft returned exactly the writer's Markdown and their comment", { markdown: read1.structuredContent.draft.markdown, comment: { quote: c.anchor.quote, text: c.text } });
  // After the writer pauses, the view tells the model what changed, without a model turn.
  await page.waitForFunction(() => window.modelContext && window.modelContext.structuredContent && window.modelContext.structuredContent.comments.length > 0, null, { timeout: 15000 });
  const ctx = await page.evaluate(() => window.modelContext);
  assert.equal(ctx.structuredContent.draftId, id);
  assert.equal(ctx.structuredContent.changedSinceOpened, true);
  assert.deepEqual(ctx.structuredContent.comments.map((x) => [x.quote, x.text]), [["running water", "Is this the right image?"]]);
  assert.match(ctx.content[0].text, /grudge/);
  assert.match(ctx.content[0].text, /read_draft/);
  record("the view told the model what changed (ui/update-model-context)", { context: ctx });

  // 5. The assistant suggests two edits; a new card shows two marks beside the affected passages.
  const sug = await page.evaluate((id) => window.assistant.call("suggest_edits", { draft_id: id, edits: [
    { find: "a side effect", replace: "a by-product" },
    { find: "by centuries", replace: "for centuries" },
  ] }), id);
  assert.equal(sug.structuredContent.added.length, 2);
  const f2 = await frameOf(1);
  await f2.waitForFunction(() => document.querySelectorAll(".cw-vmark").length === 2, null, { timeout: 15000 });
  const card1 = (await cards())[1];
  await card1.scrollIntoViewIfNeeded();
  await page.waitForTimeout(500);
  await snap("suggestions-shown", card1);
  record("suggest_edits: the writer sees a mark at each passage");

  // 6. Keep the first proposed wording and archive the second.
  f = f2;
  const [yes, no] = sug.structuredContent.added.map((s) => s.id.split(":")[0]);
  await f2.locator(`.cw-vmark[data-passage="${yes}"]`).click();
  await f2.getByRole("button", { name: "Keep B", exact: true }).click();
  await f2.waitForFunction(() => Castor.editor.getCurrentSource().includes("a by-product"), null, { timeout: 15000 });
  await f2.locator("#page-article[data-versions-busy]").waitFor({ state: "detached" });
  await f2.locator(`.cw-vmark[data-passage="${no}"]`).click();
  // On a compact card the row shows its actions when the writer clicks the version's words.
  const secondStack = f2.locator(`.cw-versions-slot[data-passage="${no}"]`);
  await secondStack.locator(".cw-vshown").click();
  await secondStack.locator('.cw-vfield[aria-label="Version B"]:focus').waitFor({ state: "visible" });
  await f2.evaluate((id) => {
    document.addEventListener("click", (event) => {
      if (event.target.closest('[data-vt="archive"]')?.dataset.passage === id) window.archiveClickLanded = true;
    }, { capture: true });
  }, no);
  await secondStack.getByRole("button", { name: "Archive B", exact: true }).click();
  assert.equal(await f2.evaluate(() => window.archiveClickLanded), true, "Archive B receives the click while the version field is focused");
  await f2.waitForFunction((id) => Castor.versions.state().passages.find((p) => p.id === id)?.versions.includes("B-archived"), no);
  assert.match(await typed(), /The dam is a by-product of a grudge\./);
  await f2.waitForFunction(() => document.querySelector(".inchat-save").dataset.state === "saved", null, { timeout: 15000 });
  await snap("suggestions-decided", card1);
  record("the writer kept the first proposal and archived the second");

  // 7. The next read has the accepted edit, and only it.
  const read2 = await page.evaluate((id) => window.assistant.call("read_draft", { draft_id: id }), id);
  const after = expected.replace("a side effect", "a by-product");
  assert.equal(read2.structuredContent.draft.markdown, after);
  const listed = await page.evaluate((id) => window.assistant.call("list_versions", { draft_id: id }), id);
  assert.equal(listed.structuredContent.passages.find((p) => p.id === yes).versions[1].kept, true);
  assert.equal(listed.structuredContent.passages.find((p) => p.id === no).versions[1].archived, true);
  record("read_draft after the decisions: accepted edit in, rejected edit out", { markdown: read2.structuredContent.draft.markdown });

  // 8. Offline: words typed while the server cannot be reached stay in the view and are saved when it returns.
  await f2.locator(`[data-vt="fold"][data-passage="${no}"]`).press("Escape");
  await f2.locator(`.cw-vmark[data-passage="${no}"]`).waitFor({ state: "visible" });
  await offline(true);
  // The caret after the paragraph's last full stop: a click on its right half (End does not move it on a Mac).
  const end = await box(f2, "centuries.");
  await page.mouse.click(end.x + end.w - 1, end.y + end.h / 2);
  await page.waitForTimeout(300);
  await page.keyboard.type(" Nobody remembers the noise.", { delay: 20 });
  await page.waitForTimeout(300);
  const offlineTyped = await typed();
  steps.push({ step: "typed while offline", source: offlineTyped.slice(-60) });
  await f2.waitForFunction(() => ["device", "unsaved"].includes(document.querySelector(".inchat-save").dataset.state), null, { timeout: 15000 });
  const offlineState = await f2.evaluate(() => document.querySelector(".inchat-save").dataset.state);
  await snap("offline-kept", card1);
  const during = await page.evaluate((id) => fetch("/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/call", params: { name: "read_draft", arguments: { draft_id: id } } }) }).then((r) => r.json()), id);
  assert.ok(!during.result.structuredContent.draft.markdown.includes("Nobody remembers"), "nothing reached the server while it was unreachable");
  await offline(false);
  await f2.evaluate(() => window.dispatchEvent(new Event("online")));
  await f2.waitForFunction(() => document.querySelector(".inchat-save").dataset.state === "saved", null, { timeout: 40000 });
  const read3 = await page.evaluate((id) => window.assistant.call("read_draft", { draft_id: id }), id);
  assert.match(read3.structuredContent.draft.markdown, /by centuries\. Nobody remembers the noise\.\n$/);
  record("offline words were kept in the view and saved when the server answered", { stateWhileOffline: offlineState });

  // 9. A change made outside (another app). With nothing typed here waiting, the view takes the newer text when the
  // writer comes back to it; with words waiting, it never overwrites: the writer chooses.
  const file = join(space, "articles", id, "article.md");
  writeFileSync(file, readFileSync(file, "utf8").replace("Most people think", "Many people think"));
  const back = await box(f2, "the material.");
  await page.mouse.click(back.x + back.w - 1, back.y + back.h / 2);
  await f2.waitForFunction(() => Castor.editor.getCurrentSource().includes("Many people think"), null, { timeout: 15000 });
  record("an outside change, nothing typed here waiting: the view took the newer text");
  await offline(true);
  const here = await box(f2, "the material.");
  await page.mouse.click(here.x + here.w - 1, here.y + here.h / 2);
  await page.waitForTimeout(300);
  await page.keyboard.type(" Ever.", { delay: 20 });
  await f2.waitForFunction(() => ["device", "unsaved"].includes(document.querySelector(".inchat-save").dataset.state), null, { timeout: 15000 });
  writeFileSync(file, readFileSync(file, "utf8").replace("Many people think", "Some people think"));
  await offline(false);
  await f2.evaluate(() => window.dispatchEvent(new Event("online")));
  await f2.waitForFunction(() => document.querySelector(".inchat-save").dataset.state === "conflict", null, { timeout: 40000 });
  assert.match(readFileSync(file, "utf8"), /Some people think/);
  assert.ok(!readFileSync(file, "utf8").includes("Ever."), "the outside change was not overwritten");
  await snap("conflict-notice", card1);
  await f2.getByRole("button", { name: "Use the newer text" }).click();
  await f2.waitForFunction(() => document.querySelector(".inchat-save").dataset.state === "saved", null, { timeout: 15000 });
  const kept = execFileSync("git", ["log", "-1", "--name-only", "--format=%s"], { cwd: space, encoding: "utf8" });
  assert.match(kept, /a version kept beside the article/);
  const version = kept.trim().split("\n").pop();
  assert.match(readFileSync(join(space, version), "utf8"), /the material\. Ever\./, "the writer's words are in the version beside the article");
  assert.match(await typed(), /Some people think/);
  record("words waiting + an outside change: no overwrite; the writer chose, and their words were kept beside the article", { version, lastCommit: kept.trim().split("\n")[0] });

  // 10. With a storage (a chat that gives the frame an origin, as Claude's does): words typed while the server is
  // unreachable survive the card being reloaded, and are saved once it answers.
  if (storage) {
    await offline(true);
    const spot = await box(f2, "the material.");
    await page.mouse.click(spot.x + spot.w - 1, spot.y + spot.h / 2);
    await page.waitForTimeout(300);
    await page.keyboard.type(" Still here.", { delay: 20 });
    await f2.waitForFunction(() => document.querySelector(".inchat-save").dataset.state === "device", null, { timeout: 15000 });
    await snap("on-this-device", card1);
    await page.evaluate(() => window.assistant.reload(1));
    await page.waitForTimeout(400);
    const f3 = await frameOf(1);
    await f3.waitForFunction(() => window.Castor && Castor.editor && Castor.editor.getCurrentSource().includes("the material. Still here."), null, { timeout: 20000 });
    record("reloaded while the server was unreachable: the words typed are still in the editor");
    await offline(false);
    await f3.evaluate(() => window.dispatchEvent(new Event("online")));
    await f3.waitForFunction(() => document.querySelector(".inchat-save").dataset.state === "saved", null, { timeout: 40000 });
    assert.match(readFileSync(file, "utf8"), /the material\. Still here\./);
    record("and saved once the server answered");
  }

  // 11. Full screen on request.
  const fl = await frameOf(1);
  await fl.locator("#inchat-fullscreen").click();
  await page.waitForTimeout(500);
  await snap("fullscreen");
  await fl.locator("#inchat-fullscreen").click();
  record("full screen on request, and back");

  const log = execFileSync("git", ["log", "--format=%h %an: %s"], { cwd: space, encoding: "utf8" });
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
console.log(problems.length ? "PROBLEMS\n" + problems.join("\n") : `journey ${engine}: all ${steps.filter((s) => !s.file).length} steps passed`);
process.exit(problems.some((p) => p.startsWith("FAILED") || p.startsWith("pageerror")) ? 1 : 0);
