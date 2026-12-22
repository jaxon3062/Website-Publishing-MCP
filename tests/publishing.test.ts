import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { endpoint } from '../src/server.ts';
import { issueOAuthToken, refreshOAuthToken, revokeOAuthToken, startPairing } from './oauth.test.ts';
import { createPublisher } from '../src/publisher.ts';
import { readStorage, storageSchema, writeStorage, type Storage } from '../src/storage.ts';

const website = resolve(import.meta.dirname, '../../portfolio-website');
const identity = { section: 'projects', slug: 'test-project' };
const entry = {
  status: 'published', card: { title: 'Test', summary: 'An isolated test.' },
  fields: { type: 'Tool', area: 'Testing' }, blocks: [{ type: 'markdown', text: '## Evidence\n\nA test.' }],
};
const create = { ...identity, action: 'create', expectedVersion: null, entry };

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null' } }).trim();
}

const local = (remote?: string) => async (): Promise<Storage> => ({ provider: 'local', branch: 'publish', remote });

async function setup(t: TestContext, push = false) {
  const dir = await mkdtemp(join(tmpdir(), 'portfolio mcp test '));
  const repo = join(dir, 'content');
  const stateDir = join(dir, 'auth');
  await mkdir(stateDir);
  const remote = join(dir, 'remote.git');
  git(dir, 'init', '-q', '-b', 'publish', repo);
  if (push) git(dir, 'init', '-q', '--bare', '-b', 'publish', remote);
  const server = endpoint({ repo, website, storage: local(push ? remote : undefined) }, stateDir);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const clients: Client[] = [];
  t.after(async () => {
    await Promise.all(clients.map(client => client.close()));
    server.close();
    server.closeAllConnections();
    await rm(dir, { recursive: true, force: true });
  });
  const address = server.address();
  assert(address && typeof address !== 'string');
  const url = new URL(`http://127.0.0.1:${address.port}/mcp`);
  async function connect(name: string) {
    const grant = await issueOAuthToken(url.origin, stateDir, name);
    const headers = { Authorization: 'Bearer ' + grant.access_token };
    const client = new Client({ name, version: '1' });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }));
    async function call(tool: string, args: Record<string, unknown> = {}, error?: string) {
      const result = await client.callTool({ name: tool, arguments: args });
      const content = result.content as { text: string }[];
      const text = content[0]!.text;
      assert.equal(Boolean(result.isError), Boolean(error), `${tool}: ${text.slice(0, 500)}`);
      const data = JSON.parse(text);
      if (error) assert.equal(data.errors[0].code, error, text);
      return data;
    }
    return { call, headers, client, grant };
  }
  return { connect, repo, remote, url, dir, stateDir };
}

test('two workspaces can publish, but a revoked credential stops working immediately', async t => {
  const { connect, url } = await setup(t);
  const a = await connect('research');
  const b = await connect('engineering');
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { headers: { ...a.headers, Origin: 'https://other.invalid' } })).status, 403);
  const wrong = a.headers.Authorization.slice(0, -1) + (a.headers.Authorization.endsWith('a') ? 'b' : 'a');
  assert.equal((await fetch(url, { headers: { Authorization: wrong } })).status, 401);
  const revoked = await revokeOAuthToken(url.origin, a.grant.clientId, a.grant.access_token);
  assert.equal(revoked.status, 200);
  assert.equal((await fetch(url, { headers: a.headers })).status, 401);
  const guide = await b.call('get_guide', { section: 'projects' });
  assert.deepEqual(guide.sections, ['projects']);
  assert(guide.style.length && guide.schemas.projects && guide.examples.projects);
  assert.equal(guide.mcp.plan, 'apply_change');
});

test('uses the real website guide, validates all five sections and publishes interactive content', async t => {
  const { connect, repo } = await setup(t);
  const { call } = await connect('author');
  const guide = await call('get_guide');
  for (const section of ['projects', 'research', 'writing', 'playground', 'about']) {
    const sample = guide.examples[section];
    const change = { ...create, section, slug: section === 'about' ? 'index' : 'demo', entry: sample };
    assert.equal((await call('validate_change', change)).valid, true);
    const saved = await call('apply_change', change);
    assert.equal(saved.delivery, 'local-only');
    const page = await call('read_entry', { section, slug: change.slug });
    assert.equal(page.version, saved.version);
    assert.deepEqual(page.entry.blocks, sample.blocks);
    assert.equal(git(repo, 'rev-parse', 'HEAD'), saved.revision);
  }
  const app = guide.examples.playground.blocks[0];
  assert.equal(app.type, 'app');
  assert(app.js);
  const list = await call('list_entries');
  assert.equal(list.entries.length, 5);
  const bad = { ...entry, blocks: [{ ...app, apiIds: ['not-approved'] }] };
  await call('apply_change', { ...create, entry: bad }, 'FORBIDDEN');
  await call('apply_change', { ...create, entry: { ...entry, fields: {} } }, 'INVALID');
  assert.equal(git(repo, 'rev-parse', 'HEAD'), list.revision);
});

test('concurrent replacements, stale deletes, asset cleanup and dirty checkout protection', async t => {
  const { connect, repo } = await setup(t);
  const a = await connect('first');
  const b = await connect('second');
  const image = { path: 'images/dot.gif', base64: 'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==' };
  const illustrated = { ...entry, assets: [image], blocks: [{ type: 'markdown', text: '![dot](assets/images/dot.gif)' }] };
  const saved = await a.call('apply_change', { ...create, entry: illustrated });
  await b.call('apply_change', create, 'CONFLICT');
  const current = await b.call('read_entry', identity);
  assert.equal(current.entry.assets[0].path, image.path);
  assert(!('base64' in current.entry.assets[0]));
  assert.deepEqual((await b.call('read_entry', { ...identity, includeAssetBytes: true })).entry.assets, [image]);
  const change = { ...create, action: 'update', expectedVersion: current.version };
  const results = await Promise.all([a, b].map(({ client }, index) => client.callTool({
    name: 'apply_change', arguments: { ...change, entry: { ...entry, card: { ...entry.card, title: `Title ${index}` } } },
  })));
  assert.equal(results.filter(r => r.isError).length, 1);
  const failure = results.find(r => r.isError)!.content as { text: string }[];
  assert.equal(JSON.parse(failure[0]!.text).errors[0].code, 'CONFLICT');
  const changed = await a.call('read_entry', identity);
  assert.notEqual(changed.version, saved.version);
  assert.deepEqual(changed.entry.assets, []);
  const remove = { ...identity, action: 'delete', expectedVersion: saved.version };
  await b.call('apply_change', remove, 'CONFLICT');
  await b.call('apply_change', { ...remove, expectedVersion: changed.version });
  await a.call('read_entry', identity, 'NOT_FOUND');
  assert.equal(git(repo, 'ls-tree', '-r', 'HEAD'), '');
  assert.match(git(repo, 'show', `${saved.revision}:projects/test-project/entry.json`), /dot\.gif/);
  await writeFile(join(repo, 'unrelated'), 'mine');
  await a.call('apply_change', create, 'CHECKOUT');
  assert.equal(await readFile(join(repo, 'unrelated'), 'utf8'), 'mine');
  assert.deepEqual((await a.call('list_entries')).entries, []);
});

test('pushes to a real Git remote, pulls other authors’ updates and preserves inbound references', async t => {
  const { connect, repo, remote, dir } = await setup(t, true);
  const { call } = await connect('engineering');
  const first = await call('apply_change', create);
  assert.equal(first.delivery, 'pushed');
  assert.equal(git(repo, 'log', '-1', '--format=%an'), 'engineering');
  assert.equal(git(remote, 'rev-parse', 'HEAD'), first.revision);
  const other = join(dir, 'second checkout');
  git(dir, 'init', '-q', '-b', 'publish', other);
  const second = createPublisher({ repo: other, website, storage: local(remote) });
  await second.query({ op: 'plan', mutation: {
    section: 'writing', slug: 'note', expectedVersion: null, action: 'create',
    entry: { ...entry, fields: { category: 'Test', related: ['projects/test-project'] } },
  } }, 'writer');
  await call('apply_change', { ...identity, action: 'delete', expectedVersion: first.version }, 'INVALID');
  assert.equal((await call('list_entries')).entries.length, 2);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), git(remote, 'rev-parse', 'HEAD'));
  git(remote, 'config', 'receive.denyDeletes', 'true');
  git(remote, 'config', 'receive.hideRefs', 'refs/heads/publish');
  await call('apply_change', { ...create, slug: 'push-fails' }, 'PUSH_FAILED');
  assert.equal(git(repo, 'rev-parse', 'HEAD'), git(remote, 'rev-parse', 'HEAD'));
});

test('rejects foreign Host and oversized fixed-length and chunked requests', async t => {
  const { connect, url } = await setup(t);
  const { headers } = await connect('security');
  async function post(extra: Record<string, string>, bytes: number) {
    const req = request(url, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', ...extra } });
    const response = once(req, 'response');
    req.end(Buffer.alloc(bytes, 32));
    const [res] = await response;
    res.resume();
    return res.statusCode;
  }
  const size = 16 * 1024 * 1024 + 1;
  assert.equal(await post({ Host: 'untrusted.invalid' }, 0), 403);
  assert.equal(await post({ 'Content-Length': String(size) }, 0), 413);
  assert.equal(await post({ 'Transfer-Encoding': 'chunked' }, size), 413);
});

// Build manual content snapshots independently of the publisher to exercise recovery.
function snapshot(repo: string) {
  git(repo, 'add', '-f', '-A');
  const parent = git(repo, 'branch', '--show-current');
  const head = git(repo, 'branch', '--list', parent);
  const tree = git(repo, 'write-tree');
  const oid = git(repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost',
    'commit-tree', tree, ...(head ? ['-p', 'HEAD'] : []), '-m', 'Manual content snapshot');
  git(repo, 'update-ref', 'HEAD', oid);
}

// A real one-pixel GIF with a large comment extension, not a truncated header.
function gif(bytes: number) {
  const pixel = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
  const image = Buffer.alloc(bytes, 65);
  let pos = pixel.copy(image, 0, 0, pixel.length - 1);
  image[pos++] = 0x21;
  image[pos++] = 0xfe;
  while (pos < bytes - 2) {
    const available = bytes - 2 - pos;
    const length = available === 257 ? 254 : Math.min(255, available - 1);
    image[pos] = length;
    pos += length + 1;
  }
  image[pos] = 0;
  image[pos + 1] = 0x3b;
  return image.toString('base64');
}

test('large ignored image survives publishing, hash-only edits and case-only rename rejection', async t => {
  const { repo, connect } = await setup(t);
  await writeFile(join(repo, '.gitignore'), '*.gif\n');
  snapshot(repo);
  git(repo, 'config', 'core.ignorecase', 'true');
  const { call } = await connect('assets');
  const image = { path: 'Dot.gif', base64: gif(1100000) };
  const illustrated = { ...entry, assets: [image] };
  const first = await call('apply_change', { ...create, entry: illustrated });
  const read = await call('read_entry', identity);
  assert.equal(read.version, first.version);
  assert.equal(read.entry.assets[0].size, 1100000);
  assert.equal(read.entry.assets[0].sha256.length, 64);
  const update = { ...create, action: 'update', expectedVersion: read.version };
  await call('apply_change', { ...update, entry: { ...entry, assets: [{ ...image, path: 'dot.gif' }] } }, 'INVALID');
  const edited = { ...read.entry, card: { ...entry.card, title: 'Revised' } };
  const next = await call('apply_change', { ...update, entry: edited });
  assert.notEqual(next.version, first.version);
  assert.equal(git(repo, 'cat-file', '-s', 'HEAD:projects/test-project/assets/Dot.gif'), '1100000');
  const actual = await call('read_entry', { ...identity, includeAssetBytes: true });
  assert.deepEqual(actual.entry.assets, [image]);
});

test('a bad entry is discoverable and repairable without hiding valid content', async t => {
  const { repo, connect } = await setup(t);
  const { call } = await connect('repair');
  await call('apply_change', create);
  const broken = join(repo, 'writing', 'broken');
  await mkdir(broken, { recursive: true });
  await writeFile(join(broken, 'entry.json'), '{not JSON');
  snapshot(repo);
  const { entries } = await call('list_entries');
  const bad = entries.find((item: { slug: string }) => item.slug === 'broken');
  assert(bad.errors.length);
  assert.deepEqual((await call('read_entry', identity)).entry.card, entry.card);
  const read = await call('read_entry', { section: 'writing', slug: 'broken' });
  assert.equal(read.version, bad.version);
  await call('apply_change', { action: 'delete', section: 'writing', slug: 'broken', expectedVersion: bad.version });
  assert.deepEqual((await call('list_entries')).entries.map((e: { slug: string }) => e.slug), [identity.slug]);
});

test('aggregate snapshot budget includes drafts; oversized writes leave the head intact', async t => {
  const { repo, connect } = await setup(t);
  const { call } = await connect('budget');
  const bytes = gif(3300000);
  const draft = { ...entry, status: 'draft', assets: [{ path: 'one.gif', base64: bytes }, { path: 'two.gif', base64: bytes }] };
  const first = await call('apply_change', { ...create, entry: draft });
  await call('apply_change', { ...create, slug: 'second', entry: draft }, 'LIMIT');
  assert.equal(git(repo, 'rev-parse', 'HEAD'), first.revision);
});

test('OS metadata and unrelated executables do not block writes; content symlinks are refused', async t => {
  const { repo, connect } = await setup(t);
  const { call } = await connect('modes');
  await writeFile(join(repo, 'ci.sh'), '#!/bin/sh\n', { mode: 0o755 });
  snapshot(repo);
  await writeFile(join(repo, '.DS_Store'), 'finder');
  await call('apply_change', create);
  assert.equal(await readFile(join(repo, '.DS_Store'), 'utf8'), 'finder');
  await symlink('../../ci.sh', join(repo, 'projects', 'test-project', 'unsafe'));
  snapshot(repo);
  await call('list_entries', {}, 'CHECKOUT');
});

test('malformed website plans cannot escape entry paths or write Git metadata', async t => {
  const { repo, dir } = await setup(t);
  const scripts = join(dir, 'scripts');
  await mkdir(scripts);
  const publisher = createPublisher({ repo, website: dir, storage: local() });
  for (const path of ['projects/test-project/../other', 'projects/test-project/.git/config', '../outside']) {
    const reply = { v: 1, ok: true, data: { baseVersion: null, puts: [{ path, base64: 'YQ==' }], deletes: [] } };
    await writeFile(join(scripts, 'content-contract.mjs'), `process.stdin.resume();console.log(${JSON.stringify(JSON.stringify(reply))})`);
    await assert.rejects(publisher.query({ op: 'plan', mutation: { ...create, action: 'create' } }, 'owner'),
      /Unexpected path in the content entry/);
  }
  assert.equal(git(repo, 'branch', '--list'), '');
});

test('validation refuses missing asset links and overlong filenames before writing', async t => {
  const { connect } = await setup(t);
  const { call } = await connect('paths');
  const missing = { ...entry, blocks: [{ type: 'markdown', text: '[missing](assets/none.png)' }] };
  await call('validate_change', { ...create, entry: missing }, 'INVALID');
  const tooLong = { ...entry, assets: [{ path: 'x'.repeat(252) + '.gif', base64: gif(100) }] };
  await call('validate_change', { ...create, entry: tooLong }, 'LIMIT');
  assert.deepEqual((await call('list_entries')).entries, []);
});

test('an index attribute that rewrites image bytes fails before advancing the branch', async t => {
  const { repo, connect } = await setup(t);
  const { call } = await connect('attributes');
  await writeFile(join(repo, '.git', 'info', 'attributes'), '*.gif text\n');
  await writeFile(join(repo, 'marker'), 'Initial state\n');
  snapshot(repo);
  const original = git(repo, 'rev-parse', 'HEAD');
  const bytes = Buffer.from(gif(100), 'base64');
  bytes.write('\r\n', 45);
  const assets = [{ path: 'image.gif', base64: bytes.toString('base64') }];
  await call('apply_change', { ...create, entry: { ...entry, assets } }, 'CONTRACT');
  assert.equal(git(repo, 'rev-parse', 'HEAD'), original);
});

const failsWith = (code: string) => (error: { errors?: { code: string }[] }) => error.errors?.[0]?.code === code;

test('missing, damaged, unpinned and expired storage settings lock every content operation', async t => {
  const { repo, stateDir } = await setup(t);
  const storage = () => readStorage(stateDir);
  const publisher = createPublisher({ repo, website, storage, websiteRevision: 'a'.repeat(40) });
  await assert.rejects(publisher.query({ op: 'list' }, 'owner'), failsWith('STORAGE_LOCKED'));
  await writeFile(join(stateDir, 'storage.json'), '{"provider":"local"');
  await assert.rejects(publisher.query({ op: 'list' }, 'owner'), failsWith('STORAGE_LOCKED'));
  await writeStorage(stateDir, {
    provider: 'artifacts', branch: 'publish', remote: 'https://example.artifacts.cloudflare.net/git/test/test.git', token: 'test-only?expires=1',
  });
  await assert.rejects(publisher.query({ op: 'list' }, 'owner'), failsWith('STORAGE_AUTH'));
  await assert.rejects(createPublisher({ repo, website, storage }).check(), failsWith('STORAGE_LOCKED'));
  await writeStorage(stateDir, { provider: 'local', branch: 'publish' });
  assert.deepEqual((await publisher.query({ op: 'list' }, 'owner')).entries, []);
});

test('losing the remote blocks drafts, validation, writes and pairing, but not the guide or existing login', async t => {
  const { connect, repo, remote, dir, url, stateDir } = await setup(t, true);
  const { call, grant } = await connect('app');
  const draft = await call('apply_change', { ...create, entry: { ...entry, status: 'draft' } });
  await rename(remote, join(dir, 'offline.git'));
  await call('list_entries', {}, 'STORAGE_UNAVAILABLE');
  await call('read_entry', identity, 'STORAGE_UNAVAILABLE');
  await call('validate_change', { ...create, slug: 'other' }, 'STORAGE_UNAVAILABLE');
  await call('apply_change', { ...create, slug: 'other' }, 'STORAGE_UNAVAILABLE');
  assert.equal(git(repo, 'rev-parse', 'HEAD'), draft.revision);
  assert((await call('get_guide')).sections.length);
  assert.equal((await startPairing(url.origin)).page.status, 503);
  assert.equal((await refreshOAuthToken(url.origin, grant.clientId, grant.refresh_token)).status, 200);
  await rename(join(dir, 'offline.git'), remote);
  assert.equal((await call('read_entry', identity)).version, draft.version);
  await issueOAuthToken(url.origin, stateDir, 'second');
});

test('setup proves access without publishing and refuses to upload or discard local history', async t => {
  const { repo, remote, dir } = await setup(t, true);
  const publisher = createPublisher({ repo, website, storage: local(remote) });
  await publisher.verify();
  assert.equal(git(remote, 'for-each-ref'), '');
  await writeFile(join(repo, 'note.txt'), 'local only');
  snapshot(repo);
  await assert.rejects(publisher.verify(), failsWith('DIVERGED'));
  assert.equal(git(remote, 'for-each-ref'), '');
  git(repo, 'push', '-q', remote, 'publish');
  await publisher.verify();
  await assert.rejects(createPublisher({ repo, website, storage: local(join(dir, 'absent.git')) }).verify(), failsWith('STORAGE_UNAVAILABLE'));
  git(repo, 'checkout', '-q', '-b', 'other');
  await assert.rejects(publisher.verify(), failsWith('CHECKOUT'));
});

test('storage settings accept only scoped credentials and credential-free repository URLs', () => {
  const github = { provider: 'github', branch: 'publish', remote: 'https://github.com/owner/content.git', token: 'github_pat_test' };
  assert(storageSchema.safeParse(github).success);
  for (const change of [
    { token: 'gho_broad' }, { token: undefined }, { remote: 'https://user:secret@github.com/owner/content.git' },
    { remote: 'https://github.com.evil.example/owner/content.git' }, { remote: 'http://github.com/owner/content.git' },
    { branch: '--force' }, { branch: '../main' }, { provider: 'local' },
  ]) assert(!storageSchema.safeParse({ ...github, ...change }).success, JSON.stringify(change));
});

test('separate publishers replan unrelated concurrent remote writes and honor queued cancellation', async t => {
  const { repo, remote, dir } = await setup(t, true);
  const other = join(dir, 'second');
  git(dir, 'init', '-q', '-b', 'publish', other);
  const one = createPublisher({ repo, storage: local(remote), website });
  const two = createPublisher({ repo: other, storage: local(remote), website });
  const a = one.query({ op: 'plan', mutation: { ...create, action: 'create' } }, 'one');
  const b = two.query({ op: 'plan', mutation: { ...create, action: 'create', slug: 'other' } }, 'two');
  const abort = new AbortController();
  const cancelled = one.query({ op: 'plan', mutation: { ...create, action: 'create', slug: 'cancelled' } }, 'one', abort.signal);
  abort.abort();
  await Promise.all([a, b, assert.rejects(cancelled, /cancel|abort/i)]);
  assert.equal(git(remote, 'rev-list', '--count', 'HEAD'), '2');
  assert.equal(git(remote, 'ls-tree', '-r', '--name-only', 'HEAD'), 'projects/other/entry.json\nprojects/test-project/entry.json');
});
