# Descant reviewers Worker

The Worker serves the reader site, the founder dashboard, and the public writer API.

## Chat keys

A chat key lets a program on your computer use the writer API under your writing account. In **People and sharing → Chat keys**, give the key a label and select **New key** within 10 minutes of confirming your sign-in. Copy the key from the next page into your local connector’s settings. Descant shows it once and stores its SHA-256 hash.

The program sends the key as `Authorization: Bearer <chat-key>` over HTTPS to `/write/api/`. It can read and search pieces, create or save them, work with drafts, versions and comments, and propose wording as an agent version. The browser sign-in is required for the writing pages, publishing, sharing, and account settings. Reader access and private server sync use their own credentials.

To disable one key, select **Revoke** beside it in **Chat keys**. **Sign out everywhere** and changing your writing password disable all your chat keys. Signing out of one browser leaves them active.
