// The real Versions UI inside the stand-in chat, with a temporary local writing home.
// PW=<playwright package> node test/versions.browser.mjs --browser chromium|webkit
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const pw = require(process.env.PW || "playwright");
const arg = (name, fallback) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback;
const engine = arg("--browser", arg("--engine", "chromium"));
const port = Number(arg("--port", engine === "webkit" ? "18832" : "18831"));
const out = arg("--out", join(here, "shots"));
const space = mkdtempSync(join(tmpdir(), "inchat-versions-"));
const server = spawn(process.execPath, [join(here, "../src/http.ts"), "--port", String(port)], {
  env: { ...process.env, DESCANT_SPACE: space, DESCANT_LINKS: "", DESCANT_WRITER_NAME: "Ada Test", DESCANT_WRITER_EMAIL: "ada@example.invalid" },
  stdio: ["ignore", "pipe", "inherit"],
});
const problems = [];
let browser;

async function select(frame, text) {
  const selected = await frame.evaluate((text) => {
    const editor = Castor.editor;
    const source = editor.getCurrentSource();
    const start = source.indexOf(text);
    if (start < 0 || !editor.revealSource(start, start + text.length)) return null;
    const range = editor.selectionSource();
    return range && source.slice(range.start, range.end);
  }, text);
  assert.equal(selected, text, "the selection must match the passage before creating a version");
}

try {
  await new Promise((ok, no) => {
    server.stdout.once("data", ok);
    server.once("exit", (code) => no(new Error("server exited " + code)));
    server.once("error", no);
  });
  const executablePath = engine === "chromium" ? process.env.CHROMIUM_EXECUTABLE : undefined;
  browser = await pw[engine].launch(executablePath ? { executablePath } : {});
  for (const width of [390, 760]) {
    for (const scheme of ["light", "dark"]) {
      // One of the four cases proves the chat tools can carry writes when no door is supplied.
      const toolsOnly = width === 760 && scheme === "dark";
      const page = await browser.newPage({ viewport: { width: width + 32, height: 900 }, colorScheme: scheme });
      const cardRequests = [];
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (["http:", "https:"].includes(url.protocol) && request.frame().parentFrame()) cardRequests.push(url);
      });
      page.on("pageerror", (e) => problems.push(e.message));
      page.on("console", (m) => { if (m.type() === "error") problems.push(m.text()); });
      await page.goto(`http://127.0.0.1:${port}/standin${toolsOnly ? "?tools-only=1" : ""}`);
      await page.addStyleTag({ content: `main { width: ${width}px; padding-inline: 0; } #bar { display: none; }` });
      const tool = (name, args) => page.evaluate(([name, args]) => window.assistant.call(name, args), [name, args]);
      const opened = await tool("open_draft", {
        title: "The night river",
        markdown: "🌙 The river laps the pier.\n\nA light grips the far bank.\n\nThe ferry waits quietly.",
      });
      const d = opened.structuredContent.draft;
      await page.locator("iframe.view").first().waitFor();
      const p1 = await tool("propose_version", { draft_id: d.id, quote: "laps the pier", text: "brushes the pier" });
      assert.equal(p1.structuredContent?.letter, "B", JSON.stringify(p1));
      const p2 = await tool("suggest_edits", { draft_id: d.id, edits: [{ find: "grips", replace: "watches" }] });
      assert.equal(p2.structuredContent?.added.length, 1, JSON.stringify(p2));
      const card = page.locator("iframe.view").last();
      const frame = await (await card.elementHandle()).contentFrame();
      await frame.waitForFunction(() => document.querySelectorAll(".cw-vmark").length === 2);
      await card.scrollIntoViewIfNeeded();
      assert.equal(await frame.evaluate(() => innerWidth), width);
      assert.equal(await frame.evaluate(() => document.getElementById("app").dataset.mode === "phone"), width === 390);
      assert.deepEqual(await frame.locator(".cw-vmark .cw-vn").allTextContents(), ["2", "2"]);
      assert.equal(await frame.locator(".inchat-sg").count(), 0, "no duplicate suggestion cards");
      if (width === 760) {
        const gap = await frame.evaluate(() => {
          const count = document.querySelectorAll(".cw-vmark .cw-vn")[1];
          const bank = [...document.querySelectorAll("#page-article p")].find((p) => p.textContent.startsWith("A light"));
          const firstLetter = document.createRange();
          firstLetter.setStart(bank.firstChild, 0);
          firstLetter.setEnd(bank.firstChild, 1);
          return firstLetter.getBoundingClientRect().left - count.getBoundingClientRect().right;
        });
        assert.ok(gap >= 16 && gap <= 26, `docked mark leaves about 20px before the paragraph (got ${gap}px)`);
      }
      await card.screenshot({ path: join(out, `${engine}-${width}-${scheme}-marks.png`) });

      const firstPassage = p1.structuredContent.passage_id;
      await frame.locator(`.cw-vmark[data-passage="${firstPassage}"]`).click();
      await frame.locator(".cw-vrow .cw-vprov svg.g").waitFor();
      await frame.getByRole("button", { name: "Compare two at a time" }).click();
      await frame.locator(".cw-vpick").first().waitFor();
      assert.equal(await frame.locator(".cw-vpick").count(), 2);
      await frame.getByRole("button", { name: "Stop comparing" }).click();
      await card.screenshot({ path: join(out, `${engine}-${width}-${scheme}-stack.png`) });

      await frame.getByRole("button", { name: "Keep B", exact: true }).click();
      await frame.waitForFunction(() => Castor.editor.getCurrentSource().includes("brushes the pier"));
      assert.match(readFileSync(join(space, "articles", d.id, "article.md"), "utf8"), /🌙 The river brushes the pier\./);
      await frame.locator('[data-vt="fold"]').click();

      // Select a third passage in the article, then use the shared selection menu or keyboard.
      await select(frame, "waits quietly");
      if (width === 390) await frame.locator(".cw-edit:focus").press("Alt+Enter");
      else await frame.getByRole("button", { name: "New version", exact: true }).click();
      await frame.waitForFunction(() => Castor.versions.state().passages.length === 3);
      const listed = await tool("list_versions", { draft_id: d.id });
      assert.deepEqual(listed.structuredContent.passages.map((p) => p.quote), ["brushes the pier", "grips", "waits quietly"]);
      assert.deepEqual(listed.structuredContent.passages[2].versions.map((v) => [v.letter, v.kind]), [["A", "human"], ["B", "human"]]);

      const path = await page.evaluate(() => window.rpcLog.filter((x) => x.dir === "view->host" && x.msg.method === "tools/call" && x.msg.params.name === "passage_versions"));
      assert.equal(path.some((x) => x.msg.params.arguments.body?.action === "keep"), toolsOnly);
      const door = toolsOnly ? null : new URL(d.door);
      const stray = cardRequests.filter((url) => !door || url.origin !== door.origin ||
        (url.pathname !== door.pathname && url.pathname !== `${door.pathname}/versions`));
      assert.deepEqual(stray.map(({ origin, pathname }) => origin + pathname.replace(/\/v1\/d\/[^/]+/, "/v1/d/<key>")), [],
        "requests from the cards must go through this draft's door only");
      if (door) assert.ok(cardRequests.some((url) => url.pathname === `${door.pathname}/versions`), "the test observed the card using the versions door");
      console.log(`ok ${engine} ${width}px ${scheme}, ${toolsOnly ? "app-only tool" : "door"}`);
      await page.close();
    }
  }
  assert.deepEqual(problems, []);
} finally {
  await browser?.close();
  if (server.exitCode === null) {
    const ended = new Promise((resolve) => server.once("exit", resolve));
    server.kill();
    await ended;
  }
  rmSync(space, { recursive: true, force: true });
}
