#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { availableClients, clients, endpoint } from './clients.ts';
import { admin, applyMode, build, container, modes, readState, run, status, writeState, type Mode } from './service.ts';

const root = resolve(import.meta.dirname, '..');
const content = resolve(root, process.env.CONTENT_REPO ?? '../portfolio-content');
const website = resolve(root, process.env.WEBSITE_DIR ?? '../portfolio-website');

const usage = `Usage: pnpm portfolio-mcp <command>

  init                       Choose storage, startup mode and apps
  auth login                 Replace the storage credential
  pair <app>                 Print a one-time code for connecting an app
  connect <claude|codex|omp> Register an installed app and sign it in
  clients                    List connected apps
  revoke <app>               Disconnect an app
  mode <login|manual|demand> Change how the server starts
  start | stop | status      Control or inspect the server
  deploy                     Rebuild and restart in the saved mode`;

async function ask(question: string, options: { secret?: boolean; fallback?: string } = {}) {
  if (!process.stdin.isTTY) throw new Error('Run this command in an interactive terminal.');
  let muted = false;
  const output = new Writable({ write(chunk, _encoding, done) { if (!muted) process.stdout.write(chunk); done(); } });
  const prompt = createInterface({ input: process.stdin, output, terminal: true });
  try {
    const answer = prompt.question(`${question}${options.fallback ? ` [${options.fallback}]` : ''}: `);
    muted = Boolean(options.secret);
    return (await answer).trim() || options.fallback || '';
  } finally {
    prompt.close();
    if (options.secret) process.stdout.write('\n');
  }
}

async function choose<T extends string>(question: string, choices: Record<T, string>, fallback: T): Promise<T> {
  const names = Object.keys(choices) as T[];
  console.log(`\n${question}`);
  names.forEach((name, index) => console.log(`  ${index + 1}. ${choices[name]}`));
  for (;;) {
    const answer = await ask('Choice', { fallback: String(names.indexOf(fallback) + 1) });
    const choice = names[Number(answer) - 1];
    if (choice) return choice;
  }
}

function git(cwd: string, ...args: string[]) {
  return spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
}

/** Creates a checkout only where nothing exists; never changes an existing one. */
function prepareCheckout(branch: string) {
  if (!existsSync(content) || readdirSync(content).length === 0) {
    run('git', ['init', '--quiet', `--initial-branch=${branch}`, content]);
    return;
  }
  if (git(content, 'rev-parse', '--show-prefix').stdout !== '\n' || !existsSync(resolve(content, '.git'))) {
    throw new Error(`${content} exists but is not its own Git repository. Move its files first.`);
  }
  const current = git(content, 'symbolic-ref', '--short', 'HEAD').stdout.trim();
  if (current !== branch) throw new Error(`${content} is on "${current}", not "${branch}". Switch it yourself, then run setup again.`);
}

function websiteCommit() {
  const revision = git(website, 'rev-parse', '--verify', 'HEAD^{commit}').stdout?.trim();
  if (!revision || git(website, 'cat-file', '-e', `${revision}:scripts/content-contract.mjs`).status !== 0) {
    throw new Error('Remote publishing needs a committed website validator. Commit portfolio-website first.');
  }
  return revision;
}

async function connectStorage(settings: { provider: string; branch: string; remote?: string }) {
  for (;;) {
    const token = settings.provider === 'local' ? undefined : await ask('Token (hidden)', { secret: true });
    try {
      admin(['connect-storage'], JSON.stringify({ ...settings, token }));
      console.log(settings.provider === 'local' ? 'Local storage is ready.'
        : 'Read and write access confirmed; nothing was published. Branch rules can still reject a later push.');
      return;
    } catch (error) {
      if (settings.provider === 'local') throw error;
      console.error(`\n${(error as Error).message}\nThe previous settings are unchanged.`);
      if ((await ask('Try another token? y/n', { fallback: 'y' })).toLowerCase() !== 'y') throw new Error('Storage was not connected.');
    }
  }
}

function pair(app: string) {
  const { code } = admin(['pair', app]);
  console.log(`\nPairing code for ${app}: ${code}\nValid for 10 minutes, one use. Enter it on the page your app opens.`);
}

function connectApp(app: string) {
  const client = clients[app];
  if (!client) throw new Error(`Choose ${Object.keys(clients).join(', ')}. Other apps: add ${endpoint} as an HTTP server, then run \`pair <app>\`.`);
  client.register();
  pair(app);
  if (!client.login) console.log(`Finish ${client.hint}`);
  else if (!client.login()) console.log(`Sign-in did not finish. Retry with: ${client.hint}`);
}

const guides: Record<string, string> = {
  github: `
Create a fine-grained token at https://github.com/settings/personal-access-tokens/new
  Repository access: only the content repository. Permissions: Contents, read and write.
GitHub stores your content but does not update the website, which reads Cloudflare Artifacts.`,
  artifacts: `
Create a write token for the content repository only:
  https://developers.cloudflare.com/artifacts/guides/authentication/`,
};

async function init() {
  const provider = await choose<'local' | 'artifacts' | 'github'>('Where should content be stored?', {
    local: 'This computer only (Git)', artifacts: 'Cloudflare Artifacts (the website reads this)', github: 'GitHub repository',
  }, 'local');
  let remote: string | undefined;
  if (provider !== 'local') {
    console.log('Use an existing repository. It may be empty.');
    const answer = await ask(provider === 'github' ? 'Repository (owner/name)' : 'Artifacts HTTPS Git URL');
    remote = provider === 'github' && /^[\w-]+\/[\w.-]+$/.test(answer) ? `https://github.com/${answer.replace(/\.git$/, '')}.git` : answer;
  }
  const branch = await ask('Branch', { fallback: 'publish' });
  const mode = await choose<Mode>('When should the server run?', {
    login: 'Whenever Docker runs (start Docker at login)', manual: 'Only when I start it',
    ...(process.platform === 'darwin' && { demand: 'On demand: a small login helper starts it and stops it after 15 idle minutes' }),
  } as Record<Mode, string>, readState().mode);

  prepareCheckout(branch);
  const websiteRevision = provider === 'local' ? undefined : websiteCommit();
  build(websiteRevision);
  if (guides[provider]) console.log(guides[provider]);
  await connectStorage({ provider, branch, remote });
  writeState({ mode: readState().mode, websiteRevision });
  applyMode(mode);

  for (const app of availableClients()) {
    if ((await ask(`\nConnect ${app} for all projects? y/n`, { fallback: 'n' })).toLowerCase() === 'y') {
      try { connectApp(app); } catch (error) { console.error((error as Error).message); }
    }
  }
  console.log(`\nReady: ${endpoint}\nConnect more apps with \`pnpm portfolio-mcp connect\` or \`pair\`.`);
}

async function main([command, argument, ...extra]: string[]) {
  const required = () => {
    if (!argument || extra.length) throw new Error(usage);
    return argument;
  };
  switch (command) {
    case 'init': return init();
    case 'auth': {
      if (required() !== 'login') throw new Error(usage);
      const { provider, branch, remote } = admin(['storage']) as { provider: string; branch: string; remote?: string };
      if (provider === 'local') return console.log('Local storage needs no credential. Run `init` to connect a remote.');
      console.log(`${remote} (${branch})${guides[provider]}`);
      return connectStorage({ provider, branch, remote });
    }
    case 'pair': return pair(required());
    case 'connect': return connectApp(required());
    case 'clients': {
      const labels = admin(['clients']).clients as string[];
      return console.log(labels.join('\n') || 'No apps connected.');
    }
    case 'revoke': return console.log(admin(['revoke', required()]).revoked ? 'Disconnected.' : 'No such app.');
    case 'mode': {
      const mode = modes.find(name => name === required());
      if (!mode) throw new Error(usage);
      return applyMode(mode);
    }
    case 'deploy':
      build(readState().websiteRevision);
      return applyMode(readState().mode);
    case 'start': case 'stop': run('docker', [command, container]); return;
    case 'status':
      console.log(`Container: ${status()}\nStartup: ${readState().mode}\nEndpoint: ${endpoint}`);
      admin(['check']);
      return console.log('Content storage: available');
    default: throw new Error(usage);
  }
}

try { await main(process.argv.slice(2)); } catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
