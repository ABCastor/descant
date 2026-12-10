// The chat's own controls, where the writer finds them, at every card width a chat gives (320 to 728 px) and in
// light and dark: the save state, Suggestions, Keep it and full screen. A card under 600 px is laid out as Descant's
// phone (mark, save state, Comments and Menu in one top row; the rest in Menu); a wider one has the docked bar.
// Then the private link's page that Keep it opens: plain words first, and a git home's form only when asked for.
//   PW=<playwright package> node test/bar.browser.mjs --engine chromium|webkit --out <dir>
// Needs the view built (python3 ../build.py --inchat). Starts its own server holding drafts with no account.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const pw = require(process.env.PW || "playwright");
const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : fallback; };
const engine = arg("--engine", "chromium");
const out = arg("--out") || mkdtempSync(join(tmpdir(), "inchat-bar-"));
const port = Number(arg("--port", engine === "webkit" ? "18779" : "18778"));
const here = dirname(fileURLToPath(import.meta.url));
mkdirSync(out, { recursive: true });

const space = mkdtempSync(join(tmpdir(), "inchat-links-"));
const server = spawn(process.execPath, [join(here, "..", "src", "http.ts"), "--port", String(port)], {
  env: { ...process.env, DESCANT_LINKS: space },
  stdio: ["ignore", "pipe", "pipe"],
});
await new Promise((ok, no) => { server.stdout.once("data", ok); server.once("exit", (c) => no(new Error("server exited " + c))); });

const browser = await (engine === "webkit" ? pw.webkit.launch() : pw.chromium.launch(process.env.CHROMIUM_EXECUTABLE ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {}));
const problems = [];
const steps = [];
const record = (step, detail) => { steps.push({ step, ...detail }); console.log(`ok ${steps.length} ${step}`); };
const essay = "Most people think a beaver plans its dam. It does not.\n\nThe dam is a side effect of a dislike.\n\nWhat we build to stop a noise can outlast the noise by centuries.";
const edits = [{ find: "a side effect", replace: "a by-product", note: "Plainer." }, { find: "by centuries", replace: "for centuries", note: "Duration." }];

/* A chat page with the stand-in host, its viewport set so the card is `card` px wide (the chat's column has 16 px
   of padding each side). The host's own switches are hidden: they would cover the card's lower edge. */
async function chat(card, scheme) {
  const ctx = await browser.newContext({ viewport: { width: card + 32, height: 1000 }, colorScheme: scheme });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => problems.push(`pageerror (${card}, ${scheme}): ${e.message}`));
  await page.goto(`http://127.0.0.1:${port}/standin`);
  await page.addStyleTag({ content: "#bar { display: none !important; }" });
  return { ctx, page };
}
const frames = async (page) => Promise.all((await page.$$("iframe.view")).map((e) => e.contentFrame()));
/* What the writer can see of an element: in the card, drawn, and not under anything else. */
async function seen(f, sel) {
  return f.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el || !el.isConnected) return { exists: false };
    const r = el.getBoundingClientRect();
    const drawn = r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
    const top = drawn ? document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) : null;
    return { exists: true, drawn, inside: r.left >= 0 && r.right <= innerWidth + 0.5 && r.top >= 0 && r.bottom <= innerHeight + 0.5, onTop: !!top && (top === el || el.contains(top)), box: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) }, text: el.textContent.trim().replace(/\s+/g, " ") };
  }, sel);
}
const openLinks = (page) => page.evaluate(() => window.rpcLog.filter((m) => m.dir === "view->host" && m.msg.method === "ui/open-link").map((m) => m.msg.params.url));

let linkPage = "";
try {
  for (const scheme of ["light", "dark"]) {
    for (const card of [320, 390, 480, 728]) {
      const { ctx, page } = await chat(card, scheme);
      const opened = await page.evaluate((essay) => window.assistant.call("open_draft", { title: "The beaver and the noise", markdown: essay }), essay);
      const id = opened.structuredContent.draft.id;
      let [f] = await frames(page);
      await f.waitForFunction(() => document.querySelector(".inchat-save")?.dataset.state === "saved", null, { timeout: 20000 });
      const phone = await f.evaluate(() => document.getElementById("app").dataset.mode === "phone");
      assert.equal(phone, card < 600, `a ${card} px card is laid out as ${card < 600 ? "the phone" : "the docked bar"}`);
      const where = `${card} px, ${scheme}`;

      // The bar holds Suggestions from the start, out of sight while there are none.
      assert.equal((await seen(f, "#inchat-suggestions-word")).exists, true, `${where}: Suggestions is in the bar after load`);
      assert.equal((await seen(f, "#inchat-suggestions-word")).drawn, false, `${where}: and not drawn while there are no suggestions`);

      // The save state is where the app keeps its own, in sight.
      const save = await seen(f, "#inchat-save");
      assert.ok(save.drawn && save.inside && save.onTop, `${where}: the save state is in sight (${JSON.stringify(save)})`);
      assert.equal(save.text, "Saved");

      // No row is wider than the card.
      assert.ok(await f.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${where}: nothing runs past the card's edge`);

      await page.evaluate((a) => window.assistant.call("suggest_edits", { draft_id: a.id, edits: a.edits }), { id, edits });
      [, f] = await frames(page);
      await f.waitForFunction(() => document.querySelectorAll(".inchat-sg[data-state=pending]").length === 2, null, { timeout: 15000 });
      await f.evaluate(() => Castor.panels.close("suggestions"));
      // The writer brings the new card into view, as a chat scrolls to its latest answer.
      await (await page.$$("iframe.view"))[1].scrollIntoViewIfNeeded();
      await page.waitForTimeout(500);

      if (!phone) {
        // The docked bar: Outline, Comments, Suggestions (2) on the left; the save state and Keep it on the right.
        const sugg = await seen(f, "#inchat-suggestions-word");
        assert.ok(sugg.drawn && sugg.inside && sugg.onTop, `${where}: Suggestions is in the bar once there are suggestions (${JSON.stringify(sugg)})`);
        assert.match(sugg.text, /Suggestions\s*2/);
        await f.locator("#inchat-suggestions-word").click();
        await f.waitForFunction(() => Castor.panels.isOpen("suggestions"), null, { timeout: 5000 });
        assert.equal(await f.locator("#inchat-suggestions-word").getAttribute("aria-pressed"), "true");
        await f.evaluate(() => Castor.panels.close("suggestions"));
        await page.waitForTimeout(500);
        const keep = await seen(f, "#inchat-keep");
        assert.ok(keep.drawn && keep.inside && keep.onTop, `${where}: Keep it is in the bar (${JSON.stringify(keep)})`);
        assert.ok(keep.box.x > save.box.x, `${where}: Keep it follows the save state`);
        // Drawn as the bar's one primary action (Publish's place in the app): ink, with the paper's colour for its word.
        const colours = await f.evaluate(() => { const s = getComputedStyle(document.getElementById("inchat-keep")), app = getComputedStyle(document.getElementById("app")); const ink = document.createElement("i"); ink.style.color = "var(--ink)"; document.getElementById("app").append(ink); const v = getComputedStyle(ink).color; ink.remove(); return { bg: s.backgroundColor, ink: v, radius: s.borderTopLeftRadius }; });
        assert.equal(colours.bg, colours.ink, `${where}: Keep it is filled with the ink`);
        await f.locator("#inchat-keep").click();
      } else {
        // The phone: mark, save state, Comments and Menu in the top row; Suggestions, Keep it and Full screen in Menu.
        const menu = await seen(f, "#more-word");
        assert.ok(menu.drawn && menu.inside && menu.onTop, `${where}: Menu is in the top row (${JSON.stringify(menu)})`);
        await f.locator("#more-word").click();
        await page.waitForTimeout(600);
        for (const sel of ["#inchat-suggestions-word", "#inchat-menu-keep", "#inchat-menu-full", "#menu-settings"]) {
          const row = await seen(f, sel);
          assert.ok(row.drawn && row.inside, `${where}: ${sel} is a row of Menu (${JSON.stringify(row)})`);
        }
        assert.match((await seen(f, "#inchat-suggestions-word")).text, /Suggestions\s*2/);
        // What a chat has no use for is not offered.
        const offered = await f.evaluate(() => [...document.querySelectorAll("#more-sheet .word")].filter((w) => w.getBoundingClientRect().height > 0).map((w) => w.textContent.trim().replace(/\s+/g, " ")));
        for (const not of [/^Publish/, /^Share/, /^New article/, /^Files/, /^For you/, /^Words/, /^Links/, /^Workspace/]) assert.ok(!offered.some((t) => not.test(t)), `${where}: Menu does not offer ${not} (${offered.join(" | ")})`);
        if (card === 390) await page.screenshot({ path: join(out, `menu-${card}-${scheme}.png`) });
        await f.locator("#inchat-suggestions-word").click();
        await f.waitForFunction(() => Castor.panels.isOpen("suggestions"), null, { timeout: 5000 });
        await f.evaluate(() => Castor.panels.close("suggestions"));
        await page.waitForTimeout(500);
        await f.locator("#more-word").click();
        await page.waitForTimeout(600);
        await f.locator("#inchat-menu-keep").click();
      }
      await page.waitForTimeout(200);
      const asked = await openLinks(page);
      assert.ok(asked.length === 1 && asked[0].endsWith("/d/" + id), `${where}: Keep it asks the chat to open the draft's private page`);
      linkPage = asked[0];
      await (await page.$$("iframe.view"))[1].screenshot({ path: join(out, `card-${card}-${scheme}.png`) });
      record(`${where}: save state, Suggestions and Keep it where the writer finds them`, { mode: phone ? "phone" : "docked bar" });
      await ctx.close();
    }
  }

  // The private link's page: Descant's own sign-in look, plain words first.
  for (const scheme of ["light", "dark"]) {
    for (const width of [320, 390, 1280]) {
      const ctx = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: scheme });
      const page = await ctx.newPage();
      page.on("pageerror", (e) => problems.push(`pageerror (link ${width}, ${scheme}): ${e.message}`));
      const r = await page.goto(linkPage);
      assert.equal(r.status(), 200);
      const look = await page.evaluate(() => ({ paper: getComputedStyle(document.body).backgroundColor, html: getComputedStyle(document.documentElement).backgroundColor, title: getComputedStyle(document.querySelector("h1")).fontFamily, wide: document.documentElement.scrollWidth <= innerWidth }));
      assert.equal(look.html, scheme === "light" ? "rgb(247, 244, 236)" : "rgb(0, 0, 0)", "the paper of K1-A");
      assert.match(look.title, /^Title/, "the title in Descant's title face");
      assert.ok(look.wide, `link page ${width}: nothing runs past the edge`);
      const first = await page.evaluate(() => document.body.innerText);
      assert.doesNotMatch(first, /\b(repo|repos|repository|remote|token)\b/i, "the first screen speaks a writer's words");
      assert.match(first, /git home is/i, "it says what a git home is, in one line");
      const download = page.getByRole("link", { name: "Download the folder" });
      assert.match(await download.getAttribute("href"), /\/folder\.zip$/);
      await page.screenshot({ path: join(out, `link-${width}-${scheme}.png`), fullPage: true });
      await page.getByRole("button", { name: "Send it to a git home" }).click();
      const form = await page.evaluate(() => { const f = document.getElementById("home"); const r = f.getBoundingClientRect(); return { shown: !f.hidden && r.height > 0, focused: f.contains(document.activeElement) }; });
      assert.ok(form.shown && form.focused, "the git home's form opens, with the caret in it");
      const fields = await page.evaluate(() => ["url", "username", "token"].map((n) => { const s = getComputedStyle(document.querySelector(`input[name=${n}]`)); return [s.borderTopLeftRadius, s.backgroundColor, s.borderTopWidth, s.height].join(" "); }));
      assert.ok(fields.every((f) => f === fields[1]), `its three fields are drawn alike (${fields.join(" | ")})`);
      await page.screenshot({ path: join(out, `link-${width}-${scheme}-home.png`), fullPage: true });
      // A send that fails says so in words, in the page.
      await page.fill("input[name=url]", "https://127.0.0.1/you/essay.git");
      await page.getByRole("button", { name: "Send it there" }).click();
      await page.waitForFunction(() => /private network|could not/i.test(document.getElementById("said").textContent), null, { timeout: 15000 });
      record(`link page ${width} px, ${scheme}: K1-A, plain first screen, git home on request`);
      await ctx.close();
    }
  }
} catch (e) {
  problems.push("FAILED: " + (e.stack || e.message));
} finally {
  writeFileSync(join(out, "bar.json"), JSON.stringify({ engine, steps, problems }, null, 1));
  await browser.close();
  server.kill();
  rmSync(space, { recursive: true, force: true });
}
console.log(problems.length ? "PROBLEMS\n" + problems.join("\n") : `bar ${engine}: all ${steps.length} steps passed`);
process.exit(problems.length ? 1 : 0);
