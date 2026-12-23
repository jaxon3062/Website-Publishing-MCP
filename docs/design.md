# Design record

Status as of 2026-12-22. The README covers setup and use; this file records why the server is built this way.

## Purpose

Let coding agents working in any project publish deliverables to the portfolio website, without giving them the website's source code, its hosting credentials or a separate copy of its rules.

## Choices

| Question | Choice | Reason | Rejected |
|---|---|---|---|
| Who defines valid content? | The website. It provides the guide, schemas and validator; the server calls them. | One set of rules. The server cannot drift from what the site can render. | A second schema in the server |
| How does content reach visitors? | The website reads a Git repository at runtime. | Publishing needs no website rebuild or code commit. | Rebuilding a static site for every change |
| What format are entries? | A folder with `index.md`, images and demos. `<App />` tags place demos; articles are parsed, never run. | People and agents edit the same files, and article text cannot run code on the server. | One JSON file per entry (first version; unreadable to edit); MDX (runs author code, and Workers block that) |
| Where does writing happen? | In the project's own workspace. The server stores, checks, previews and publishes. | The project agent has the code, results and history. | Editing inside the content repository |
| How do files travel? | Short-lived local links that carry a whole folder for one entry. | Images do not pass through a model, and the server cannot read projects. | Encoded files in tool calls (kept as a fallback); mounting project folders |
| Where is unfinished work kept? | A `drafts` branch, local and remote. Publishing copies one folder to `publish`. | A live entry stays up while it is revised, and other drafts cannot leak out. | A draft status inside the published entry |
| Who approves a publication? | The owner, through the approval prompt of their agent app. Publishing is a separate tool from saving and previewing. | The server cannot tell who made the decision, but the app can ask. | One tool for every change (first version) |
| How does an agent learn the owner's writing style? | `get_guide` returns the writing guide, `skills/website-writing`, next to the website's format rules. | Agents call it before writing, so every connected app follows the same guide with nothing to install. The server image holds a copy, so a change needs a deploy. | A writing skill installed in each app |
| How does an agent learn the workflow? | Connecting an app links the `publish-to-website` skill into its user-level skills folder. `init` does this for every app it connects. | A skill can trigger from a plain request such as "write this up for my website", before any tool is called. A link keeps one copy, so it cannot go stale. | Tool descriptions and server instructions alone; copied files |
| How are conflicting edits handled? | Writes must name the published and draft versions they started from. A draft remembers its published version. Pushes are never forced. | Neither two sessions nor an old draft can silently overwrite newer work. | Last write wins |
| How many servers run? | One named container shared by all sessions, plus one that renders previews. | Concurrent sessions need one queue and one checkout. The preview runs the website's code, so it gets no credentials. | One process per client |
| When does it run? | At login by default; manual or macOS on-demand as options. | Fewest moving parts. | On-demand only, which needs a host helper with Docker access |
| What can it access? | One host folder, `portfolio-content`. Read-only root, no added capabilities, no Docker socket. | Limits the damage from a fault in the server. | Running on the host |
| How do apps sign in? | Local OAuth, approved with a one-time code. Each app stores its own login. | No external app to register, and each app can be revoked alone. | See below |
| How does the server reach Cloudflare? | `cf` on the host creates a 90-day write token for one repository. | No token to copy. The account login stays out of the container. | Pasting a token; passing in the `cf` login |
| What if storage is unreachable? | Block reads, validation, writes and new pairings. Keep the guide and administration available. | Never serve stale drafts or report an unpublished change as published. | Offline copies or queued writes |

### How sign-in changed

1. **Token files per workspace.** Worked, but every project needed manual setup.
2. **GitHub OAuth.** Apps handled their own login, but each owner had to register a GitHub OAuth app. Too tedious to share.
3. **No client login, only storage login.** Considered and rejected: any local process could then publish with the server's credential.
4. **Local OAuth with a pairing code.** Current design. Storage login and app login are separate.

## Publishing one change

1. Fetch both branches and compare the entry's versions with the ones the files started from. A version is the folder's Git tree ID.
2. Export the exact Git objects of `publish` to a scratch directory, replace the entry's folder there, and run the website's validator on the result.
3. Write those same files as Git objects, without filters or ignore rules, and build the new tree with a private index.
4. Commit and push without force, then move the local branch.
5. If another writer moved the branch, start over once against the new state. Otherwise report a conflict.
6. Clear the entry's draft. If this fails, the publication stands and the leftover draft is reported.

## What review changed

An independent review of the first version reported 16 findings, two of them blocking:

- Requests over 64 KiB failed because the validator read its input synchronously. The four tests then in place used only small content.
- A change could report success while its commit lacked an image, for example when `.gitignore` matched it. Step 3 bypasses ignore rules and filters because of this.

The review also showed that seven deliberate breakages, including an authentication bypass, passed those tests. Regression tests now cover these areas.

## Results

- The type check and all 33 automated tests pass. They use the real website validator, real MCP clients and disposable Git repositories.
- Setup and one credential renewal were run against the real Cloudflare repository. The replaced token was revoked.
- The container runs with login startup and serves this computer's agent sessions.

## Limits

- Every connected app has the same rights, including reading drafts and deleting entries. Connect trusted apps only.
- App names identify an approved login, not a verified program.
- Interactive content runs in a browser sandbox, which does not guarantee that it makes no outside connections.
- Credentials in the Docker volume are readable by anyone who administers Docker on the computer.
- A successful push does not prove that the website has refreshed.
- The Cloudflare token must be renewed every 90 days with `auth login`.
- GitHub storage has automated tests and a rejected-token check, but no successful live publication. On-demand mode has only isolated tests.
- During rollout, Git hung on the OrbStack folder mount until OrbStack was restarted. The root cause is unknown.
