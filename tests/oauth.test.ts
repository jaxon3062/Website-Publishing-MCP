import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import express from "express";
import { createOAuth, issuePairingCode, listClients, revokeClient } from "../src/oauth.ts";

const redirectUri = "http://127.0.0.1:43819/callback";
const scope = "portfolio:publish";
const random = () => randomBytes(32).toString("base64url");
const challenge = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

function form(origin: string, path: string, values: Record<string, string>, headers?: HeadersInit) {
  return fetch(new URL(path, origin), { method: "POST", headers, body: new URLSearchParams(values), redirect: "manual" });
}

function register(origin: string, redirect = redirectUri) {
  return fetch(new URL("/register", origin), {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ redirect_uris: [redirect], token_endpoint_auth_method: "none" }),
  });
}

export function revokeOAuthToken(origin: string, clientId: string, token: string) {
  return form(origin, "/revoke", { client_id: clientId, token });
}

export function refreshOAuthToken(origin: string, clientId: string, token: string, extra: Record<string, string> = {}) {
  return form(origin, "/token", { client_id: clientId, grant_type: "refresh_token", refresh_token: token, ...extra });
}

function authorize(origin: string, clientId: string, verifier: string, extra: Record<string, string> = {}) {
  const url = new URL("/authorize", origin);
  url.search = new URLSearchParams({
    client_id: clientId, redirect_uri: redirectUri, response_type: "code", code_challenge_method: "S256",
    code_challenge: challenge(verifier), state: "app-state", scope, resource: `${origin}/mcp`, ...extra,
  }).toString();
  return fetch(url, { redirect: "manual" });
}

function location(response: Response) {
  const value = response.headers.get("location");
  assert.ok(value);
  return new URL(value);
}

/** Opens the browser page as an app would and returns helpers for submitting it. */
export async function startPairing(origin: string) {
  const { client_id: clientId } = await (await register(origin)).json() as { client_id: string };
  const verifier = random();
  const page = await authorize(origin, clientId, verifier);
  const cookie = page.headers.getSetCookie()[0]?.split(";")[0] ?? "";
  const approval = (await page.text()).match(/name="approval" value="([^"]+)"/)?.[1] ?? "";
  return {
    clientId, verifier, page,
    submit: (code: string, decision = "approve", headers: Record<string, string> = { origin, cookie }) =>
      form(origin, "/pair", { approval, decision, code }, headers),
    exchange: (response: Response, extra: Record<string, string> = {}) => form(origin, "/token", {
      grant_type: "authorization_code", client_id: clientId, code: location(response).searchParams.get("code") ?? "",
      code_verifier: verifier, redirect_uri: redirectUri, ...extra,
    }),
  };
}

type Tokens = { access_token: string; refresh_token: string; scope: string; expires_in: number };

export async function issueOAuthToken(origin: string, stateDir: string, label: string): Promise<Tokens & { clientId: string }> {
  const flow = await startPairing(origin);
  assert.equal(flow.page.status, 200);
  const issued = await flow.exchange(await flow.submit(issuePairingCode(stateDir, label)));
  assert.equal(issued.status, 200);
  return { ...await issued.json() as Tokens, clientId: flow.clientId };
}

async function serve(t: TestContext) {
  const stateDir = mkdtempSync(join(tmpdir(), "portfolio-oauth-"));
  const app = express();
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const access = { available: true };
  const options = { origin, stateDir, checkAccess: async () => { if (!access.available) throw new Error("private detail"); } };
  let oauth = createOAuth(options);
  app.use((req, res, next) => oauth.router(req, res, next));
  t.after(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
    oauth.close();
    rmSync(stateDir, { recursive: true, force: true });
  });
  return {
    origin, stateDir, access,
    restart: () => { oauth.close(); oauth = createOAuth(options); },
    authenticate: (token: string) => oauth.authenticate(`Bearer ${token}`),
  };
}

if (import.meta.main) {
  test("discovery advertises public clients and rejects non-loopback redirects", async t => {
    const { origin } = await serve(t);
    const metadata = await (await fetch(`${origin}/.well-known/oauth-protected-resource/mcp`)).json();
    assert.deepEqual(metadata, { resource: `${origin}/mcp`, authorization_servers: [`${origin}/`], scopes_supported: [scope] });
    const discovery = await (await fetch(`${origin}/.well-known/oauth-authorization-server`)).json();
    assert.equal(discovery.authorization_endpoint, `${origin}/authorize`);
    assert.deepEqual(discovery.token_endpoint_auth_methods_supported, ["none"]);
    assert.deepEqual(discovery.revocation_endpoint_auth_methods_supported, ["none"]);
    assert.equal((await register(origin, "https://example.org/callback")).status, 400);
    const { client_id: clientId } = await (await register(origin)).json();
    const invalid = await authorize(origin, clientId, random(), { redirect_uri: `${redirectUri}#fragment` });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.headers.get("location"), null);
    const foreign = await authorize(origin, clientId, random(), { resource: "https://example.org/mcp" });
    assert.equal(location(foreign).searchParams.get("error"), "invalid_request");
  });

  test("pairing needs the same browser, own origin, a valid unused code and PKCE", async t => {
    const { origin, stateDir, authenticate } = await serve(t);
    const flow = await startPairing(origin);
    assert.match(flow.page.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
    const code = issuePairingCode(stateDir, "claude");
    const cookie = flow.page.headers.getSetCookie()[0]!.split(";")[0]!;
    assert.equal((await flow.submit(code, "approve", { origin })).status, 400);
    assert.equal((await flow.submit(code, "approve", { origin: "https://foreign.example", cookie })).status, 403);
    assert.equal((await flow.submit("AAAA-AAAA")).status, 403);
    // A typo leaves the page usable; case and separators do not matter.
    const approved = await flow.submit(code.toLowerCase().replace("-", " "));
    assert.equal(approved.status, 303);
    assert.equal(location(approved).searchParams.get("state"), "app-state");
    assert.equal((await flow.submit(code)).status, 400);
    assert.equal((await (await startPairing(origin)).submit(code)).status, 403);
    assert.equal((await flow.exchange(approved, { code_verifier: random() })).status, 400);
    assert.equal((await flow.exchange(approved, { redirect_uri: "http://127.0.0.1:43820/callback" })).status, 400);
    const issued = await flow.exchange(approved);
    assert.equal(issued.status, 200);
    const tokens = await issued.json() as Tokens;
    assert.equal(authenticate(tokens.access_token), "claude");
    assert.equal(authenticate(tokens.refresh_token), undefined);
    assert.equal((await flow.exchange(approved)).status, 400);
    const stored = readFileSync(join(stateDir, "pairing.sqlite"));
    for (const value of [tokens.access_token, tokens.refresh_token]) assert(!stored.includes(value));
    const denied = await (await startPairing(origin)).submit("", "deny");
    assert.equal(location(denied).searchParams.get("error"), "access_denied");
  });

  test("codes expire, are replaced per label, and are withdrawn after repeated guesses", async t => {
    const { origin, stateDir } = await serve(t);
    assert.throws(() => issuePairingCode(stateDir, "Not A Label"));
    const replaced = issuePairingCode(stateDir, "codex");
    const current = issuePairingCode(stateDir, "codex");
    const flow = await startPairing(origin);
    assert.equal((await flow.submit(replaced)).status, 403);
    const start = Date.now();
    const clock = t.mock.method(Date, "now", () => start + 601_000);
    const later = await startPairing(origin);
    assert.equal((await later.submit(current)).status, 403);
    clock.mock.restore();
    const guessed = issuePairingCode(stateDir, "omp");
    const guesser = await startPairing(origin);
    for (let attempt = 0; attempt < 10; attempt++) assert.equal((await guesser.submit("AAAAAAAA")).status, 403);
    assert.equal((await guesser.submit(guessed)).status, 403);
  });

  test("re-pairing replaces a label only on success; grants persist and can be revoked by owner or app", async t => {
    const { origin, stateDir, authenticate, restart } = await serve(t);
    const first = await issueOAuthToken(origin, stateDir, "claude");
    const other = await issueOAuthToken(origin, stateDir, "codex");
    const abandoned = await startPairing(origin);
    assert.equal((await abandoned.submit(issuePairingCode(stateDir, "claude"))).status, 303);
    assert.equal(authenticate(first.access_token), "claude");
    const second = await issueOAuthToken(origin, stateDir, "claude");
    assert.equal(authenticate(first.access_token), undefined);
    assert.equal((await refreshOAuthToken(origin, first.clientId, first.refresh_token)).status, 400);
    restart();
    assert.equal(authenticate(second.access_token), "claude");
    assert.deepEqual(listClients(stateDir), ["claude", "codex"]);
    assert.equal((await revokeOAuthToken(origin, other.clientId, second.access_token)).status, 200);
    assert.equal(authenticate(second.access_token), "claude");
    assert.equal(revokeClient(stateDir, "claude"), true);
    assert.equal(revokeClient(stateDir, "claude"), false);
    assert.equal(authenticate(second.access_token), undefined);
    await revokeOAuthToken(origin, other.clientId, other.refresh_token);
    assert.equal(authenticate(other.access_token), undefined);
    assert.deepEqual(listClients(stateDir), []);
  });

  test("parallel sessions can refresh together, but a late replay revokes the grant", async t => {
    const { origin, stateDir, authenticate } = await serve(t);
    const issued = await issueOAuthToken(origin, stateDir, "claude");
    assert.equal((await refreshOAuthToken(origin, issued.clientId, issued.refresh_token, { scope: "other" })).status, 400);
    const replies = await Promise.all([1, 2].map(() => refreshOAuthToken(origin, issued.clientId, issued.refresh_token)));
    const sessions = await Promise.all(replies.map(reply => reply.json() as Promise<Tokens>));
    for (const session of sessions) assert.equal(authenticate(session.access_token), "claude");
    const start = Date.now();
    const clock = t.mock.method(Date, "now", () => start + 3_601_000);
    assert.equal(authenticate(sessions[0]!.access_token), undefined);
    const renewed = await (await refreshOAuthToken(origin, issued.clientId, sessions[0]!.refresh_token)).json() as Tokens;
    assert.equal(authenticate(renewed.access_token), "claude");
    assert.equal((await refreshOAuthToken(origin, issued.clientId, issued.refresh_token)).status, 400);
    assert.equal(authenticate(renewed.access_token), undefined);
    clock.mock.restore();
  });

  test("storage loss blocks new pairing without leaking details or consuming the code", async t => {
    const { origin, stateDir, access, authenticate } = await serve(t);
    const existing = await issueOAuthToken(origin, stateDir, "claude");
    const flow = await startPairing(origin);
    const code = issuePairingCode(stateDir, "codex");
    access.available = false;
    const locked = await flow.submit(code);
    assert.equal(locked.status, 503);
    assert.doesNotMatch(await locked.text(), /private detail/);
    assert.equal((await startPairing(origin)).page.status, 503);
    assert.equal(authenticate(existing.access_token), "claude");
    assert.equal((await refreshOAuthToken(origin, existing.clientId, existing.refresh_token)).status, 200);
    access.available = true;
    assert.equal((await flow.submit(code)).status, 303);
  });
}
