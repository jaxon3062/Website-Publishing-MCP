# Design record

Status as of 2026-12-22, code at `1ec25e4`. The README covers setup and use; this file records why the server is built this way.

## Purpose

Let coding agents working in any project publish deliverables to the portfolio website, without giving them the website's source code, its hosting credentials or a separate copy of its rules.

## Choices

| Question | Choice | Reason | Rejected |
|---|---|---|---|
| Who defines valid content? | The website. It provides the guide, schemas and validator; the server calls them. | One set of rules. The server cannot drift from what the site can render. | A second schema in the server |
| How does content reach visitors? | The website reads a Git repository at runtime. | Publishing needs no website rebuild or code commit. | Rebuilding a static site for every change |
| Who approves a publication? | Nobody. Connected apps publish directly. | Owner's decision. Validation, versions and Git history are the safeguards. | Manual approval of each change |
| How are conflicting edits handled? | Updates and deletes must name the version they read. Pushes are never forced. | Two sessions cannot silently overwrite each other. | Last write wins |
| How many servers run? | One named container shared by all sessions. | Concurrent sessions need one queue and one checkout. | One process per client |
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

1. Fetch the content branch and export its exact Git objects to a scratch directory.
2. Ask the website's validator to plan the change against that snapshot.
3. Build the new Git tree with a private index. Check that it equals the plan and that nothing else changed.
4. Validate the entry again from the staged tree, then commit and push without force.
5. If another writer moved the branch, plan once more against the new state. Otherwise report a conflict.

## What review changed

An independent review of the first version reported 16 findings, two of them blocking:

- Requests over 64 KiB failed because the validator read its input synchronously. The four tests then in place used only small content.
- A change could report success while its commit lacked an image, for example when `.gitignore` matched it. Step 3 exists because of this.

The review also showed that seven deliberate breakages, including an authentication bypass, passed those tests. Regression tests now cover these areas.

## Results

- The type check and all 31 automated tests pass. They use the real website validator, real MCP clients and disposable Git repositories.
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
