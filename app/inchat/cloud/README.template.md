# Your own Descant server

This is Descant's chat server, ready to run on **your own** Cloudflare account. Once it runs, Claude (on the web, the desktop app and your phone) and ChatGPT (on the web) can open your drafts in the Descant editor inside the chat, and your words go to **your own** GitHub repository, one commit per save. Nobody else hosts anything: the server is yours, the words are yours, and you can delete either at any time.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=__REPO_URL__)

## Before you press the button (about five minutes)

1. **A GitHub account and an empty repository for your writing.** On github.com: New repository, any name (for example `writing`), private is fine. Leave it empty.
2. **A GitHub token for that one repository.** On github.com: Settings, Developer settings, Personal access tokens, Fine-grained tokens, Generate new token. Repository access: *Only select repositories*, choose your writing repository. Permissions: *Contents*, *Read and write*. Copy the token.
3. **A key for your server.** Any 24 characters or more that nobody could guess (a password manager can make one). Your chat will send it; keep it somewhere safe.

## Press the button

Cloudflare asks you to sign in (or sign up, free, no card) and to connect GitHub, where it keeps a copy of this code for you. On the setup page:

- `DESCANT_GITHUB_REPO`: your writing repository, as `your-name/writing`
- `DESCANT_GITHUB_TOKEN`: the token from step 2
- `DESCANT_KEY`: the key from step 3
- `DESCANT_WRITER_NAME`, `DESCANT_WRITER_EMAIL`: the name and email that sign your saves

Then Deploy. Cloudflare shows your server's address at the end, `https://descant.` followed by your account's own Cloudflare address; below it is called `<your server>`. Open it: the page says whether it is ready and how to connect a chat.

## Connect a chat

- **Claude** (web, desktop, phone; the Free plan allows one custom connector): Customize, Connectors, Add custom connector. Address: `<your server>/mcp`. Sign-in method: *API key*, then your key (any of the "Send as" choices works; if the dialog has no *API key*, choose *No sign-in* and use the address ending in `/mcp/<your key>`).
- **ChatGPT** (on the web, where your plan lets you add a custom MCP server; not from the phone app): Plugins, the plus button, Add custom MCP server. Address: `<your server>/mcp/<your key>`, authentication: none.

Then ask the chat to open a draft in Descant.

## What it does and does not do

- Every save is a commit in your repository, signed with your name. Edit there too: the server takes the newer text and never overwrites it.
- "Share this piece" makes a read-only link on your server (`/s/…`) that you can stop at any time.
- Nothing is stored on Cloudflare: delete the Worker and your writing is still all in your repository.
- The free plan allows 100,000 requests a day, far above one writer's use, and 10 ms of computing per request. If a request ever runs out of computing time, the editor keeps your words and saves them when it tries again.
