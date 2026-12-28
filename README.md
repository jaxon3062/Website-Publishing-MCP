# Personal Website Publish MCP

A local MCP server and CLI that lets coding agents draft, preview and publish entries on a personal portfolio website, from whatever project they are working in.

The project an agent works in has the code, results and history needed to write about it. The website's source and hosting credentials live elsewhere. This server sits between the two: the agent writes a folder of files in its own workspace, and the server checks, stores, previews and publishes it. The agent never gets the website's source, the storage credential or a second copy of the content rules.

It is built for one owner and one website, and **does not run on its own**: you also need a website checkout that implements the [website contract](#website-contract), which is not part of this repository.

## Parts

```mermaid
flowchart LR
  subgraph host["Owner's computer"]
    agents["Coding agents<br/>edit entry folders"]
    cli["Owner CLI"]
    checkout[("portfolio-content<br/>Git checkout")]
    subgraph docker["Docker"]
      server["MCP server<br/>127.0.0.1:47831"]
      contract["Website validator<br/>subprocess"]
      preview["Preview container<br/>127.0.0.1:47833"]
      auth[("Auth volume")]
      pages[("Preview volume<br/>in memory")]
    end
  end
  remote[("Remote content repository<br/>optional")]
  website["Public website"]

  agents -->|"MCP tools, file transfers"| server
  agents -.->|"view previews"| preview
  cli -->|"setup, pairing, lifecycle"| docker
  server --> contract
  server <--> checkout
  server --> auth
  server --> pages
  pages -->|"read only"| preview
  server <-->|"Git over HTTPS"| remote
  remote -->|"read at runtime<br/>(Cloudflare Artifacts)"| website
```

| Part | Role |
|---|---|
| MCP server (`src/`) | Streamable HTTP at `/mcp`, OAuth, file transfers, and all Git reads and writes. One container serves every session on the computer. |
| Website validator | `scripts/content-contract.mjs` from the website, run as a subprocess. It decides what a valid entry is. |
| Preview container | The website itself, rendering unpublished files. No credentials, host folders or write access. |
| Content repository | `portfolio-content`, a checkout next to this folder, optionally synchronized with a remote. Branch `publish` (name configurable) is the public content; `drafts` holds unfinished work. |
| Website | Reads the content at runtime, so publishing needs no rebuild. |
| Owner CLI (`scripts/`) | Setup, app pairing, startup mode and deployment, run on the host. MCP clients cannot reach it. |

## How it works

An entry is a folder, addressed as `<section>/<slug>`. The sections are `projects`, `research`, `writing`, `about` and `playground`.

```text
projects/my-project/
  index.md        metadata, then the article; <App name="demo" /> places a demo
  assets/         images
  apps/demo/      index.html, app.css, app.js, and optional src/
```

### Writing

| Tool | Effect |
|---|---|
| `get_guide` | Returns the website's format rules and the owner's writing guide. |
| `list_entries` | Lists published entries and drafts. |
| `open_entry` | Returns the entry's files (the draft if there is one, else the published version, else nothing), its `base` versions and two `curl` commands to download and upload the folder. |
| `upload_files` | Sends the folder inside the tool call, for agents without a shell. |
| `submit_cv` | Returns a command that replaces only `cv.pdf` in `about/index`. |
| `preview_entry` | Checks an upload or the draft and renders it. |
| `save_draft` | Stores an upload on `drafts`. |
| `publish_entry` | Puts an upload or the draft on `publish`. |
| `delete_entry` | Discards a draft or removes a published entry. |

Folders travel as `.tar.gz` over links that last one hour, so images never pass through a model and the server never reads a project directory. An upload only stages files in memory and returns an upload ID; saving or publishing takes a separate authenticated tool call. An upload is immutable and tied to the app that sent it, so the ID that was previewed is exactly what gets published.

### Previewing

The server takes the current `publish` content, lays the candidate entry over it (and up to five other recently previewed entries), and writes the result to the preview volume. The preview container renders it with the website's own code and returns a link to the owner.

### Drafts

A draft may have validation errors; they are reported and block publishing, not saving. The live entry stays up while its draft is revised. Drafts are moved as Git refs only, so the content checkout keeps showing what is live (`git show drafts:projects/my-project/index.md` reads one).

### Publishing

1. Fetch both branches and compare the entry's versions with the `base` the caller's files started from.
2. Export `publish` to a scratch directory, replace the entry's folder there, and run the website validator on the result.
3. Build the commit with Git plumbing from those exact files, bypassing ignore rules and filters.
4. Push without force, then move the local branch.
5. Clear the draft. If that fails, the publication stands and the leftover draft is reported.

The result reports delivery as `pushed`, `local-only` or `unchanged`; it does not prove that the website has refreshed.

### Conflicts

A version is the Git tree ID of the entry's folder. `base` holds two: the published version and the draft version the files started from. A draft also records, in a commit trailer, which published version it started from.

- A write whose `base` no longer matches is refused with `CONFLICT`. The agent opens the newer version into another folder, merges and retries. This covers two sessions editing one entry, and an old draft meeting a newer live entry (`open_entry` reports it as `outdated`).
- Writes within one server are queued. If someone else moved the branch during a push (another machine, a manual commit), the server redoes the change once against the new head, checking versions again, before reporting a conflict.
- A local branch that has diverged from the remote stops writes to it (`DIVERGED`). Reconcile by hand; do not force-push.
- Uncommitted changes in the content checkout stop publishing and deleting published entries, but not drafts.
- After a timeout or disconnect, open the entry again before retrying: the push may have succeeded.

## Sign-in and credentials

Two logins are kept separate: apps sign in to this server, and the server signs in to storage.

**Apps** use local OAuth (authorization code with PKCE, loopback redirects only). The owner runs `pair <app>` to print a one-time code and enters it on the page the app opens. A code lasts 10 minutes and works once; ten wrong guesses cancel all pending codes. Access tokens last an hour; refresh tokens expire after 90 days unused, and replaying a spent one after a 60-second grace period revokes the login. Each name has one login, which `revoke <name>` ends. There are no roles: every connected app can read drafts, publish and delete.

**Storage** is one of:

| Storage | Credential | Updates the website |
|---|---|---|
| This computer (Git) | None | No |
| [Cloudflare Artifacts](https://developers.cloudflare.com/artifacts/) | A 90-day write token for one repository, created through your `cf` login | Yes |
| GitHub | [Fine-grained token](https://github.com/settings/personal-access-tokens/new) for one repository, Contents read and write | No |

| What | Where |
|---|---|
| Storage token (`storage.json`) | Private Docker volume, file mode 0600. Passed to Git through its environment, never in arguments, Git config or tool results. |
| App tokens and pairing codes (`pairing.sqlite`) | Same volume, stored as SHA-256 hashes. |
| Each app's own tokens | Wherever that app keeps its MCP logins. |
| Cloudflare account login | Stays with `cf` on the host; never enters the container. |
| Token ID for later revocation, startup mode, website commit | `.state/host.json` on the host (ignored by Git). |

If the storage credential expires or the remote is unreachable, the server blocks reading, previewing, writing and new pairings with a `STORAGE_*` error. It never falls back to local copies or queues changes. `get_guide` and existing app logins keep working.

## Main design choices

| Choice | Why | Cost |
|---|---|---|
| The website owns the content format and validator | One set of rules; the server cannot accept what the site cannot render | Cannot run without that website, and a format change needs a redeploy |
| Git repository as the content store | History, atomic pushes, version IDs for free; no database for content | Needs a dedicated checkout; binary files stay in history |
| Separate `drafts` branch | A live entry stays up during revision; drafts cannot leak into `publish` | Two branches to keep synchronized; drafts are pushed to the remote too |
| Optimistic concurrency, never force | Stale work cannot silently overwrite newer work | The agent has to merge and retry |
| One shared container | One queue and one checkout for all sessions | Docker is required |
| Preview in a second container | The website's rendering code gets no credentials | Two containers to run |
| Local OAuth with a pairing code | No external OAuth app to register; each app revocable alone | The owner types a code per app |
| Block everything when storage is down | No stale drafts, no false "published" | No offline drafting on the server (local files can still be edited) |

The server cannot tell whether the owner or the agent decided to publish. The safeguard is your agent app's approval prompt: keep it on for `publish_entry` and `delete_entry`. The reasoning and rejected alternatives are in the [design record](docs/design.md).

## Limits

- One owner, one website, one content repository. Every connected app has full rights, and app names identify a login, not a verified program.
- An entry holds at most 500 files and 12 MiB; a request at most 16 MiB.
- Upload links, uploads and previews are in memory. A restart drops upload links and uploads; open the entry again.
- The preview address and the upload links need no login. Anything on this computer can read previews, and anyone holding a link can use it until it expires.
- Anyone who administers Docker on the computer can read the credentials in the volume.
- The website validator runs inside the server container as the same user. Treat the website checkout as trusted code.
- Interactive content runs in a browser sandbox, which does not guarantee that a page makes no outside connections.
- While any published entry is invalid, the website keeps serving its last valid version; publishing reports this as `SITE_BLOCKED`.
- GitHub storage has automated tests but no recorded live publication. On-demand mode has isolated tests only.

## Website contract

The website checkout, `../portfolio-website` by default, must provide:

- `scripts/content-contract.mjs`: reads one JSON request on stdin (`{"v":2,"op":...}` with `guide`, `list` or `check`) and writes a versioned JSON reply. See `src/contract.ts`.
- A `pnpm build` that produces `dist/server/entry.mjs`, a server that renders the folder named by `CONTENT_PREVIEW_DIR`.
- `package.json`, `pnpm-lock.yaml` and `src/lib/{contract,entry-file,snapshot}.ts`, which the [Dockerfile](Dockerfile) copies.

## Set up

You need Node 24.2+, pnpm 10.24.0, Git, and Docker with Compose and Buildx. Cloudflare storage also needs the [Cloudflare CLI](https://developers.cloudflare.com/cf/get-started/) (`cf`). Keep the website checkout beside this folder.

```sh
pnpm install --frozen-lockfile
pnpm personal-web-publish init
```

Setup asks where to store content, which branch to use, when the server should run and which apps to connect. It creates `../portfolio-content` if missing. It never publishes, uploads local history or changes an existing checkout.

Remote repositories must already exist and may be empty. Setup confirms read and write access with a dry run; branch rules can still reject a later push. For Cloudflare, setup signs you in with `cf` if needed, lists your repositories, creates a token for the chosen one and revokes the token it replaces. If you use several accounts, set `CLOUDFLARE_ACCOUNT_ID`. Remote publishing builds from a committed version of the website. After changing the website's content format, run `pnpm run deploy` to move to its current commit.

The two skills in [`skills/`](skills) are written for the original owner: they name him and his site, and describe his writing style. Edit both before using this for your own site.

## Use

### Connect apps

Connect only apps you trust.

```sh
pnpm personal-web-publish connect claude   # or codex, omp
```

This adds a user-level MCP entry and the workflow skill, prints a pairing code and starts the app's sign-in. In omp, finish with `/mcp reload` and `/mcp reauth personal-web-publish`.

For any other app, add `http://127.0.0.1:47831/mcp` as an HTTP server (use this address exactly, not `localhost`), run `pnpm personal-web-publish pair <name>` and sign in from the app. Use different names for separate profiles; pairing a name again replaces its login once the new one succeeds. `clients` lists connected apps and `revoke <name>` disconnects one.

### Publish

From any project, ask your agent to write or update an entry. It opens the entry, edits the files with you, previews, then saves a draft or publishes when you say so. Open the entry again before each new round of edits, since a local copy may be out of date. To remove a CV, publish `about/index` without `cv.pdf`. To undo a deletion, restore the folder from an earlier Git revision. The website can take a couple of minutes to update.

### Skills

| Skill | How agents get it | What it covers |
|---|---|---|
| `skills/publish-to-website` | Linked into the app's user-level skills folder by `init` and `connect` | The workflow: write, preview, save, publish, revise |
| `skills/website-writing` | Returned by `get_guide` | Voice and article structure |

For an app connected earlier, run `pnpm personal-web-publish skill <claude|codex|omp>`. Claude Code reads `~/.claude/skills`; Codex and omp share `~/.agents/skills`. A different skill with the same name is never replaced. The link points to this folder, so workflow edits apply to new sessions at once; writing guide edits need `pnpm run deploy`. To remove the workflow skill, delete the link.

### Run

| Mode | Behavior |
|---|---|
| `login` (default) | Runs whenever Docker runs. Set Docker or OrbStack to start at login. |
| `manual` | Runs after `start`, until `stop` or a Docker restart. |
| `demand` (macOS) | A login helper starts the containers on the first request and stops them after 15 idle minutes. The first connection takes longer. |

Change it with `pnpm personal-web-publish mode <mode>`; `pnpm run deploy` keeps it. `start` and `stop` control the server container; `status` also checks storage access. The server container's only host folder is `portfolio-content`; its root filesystem is read-only, it drops all capabilities and it has no Docker access.

### When storage access fails

```sh
pnpm personal-web-publish status       # shows the reason, or when a Cloudflare token expires
pnpm personal-web-publish auth login   # renews through cf, or asks for a new GitHub token
```

A new credential is saved only after it is verified, and applies without a restart.

## Develop and test

```sh
pnpm install --frozen-lockfile
pnpm --dir ../portfolio-website install --frozen-lockfile
pnpm check   # type check
pnpm test
```

Tests use disposable repositories, the real website validator and no real credentials. The [CI workflow](.github/workflows/checks.yml) needs access to a website repository: set the Actions variables `WEBSITE_REPOSITORY` and `WEBSITE_REVISION`, plus a read-only `WEBSITE_READ_TOKEN` secret if that repository is private.

`CONTENT_REPO` and `WEBSITE_DIR` override the sibling folders and must be set for every command that needs them.

`pnpm start` runs the server without Docker, without previews, keeping its state in `.state/`. It has its own storage settings, separate from the ones `init` writes to Docker. For a local-only trial, with `../portfolio-content` a Git checkout on `publish`:

```sh
mkdir -p .state
echo '{"provider":"local","branch":"publish"}' | node src/admin.ts connect-storage
node src/admin.ts pair <name>
pnpm start
```

It listens on the same port as the container, so set `PORT` if the container is running, and never point both at the same checkout.
