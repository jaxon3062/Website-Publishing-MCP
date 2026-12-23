# Personal Website Publish MCP

A local MCP server that lets your coding agents publish to your portfolio. One container serves every session on this computer at `http://127.0.0.1:47831/mcp` (use this address exactly, not `localhost`).

Connected apps share the same rights: they can read drafts, publish, replace content and delete entries. The server cannot tell whether you or the agent decided to publish, so keep your app's approval prompt on for `publish_entry` and `delete_entry`. Connect only apps you trust. The browser sandbox for interactive content does not guarantee that a page makes no outside connections.

## Set up

You need Node 24.2+, pnpm 10.24.0, Git, and Docker with Compose and Buildx. Cloudflare storage also needs the [Cloudflare CLI](https://developers.cloudflare.com/cf/get-started/) (`cf`). Keep `portfolio-website` beside this folder.

```sh
pnpm install --frozen-lockfile
pnpm personal-web-publish init
```

Setup asks where to store content, when the server should run and which apps to connect. It creates `../portfolio-content` if missing. It never publishes, uploads local history or changes an existing checkout.

| Storage | Credential | Updates the website |
|---|---|---|
| This computer (Git) | None | Only a local website preview |
| [Cloudflare Artifacts](https://developers.cloudflare.com/artifacts/) | Your `cf` login; setup creates the token | Yes |
| GitHub | [Fine-grained token](https://github.com/settings/personal-access-tokens/new) for one repository, Contents read and write | No |

For Cloudflare, setup signs you in with `cf` if needed and lists your repositories. It creates a write token for the chosen repository only, valid for 90 days, and revokes the token it replaces. Your `cf` login never enters the container. If you use several accounts, set `CLOUDFLARE_ACCOUNT_ID`.

Remote repositories must already exist and may be empty. Setup confirms read and write access with a dry run; branch rules can still reject a later push. Credentials are stored in a private Docker volume, readable by anyone who can administer Docker on this computer. Remote publishing uses the validator and preview pages from the committed version of `portfolio-website`. After deploying a website with a changed content format, run `pnpm run deploy` here; it moves to the website's current commit.

## Connect apps

```sh
pnpm personal-web-publish connect claude   # or codex, omp
```

This adds a user-level entry and the workflow skill, prints a one-time code and starts the app's own sign-in. Enter the code on the page that opens. The app stores and renews its login; no GitHub sign-in is involved. In omp, finish with `/mcp reload` and `/mcp reauth personal-web-publish`.

For any other app, add the address above as an HTTP server, run `pnpm personal-web-publish pair <name>` and sign in from the app. Codes last 10 minutes and work once. Names appear in the content history. Pairing the same name again replaces its previous login once the new one succeeds. Use different names for separate profiles. A login unused for 90 days expires.

`clients` lists connected apps and `revoke <name>` disconnects one.

## Skills

| Skill | How agents get it | What it covers |
|---|---|---|
| `skills/publish-to-website` | Linked into the app's user-level skills folder by `init` and `connect` | The workflow: write, preview, save, publish, revise |
| `skills/website-writing` | Returned by `get_guide` | The owner's voice and article structure |

For an app you connected earlier, run `pnpm personal-web-publish skill <claude|codex|omp>`. Claude Code reads `~/.claude/skills`; Codex and omp share `~/.agents/skills`. Another skill with the same name is never replaced. The link points to this folder, so edits to the workflow apply to new sessions at once. After editing the writing guide, run `pnpm run deploy`. To remove the workflow skill, delete the link.

## Run

| Mode | Behavior |
|---|---|
| `login` (default) | Runs whenever Docker runs. Set Docker or OrbStack to start at login. |
| `manual` | Runs after `start`, until `stop` or a Docker restart. |
| `demand` (macOS) | A small login helper starts the server on the first request and stops it after 15 idle minutes. The first connection can take longer. |

Change it with `pnpm personal-web-publish mode <mode>`. The mode is kept when you update with `pnpm run deploy`. `start`, `stop` and `status` also work in every mode. The container is named `personal-web-publish`, so a second one cannot run beside it. Its only host folder is `portfolio-content`; its root filesystem is read-only and it has no access to Docker. A second container, `personal-web-publish-preview`, shows previews at `http://127.0.0.1:47833`; it has no credentials or host folders.

## When storage access fails

If the credential expires or the repository is unreachable, the server blocks reading, validation, publishing and new pairings. It never falls back to local copies or queues changes. Agents see a `STORAGE_*` error; their login remains valid.

```sh
pnpm personal-web-publish status       # shows the reason, or when a Cloudflare token expires
pnpm personal-web-publish auth login   # renews through cf, or asks for a new GitHub token
```

A new credential is saved only after it is verified, and applies without a restart. Connection failures recover without action.

## Publish

Each entry is a folder you and your agents can both edit:

```text
projects/my-project/
  index.md        metadata, then the article; <App name="demo" /> places a demo
  assets/         images
  apps/demo/      index.html, app.css, app.js, and optional src/
```

From any project, ask your agent to write or update an entry. It works in this order:

1. `open_entry` downloads the current files into the project, or starts a new entry.
2. You and the agent edit those files.
3. `preview_entry` checks them and gives you a private link with the site's real design.
4. `save_draft` keeps unfinished work without changing the site.
5. `publish_entry` makes that version public and clears its draft. `delete_entry` discards a draft or removes a published entry.

To add or replace the PDF on the site's CV page, ask your agent to submit it. `submit_cv` sends that one file and leaves the rest of the About entry unchanged; previewing and publishing then work as above. The About entry must exist first. To remove the CV, publish the About entry without `cv.pdf`.

Published entries live on the `publish` branch and drafts on `drafts`, both in `portfolio-content` and in the remote repository. The website reads only `publish`. Your checkout stays on `publish`; read a draft with `git show drafts:projects/my-project/index.md`.

The copy in your project is temporary, so open the entry again before a new round of edits. If the entry changed in the meantime, the server refuses to overwrite it and the agent merges the two versions. After a timeout or disconnect, open it again before retrying: a push may already have succeeded. The website can take a couple of minutes to update, and will not update while any published entry is invalid.

If the content checkout has uncommitted changes, publishing stops but drafts still work. If a branch diverges from the remote, writing to it stops. Preserve your local work and reconcile it; do not force-push. To undo a deletion, restore the folder from an earlier Git revision.

## Develop

```sh
pnpm --dir ../portfolio-website install --frozen-lockfile
pnpm check
pnpm test
```

Tests use disposable repositories and no real credentials. For CI, set the Actions variables `WEBSITE_REPOSITORY` and `WEBSITE_REVISION`, plus a read-only `WEBSITE_READ_TOKEN` secret if the website is private. `CONTENT_REPO` and `WEBSITE_DIR` override the sibling folders and must be set for every command that needs them. `pnpm start` runs without Docker using `.state/`; do not run it against the same checkout as the container.
