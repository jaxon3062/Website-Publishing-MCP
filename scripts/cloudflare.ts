// Uses the owner's Cloudflare CLI login on the host. Only a token limited to one repository enters the container.
import { spawnSync } from 'node:child_process';

export type Repository = { namespace: string; name: string; remote: string };
/** Identifies a token for revocation; it is not a credential. */
export type TokenRef = { id: string; namespace: string };

const lifetime = 90 * 24 * 60 * 60;

function cf(args: string[]): unknown {
  const result = spawnSync('cf', [...args, '--quiet'], { encoding: 'utf8', timeout: 60_000 });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
    throw new Error('Install the Cloudflare CLI first: https://developers.cloudflare.com/cf/get-started/');
  }
  let reply: { error?: { message?: string } } | null | undefined;
  try { reply = JSON.parse(result.stdout); } catch { /* Reported below. */ }
  if (result.error || result.status !== 0) {
    // stdout may hold a new token, so repeat only the structured message.
    let message = reply?.error?.message;
    try { message ??= JSON.parse(result.stderr).error.message; } catch { /* Not every failure is structured. */ }
    throw new Error(`Cloudflare CLI: ${message ?? `\`cf ${args.slice(0, 4).join(' ')}\` failed. Run \`cf auth whoami\` to check your login.`}`);
  }
  return reply;
}

export function signIn() {
  const signedIn = () => {
    const { authenticated, tokenValid } = cf(['auth', 'whoami', '--json']) as { authenticated: boolean; tokenValid?: boolean };
    return authenticated && tokenValid !== false;
  };
  if (signedIn()) return;
  console.log('Sign in to Cloudflare to continue.');
  spawnSync('cf', ['auth', 'login'], { stdio: 'inherit' });
  if (!signedIn()) throw new Error('Cloudflare sign-in did not finish. Run `cf auth login`, then try again.');
}

export function listRepositories(): Repository[] {
  const namespaces = cf(['artifacts', 'namespaces', 'list']) as { namespace: string }[];
  return namespaces.flatMap(({ namespace }) =>
    (cf(['artifacts', 'namespaces', 'repos', 'list', '--namespace', namespace, '--limit', '100']) as
      { name: string; remote: string; read_only: boolean }[])
      .filter(repo => !repo.read_only)
      .map(({ name, remote }) => ({ namespace, name, remote })));
}

/** Resolves a saved remote and confirms this login owns it, not a same-named repository in another account. */
export function findRepository(remote: string): Repository {
  const [, namespace, name] = /\/git\/([^/]+)\/([^/]+)\.git$/.exec(remote) ?? [];
  if (!namespace || !name) throw new Error('The saved Artifacts address is invalid. Run `init` again.');
  const found = cf(['artifacts', 'namespaces', 'repos', 'get', name, '--namespace', namespace]) as { remote: string };
  if (found.remote !== remote) throw new Error('This Cloudflare login belongs to a different account than the content repository.');
  return { namespace, name, remote };
}

export function revoke({ id, namespace }: TokenRef) {
  for (let attempt = 0; ; attempt++) {
    try {
      cf(['artifacts', 'namespaces', 'tokens', 'revoke', id, '--namespace', namespace, '--force']);
      return;
    } catch (error) {
      // Cloudflare may not find a token until about a second after creating it.
      if (attempt === 2) {
        console.error(`Could not revoke token ${id}: ${(error as Error).message}`);
        return;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
    }
  }
}

/** Creates a write token for one repository and hands it to `save`, which must verify it. A rejected token is revoked. */
export function issueToken({ namespace, name }: Repository, save: (token: string) => void): TokenRef {
  const { id, plaintext } = cf(['artifacts', 'namespaces', 'tokens', 'create', namespace,
    '--repo', name, '--scope', 'write', '--ttl', String(lifetime)]) as { id: string; plaintext: string };
  const issued = { id, namespace };
  try { save(plaintext); } catch (error) {
    revoke(issued);
    throw error;
  }
  return issued;
}
