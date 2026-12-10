// When the draft changed somewhere else and nothing typed here is waiting, the view shows the newer text by mounting the
// editor again (bridge.js remount()). The editor must come back as the app mounted it: every option app.js passes
// (engine/app.js editorOptions()) is checked here by what the writer would notice if it were lost.
//   spellcheck      the browser's spelling marks in the paragraph being written (the app's default: on)
//   typingHelp      the keyboard's corrections and capitals (on by default on a touch screen; Settings, Writing)
//   showMarks       Markdown marks shown (Settings, Writing)
//   showWriterNotes the writer's %%notes%% shown or hidden (Settings)
//   onComment       the selection menu's Comment opens a new comment
//   onChange        the app's own note of an edit (its device copy and its saver); in a chat the bridge saves, so
//                   the check is that an edit after the remount still reaches the writer's space
//   onSelect, onLink, readOnly, notifyMount: the app passes null, null, nothing (a writer is not reviewing), nothing.
//   PW=<playwright package> node test/remount.browser.mjs --engine chromium|webkit --out <dir>
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const pw = require(process.env.PW || "playwright");
const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : fallback; };
const engine = arg("--engine", "chromium");
const out = arg("--out") || mkdtempSync(join(tmpdir(), "inchat-remount-"));
const port = Number(arg("--port", engine === "webkit" ? "18769" : "18768"));
const here = dirname(fileURLToPath(import.meta.url));
mkdirSync(out, { recursive: true });

const space = mkdtempSync(join(tmpdir(), "inchat-space-"));
const server = spawn(process.execPath, [join(here, "..", "src", "http.ts"), "--port", String(port)], {
  env: { ...process.env, DESCANT_SPACE: space, DESCANT_WRITER_NAME: "Ada Test", DESCANT_WRITER_EMAIL: "ada@example.invalid" },
  stdio: ["ignore", "pipe", "pipe"],
});
await new Promise((ok, no) => { server.stdout.once("data", ok); server.once("exit", (c) => no(new Error("server exited " + c))); });

const browser = await (engine === "webkit" ? pw.webkit.launch() : pw.chromium.launch(process.env.CHROMIUM_EXECUTABLE ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {}));
const page = await browser.newPage({ viewport: { width: 820, height: 1000 } });
const problems = [];
const steps = [];
page.on("pageerror", (e) => problems.push("pageerror: " + e.message));
const record = (step, detail) => { steps.push({ step, ...detail }); console.log(`ok ${steps.length} ${step}`); };

try {
  await page.goto(`http://127.0.0.1:${port}/standin`);
  await page.addStyleTag({ content: "#bar { display: none !important; }" });
  const essay = "Most people think a beaver plans its dam. %%check this%% It does not.\n\nThe dam is a *side* effect of a dislike.";
  const opened = await page.evaluate((essay) => window.assistant.call("open_draft", { title: "Remount", markdown: essay }), essay);
  const id = opened.structuredContent.draft.id;
  const file = join(space, "articles", id, "article.md");
  const f = await (await page.$("iframe.view")).contentFrame();
  await f.waitForFunction(() => document.querySelector(".inchat-save")?.dataset.state === "saved", null, { timeout: 20000 });
  const card = await page.$("iframe.view");
  await card.scrollIntoViewIfNeeded();

  async function at(words) {
    const fb = await card.boundingBox();
    const r = await f.evaluate((words) => {
      const walker = document.createTreeWalker(document.getElementById("page-article"), NodeFilter.SHOW_TEXT);
      for (let n; (n = walker.nextNode());) {
        const i = n.nodeValue.indexOf(words);
        if (i < 0) continue;
        const range = document.createRange();
        range.setStart(n, i); range.setEnd(n, i + words.length);
        const b = range.getBoundingClientRect();
        return { x: b.left, y: b.top, w: b.width, h: b.height };
      }
      return null;
    }, words);
    assert.ok(r, `"${words}" is on the page`);
    return { x: fb.x + r.x, y: fb.y + r.y, w: r.w, h: r.h };
  }
  // What the writer meets in the paragraph they click into, and on the page.
  async function observe(words) {
    const b = await at(words);
    await page.mouse.click(b.x + b.w - 1, b.y + b.h / 2);
    await page.waitForTimeout(300);
    return f.evaluate(() => {
      const edit = document.querySelector("#page-article .cw-edit");
      return {
        spellcheck: edit ? edit.spellcheck : null,
        autocorrect: edit ? edit.getAttribute("autocorrect") : null,
        marks: document.getElementById("page-article").getAttribute("data-marks") === "shown",
        noteShown: !!document.querySelector("#page-article .writer-note") && [...document.querySelectorAll("#page-article .writer-note")].some((n) => n.getClientRects().length),
      };
    });
  }

  // The writer's own settings, set the way Settings sets them (app.js calls these).
  await f.evaluate(() => { Castor.editor.setTypingHelp(true); Castor.editor.setMarks(true, { focus: false }); Castor.app.setWriterNotes(false); });
  await page.waitForTimeout(300);
  const before = await observe("a dislike");
  assert.deepEqual(before, { spellcheck: true, autocorrect: "on", marks: true, noteShown: false }, "the settings are in force before the outside change");
  record("before: spelling marks on, typing help on, Markdown marks shown, writer notes hidden", before);

  // The draft changes somewhere else; nothing typed here is waiting; the view takes the newer text (it remounts).
  await page.mouse.click(10, 10);
  await f.waitForFunction(() => document.querySelector(".inchat-save").dataset.state === "saved", null, { timeout: 15000 });
  writeFileSync(file, readFileSync(file, "utf8").replace("Most people think", "Many people think"));
  await f.evaluate(() => window.dispatchEvent(new Event("focus")));
  await f.waitForFunction(() => Castor.editor.getCurrentSource().includes("Many people think"), null, { timeout: 15000 });
  record("an outside change was taken: the editor was mounted again with the newer text");

  const after = await observe("a dislike");
  const lost = Object.keys(before).filter((k) => before[k] !== after[k]);
  record("after the remount", { after, lost });
  assert.deepEqual(after, before, `the editor came back as the app mounted it (lost: ${lost.join(", ") || "nothing"})`);

  // onChange: an edit after the remount reaches the writer's space.
  const end = await at("a dislike");
  await page.mouse.click(end.x + end.w - 1, end.y + end.h / 2);
  await page.waitForTimeout(250);
  await page.keyboard.press("End");
  await page.keyboard.type(" Ever.", { delay: 20 });
  let saved = false;
  for (const stop = Date.now() + 15000; Date.now() < stop && !saved; await new Promise((r) => setTimeout(r, 100))) saved = /a dislike\.? Ever\.|Ever\./.test(readFileSync(file, "utf8"));
  const state = await f.evaluate(() => ({ source: Castor.editor.getCurrentSource(), save: document.querySelector(".inchat-save").dataset.state }));
  assert.ok(saved, `the edit after the remount is saved (${JSON.stringify(state)}; file: ${JSON.stringify(readFileSync(file, "utf8").split("---").pop())})`);
  record("after the remount, typing is saved to the writer's space");
  // onComment: the selection menu's Comment opens a new comment.
  const w = await at("dislike");
  await page.mouse.move(w.x + 1, w.y + w.h / 2);
  await page.mouse.down();
  await page.mouse.move(w.x + w.w - 1, w.y + w.h / 2, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(350);
  await f.getByRole("button", { name: "Comment", exact: true }).click();
  await page.waitForTimeout(400);
  await page.keyboard.type("Still a comment.", { delay: 15 });
  await page.keyboard.press("Enter");
  await f.waitForFunction(() => Castor.comments.list().some((t) => t.text === "Still a comment."), null, { timeout: 10000 });
  record("after the remount, Comment on selected words opens a new comment");

} catch (e) {
  problems.push("FAILED: " + (e.stack || e.message));
} finally {
  writeFileSync(join(out, "remount.json"), JSON.stringify({ engine, steps, problems }, null, 1));
  await browser.close();
  server.kill();
  rmSync(space, { recursive: true, force: true });
}
console.log(problems.length ? "PROBLEMS\n" + problems.join("\n") : `remount ${engine}: all ${steps.length} steps passed`);
process.exit(problems.length ? 1 : 0);
