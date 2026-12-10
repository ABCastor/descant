# Descant inside a chat

An MCP server whose view is the Descant editor. An assistant calls `open_draft`, and the editor appears in the chat. The writer changes words, formats and comments there. A count beside a passage opens its lettered versions. The writer can compare them, keep one in the article, or select words to start another version. Agent proposals appear in the same stack. The editor works in chats that show MCP Apps (extension `io.modelcontextprotocol/ui`). Every model tool also answers in text.

This is not the founder's agent tool in `../agent/`. That one talks in an article's comments, for people who run Descant's own server.

## Where it runs: nothing hosted by us

Descant is software people run themselves. Nobody runs a Descant service for them; their words live only in homes they control (a folder on their computer, their own git repository), and they share from there. There are three ways to run it, from the one that needs nothing:

| | What runs, and where | Which chats | What it takes |
| --- | --- | --- | --- |
| **On your computer** (the default) | `src/stdio.ts`, started by the chat app itself, plus its keeper on `127.0.0.1` | Apps that start local servers: Claude Desktop, Claude Code, the ChatGPT desktop app and Codex, Cursor (now Grok Build), VS Code, T3 Code | Nothing: words in `~/Descant`, a git folder |
| **Your own server in the cloud** | `cloud/`: the same server as a Cloudflare Worker on your own free account, made with one button | Also Claude on the web and on the phone, and ChatGPT on the web, which reach only servers on the internet | A free Cloudflare account, a GitHub account with an empty repository, a GitHub token for it, a key you choose. Words in that repository |
| **Your own server on any machine** | `src/http.ts` behind HTTPS on a machine you run (a home server, a VPS) | The same as the cloud | A machine, a domain with HTTPS, `DESCANT_KEY` |

Drafts with no account (below) are an option a person running a server for others may switch on; they are off unless `DESCANT_LINKS` is set.

## Run it

```sh
cd design/app/inchat
npm ci                          # @modelcontextprotocol/sdk 1.32.2, @modelcontextprotocol/ext-apps 1.7.5, zod
python3 ../build.py --inchat    # build/view.html: the editor as one self-contained file
npm run stdio                   # for a chat that starts the server itself
npm run http                    # http://127.0.0.1:8797/mcp, plus the stand-in host at /standin
```

Node 22.13 or newer runs the TypeScript directly; there is no compile step. The view is read again whenever `build/view.html` changes, so a rebuild needs no restart.

A chat that starts the server itself, such as Claude Code, T3 Code or Claude Desktop, takes an entry like this one (in Claude Code and T3 Code, the project's `.mcp.json`):

```json
{ "mcpServers": { "descant": { "type": "stdio", "command": "node",
  "args": ["/path/to/castor-writing/design/app/inchat/src/stdio.ts"],
  "env": { "DESCANT_WRITER_NAME": "Ada Lovelace", "DESCANT_WRITER_EMAIL": "ada@example.com" } } } }
```

| Variable | Meaning | Default |
| --- | --- | --- |
| `DESCANT_SERVER` | HTTPS origin of a writer's Descant server. Selects that home ahead of `DESCANT_SPACE` and `DESCANT_LINKS`. | none |
| `DESCANT_SERVER_KEY` | Founder chat key for that server. Inject it when the chat starts the launcher. | required with `DESCANT_SERVER` |
| `DESCANT_SPACE` | The writing space folder (made on first use), or `memory` | `~/Descant` |
| `DESCANT_WRITER_NAME`, `DESCANT_WRITER_EMAIL` | Who signs each save | `Writer`, `writer@example.invalid` |
| `DESCANT_WRITER_KEY` | The writer's key in paths and front matter | from the first name |
| `DESCANT_RPC_LOG` | stdio only: a file that gets every JSON-RPC message, one JSON line each | none |
| `DESCANT_KEEPER`, `DESCANT_KEEPER_PORT` | stdio only: `0` turns the keeper off; the port it answers on | on, `8797` |
| `DESCANT_KEEPER_IDLE_HOURS` | the keeper ends after this long with no request | `24` |
| `DESCANT_HOME`, `DESCANT_HOME_USER`, `DESCANT_HOME_TOKEN` | a git URL the space is pushed to after every save, and its user name and token (inject the token, e.g. with `op run`; it is never written down) | none |
| `DESCANT_LINKS` | a folder for drafts with no account (private links); set, the server serves those instead of one writer's space | none |
| `DESCANT_LINK_DAYS` | days a link draft lives without being opened (each opening renews it) | `30` |
| `DESCANT_LINK_MAX_MB`, `DESCANT_LINK_MAX_DRAFTS` | most megabytes one link draft's folder holds, history included; most drafts held at once | `20`, `10000` |
| `DESCANT_PUBLIC_URL`, `DESCANT_TRUST_PROXY` | http only: the https origin it is reached at behind a TLS proxy; `1` reads the client address from X-Forwarded-For | none |
| `DESCANT_KEY` | http only: the key every MCP request must carry (in `Authorization`, with or without `Bearer `, or `X-API-Key` or `X-Auth-Token`, the headers Claude's "API key" sign-in offers; or the address `/mcp/<key>`). Required, 24 characters or more, when `DESCANT_PUBLIC_URL` is set and the server holds a writer's space | none |
| `DESCANT_LISTEN`, `DESCANT_PORT` | http only: the address and port it listens on (`0.0.0.0` in a container) | `127.0.0.1`, `8797` |

## Tools

| Tool | Who calls it | What it does |
| --- | --- | --- |
| `open_draft` | model | Makes a draft from a title and Markdown and shows the editor. With `draft_id` alone, it shows an existing draft. |
| `read_draft` | model | Returns the exact current Markdown, comments, suggestion decisions and whether passages have versions. |
| `suggest_edits` | model | Proposes replacements for exact words. On a writer's home, each appears as an agent version beside the passage. |
| `list_versions` | model | Lists passages and their lettered wordings, with authors, the kept version, visibility and comment counts. |
| `propose_version` | model | Adds an agent wording for an exact quote or existing passage ID and returns its letter. |
| `list_drafts` | model | Lists the drafts in the space. |
| `share_draft` | model | Makes (or with `stop`, removes) a read-only link to a piece on the writer's own server, and gives the piece's address in their git home when that is a forge. On a server only this computer reaches it makes no link. |
| `save_draft` | the view | Saves the writer's Markdown if the draft is still at `base_revision`; otherwise answers with a conflict and the newer text. |
| `save_comments` | the view | Keeps the writer's comment threads as review files. |
| `decide_suggestion` | the view or model | Records the writer's explicit decision to accept or reject a suggestion. |
| `passage_versions` | the view | Reads and records the writer's version actions when the editor has no door. |
| `keep_version` | the view | Keeps a whole draft beside the article. |

Tools exclusive to the editor carry `_meta.ui.visibility: ["app"]`. Each tool has a title and explicit read-only, destructive and open-world annotations. `passage_versions` is marked destructive because it also handles deleting a version. The view resource (`ui://descant/editor`) declares only its own server's door as a network origin, when it has one.

## Where the words go

The tools use `Desk` (`src/desk.ts`). `Drafts` works with a `WritingSpace` on disk or on a forge. `LinkDrafts` holds private-link drafts. `HubDesk` uses the full Descant app's writer API.

- **`MemorySpace`** is for tests.
- **`GitFolderSpace`** is a local git folder. It is the prototype of a one-button setup. On first use it runs `git init` and commits the layout below as "Start my writing space". Later uses find the layout and change nothing. A commit names only its own files, so it never takes words the writer changed elsewhere. Two processes writing it take turns through a lock file, so neither's commit is lost.
- **`GitHubSpace`** (`src/github-space.ts`) is a GitHub repository reached over GitHub's REST API, for a server with no disk (the Worker). It keeps a copy in memory, brought up to date before each turn (`refresh()`), and commits through the API, never forced.
- **A Descant server** holds the same pieces you see when you sign in to its writer app. See [Your pieces on a Descant server](#your-pieces-on-a-descant-server).
- **A git home** (`src/git-home.ts`) is any git URL: GitHub, GitLab, Codeberg or Forgejo, a self-hosted Gitea, any server that speaks git over HTTPS. With one, every commit is pushed there after it is made, in the background and never forced. `moveHome(url)` switches homes: it pushes the whole history to the new URL, checks that it arrived, and only then switches. Switching is changing the remote: the commits, and their ids, stay the same.

The layout is the one this repository uses for a writer:

```
.descant/config.json        sites, agent policy (space_config.py reads it)
.descant/people.json        {"<key>": "Name <email>", "_colors": {...}}
AGENTS.md                   how an agent may work in this folder
.gitignore
articles/NN-slug/article.md front matter (title, slug, order, status, phase, owner, language, published) + the Markdown
articles/NN-slug/drafts/<writer>/   versions kept beside the article
articles/NN-slug/versions/         passage versions, kept wording and choices
articles/NN-slug/review/NNN-slug.md one comment thread each, in serve.py's format
articles/NN-slug/review/suggestions.json  suggestions for private links and earlier drafts
```

Each save is one commit signed by the writer. The commit carries `Principal:`, `Actor:` (`human`, or the assistant's name) and `Basis:` trailers. The server owns the front matter; the view and the assistant change only the Markdown under it.

## Your pieces on a Descant server

Open the pieces from your Descant writer app inside a chat. Edits and comments go through the server's writer API. Versions kept beside the article and passage suggestions also appear in the full app.

Create a key under **Chat keys** in your server dashboard. Set `DESCANT_SERVER` to the server's HTTPS origin and inject the key into `DESCANT_SERVER_KEY` when you start the chat server. For example, put the origin and a 1Password reference in `descant.env`:

```dotenv
DESCANT_SERVER=https://writer.example.invalid
DESCANT_SERVER_KEY=<your password manager's reference to the key>
```

```sh
op run --env-file=descant.env -- node src/stdio.ts
```

In a chat that launches the server, use the same command with absolute paths for the env file and script. Plain HTTP is available on `127.0.0.1` or `localhost` for tests. The loopback keeper uses the same injected key. Set `DESCANT_KEEPER_PORT` when you already run a keeper for another home.

Manage sharing and publication from the Descant app. The chat key grants access to the writer API's piece operations. Passage proposals carry the chat client's name. The optional suggestion note is available for private-link drafts.

## Homes, and leaving

- **Leaving (P2).** From any home, `git clone` gives every piece, every version and every comment as plain files. Nothing needs Descant to read them.
- **Switching (P3).** `moveHome` pushes everything to the new URL and checks it. The old home keeps what it had; nothing is removed from it.
- **Never overwritten.** A home that already has other history refuses the push, and nothing there changes.
- **Tokens.** The token goes in the environment of the one git command that uses it, as an `http.extraHeader` (`GIT_CONFIG_*`). It is never put in the URL, in `.git/config` or in a credential store, and never shown in an error. A URL with a name or token inside it is refused.
- **Checked against:** local bare repositories, git's own `http-backend` behind a token check (`test/git-http.ts`), and a real Gitea 28.4.0 (any user name with the token works there).
- **One-click connect (planned, not built).** For GitHub, a GitHub App with the "Repository creation" permission: it makes a repository in the writer's own account (`POST /user/repos`) and pushes with a short-lived installation token. For GitLab and Codeberg/Forgejo, OAuth 2 with PKCE for an instance URL, `write_repository` scope (GitLab) or `write:repository` (Forgejo): create the repository through the API, push with the token, drop the token when sync stops. Any other forge: a pasted URL and token, as built.

## Sharing

A piece is shared from where it lives, never through us:

- **A read-only link on your own server.** `share_draft` (ask the chat: "give me a link to share this") makes `<your server>/s/<token>`, a page with the piece as a reader sees it: the text only, without comments, suggestions or writer's notes (`%%…%%`, `[NAME: …]`), in Descant's own pages' look, `noindex`, nothing in it runs. Whoever has the link reads the current text; nobody can change it there. `share_draft` with `stop` ends every link of that piece. The tokens are kept in the space itself (`.descant/shares.json`, 128 random bits each), so a share moves with the folder and survives a server that starts again with nothing; stopping it is a commit that removes the token.
- **Your forge's own link.** When the space's home is on GitHub, GitLab or Codeberg, `share_draft` also gives the piece's address there. Others can open it only if that repository is public.
- **On your computer only** (the default door), the server is unreachable to anyone else, so it makes no link of its own; it gives the forge link when there is one, and says so plainly when there is not.

## Drafts with no account (off unless switched on)

Descant hosts nothing, so nobody's drafts sit on a Descant server. A person who runs a server for others (a writing group, a class) may switch this on. With `DESCANT_LINKS` set, `open_draft` makes a draft that belongs to nobody's account:

- **The link is the key.** The draft's id is 32 base64url characters (192 random bits). It is the only key: whoever has it can open and change the draft. The server stores only a hash of it as the folder's name.
- **Never listed or public.** `list_drafts` lists nothing. The link's page and zip are sent with `noindex`, `no-referrer` and `no-store`. A wrong, unknown or expired key gets the same "no draft has that link".
- **Passage versions are unavailable.** A proposal on a private link appears as a suggestion the writer can accept or reject.
- **Expiry.** A draft lives 30 days (`DESCANT_LINK_DAYS`) from the last time it was opened or changed, then it is deleted with its folder.
- **Limits.** 20 MB per draft folder, history included; 10,000 drafts held at once; 120 new drafts per hour from one address; 240 saves a minute through one door; 600 requests a minute from one address. Cloud chats share addresses, so the per-address numbers are coarse; the size and count limits are the real bounds.
- **Keep it.** The editor's "Keep it" opens the link's page (`/d/<key>`). On a card wider than 600 px it is the bar's ink button where the app has Publish; on a narrower card (laid out as Descant's phone) it is a row of Menu. The page wears the sign-in pages' look (`../reviewers/public/descant.css` and its two fonts, served here at `/descant.css` and `/fonts/`). Its first screen says what the draft is and how long it stays, and offers "Download the folder" (a zip of the whole folder, history included) and "Send it to a git home", with one line saying what a git home is. Only once the writer picks the second does it ask for the empty project's address and an access key, used for that one push and kept nowhere. Only https homes on the internet are taken, because a server that pushes for anyone must not be pointed at its own network.
- **Each draft is a Descant folder:** the same layout as a writer's space, so a kept draft opens in the app and in any git tool.

## Word safety in the view

The view keeps the same rules as the app:

- **Saving.** Typing saves after a pause (0.7 s), and the save state says "Saved": first on the bar's right, or after the mark in a narrow card's top row (where the app keeps its own).
- **The door.** When the server answers over HTTP, each draft carries a door: `<server>/v1/d/<key>`, a URL whose key opens that draft alone. The view resource declares the server's origin in `_meta.ui.csp.connectDomains`, so the chat lets the view reach it. The view saves through the door first, and through the chat's tool calls only when there is no door or it does not answer. Any origin may knock, because a chat's frame has its own origin or none; no cookie is read, and the key is the only right.
- **Passage versions.** The same key opens `/v1/d/<key>/versions` for the passage stack and its writer actions. A card without a door uses the app-only `passage_versions` tool. If the reply to a version write is lost, the editor avoids sending it twice through different routes.
- **The keeper.** A chat that starts Descant over stdio (T3 Code, Claude Code, Claude Desktop) stops that process when it releases its session. So the stdio server starts a keeper: the same HTTP server, on `127.0.0.1:8797`, for the same space. It is started through a launcher that exits at once, so its parent is the system: Claude Code ends a server by killing its whole process tree, and in T3 a keeper that was a plain child died with the session. Errors go to `.descant/app/keeper.log`. The door is the keeper's. Saves reach the writer's folder whether or not the chat's session is running. Both processes write the space in turn.
- **Mounting.** Every mount reads the latest revision from the server, through the door first. A chat that rebuilds the card from its original tool result shows the newest words.
- **Leaving.** When the page goes (the chat rebuilds or closes the card), what is not saved yet goes with it: a `keepalive` request through the door. If the draft changed meanwhile, those words go beside the article as a version, never over it.
- **Server unreachable.** When neither path answers, the words stay in the editor, and in a journal on the device where the frame has storage. The bar says so. They are saved when the server answers again.
- **Changed elsewhere.** When the draft changed somewhere else while words were waiting here, nothing is overwritten. The writer chooses: "Keep my text" saves over, and the other text stays in history. "Use the newer text" first keeps the writer's words beside the article.
- **Telling the model.** After a pause, the view tells the model what changed (`ui/update-model-context`).
- **The newer text.** When the view takes a newer text (nothing typed here was waiting), it mounts the editor again with the options the app mounted it with, so the writer's spelling marks, typing help, Markdown marks and writer-notes choice stay as they were (`test/remount.browser.mjs`).

### What no view can promise

- **Words typed in the last pause before the card dies without unloading** (the app is force-quit, the phone kills it, the tab crashes): up to the 0.7 s before the next save. A normal rebuild or close sends them as the page leaves.
- **Offline with no storage and no door** (T3 Code's frames have no storage): a rebuild while neither the door nor the chat reaches the server loses what was typed since the last save. With a door and the server up, the chat's session does not matter.
- **A chat that ignores `connectDomains`** gives the view no door; it saves through the chat only, as before. T3 Code honours it (it injects `connect-src` from the resource's `_meta.ui.csp`). Claude and ChatGPT document it for their own sandboxes; not checked on a device here.
- **The keeper's port.** T3 stores each card with the CSP it had when the tool was called. If the keeper later answers on another port, an old card cannot reach it. The port is fixed (8797) for that reason; if another program holds it, there is no door.
- **Claude Desktop** loads views from its own https origin. A request from there to `127.0.0.1` may need the browser's local-network permission, so the keeper's door may be refused there; the view then saves through the chat. A Descant server on the internet does not have this problem.
- **A remote chat (Claude web or phone, ChatGPT)** reaches only a server on the internet. There the door is that server's https origin, and the same rules hold.

## Tests

```sh
npm run check                   # tsc --noEmit
npm test                        # includes the server home against a disposable Git repo (requires Python 3 and Git)
source ~/ws/descant/r1067/quick/js/env.sh   # PW and CHROMIUM_EXECUTABLE
node test/journey.browser.mjs --engine chromium --out /tmp/journey            # the round trip in the stand-in host
node test/journey.browser.mjs --engine webkit --storage --out /tmp/journey    # with a storage, as Claude's frames have
node test/session.browser.mjs --engine chromium --out /tmp/session            # the chat's session stops, the card is rebuilt
node test/session.browser.mjs --engine webkit --links --out /tmp/session      # the same, with no account (private links)
node test/bar.browser.mjs --engine chromium --out /tmp/bar                    # save state, Suggestions, Keep it at 320-728 px, light and dark; the link's page
node test/remount.browser.mjs --engine webkit --out /tmp/remount              # the editor keeps the writer's settings when it shows a newer text
node test/versions.browser.mjs --browser chromium                            # passage marks, Compare, Keep and New version, at 390 and 760 px
node test/versions.browser.mjs --browser webkit
node test/cloud.wrangler.ts --out /tmp/cloud      # the one-button server under wrangler dev, against a stand-in GitHub (--install: npm install the template first)
```

Each browser test starts its own server. It drives the real view in `standin/standin-host.html`, which gives the card the Content-Security-Policy T3 Code gives it (from the resource's declared domains) and has switches for "Server unreachable" and "Chat session stopped". It writes screenshots, `journey.json` and `rpc-log.json`.

## Your own server in the cloud (one button)

`cloud/` is the same server as a Cloudflare Worker that the writer deploys to their own free Cloudflare account with a "Deploy to Cloudflare" button. Their words go to their own GitHub repository, one commit per save, signed with their name (`src/github-space.ts`); the Worker keeps no copy. Everything else is the code above: the same tools, view, door, conflict rules and share links.

- **Why this platform.** Chats on the web and on the phone connect only to servers on the internet (Claude connects from Anthropic's cloud, on every Claude app; ChatGPT on the web the same). Of the free hosts checked on 10 Dec 2026, Cloudflare's Workers Free plan needs no card, never sleeps, and has a one-button deploy that copies the code into the writer's GitHub and asks for the settings on one page. Render's free web services sleep after 15 minutes (a minute to wake) and lose their disk; Fly.io's free plan needs a card for more than $1; Vercel's and Deno Deploy's free functions keep no disk for a writer's folder; GitHub Codespaces stop after 30 idle minutes and Pages serve only static files. The full comparison is in the round's report.
- **What the writer does** (the template's README, `cloud/README.template.md`, says it in their words): make an empty GitHub repository and a fine-grained token with "Contents: read and write" on it alone; choose a key; press the button; sign in to Cloudflare (no card) and connect GitHub; fill five fields (`DESCANT_GITHUB_REPO`, `DESCANT_GITHUB_TOKEN`, `DESCANT_KEY`, name, email); Deploy. Then add the connector in the chat: Claude, address `…/mcp` with sign-in "API key" (Bearer); ChatGPT, address `…/mcp/<key>`.
- **How it works.** `cloud/worker.ts` answers `/`, `/v1/health` and the static files itself; every other request goes to one Durable Object, so changes take turns as on one computer. The desk reads the repository through GitHub's API: one request a turn to see whether the branch moved, and a snapshot (tarball) when it did. A save is one tree, one commit and a branch move that is never forced: when the writer edited on GitHub meanwhile, the save is refused and the next turn has the newer text (the view then offers its usual choice). An empty repository becomes a writing space on the first draft. The door's secret comes from `DESCANT_KEY`, so doors outlive the desk.
- **Making the button's repository.** The button deploys a whole repository (or a fully self-contained folder of one). `node cloud/make-template.ts <folder> --repo-url <its public URL>` writes that folder: the Worker and its source files, the built editor (`build/view.html`, so run `python3 ../build.py --inchat` first), the pages' stylesheet and two fonts, `wrangler.jsonc`, `.dev.vars.example` (the secrets the button asks for) and its README with the button. Publishing it as a public repository is a release step, not done here.
- **Limits of the free plan** (Cloudflare's docs, 10 Dec 2026): 100,000 requests a day, 10 ms of CPU per request, 50 outbound requests per request, 64 MiB of code. Measured here in Node: a warm request takes under 1 ms of CPU, reading the editor resource about 5 ms, the first request of a fresh process about 19 ms. A request over the limit fails (error 1102); the view keeps the words and saves them when it tries again. Not measured on Cloudflare itself.
- **Checked** with Cloudflare's own dev tool: `node test/cloud.wrangler.ts` makes the template, runs it under `wrangler dev` (the workerd runtime) against a stand-in for GitHub's API (`test/fake-github.ts`) and walks it end to end, including a desk that starts again from nothing. Nothing is deployed and no account is used.

## Your own server on any machine

On a machine you run, behind a TLS proxy: `DESCANT_SPACE=/srv/writing DESCANT_PUBLIC_URL=https://descant.example DESCANT_KEY=… node src/http.ts`. It answers that host and 127.0.0.1, and nothing else, and it will not start on a public URL without a key of 24 characters or more (`serverProblem` in `src/http.ts`). With `DESCANT_HOME` set, every save also goes to your git home. In a container, set `DESCANT_LISTEN=0.0.0.0`. A platform's health check may ask `/v1/health` under any host name. On SIGTERM it waits for pushes still on their way to the home.

- **Identity.** One server serves one writer; the key is theirs. A server for several people would need OAuth 2.1 as the MCP authorization spec describes it and a space per token: not built, and not needed while each writer runs their own.
- **Limits.** The view is about 2.6 MB of HTML, read once per card. Claude puts a tool result over about 150,000 characters outside the chat, so answers stay small; the view fetches the draft itself. Request bodies here stop at 1 MB; a draft's Markdown at 400,000 characters.
- **Hosting drafts with no account.** Link drafts are git folders on disk, so they need a machine with a disk (not the Worker). On Cloudflare Workers, never keep a pending promise in module scope across requests: Borgo's `resources/read` failed that way.
- **Known gap.** A home's host name is checked against private addresses before the push; a name that resolves differently by the time git connects is not caught. Run the server where its own network holds nothing a push could reach, or put an egress rule in front.

## Descant without a chat: the whole app on your own computer

The chat door is optional. The full Descant app (Typewell, the editor with versions, comments, drafts, outline, publishing) runs from a copy of the Descant repository on your own computer: `python3 design/app/serve.py` serves it, and the articles it edits are the `articles/` folder of that same repository, in the layout above. `design/app/README.md` describes it, and `design/app/reviewers/` is the optional Worker that shows a piece to named readers. A writing space the chat made (`~/Descant`, or the GitHub repository) has the same layout, so its pieces are readable there; pointing `serve.py` at a separate space folder is not built yet.
