import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { clients, endpoint, installSkill } from '../scripts/clients.ts';
import { findRepository, issueToken, listRepositories, signIn } from '../scripts/cloudflare.ts';
import { composeEnv, launchAgent, readState, writeState } from '../scripts/service.ts';
import { createWake } from '../scripts/wake.ts';

const port = (server: Server) => (server.address() as AddressInfo).port;

async function wake(t: TestContext, idleMs: number) {
  const reserved = createServer().listen(0, '127.0.0.1');
  await once(reserved, 'listening');
  const backendPort = port(reserved);
  reserved.close();
  await once(reserved, 'close');
  const counts = { starts: 0, stops: 0, aborted: 0 };
  let backend: Server | undefined;
  const helper = createWake({
    backendPort, idleMs, startTimeoutMs: 1500,
    async start() {
      counts.starts++;
      await delay(50);
      backend = createServer(async (req, res) => {
        if (req.url === '/slow') {
          res.once('close', () => { if (!res.writableFinished) counts.aborted++; });
          await delay(300);
          if (res.destroyed) return;
        }
        let body = '';
        for await (const chunk of req) body += chunk;
        res.end(JSON.stringify({ host: req.headers.host, authorization: req.headers.authorization, body }));
      }).listen(backendPort, '127.0.0.1');
      await once(backend, 'listening');
    },
    async stop() {
      counts.stops++;
      backend?.close();
      backend?.closeAllConnections();
      await delay(30);
    },
  }).listen(0, '127.0.0.1');
  await once(helper, 'listening');
  t.after(() => {
    for (const server of [helper, backend]) { server?.close(); server?.closeAllConnections(); }
  });
  return { counts, helper, origin: `http://127.0.0.1:${port(helper)}` };
}

test('concurrent first requests start one server and pass through unchanged', async t => {
  const { counts, origin } = await wake(t, 60_000);
  const replies = await Promise.all(Array.from({ length: 8 }, (_, index) => fetch(`${origin}/mcp`, {
    method: 'POST', body: `request ${index}`, headers: { Authorization: 'Bearer test' },
  }).then(reply => reply.json())));
  assert.deepEqual(replies[7], { host: new URL(origin).host, authorization: 'Bearer test', body: 'request 7' });
  assert.equal(counts.starts, 1);
});

test('foreign hosts and origins cannot wake the server', async t => {
  const { counts, helper, origin } = await wake(t, 60_000);
  assert.equal((await fetch(origin, { headers: { Origin: 'https://foreign.example' } })).status, 403);
  const foreign = request({ port: port(helper), host: '127.0.0.1', headers: { Host: 'foreign.example' } }).end();
  const [reply] = await once(foreign, 'response');
  reply.resume();
  assert.equal(reply.statusCode, 403);
  assert.equal(counts.starts, 0);
});

test('idle shutdown waits for active requests, then the next request restarts the server', async t => {
  const { counts, origin } = await wake(t, 100);
  assert.equal((await fetch(`${origin}/slow`)).status, 200);
  assert.equal(counts.stops, 0);
  await delay(115);
  assert.equal(counts.stops, 1);
  assert.equal((await fetch(origin)).status, 200);
  assert.equal(counts.starts, 2);
});

test('client disconnects reach the server and a failed start reports unavailable', async t => {
  const { counts, origin } = await wake(t, 60_000);
  await fetch(origin);
  await assert.rejects(fetch(`${origin}/slow`, { signal: AbortSignal.timeout(100) }));
  await delay(100);
  assert.equal(counts.aborted, 1);
  const broken = createWake({ backendPort: 1, start: () => Promise.reject(new Error('no Docker')), stop: async () => {} }).listen(0, '127.0.0.1');
  t.after(() => broken.close());
  await once(broken, 'listening');
  assert.equal((await fetch(`http://127.0.0.1:${port(broken)}`)).status, 503);
});

test('startup preferences survive redeployment and only login mode restarts with Docker', t => {
  const dir = mkdtempSync(join(tmpdir(), 'portfolio-host-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, 'state/host.json');
  assert.deepEqual(readState(file), { mode: 'login' });
  writeState({ mode: 'demand', websiteRevision: 'abc' }, file);
  assert.deepEqual(readState(file), { mode: 'demand', websiteRevision: 'abc' });
  assert.deepEqual(composeEnv('login'), { PORTFOLIO_RESTART: 'unless-stopped', PORTFOLIO_PORT: '47831' });
  assert.deepEqual(composeEnv('manual'), { PORTFOLIO_RESTART: 'no', PORTFOLIO_PORT: '47831' });
  assert.deepEqual(composeEnv('demand'), { PORTFOLIO_RESTART: 'no', PORTFOLIO_PORT: '47832' });
});

test('the LaunchAgent is a valid property list for paths with special characters', { skip: process.platform !== 'darwin' }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'portfolio-host-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, 'agent.plist');
  writeFileSync(file, launchAgent('/A & B/wake.ts', '/A & B/wake.log', '/usr/bin'));
  const plist = JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8' }));
  assert.deepEqual(plist.ProgramArguments, ['/usr/bin/env', 'node', '/A & B/wake.ts', '47831', '47832', 'personal-web-publish', 'personal-web-publish-preview']);
});

test('Cloudflare tokens cover one repository, are revoked when rejected and never appear in errors', t => {
  const dir = mkdtempSync(join(tmpdir(), 'portfolio-cf-'));
  const { PATH } = process.env;
  t.after(() => { process.env.PATH = PATH; rmSync(dir, { recursive: true, force: true }); });
  const remote = 'https://account.artifacts.cloudflare.net/git/default/content.git';
  const log = join(dir, 'log');
  writeFileSync(join(dir, 'cf'), `#!${process.execPath}
const args = process.argv.slice(2);
const command = args.join(' ');
require('node:fs').appendFileSync(${JSON.stringify(log)}, command + '\\n');
const reply = value => console.log(JSON.stringify(value));
if (command.startsWith('auth whoami')) reply({ authenticated: true, tokenValid: true });
else if (command.startsWith('artifacts namespaces list')) reply([{ namespace: 'default' }]);
else if (command.includes('repos list')) reply([
  { name: 'content', remote: ${JSON.stringify(remote)}, read_only: false },
  { name: 'mirror', remote: 'https://account.artifacts.cloudflare.net/git/default/mirror.git', read_only: true }]);
else if (command.includes('repos get content')) reply({ remote: ${JSON.stringify(remote)} });
else if (command.includes('tokens create') && args.includes('content')) reply({ id: 'token1', plaintext: 'test-secret' });
else if (command.includes('tokens create')) { reply({ plaintext: 'test-secret' }); process.exit(1); }
else if (command.includes('tokens revoke')) reply({ id: 'token1' });
else { reply({ error: { message: 'Repository not found' } }); process.exit(1); }
`);
  chmodSync(join(dir, 'cf'), 0o755);
  process.env.PATH = dir + delimiter + PATH;

  signIn();
  const repository = { namespace: 'default', name: 'content', remote };
  assert.deepEqual(listRepositories(), [repository]);
  assert.deepEqual(findRepository(remote), repository);
  assert.throws(() => findRepository(remote.replace('account', 'other')), /different account/);
  assert.throws(() => findRepository(remote.replace('content', 'missing')), /Repository not found/);

  let saved = '';
  assert.deepEqual(issueToken(repository, token => { saved = token; }), { id: 'token1', namespace: 'default' });
  assert.equal(saved, 'test-secret');
  assert.match(readFileSync(log, 'utf8'), /tokens create default --repo content --scope write --ttl 7776000/);
  assert.doesNotMatch(readFileSync(log, 'utf8'), /revoke/);
  assert.throws(() => issueToken(repository, () => { throw new Error('Cannot write'); }), /Cannot write/);
  assert.match(readFileSync(log, 'utf8'), /tokens revoke token1 --namespace default --force/);
  assert.throws(() => issueToken({ ...repository, name: 'broken' }, () => {}),
    error => !String(error).includes('test-secret') && /Cloudflare CLI/.test(String(error)));

  process.env.PATH = join(dir, 'empty');
  assert.throws(signIn, /Install the Cloudflare CLI/);
});

test('the workflow skill reaches each app\'s own folder, repairs a broken link and never replaces another skill', t => {
  const home = mkdtempSync(join(tmpdir(), 'portfolio-skill-'));
  const { HOME, CLAUDE_CONFIG_DIR } = process.env;
  t.after(() => {
    process.env.HOME = HOME;
    if (CLAUDE_CONFIG_DIR !== undefined) process.env.CLAUDE_CONFIG_DIR = CLAUDE_CONFIG_DIR;
    rmSync(home, { recursive: true });
  });
  process.env.HOME = home;
  delete process.env.CLAUDE_CONFIG_DIR;
  const claude = join(home, '.claude/skills/publish-to-website');
  const shared = join(home, '.agents/skills/publish-to-website');
  assert.deepEqual(['claude', 'codex', 'omp', 'claude'].map(installSkill), [claude, shared, shared, claude]);
  assert.match(readFileSync(join(claude, 'SKILL.md'), 'utf8'), /^---\nname: publish-to-website\n/);
  const target = readlinkSync(shared);
  unlinkSync(shared);
  symlinkSync(join(home, 'moved'), shared);
  installSkill('omp');
  assert.equal(readlinkSync(shared), target);

  unlinkSync(claude);
  mkdirSync(claude);
  writeFileSync(join(claude, 'SKILL.md'), 'mine');
  assert.throws(() => installSkill('claude'), /different skill/);
  assert.equal(readFileSync(join(claude, 'SKILL.md'), 'utf8'), 'mine');
});

test('omp registration preserves other settings, repeats safely and refuses conflicts', t => {
  const dir = mkdtempSync(join(tmpdir(), 'portfolio-omp-'));
  const { PATH } = process.env;
  t.after(() => { process.env.PATH = PATH; rmSync(dir, { recursive: true }); });
  writeFileSync(join(dir, 'omp'), `#!/bin/sh\necho '${dir}'\n`);
  chmodSync(join(dir, 'omp'), 0o755);
  process.env.PATH = `${dir}:${PATH}`;
  const file = join(dir, 'mcp.json');
  const other = { command: 'npx', args: ['server'] };
  writeFileSync(file, JSON.stringify({ $schema: 'x', mcpServers: { other } }), { mode: 0o600 });
  clients.omp!.register();
  const saved = readFileSync(file, 'utf8');
  assert.deepEqual(JSON.parse(saved), { $schema: 'x', mcpServers: { other, 'personal-web-publish': { type: 'http', url: endpoint } } });
  clients.omp!.register();
  assert.equal(readFileSync(file, 'utf8'), saved);
  for (const text of [JSON.stringify({ mcpServers: { 'personal-web-publish': { url: 'https://other.example' } } }), '{ damaged']) {
    writeFileSync(file, text);
    assert.throws(() => clients.omp!.register());
    assert.equal(readFileSync(file, 'utf8'), text);
  }
});
