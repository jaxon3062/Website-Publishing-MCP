import { readFile, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { Failure } from './process.ts';

export const recovery = 'Your MCP login is still valid; do not sign in again. The owner must restore storage access with ' +
  '`pnpm personal-web-publish auth login` in the personal-web-publish folder.';

/** Holds unfinished work. The website never reads it. */
export const draftsBranch = 'drafts';

const branch = z.string().max(200)
  .regex(/^[\w-]+(?:[./][\w-]+)*$/, 'Use a plain branch name such as publish.')
  .refine(name => !name.startsWith('-') && !/\.lock(?:\/|$)/.test(name), 'Use a plain branch name such as publish.')
  .refine(name => name.split('/')[0]!.toLowerCase() !== draftsBranch, 'The drafts branch is reserved for unfinished work.');

const remotes = {
  github: /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[\w.-]+\.git$/,
  artifacts: /^https:\/\/[a-z0-9]+\.artifacts\.cloudflare\.net\/git\/[\w.-]+\/[\w.-]+\.git$/,
};

export const storageSchema = z.discriminatedUnion('provider', [
  z.strictObject({ provider: z.literal('local'), branch }),
  z.strictObject({
    provider: z.literal('github'), branch,
    remote: z.string().regex(remotes.github, 'Use https://github.com/<owner>/<repository>.git'),
    token: z.string().regex(/^github_pat_\w+$/, 'Use a fine-grained GitHub token (github_pat_…) limited to the content repository.'),
  }),
  z.strictObject({
    provider: z.literal('artifacts'), branch,
    remote: z.string().regex(remotes.artifacts, 'Use the credential-free Artifacts HTTPS Git URL.'),
    token: z.string().regex(/^[!-~]+$/, 'Use an Artifacts repository write token.'),
  }),
]);
export type StorageConfig = z.infer<typeof storageSchema>;
export type Storage = { provider: StorageConfig['provider']; branch: string; remote?: string; token?: string };

/** Artifacts tokens carry their expiry. Milliseconds since the epoch, or undefined if the token does not say. */
export function tokenExpiry(token = '') {
  const seconds = /[?&]expires=(\d+)(?:&|$)/.exec(token)?.[1];
  return seconds ? Number(seconds) * 1000 : undefined;
}

/** Git environment that sends the credential to exactly this remote. It never appears in argv or Git config files. */
export function credentials({ provider, remote, token }: Storage): NodeJS.ProcessEnv {
  if (!token) return {};
  const expires = tokenExpiry(token);
  if (expires && expires <= Date.now()) {
    throw new Failure('STORAGE_AUTH', `The content repository credential expired. ${recovery}`);
  }
  const authorization = provider === 'github'
    ? 'Basic ' + Buffer.from(`x-access-token:${token}`).toString('base64')
    : `Bearer ${token}`;
  return {
    GIT_ALLOW_PROTOCOL: 'https', GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `http.${remote}.extraHeader`, GIT_CONFIG_VALUE_0: `Authorization: ${authorization}`,
  };
}

const file = (stateDir: string) => join(stateDir, 'storage.json');

/** Missing or damaged configuration locks publishing; it never falls back to local storage. */
export async function readStorage(stateDir: string): Promise<StorageConfig> {
  let text: string;
  try { text = await readFile(file(stateDir), 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    throw new Failure('STORAGE_LOCKED', 'Content storage is not set up. The owner must run `pnpm personal-web-publish init` in the personal-web-publish folder.');
  }
  try { return storageSchema.parse(JSON.parse(text)); } catch {
    throw new Failure('STORAGE_LOCKED', 'Content storage settings are damaged. The owner must run `pnpm personal-web-publish init` again.');
  }
}

export async function writeStorage(stateDir: string, config: StorageConfig) {
  const temporary = `${file(stateDir)}.${process.pid}`;
  await writeFile(temporary, JSON.stringify(config), { mode: 0o600 });
  await rename(temporary, file(stateDir));
}

export function runtime() {
  return {
    stateDir: resolve(process.env.STATE_DIR ?? resolve(import.meta.dirname, '../.state')),
    website: resolve(process.env.WEBSITE_DIR ?? resolve(import.meta.dirname, '../../portfolio-website')),
    repo: resolve(process.env.CONTENT_REPO ?? resolve(import.meta.dirname, '../../portfolio-content')),
    websiteRevision: process.env.WEBSITE_REVISION ?? 'development',
  };
}
