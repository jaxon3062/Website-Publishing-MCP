# Portfolio MCP

A local MCP server that lets your coding agents publish to your portfolio. One container serves every session on this computer at `http://127.0.0.1:47831/mcp` (use this address exactly, not `localhost`).

Connected apps share the same rights: they can read drafts, publish immediately, replace content and delete entries. Connect only apps you trust. The browser sandbox for interactive content does not guarantee that a page makes no outside connections.

## Set up

You need Node 24.2+, pnpm 10.24.0, Git, and Docker with Compose and Buildx. Cloudflare storage also needs the [Cloudflare CLI](https://developers.cloudflare.com/cf/get-started/) (`cf`). Keep `portfolio-website` beside this folder.

```sh
pnpm install --frozen-lockfile
pnpm portfolio-mcp init
```

Setup asks where to store content, when the server should run and which apps to connect. It creates `../portfolio-content` if missing. It never publishes, uploads local history or changes an existing checkout.

| Storage | Credential | Updates the website |
|---|---|---|
| This computer (Git) | None | Only a local website preview |
| [Cloudflare Artifacts](https://developers.cloudflare.com/artifacts/) | Your `cf` login; setup creates the token | Yes |
| GitHub | [Fine-grained token](https://github.com/settings/personal-access-tokens/new) for one repository, Contents read and write | No |

For Cloudflare, setup signs you in with `cf` if needed and lists your repositories. It creates a write token for the chosen repository only, valid for 90 days, and revokes the token it replaces. Your `cf` login never enters the container. If you use several accounts, set `CLOUDFLARE_ACCOUNT_ID`.

Remote repositories must already exist and may be empty. Setup confirms read and write access with a dry run; branch rules can still reject a later push. Credentials are stored in a private Docker volume, readable by anyone who can administer Docker on this computer. Remote publishing uses the validator from the committed version of `portfolio-website`. Run `init` again after deploying a website with a changed content contract.

## Connect apps

```sh
pnpm portfolio-mcp connect claude   # or codex, omp
```

This adds a user-level entry, prints a one-time code and starts the app's own sign-in. Enter the code on the page that opens. The app stores and renews its login; no GitHub sign-in is involved. In omp, finish with `/mcp reload` and `/mcp reauth portfolio`.

For any other app, add the address above as an HTTP server, run `pnpm portfolio-mcp pair <name>` and sign in from the app. Codes last 10 minutes and work once. Names appear in the content history. Pairing the same name again replaces its previous login once the new one succeeds. Use different names for separate profiles. A login unused for 90 days expires.

`clients` lists connected apps and `revoke <name>` disconnects one.

## Run

| Mode | Behavior |
|---|---|
| `login` (default) | Runs whenever Docker runs. Set Docker or OrbStack to start at login. |
| `manual` | Runs after `start`, until `stop` or a Docker restart. |
| `demand` (macOS) | A small login helper starts the server on the first request and stops it after 15 idle minutes. The first connection can take longer. |

Change it with `pnpm portfolio-mcp mode <mode>`. The mode is kept when you update with `pnpm run deploy`. `start`, `stop` and `status` also work in every mode. The container is named `portfolio-mcp`, so a second one cannot run beside it. Its only host folder is `portfolio-content`; its root filesystem is read-only and it has no access to Docker.

## When storage access fails

If the credential expires or the repository is unreachable, the server blocks reading, validation, publishing and new pairings. It never falls back to local copies or queues changes. Agents see a `STORAGE_*` error; their login remains valid.

```sh
pnpm portfolio-mcp status       # shows the reason, or when a Cloudflare token expires
pnpm portfolio-mcp auth login   # renews through cf, or asks for a new GitHub token
```

A new credential is saved only after it is verified, and applies without a restart. Connection failures recover without action.

## Publish

Agents call `get_guide` for formats, examples, limits and style, then `list_entries` or `read_entry` for current versions, `validate_change`, and `apply_change`. Create with `expectedVersion: null`; replace or delete with the version you read. An update replaces the whole entry, so resend unchanged asset references. After a conflict, timeout or disconnect, read the entry again before retrying: a push may already have succeeded. A successful push does not prove the website has refreshed.

If the content checkout has uncommitted changes or its history diverges from the remote, publishing stops. Preserve your local work and reconcile it; do not force-push. To undo a deletion, restore the entry and its assets from an earlier Git revision.

## Develop

```sh
pnpm --dir ../portfolio-website install --frozen-lockfile
pnpm check
pnpm test
```

Tests use disposable repositories and no real credentials. For CI, set the Actions variables `WEBSITE_REPOSITORY` and `WEBSITE_REVISION`, plus a read-only `WEBSITE_READ_TOKEN` secret if the website is private. `CONTENT_REPO` and `WEBSITE_DIR` override the sibling folders and must be set for every command that needs them. `pnpm start` runs without Docker using `.state/`; do not run it against the same checkout as the container.
