# Personal Website Publish

This local TypeScript MCP server and CLI lets connected apps draft, preview, and publish Jason’s portfolio entries. It uses the sibling website’s validator rather than defining a second content format.

## Run and check

- Setup: Node 24.2+, pnpm 10.24.0, Git, and sibling `../portfolio-website`. `pnpm install --frozen-lockfile` (not run).
- Service setup: `pnpm personal-web-publish init` (not run). See the [README](README.md) for Docker and storage prerequisites.
- Standalone: `pnpm start` (not run) uses `.state/`. Never share a writable checkout with the container.
- Fast check: `pnpm check` passed. Full CI also runs `pnpm test` (passed), using disposable Git repositories.

## Layout

- `src/publisher.ts` coordinates entry changes; `src/storage.ts` handles Git; `src/contract.ts` bridges to the website.
- `scripts/` manages host setup and service lifecycle, separate from `src/server.ts`.
- `skills/publish-to-website/` guides clients. `skills/website-writing/` supplies the writing guide returned by the server.

## Rules

- Follow the [publishing design](docs/design.md) for concurrent writes and recovery. A stale edit must not overwrite a newer entry.
- Keep credentials and Git data out of preview. See the [isolation boundaries](docs/design.md) before changing container mounts or transfers.
- Use disposable storage for tests. The [operating guide](README.md) explains why a connected client can affect the live site.

## Done means

Pass both CI checks with the sibling website present. Cover rejected pushes and concurrent edits when changing storage; verify failures preserve drafts and published history.
