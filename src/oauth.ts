import { createHash, randomBytes, randomInt } from "node:crypto";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import express from "express";
import type { Response } from "express";
import { createOAuthMetadata, mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import type { OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import { InvalidClientMetadataError, InvalidGrantError, InvalidRequestError, InvalidScopeError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";

const scope = "portfolio:publish";
const pairPath = "/pair";
const cookieName = "portfolio_pairing";
const accessLifetime = 3600;
const refreshLifetime = 90 * 24 * 3600; // Extended on every refresh.
const refreshGrace = 60;
const pairingLifetime = 600;
const codeLifetime = 120;
const maxFailures = 10;
const now = () => Math.floor(Date.now() / 1000);
const secret = () => randomBytes(32).toString("base64url");
const digest = (value: string) => createHash("sha256").update(value).digest("base64url");
const opaque = /^[A-Za-z0-9_-]{43}$/;
const alphabet = "ABCDEFGHJKMNPQRSTVWXYZ23456789";

type Flow = { client: string; redirect: string; state?: string; challenge: string };

function openDatabase(stateDir: string) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const path = join(stateDir, "pairing.sqlite");
  closeSync(openSync(path, "a", 0o600));
  const db = new DatabaseSync(path);
  // Secrets are stored only as hashes. One grant exists per label; its tokens go with it.
  db.exec(`
    PRAGMA busy_timeout = 3000;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS clients (id TEXT PRIMARY KEY, metadata TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS pairings (
      label TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, expires INTEGER NOT NULL, failures INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE IF NOT EXISTS flows (
      approval TEXT PRIMARY KEY, browser TEXT NOT NULL, payload TEXT NOT NULL, expires INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS codes (
      code TEXT PRIMARY KEY, client TEXT NOT NULL, redirect TEXT NOT NULL, challenge TEXT NOT NULL,
      label TEXT NOT NULL, expires INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS grants (id INTEGER PRIMARY KEY, label TEXT NOT NULL UNIQUE, client TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS tokens (
      token TEXT PRIMARY KEY, grant_id INTEGER NOT NULL REFERENCES grants(id) ON DELETE CASCADE,
      refresh INTEGER NOT NULL, expires INTEGER NOT NULL, spent INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS tokens_grant ON tokens(grant_id);
  `);
  return db;
}

function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = fn();
    db.exec("COMMIT");
    return value;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function withDatabase<T>(stateDir: string, fn: (db: DatabaseSync) => T): T {
  const db = openDatabase(stateDir);
  try { return fn(db); } finally { db.close(); }
}

/** Owner operation: one short-lived, single-use code. A new code for the same label replaces the old one. */
export function issuePairingCode(stateDir: string, label: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(label)) throw new Error("Use a label of lowercase letters, digits and hyphens.");
  const code = Array.from({ length: 8 }, () => alphabet[randomInt(alphabet.length)]).join("");
  withDatabase(stateDir, db => db.prepare("INSERT OR REPLACE INTO pairings (label, code, expires) VALUES (?, ?, ?)")
    .run(label, digest(code), now() + pairingLifetime));
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

export function listClients(stateDir: string): string[] {
  return withDatabase(stateDir, db => db.prepare(`SELECT label FROM grants
    WHERE EXISTS (SELECT 1 FROM tokens WHERE grant_id = grants.id AND expires > ?) ORDER BY label`)
    .all(now()).map(row => String(row.label)));
}

/** Also cancels an unused pairing code or an authorization in progress. */
export function revokeClient(stateDir: string, label: string): boolean {
  return withDatabase(stateDir, db => transaction(db, () => {
    let changes = 0;
    for (const table of ["grants", "pairings", "codes"]) {
      changes += Number(db.prepare(`DELETE FROM ${table} WHERE label = ?`).run(label).changes);
    }
    return changes > 0;
  }));
}

function loopback(value: string): boolean {
  if (!/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?=[:/?]|$)/i.test(value) || /[#\\\s]/.test(value)) return false;
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return !url.username && !url.password && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
}

function browserHeaders(res: Response) {
  res.set({
    "Cache-Control": "no-store",
    "Referrer-Policy": "same-origin",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    "X-Content-Type-Options": "nosniff",
  });
}

function page(title: string, body: string) {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${title}</title><style>body{font:16px/1.5 system-ui;max-width:34rem;margin:12vh auto;padding:0 1rem;color-scheme:light dark}
input{font:1.4rem ui-monospace,monospace;letter-spacing:.1em;width:12ch}button{font:inherit;margin:1rem .5rem 0 0}</style>
<h1>${title}</h1>${body}</html>`;
}

function pairingForm(flow: Flow, approval: string, error = "") {
  return page("Connect an app to Personal Website Publish MCP", `
<p>Continue only if you just started this from your own app. It will be able to read drafts and publish or delete entries.</p>
<p>After approval you return to ${new URL(flow.redirect).origin}.</p>
${error && `<p role="alert"><strong>${error}</strong></p>`}
<form method="post" action="${pairPath}"><input type="hidden" name="approval" value="${approval}">
<p><label>Pairing code<br><input name="code" autocomplete="off" autocapitalize="characters" spellcheck="false" autofocus></label></p>
<p>Need one? Run <code>pnpm personal-web-publish pair &lt;app&gt;</code> in the personal-web-publish folder.</p>
<button name="decision" value="approve">Connect</button><button name="decision" value="deny">Cancel</button></form>`);
}

export function createOAuth(options: { origin: string; stateDir: string; checkAccess: () => Promise<void> }): {
  router: express.RequestHandler; authenticate: (header?: string) => string | undefined; close: () => void;
} {
  const issuer = new URL(new URL(options.origin).origin);
  const resource = new URL("/mcp", issuer);
  const cookieOptions = { httpOnly: true, sameSite: "strict" as const, path: pairPath };
  const db = openDatabase(options.stateDir);
  const getToken = db.prepare(`SELECT tokens.grant_id, tokens.expires, tokens.spent, grants.label, grants.client
    FROM tokens JOIN grants ON grants.id = tokens.grant_id WHERE token = ? AND refresh = ? AND expires > ?`);
  const putToken = db.prepare("INSERT INTO tokens (token, grant_id, refresh, expires) VALUES (?, ?, ?, ?)");

  function mint(grant: number | bigint) {
    const tokens = { access_token: secret(), refresh_token: secret(), token_type: "Bearer", expires_in: accessLifetime, scope };
    putToken.run(digest(tokens.access_token), grant, 0, now() + accessLifetime);
    putToken.run(digest(tokens.refresh_token), grant, 1, now() + refreshLifetime);
    return tokens;
  }
  function checkResource(requested?: URL) {
    if (requested && requested.href !== resource.href) throw new InvalidRequestError("Invalid resource");
  }
  function checkScopes(scopes?: string[]) {
    if (scopes?.some(requested => requested !== scope)) throw new InvalidScopeError("Unsupported scope");
  }
  function verified(token: string) {
    return opaque.test(token) ? getToken.get(digest(token), 0, now()) : undefined;
  }
  async function storageAvailable(res: Response) {
    try {
      await options.checkAccess();
      return true;
    } catch {
      res.status(503).send(page("Content storage is unavailable", `
<p>New apps cannot connect until storage access is restored. This is not a problem with your app's login.</p>
<p>Run <code>pnpm personal-web-publish status</code> in the personal-web-publish folder for details, then <code>pnpm personal-web-publish auth login</code> if the credential needs replacing.</p>`));
      return false;
    }
  }

  const provider: OAuthServerProvider = {
    clientsStore: {
      getClient(id) {
        const row = db.prepare("SELECT metadata FROM clients WHERE id = ?").get(id);
        if (row) return JSON.parse(String(row.metadata)) as OAuthClientInformationFull;
      },
      registerClient(metadata) {
        if (metadata.redirect_uris.some(uri => !loopback(uri)) || !metadata.redirect_uris.length) {
          throw new InvalidClientMetadataError("Only loopback redirect URIs are accepted");
        }
        if (metadata.token_endpoint_auth_method && metadata.token_endpoint_auth_method !== "none") {
          throw new InvalidClientMetadataError("Use token_endpoint_auth_method: none");
        }
        const info: OAuthClientInformationFull = {
          client_id: secret(), client_id_issued_at: now(), redirect_uris: metadata.redirect_uris,
          token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
        };
        db.prepare("INSERT INTO clients VALUES (?, ?)").run(info.client_id, JSON.stringify(info));
        return info;
      },
    },
    async authorize(client, params, res) {
      if (!loopback(params.redirectUri)) throw new InvalidRequestError("Invalid redirect URI");
      checkResource(params.resource);
      checkScopes(params.scopes);
      if (!opaque.test(params.codeChallenge)) throw new InvalidRequestError("Invalid S256 code challenge");
      browserHeaders(res);
      if (!await storageAvailable(res)) return;
      for (const table of ["flows", "codes", "pairings", "tokens"]) {
        db.prepare(`DELETE FROM ${table} WHERE expires <= ?`).run(now());
      }
      const flow: Flow = {
        client: client.client_id, redirect: params.redirectUri, state: params.state, challenge: params.codeChallenge,
      };
      const approval = secret();
      const browser = secret();
      db.prepare("INSERT INTO flows VALUES (?, ?, ?, ?)").run(digest(approval), digest(browser), JSON.stringify(flow), now() + pairingLifetime);
      res.cookie(cookieName, browser, { ...cookieOptions, maxAge: pairingLifetime * 1000 }).send(pairingForm(flow, approval));
    },
    async challengeForAuthorizationCode(client, code) {
      const row = opaque.test(code) && db.prepare("SELECT challenge FROM codes WHERE code = ? AND client = ? AND expires > ?")
        .get(digest(code), client.client_id, now());
      if (!row) throw new InvalidGrantError("Invalid authorization code");
      return String(row.challenge);
    },
    async exchangeAuthorizationCode(client, code, _verifier, redirect, requested) {
      checkResource(requested);
      return transaction(db, () => {
        const row = opaque.test(code) && db.prepare(`DELETE FROM codes WHERE code = ? AND client = ? AND redirect = ? AND expires > ?
          RETURNING label`).get(digest(code), client.client_id, redirect ?? "", now());
        if (!row) throw new InvalidGrantError("Invalid authorization code or redirect URI");
        // The previous grant for this label survives until its replacement succeeds.
        db.prepare("DELETE FROM grants WHERE label = ?").run(row.label!);
        return mint(db.prepare("INSERT INTO grants (label, client) VALUES (?, ?)").run(row.label!, client.client_id).lastInsertRowid);
      });
    },
    async exchangeRefreshToken(client, refresh, scopes, requested) {
      checkResource(requested);
      checkScopes(scopes);
      const tokens = opaque.test(refresh) && transaction(db, () => {
        const hash = digest(refresh);
        const row = getToken.get(hash, 1, now());
        if (!row || row.client !== client.client_id) return undefined;
        if (row.spent !== null && now() - Number(row.spent) > refreshGrace) {
          // RFC 9700: a late replay compromises the whole grant.
          db.prepare("DELETE FROM grants WHERE id = ?").run(row.grant_id!);
          return undefined;
        }
        // Parallel sessions of one app share a stored token and may refresh it at the same moment.
        db.prepare("UPDATE tokens SET spent = coalesce(spent, ?) WHERE token = ?").run(now(), hash);
        return mint(row.grant_id as number);
      });
      if (!tokens) throw new InvalidGrantError("Invalid refresh token");
      return tokens;
    },
    async verifyAccessToken(token) {
      const row = verified(token);
      if (!row) throw new InvalidTokenError("Invalid access token");
      return { token, clientId: String(row.client), scopes: [scope], expiresAt: Number(row.expires), resource };
    },
    async revokeToken(client, { token }) {
      if (opaque.test(token)) db.prepare("DELETE FROM grants WHERE client = ? AND id = (SELECT grant_id FROM tokens WHERE token = ?)")
        .run(client.client_id, digest(token));
    },
  };

  const router = express.Router();
  // Reject unsafe redirect syntax before the SDK can use it in an error response.
  router.use("/authorize", express.urlencoded({ extended: false, inflate: false }), (req, res, next) => {
    const redirect = (req.method === "POST" ? req.body : req.query)?.redirect_uri;
    if (redirect !== undefined && (typeof redirect !== "string" || !loopback(redirect))) {
      res.set("Cache-Control", "no-store").status(400).json({ error: "invalid_request" });
    } else next();
  });
  router.post(pairPath, express.urlencoded({ extended: false, limit: "2kb", inflate: false }), async (req, res) => {
    browserHeaders(res);
    const { approval, decision, code } = req.body ?? {};
    if (req.get("origin") !== issuer.origin || (decision !== "approve" && decision !== "deny")) {
      res.status(403).send("Invalid approval request.");
      return;
    }
    const cookies = req.headers.cookie?.split(/;\s*/).filter(cookie => cookie.startsWith(`${cookieName}=`));
    const browser = cookies?.length === 1 ? cookies[0]!.slice(cookieName.length + 1) : "";
    const valid = typeof approval === "string" && opaque.test(approval) && opaque.test(browser);
    const key = valid ? [digest(approval), digest(browser)] as const : undefined;
    const row = key && db.prepare("SELECT payload FROM flows WHERE approval = ? AND browser = ? AND expires > ?").get(...key, now());
    if (!key || !row) {
      res.status(400).send("This request expired. Start again from your app.");
      return;
    }
    const flow = JSON.parse(String(row.payload)) as Flow;
    if (decision === "approve" && !await storageAvailable(res)) return;
    const redirect = new URL(flow.redirect);
    // Consume the browser request and pairing code together, so neither can be replayed.
    const outcome = transaction(db, () => {
      if (!db.prepare("SELECT 1 FROM flows WHERE approval = ? AND browser = ?").get(...key)) return "expired";
      if (decision === "approve") {
        const guess = typeof code === "string" ? code.toUpperCase().replace(/[^A-Z0-9]/g, "") : "";
        const pairing = db.prepare("DELETE FROM pairings WHERE code = ? AND expires > ? RETURNING label").get(digest(guess), now());
        if (!pairing) {
          db.prepare("UPDATE pairings SET failures = failures + 1").run();
          db.prepare("DELETE FROM pairings WHERE failures >= ?").run(maxFailures);
          return "retry";
        }
        const authorization = secret();
        db.prepare("INSERT INTO codes VALUES (?, ?, ?, ?, ?, ?)")
          .run(digest(authorization), flow.client, flow.redirect, flow.challenge, pairing.label!, now() + codeLifetime);
        redirect.searchParams.set("code", authorization);
      } else redirect.searchParams.set("error", "access_denied");
      db.prepare("DELETE FROM flows WHERE approval = ?").run(key[0]);
      return "done";
    });
    if (outcome === "expired") {
      res.status(400).send("This request was already used. Start again from your app.");
      return;
    }
    if (outcome === "retry") {
      res.status(403).send(pairingForm(flow, approval, "That code is wrong, expired or already used."));
      return;
    }
    res.clearCookie(cookieName, cookieOptions);
    if (flow.state !== undefined) redirect.searchParams.set("state", flow.state);
    res.redirect(303, redirect.href);
  });
  const authOptions = { provider, issuerUrl: issuer, resourceServerUrl: resource, scopesSupported: [scope] };
  // The SDK advertises only client_secret_post for revocation; our registered clients are public.
  const metadata = {
    ...createOAuthMetadata(authOptions),
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
  };
  router.get("/.well-known/oauth-authorization-server", (_req, res) => {
    res.set({ "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" }).json(metadata);
  });
  router.use(mcpAuthRouter(authOptions));
  function authenticate(header?: string) {
    const token = header?.match(/^Bearer ([A-Za-z0-9_-]{43})$/i)?.[1];
    const row = token === undefined ? undefined : verified(token);
    return row && String(row.label);
  }
  return { router, authenticate, close: () => db.close() };
}
