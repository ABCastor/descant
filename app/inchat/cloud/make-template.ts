// Make the self-contained folder the "Deploy to Cloudflare" button deploys: a Worker with Descant's chat server, its
// editor and nothing else, so it can be its own public repository (the button copies the whole repository, or one
// fully isolated subfolder, into the writer's GitHub). Nothing here deploys or publishes anything.
//   node cloud/make-template.ts <out-folder> [--repo-url https://github.com/<owner>/<repo>]
// Needs build/view.html (python3 ../build.py --inchat). The out folder must not exist yet.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = resolve(HERE, "..");
const SITE = resolve(PKG, "..", "reviewers", "public");
/** The server's own files the Worker needs: no Node-only file (config, http, links, git) is among them. */
export const WORKER_SOURCES = ["server.ts", "drafts.ts", "desk.ts", "space.ts", "share.ts", "routes.ts", "github-space.ts", "tar.ts",
  "passage-data.ts", "passage-store.ts", "passage-anchor.ts"];

export function makeTemplate(out: string, repoUrl = "https://github.com/OWNER/descant-server"): string {
  out = resolve(out);
  if (existsSync(out)) throw new Error(`${out} already exists; give a new folder.`);
  const view = join(PKG, "build", "view.html");
  if (!existsSync(view)) throw new Error("build/view.html is missing: run python3 ../build.py --inchat first.");
  const pkg = JSON.parse(readFileSync(join(PKG, "package.json"), "utf8"));
  mkdirSync(join(out, "src"), { recursive: true });
  mkdirSync(join(out, "assets", "fonts"), { recursive: true });
  for (const f of WORKER_SOURCES) copyFileSync(join(PKG, "src", f), join(out, "src", f));
  writeFileSync(join(out, "src", "worker.ts"), readFileSync(join(HERE, "worker.ts"), "utf8").replaceAll('from "../src/', 'from "./'));
  copyFileSync(view, join(out, "assets", "view.html"));
  copyFileSync(join(SITE, "descant.css"), join(out, "assets", "descant.css"));
  for (const f of ["newsreader.woff2", "literata.woff2"]) copyFileSync(join(SITE, "fonts", f), join(out, "assets", "fonts", f));
  copyFileSync(join(HERE, "wrangler.jsonc"), join(out, "wrangler.jsonc"));
  writeFileSync(join(out, ".dev.vars.example"), "# Secrets the Deploy button asks for (and wrangler dev reads from .dev.vars).\nDESCANT_KEY=\nDESCANT_GITHUB_TOKEN=\n");
  writeFileSync(join(out, ".gitignore"), "node_modules/\n.wrangler/\n.dev.vars\n");
  writeFileSync(join(out, "README.md"), readFileSync(join(HERE, "README.template.md"), "utf8").replaceAll("__REPO_URL__", repoUrl));
  writeFileSync(join(out, "package.json"), JSON.stringify({
    name: "descant-server",
    version: pkg.version,
    private: true,
    type: "module",
    description: "Descant's chat server on your own Cloudflare account; your words in your own GitHub repository.",
    scripts: { dev: "wrangler dev", deploy: "wrangler deploy" },
    dependencies: {
      "@modelcontextprotocol/sdk": pkg.dependencies["@modelcontextprotocol/sdk"],
      "@modelcontextprotocol/ext-apps": pkg.dependencies["@modelcontextprotocol/ext-apps"],
      zod: pkg.dependencies.zod,
    },
    devDependencies: { wrangler: "4.172.1" },
    // What the Deploy button's setup page says beside each setting.
    cloudflare: {
      bindings: {
        DESCANT_KEY: { description: "A key of 24 characters or more that only you know. Your chat sends it to reach this server." },
        DESCANT_GITHUB_TOKEN: { description: "A GitHub fine-grained token with **Contents: Read and write** on your writing repository only." },
        DESCANT_GITHUB_REPO: { description: "Your writing repository, as `owner/name`. An empty repository is fine." },
        DESCANT_WRITER_NAME: { description: "The name that signs each save." },
        DESCANT_WRITER_EMAIL: { description: "The email each save carries." },
      },
    },
  }, null, 2) + "\n");
  return out;
}

if (import.meta.main) {
  const out = process.argv[2];
  if (!out) {
    console.error("usage: node cloud/make-template.ts <out-folder> [--repo-url URL]");
    process.exit(2);
  }
  const at = process.argv.indexOf("--repo-url");
  console.log("Made " + makeTemplate(out, at > 0 ? process.argv[at + 1] : undefined));
}
