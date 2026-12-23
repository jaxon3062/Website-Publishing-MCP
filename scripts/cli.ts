#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { availableClients, clients, endpoint, installSkill } from './clients.ts';
import { findRepository, issueToken, listRepositories, revoke, signIn, type Repository } from './cloudflare.ts';
import { admin, applyMode, build, container, modes, readState, run, status, writeState, type Mode } from './service.ts';

const root = resolve(import.meta.dirname, '..');
const content = resolve(root, process.env.CONTENT_REPO ?? '../portfolio-content');
const website = resolve(root, process.env.WEBSITE_DIR ?? '../portfolio-website');

const usage = `Usage: pnpm personal-web-publish <command>

  init                       Choose storage, startup mode and apps
  auth login                 Renew or replace the storage credential
  pair <app>                 Print a one-time code for connecting an app
  connect <claude|codex|omp> Register an installed app, add the workflow skill and sign it in
  skill <claude|codex|omp>   Add only the workflow skill to an app
  clients                    List connected apps
  revoke <app>               Disconnect an app
  mode <login|manual|demand> Change how the server starts
  start | stop | status      Control or inspect the server
  deploy                     Rebuild from the current website commit and restart in the saved mode`;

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

/** Once other storage is saved, the previous Cloudflare token has no use. */
function retireToken() {
  const { artifactsToken, ...state } = readState();
  if (!artifactsToken) return;
  revoke(artifactsToken);
  writeState(state);
}

function connectArtifacts(repository: Repository, branch: string) {
  const artifactsToken = issueToken(repository, token => {
    admin(['connect-storage'], JSON.stringify({ provider: 'artifacts', branch, remote: repository.remote, token }));
  });
  retireToken();
  writeState({ ...readState(), artifactsToken });
  console.log(`Read and write access to ${repository.namespace}/${repository.name} confirmed; nothing was published.
The token lasts 90 days. Renew it with \`pnpm personal-web-publish auth login\`.`);
}

async function connectStorage(settings: { provider: string; branch: string; remote?: string }) {
  for (;;) {
    const token = settings.provider === 'local' ? undefined : await ask('Token (hidden)', { secret: true });
    try {
      admin(['connect-storage'], JSON.stringify({ ...settings, token }));
      console.log(settings.provider === 'local' ? 'Local storage is ready.'
        : 'Read and write access confirmed; nothing was published. Branch rules can still reject a later push.');
      retireToken();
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

function supported(app: string) {
  const client = clients[app];
  if (!client) throw new Error(`Choose ${Object.keys(clients).join(', ')}. Other apps: add ${endpoint} as an HTTP server, then run \`pair <app>\`.`);
  return client;
}

function addSkill(app: string) {
  supported(app);
  console.log(`Workflow skill: ${installSkill(app)}`);
}

function connectApp(app: string) {
  const client = supported(app);
  client.register();
  // The tools work without the skill, so a name clash should not stop the sign-in.
  try { addSkill(app); } catch (error) { console.error((error as Error).message); }
  pair(app);
  if (!client.login) console.log(`Finish ${client.hint}`);
  else if (!client.login()) console.log(`Sign-in did not finish. Retry with: ${client.hint}`);
}

const githubGuide = `
Create a fine-grained token at https://github.com/settings/personal-access-tokens/new
  Repository access: only the content repository. Permissions: Contents, read and write.
GitHub stores your content but does not update the website, which reads Cloudflare Artifacts.`;

async function chooseRepository(): Promise<Repository> {
  signIn();
  const repositories = listRepositories();
  const [first] = repositories;
  if (!first) throw new Error('This Cloudflare account has no writable Artifacts repository. Create one, then run setup again.');
  const remote = await choose('Which Artifacts repository?',
    Object.fromEntries(repositories.map(repo => [repo.remote, `${repo.namespace}/${repo.name}`])), first.remote);
  return repositories.find(repo => repo.remote === remote)!;
}

async function init() {
  const provider = await choose<'local' | 'artifacts' | 'github'>('Where should content be stored?', {
    local: 'This computer only (Git)', artifacts: 'Cloudflare Artifacts (the website reads this)', github: 'GitHub repository',
  }, 'local');
  const repository = provider === 'artifacts' ? await chooseRepository() : undefined;
  let remote: string | undefined;
  if (provider === 'github') {
    const answer = await ask('Existing repository (owner/name)');
    remote = /^[\w-]+\/[\w.-]+$/.test(answer) ? `https://github.com/${answer.replace(/\.git$/, '')}.git` : answer;
  }
  const branch = await ask('Branch', { fallback: 'publish' });
  const mode = await choose<Mode>('When should the server run?', {
    login: 'Whenever Docker runs (start Docker at login)', manual: 'Only when I start it',
    ...(process.platform === 'darwin' && { demand: 'On demand: a small login helper starts it and stops it after 15 idle minutes' }),
  } as Record<Mode, string>, readState().mode);

  prepareCheckout(branch);
  const websiteRevision = provider === 'local' ? undefined : websiteCommit();
  build(websiteRevision);
  if (repository) connectArtifacts(repository, branch);
  else {
    if (provider === 'github') console.log(githubGuide);
    await connectStorage({ provider, branch, remote });
  }
  writeState({ ...readState(), websiteRevision });
  applyMode(mode);

  for (const app of availableClients()) {
    if ((await ask(`\nConnect ${app} for all projects? y/n`, { fallback: 'n' })).toLowerCase() === 'y') {
      try { connectApp(app); } catch (error) { console.error((error as Error).message); }
    }
  }
  console.log(`\nReady: ${endpoint}\nConnect more apps with \`pnpm personal-web-publish connect\` or \`pair\`.`);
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
      console.log(`${remote} (${branch})`);
      if (provider === 'artifacts') {
        signIn();
        return connectArtifacts(findRepository(remote!), branch);
      }
      console.log(githubGuide);
      return connectStorage({ provider, branch, remote });
    }
    case 'pair': return pair(required());
    case 'connect': return connectApp(required());
    case 'skill': return addSkill(required());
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
    case 'deploy': {
      // Remote publishing stays pinned to a commit; deploying moves the pin to the website's current one.
      const websiteRevision = readState().websiteRevision && websiteCommit();
      build(websiteRevision);
      writeState({ ...readState(), websiteRevision });
      applyMode(readState().mode);
      return console.log(`Entry rules and previews: portfolio-website ${websiteRevision?.slice(0, 7) ?? 'working files'}`);
    }
    case 'start': case 'stop': run('docker', [command, container]); return;
    case 'status': {
      console.log(`Container: ${status()}\nStartup: ${readState().mode}\nEndpoint: ${endpoint}`);
      const { expires } = admin(['check']) as { expires?: number };
      return console.log(`Content storage: available${expires ? `; credential expires ${new Date(expires).toLocaleDateString()}` : ''}`);
    }
    default: throw new Error(usage);
  }
}

try { await main(process.argv.slice(2)); } catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
