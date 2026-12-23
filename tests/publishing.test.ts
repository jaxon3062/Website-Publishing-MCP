import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { unpackFiles } from '../src/files.ts';
import { createPublisher } from '../src/publisher.ts';
import { endpoint } from '../src/server.ts';
import { readStorage, storageSchema, writeStorage, type Storage } from '../src/storage.ts';
import { issueOAuthToken, refreshOAuthToken, revokeOAuthToken, startPairing } from './oauth.test.ts';

const website = resolve(import.meta.dirname, '../../portfolio-website');
const id = { section: 'projects', slug: 'test-project' };
const none = { published: null, draft: null };
const article = (title = 'Test', body = '## Evidence\n\nA test.\n', extra = '') =>
  `---\ntitle: ${title} # keep this comment\nsummary: An isolated test.\ntype: Tool\narea: Testing\n${extra}---\n${body}`;

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null' } }).trim();
}
const tree = (repo: string, ref: string) => git(repo, 'ls-tree', '-r', '--name-only', ref).split('\n').filter(Boolean);
const local = (remote?: string) => async (): Promise<Storage> => ({ provider: 'local', branch: 'publish', remote });

type Content = Record<string, string | Buffer>;
async function setup(t: TestContext, push = false) {
  const dir = await mkdtemp(join(tmpdir(), 'portfolio mcp test '));
  const repo = join(dir, 'content');
  const stateDir = join(dir, 'auth');
  const previewDir = join(dir, 'preview');
  await mkdir(stateDir);
  await mkdir(previewDir);
  const remote = join(dir, 'remote.git');
  git(dir, 'init', '-q', '-b', 'publish', repo);
  if (push) git(dir, 'init', '-q', '--bare', '-b', 'publish', remote);
  const server = endpoint({ repo, website, storage: local(push ? remote : undefined) }, stateDir, { dir: previewDir, url: 'http://127.0.0.1:9' });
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
      const text = (result.content as { text: string }[])[0]!.text;
      assert.equal(Boolean(result.isError), Boolean(error), `${tool}: ${text.slice(0, 500)}`);
      const data = JSON.parse(text);
      if (error) assert.equal(data.errors[0].code, error, text);
      return data;
    }
    const upload = async (files: Content, target = id, error?: string) => {
      const list = Object.entries(files).map(([path, value]) => typeof value === 'string' ? { path, text: value } : { path, base64: value.toString('base64') });
      return (await call('upload_files', { ...target, files: list }, error)).upload as string;
    };
    /** Publishes files as a new or replacement entry. */
    const publish = async (files: Content, target = id, base: unknown = none) =>
      call('publish_entry', { ...target, base, upload: await upload(files, target) });
    return { call, upload, publish, headers, client, grant };
  }
  return { connect, repo, remote, url, dir, stateDir, previewDir };
}

// Builds content independently of the publisher, as an owner editing by hand would.
function snapshot(repo: string) {
  git(repo, 'add', '-f', '-A');
  git(repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-q', '-m', 'Manual content snapshot');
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
  return image;
}

test('drafts, previews and publishes a folder through the real shell commands, on both branches of both repositories', async t => {
  const { connect, repo, remote, dir, previewDir } = await setup(t, true);
  const { call } = await connect('engineering');
  const workspace = join(dir, 'my project');
  // Asynchronous, because this process also serves the request.
  const shell = async (command: string) =>
    (await promisify(execFile)('bash', ['-c', `set -eo pipefail; ${command}`], { env: { ...process.env, DIR: workspace } })).stdout;

  const fresh = await call('open_entry', id);
  assert.equal(fresh.from, 'new');
  await mkdir(join(workspace, 'apps/demo'), { recursive: true });
  await mkdir(join(workspace, 'assets'));
  const text = article('First', '## Demo\n\n![dot](assets/dot.gif)\n\n<App name="demo" />\n',
    'source: { project: engine, commit: abc1234 }\napps:\n  demo: { title: Demo }\n');
  await writeFile(join(workspace, 'index.md'), text);
  await writeFile(join(workspace, 'assets/dot.gif'), gif(1_100_000));
  await writeFile(join(workspace, 'apps/demo/index.html'), '<button>Go</button>\n');
  await writeFile(join(workspace, '.DS_Store'), 'finder');
  const sent = JSON.parse(await shell(fresh.transfer.upload));
  assert.deepEqual(sent.errors, [], JSON.stringify(sent));

  const saved = await call('save_draft', { ...id, upload: sent.upload, base: fresh.base });
  assert.equal(saved.delivery, 'pushed');
  assert.equal(git(remote, 'rev-parse', 'drafts'), saved.revision);
  assert.equal(git(repo, 'rev-parse', 'drafts'), saved.revision);
  assert.equal(git(remote, 'branch', '--list', 'publish'), '', 'a draft must not touch the published branch');
  assert(!existsSync(join(repo, 'projects')));

  const shown = await call('preview_entry', id);
  assert.equal(shown.url, 'http://127.0.0.1:9/projects/test-project/');
  assert.equal(await readFile(join(previewDir, 'site/projects/test-project/index.md'), 'utf8'), text);

  const live = await call('publish_entry', { ...id, base: saved.base });
  assert.equal(live.draft, 'cleared');
  assert.equal(git(repo, 'log', '-1', '--format=%an', 'publish'), 'engineering');
  for (const place of [repo, remote]) {
    assert.deepEqual(tree(place, 'publish'), ['apps/demo/index.html', 'assets/dot.gif', 'index.md'].map(file => `projects/test-project/${file}`));
    assert.deepEqual(tree(place, 'drafts'), []);
  }
  assert.equal(git(repo, 'cat-file', '-s', 'publish:projects/test-project/assets/dot.gif'), '1100000');

  await rm(workspace, { recursive: true });
  const again = await call('open_entry', id);
  assert.equal(again.from, 'published');
  assert.deepEqual(again.base, live.base);
  await shell(again.transfer.download);
  assert.equal(await readFile(join(workspace, 'index.md'), 'utf8'), text, 'formatting and comments survive');
  assert(gif(1_100_000).equals(await readFile(join(workspace, 'assets/dot.gif'))));
});

test('publishing one draft leaves the live entry up while revising and never releases other drafts', async t => {
  const { connect, repo } = await setup(t);
  const { call, upload, publish } = await connect('author');
  const live = await publish({ 'index.md': article('Live') });
  const other = { section: 'projects', slug: 'secret' };
  await call('save_draft', { ...other, upload: await upload({ 'index.md': article('Secret') }, other), base: none });
  const draft = await call('save_draft', { ...id, upload: await upload({ 'index.md': article('Revised') }), base: live.base });
  assert.match(git(repo, 'show', 'publish:projects/test-project/index.md'), /title: Live/);
  const { entries } = await call('list_entries');
  assert.deepEqual(entries.map((e: { slug: string; published: { card: { title: string } } | null; draft: { card: { title: string } } | null }) =>
    [e.slug, e.published?.card.title, e.draft?.card.title]).sort(), [['secret', undefined, 'Secret'], ['test-project', 'Live', 'Revised']]);
  await call('publish_entry', { ...id, base: draft.base });
  assert.deepEqual(tree(repo, 'publish'), ['projects/test-project/index.md']);
  assert.deepEqual(tree(repo, 'drafts'), ['projects/secret/index.md']);
  assert.match(git(repo, 'show', 'publish:projects/test-project/index.md'), /title: Revised/);
});

test('refuses stale work: concurrent publishes, concurrent drafts, and a draft older than the live entry', async t => {
  const { connect, repo } = await setup(t);
  const a = await connect('first');
  const b = await connect('second');
  const first = await a.publish({ 'index.md': article('One') });
  const uploads = [await a.upload({ 'index.md': article('A') }), await b.upload({ 'index.md': article('B') })];
  const draft = await a.call('save_draft', { ...id, upload: uploads[0], base: first.base });
  await b.call('save_draft', { ...id, upload: uploads[1], base: first.base }, 'CONFLICT');
  await b.call('publish_entry', { ...id, upload: uploads[1], base: first.base }, 'CONFLICT');

  // The live entry changes outside the draft, for example by hand.
  await writeFile(join(repo, 'projects/test-project/index.md'), article('Corrected live'));
  snapshot(repo);
  const stale = await a.call('open_entry', id);
  assert.equal(stale.from, 'draft');
  assert.equal(stale.outdated, true);
  assert.deepEqual(stale.base, draft.base, 'opening a draft must not claim its author saw the newer live version');
  await a.call('publish_entry', { ...id, base: stale.base }, 'CONFLICT');
  const current = await a.call('open_entry', { ...id, from: 'published' });
  assert.match(current.text, /Corrected live/);
  const merged = await a.upload({ 'index.md': article('Merged') });
  assert.equal((await a.call('publish_entry', { ...id, upload: merged, base: current.base })).draft, 'cleared');

  const base = (await a.call('open_entry', id)).base;
  const results = await Promise.all([a, b].map(async ({ client, upload }, index) => client.callTool({
    name: 'publish_entry', arguments: { ...id, base, upload: await upload({ 'index.md': article(`Title ${index}`) }) },
  })));
  assert.equal(results.filter(result => result.isError).length, 1);
});

test('deletes and discards only the version you opened, and protects entries that others link to', async t => {
  const { connect, repo } = await setup(t);
  const { call, upload, publish } = await connect('author');
  const live = await publish({ 'index.md': article() });
  const note = { section: 'writing', slug: 'note' };
  const linked = await publish({ 'index.md': '---\ntitle: Note\nsummary: Linked.\ncategory: Test\nrelated: [projects/test-project]\n---\nText.\n' }, note);
  await call('delete_entry', { ...id, from: 'published', base: live.base }, 'RELATED');
  await call('delete_entry', { ...note, from: 'published', base: linked.base });
  await call('delete_entry', { ...id, from: 'published', base: { published: 'a'.repeat(40), draft: null } }, 'CONFLICT');
  const draft = await call('save_draft', { ...id, upload: await upload({ 'index.md': article('Draft') }), base: live.base });
  await call('delete_entry', { ...id, from: 'draft', base: live.base }, 'CONFLICT');
  await call('delete_entry', { ...id, from: 'draft', base: draft.base });
  assert.deepEqual(tree(repo, 'publish'), ['projects/test-project/index.md']);
  await call('delete_entry', { ...id, from: 'published', base: live.base });
  assert.deepEqual(tree(repo, 'publish'), []);
  assert.equal((await call('open_entry', id)).from, 'new');
  assert.match(git(repo, 'show', `${live.revision}:projects/test-project/index.md`), /title: Test/, 'history keeps deleted work');
});

test('unfinished drafts can be saved with problems, which then block publishing', async t => {
  const { connect, repo } = await setup(t);
  const { call, upload } = await connect('author');
  const broken = await upload({ 'index.md': article('WIP', '![later](assets/later.png)\n') });
  const draft = await call('save_draft', { ...id, upload: broken, base: none });
  assert(draft.errors.length);
  await call('publish_entry', { ...id, base: draft.base }, 'INVALID');
  await call('publish_entry', { ...id, base: draft.base, upload: broken }, 'INVALID');
  assert.equal(git(repo, 'branch', '--list', 'publish'), '');
});

test('publishes every website example, including interactive ones, in all five sections', async t => {
  const { connect, repo } = await setup(t);
  const { call, publish } = await connect('author');
  const guide = await call('get_guide');
  assert.deepEqual([...guide.sections].sort(), ['about', 'playground', 'projects', 'research', 'writing']);
  assert.match(guide.writing, /^---\nname: website-writing\n/);
  for (const section of guide.sections) {
    const files: Content = Object.fromEntries(guide.examples[section].map((file: { path: string; text: string }) => [file.path, file.text]));
    const target = { section, slug: section === 'about' ? 'index' : 'demo' };
    const saved = await publish(files, target);
    assert.equal(git(repo, 'rev-parse', 'HEAD'), saved.revision);
    assert.equal((await call('open_entry', target)).text, files['index.md']);
  }
  assert(tree(repo, 'publish').some(path => path.endsWith('/index.html')));
});

test('submits a CV by replacing only cv.pdf in the About entry, with previews and conflict protection', async t => {
  const { connect, repo, dir, previewDir } = await setup(t);
  const { call, publish } = await connect('career');
  const target = { section: 'about', slug: 'index' };
  assert.match((await call('submit_cv', {}, 'NOT_FOUND')).errors[0].message, /Create about\/index/);

  const files: Content = { 'index.md': '---\ntitle: About\nsummary: A student.\n---\n\n![dot](assets/dot.gif)\n', 'assets/dot.gif': gif(100) };
  await publish(files, target);
  const pdf = (body: string | Buffer) => Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.from(body), Buffer.from('\n%%EOF\n')]);
  const path = join(dir, "my 'final' CV.pdf");
  async function submit(bytes: Buffer) {
    await writeFile(path, bytes);
    const opened = await call('submit_cv');
    const { stdout } = await promisify(execFile)('bash', ['-c', opened.transfer.upload], { env: { ...process.env, PDF: path } });
    return { opened, sent: JSON.parse(stdout) };
  }

  const first = await submit(pdf('one'));
  assert.equal(first.opened.replaces, false);
  assert.deepEqual(first.sent.errors, [], JSON.stringify(first.sent));
  assert.equal(tree(repo, 'publish').includes('about/index/cv.pdf'), false, 'sending a file must not publish it');
  const shown = await call('preview_entry', { ...target, upload: first.sent.upload });
  assert.deepEqual([shown.url, shown.cvUrl], ['http://127.0.0.1:9/', 'http://127.0.0.1:9/cv/']);
  assert(pdf('one').equals(await readFile(join(previewDir, 'site/about/index/cv.pdf'))));
  await call('publish_entry', { ...target, upload: first.sent.upload, base: first.opened.base });
  assert.deepEqual(tree(repo, 'publish'), ['about/index/assets/dot.gif', 'about/index/cv.pdf', 'about/index/index.md']);
  assert.equal(git(repo, 'show', 'publish:about/index/index.md'), String(files['index.md']).trim());

  // A draft's unpublished text is kept too, and a stale CV cannot replace a newer one.
  const second = await submit(pdf('two'));
  assert.equal(second.opened.replaces, true);
  const third = await submit(pdf('three'));
  const saved = await call('save_draft', { ...target, upload: third.sent.upload, base: third.opened.base });
  await call('save_draft', { ...target, upload: second.sent.upload, base: second.opened.base }, 'CONFLICT');
  assert.equal((await call('submit_cv')).from, 'draft');
  await call('publish_entry', { ...target, base: saved.base });
  assert.match(git(repo, 'show', 'publish:about/index/cv.pdf'), /three/);

  for (const bad of [Buffer.alloc(0), Buffer.from('not a PDF'), pdf(Buffer.alloc(4 * 1024 * 1024))]) {
    const { opened, sent } = await submit(bad);
    assert(sent.errors.length, 'the website must reject this file');
    await call('publish_entry', { ...target, upload: sent.upload, base: opened.base }, sent.errors[0].code);
  }

  const { base } = await call('open_entry', target);
  await publish(files, target, base);
  assert.equal(tree(repo, 'publish').includes('about/index/cv.pdf'), false);
});

test('links and uploads are limited to one entry and one app, and archives cannot escape the folder', async t => {
  const { connect, url, dir, repo } = await setup(t);
  const a = await connect('first');
  const b = await connect('second');
  const staged = await a.upload({ 'index.md': article() });
  await b.call('publish_entry', { ...id, upload: staged, base: none }, 'NOT_FOUND');
  await a.call('publish_entry', { ...id, slug: 'other', upload: staged, base: none }, 'INVALID');
  assert.equal((await fetch(new URL('/transfer/unknown', url))).status, 404);

  const link = /'(http[^']+)'/.exec((await a.call('open_entry', id)).transfer.upload)![1]!;
  assert.equal((await fetch(link, { method: 'POST', headers: { Origin: 'https://other.invalid' }, body: 'x' })).status, 403);
  assert.equal((await fetch(link, { method: 'POST', body: 'not an archive' })).status, 422);
  await writeFile(join(dir, 'outside'), 'x');
  await mkdir(join(dir, 'evil'));
  await symlink('/etc/passwd', join(dir, 'evil/index.md'));
  const archive = (...args: string[]) => execFileSync('tar', ['-czPf', '-', ...args], { cwd: join(dir, 'evil') });
  for (const body of [archive('../outside'), archive(join(dir, 'outside')), archive('index.md')]) {
    await assert.rejects(unpackFiles(body), { name: 'Error' });
    const reply = await fetch(link, { method: 'POST', body: new Uint8Array(body) });
    assert.equal(reply.status, 422);
    assert(!(await reply.text()).includes('root:'));
  }
  for (const path of ['../up.md', '/abs.md', 'a/.git/config', 'a\\b', 'a//b']) await a.upload({ 'index.md': article(), [path]: 'x' }, id, 'INVALID');
  await a.upload({ 'index.md': article(), 'assets/A.gif': gif(100), 'assets/a.gif': gif(100) }, id, 'INVALID');
  await a.upload({ 'index.md': article(), 'assets/x': 'file', 'assets/x/y/z.gif': gif(100) }, id, 'INVALID');
  assert.equal(git(repo, 'for-each-ref'), '');
});

test('rejects oversized folders, decompression bombs and requests', async t => {
  const { connect, url } = await setup(t);
  const { call, headers, upload } = await connect('limits');
  const link = /'(http[^']+)'/.exec((await call('open_entry', id)).transfer.upload)![1]!;
  const bomb = execFileSync('bash', ['-c', 'head -c 20000000 /dev/zero | gzip']);
  const reply = await fetch(link, { method: 'POST', body: new Uint8Array(bomb) });
  assert.equal((await reply.json()).errors[0].code, 'LIMIT');
  const big = await upload({ 'index.md': article(), ...Object.fromEntries([1, 2, 3].map(n => [`assets/${n}.gif`, gif(3_300_000)])) });
  assert.equal((await call('publish_entry', { ...id, upload: big, base: none }, 'LIMIT')).errors.length > 0, true);

  async function post(extra: Record<string, string>, bytes: number, target: URL | string = url) {
    const req = request(target, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', ...extra } });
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
  assert.equal(await post({ 'Transfer-Encoding': 'chunked' }, size, link), 413);
});

test('two apps can work at once, but a revoked login stops working immediately', async t => {
  const { connect, url } = await setup(t);
  const a = await connect('research');
  const b = await connect('engineering');
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { headers: { ...a.headers, Origin: 'https://other.invalid' } })).status, 403);
  assert.equal((await revokeOAuthToken(url.origin, a.grant.clientId, a.grant.access_token)).status, 200);
  assert.equal((await fetch(url, { headers: a.headers })).status, 401);
  assert.deepEqual((await b.call('get_guide', { section: 'projects' })).sections, ['projects']);
});

test('Git settings and unrelated files never change content bytes or block writes; unsaved edits do', async t => {
  const { repo, connect } = await setup(t);
  await writeFile(join(repo, '.gitignore'), '*.gif\n');
  await writeFile(join(repo, 'ci.sh'), '#!/bin/sh\n', { mode: 0o755 });
  snapshot(repo);
  await writeFile(join(repo, '.git/info/attributes'), '* text eol=crlf\n*.gif text\n');
  await writeFile(join(repo, '.DS_Store'), 'finder');
  const { publish, call, upload } = await connect('bytes');
  const image = gif(100);
  image.write('\r\n', 45);
  const text = article('Mixed', 'One\r\nTwo\n');
  await publish({ 'index.md': text, 'assets/dot.gif': image });
  const stored = (path: string) => execFileSync('git', ['cat-file', 'blob', `HEAD:projects/test-project/${path}`], { cwd: repo });
  assert.equal(stored('index.md').toString(), text);
  assert(stored('assets/dot.gif').equals(image));
  assert.equal(git(repo, 'ls-tree', 'HEAD', 'ci.sh').slice(0, 6), '100755');

  await rm(join(repo, '.git/info/attributes'));
  git(repo, 'reset', '-q', '--hard');
  await appendFile(join(repo, 'ci.sh'), 'mine\n');
  const { base } = await call('open_entry', id);
  const next = await upload({ 'index.md': article('Next') });
  await call('publish_entry', { ...id, upload: next, base }, 'CHECKOUT');
  assert.match(await readFile(join(repo, 'ci.sh'), 'utf8'), /mine/);
  assert.equal((await call('save_draft', { ...id, upload: next, base })).delivery, 'local-only', 'drafts do not touch the folder');
});

test('one broken entry is reported and repairable without hiding the others; symlinks are refused', async t => {
  const { repo, connect } = await setup(t);
  const { call, publish } = await connect('repair');
  await publish({ 'index.md': article() });
  await mkdir(join(repo, 'writing/broken'), { recursive: true });
  await writeFile(join(repo, 'writing/broken/index.md'), '---\ntitle: [oops\n---\nText\n');
  snapshot(repo);
  const { entries } = await call('list_entries');
  assert(entries.find((entry: { slug: string }) => entry.slug === 'broken').published.errors.length);
  const other = await publish({ 'index.md': article() }, { section: 'projects', slug: 'unrelated' });
  assert.match(JSON.stringify(other.warnings), /writing\/broken/, 'the owner must learn that nothing new can go live');
  const broken = { section: 'writing', slug: 'broken' };
  const { base, text } = await call('open_entry', broken);
  assert.match(text, /oops/);
  await publish({ 'index.md': '---\ntitle: Fixed\nsummary: Works.\ncategory: Test\n---\nText\n' }, broken, base);
  await symlink('../../ci.sh', join(repo, 'projects/test-project/unsafe'));
  snapshot(repo);
  await call('list_entries', {}, 'CHECKOUT');
});

const failsWith = (code: string) => (error: { errors?: { code: string }[] }) => error.errors?.[0]?.code === code;
const files = new Map([['index.md', Buffer.from(article())]]);

test('missing, damaged, unpinned and expired storage settings lock every content operation', async t => {
  const { repo, stateDir } = await setup(t);
  const storage = () => readStorage(stateDir);
  const publisher = createPublisher({ repo, website, storage, websiteRevision: 'a'.repeat(40) });
  await assert.rejects(publisher.list(), failsWith('STORAGE_LOCKED'));
  await writeFile(join(stateDir, 'storage.json'), '{"provider":"local"');
  await assert.rejects(publisher.list(), failsWith('STORAGE_LOCKED'));
  await writeStorage(stateDir, {
    provider: 'artifacts', branch: 'publish', remote: 'https://example.artifacts.cloudflare.net/git/test/test.git', token: 'test-only?expires=1',
  });
  await assert.rejects(publisher.list(), failsWith('STORAGE_AUTH'));
  await assert.rejects(createPublisher({ repo, website, storage }).check(), failsWith('STORAGE_LOCKED'));
  await writeStorage(stateDir, { provider: 'local', branch: 'publish' });
  assert.deepEqual((await publisher.list()).entries, []);
});

test('losing the remote blocks drafts, previews, writes and pairing, but not the guide or existing login', async t => {
  const { connect, repo, remote, dir, url, stateDir } = await setup(t, true);
  const { call, grant, upload } = await connect('app');
  const staged = await upload({ 'index.md': article() });
  const draft = await call('save_draft', { ...id, upload: staged, base: none });
  await rename(remote, join(dir, 'offline.git'));
  await call('list_entries', {}, 'STORAGE_UNAVAILABLE');
  await call('open_entry', id, 'STORAGE_UNAVAILABLE');
  await call('preview_entry', { ...id, upload: staged }, 'STORAGE_UNAVAILABLE');
  await call('save_draft', { ...id, upload: staged, base: draft.base }, 'STORAGE_UNAVAILABLE');
  await call('publish_entry', { ...id, upload: staged, base: draft.base }, 'STORAGE_UNAVAILABLE');
  assert.equal(git(repo, 'rev-parse', 'drafts'), draft.revision);
  assert((await call('get_guide')).sections.length);
  assert.equal((await startPairing(url.origin)).page.status, 503);
  assert.equal((await refreshOAuthToken(url.origin, grant.clientId, grant.refresh_token)).status, 200);
  await rename(join(dir, 'offline.git'), remote);
  assert.deepEqual((await call('open_entry', id)).base, draft.base);
  await issueOAuthToken(url.origin, stateDir, 'second');
});

test('a rejected push leaves both local branches where they were', async t => {
  const { connect, repo, remote } = await setup(t, true);
  const { call, publish, upload } = await connect('app');
  const live = await publish({ 'index.md': article() });
  git(remote, 'config', 'receive.hideRefs', 'refs/heads');
  const next = await upload({ 'index.md': article('Next') });
  await call('publish_entry', { ...id, upload: next, base: live.base }, 'PUSH_FAILED');
  await call('save_draft', { ...id, upload: next, base: live.base }, 'PUSH_FAILED');
  assert.equal(git(repo, 'rev-parse', 'publish'), live.revision);
  assert.equal(git(repo, 'branch', '--list', 'drafts'), '');
});

test('setup proves access without publishing and refuses to upload or discard local history on either branch', async t => {
  const { repo, remote, dir } = await setup(t, true);
  const publisher = createPublisher({ repo, website, storage: local(remote) });
  await publisher.verify();
  assert.equal(git(remote, 'for-each-ref'), '');
  await writeFile(join(repo, 'note.txt'), 'local only');
  snapshot(repo);
  await assert.rejects(publisher.verify(), failsWith('DIVERGED'));
  git(repo, 'push', '-q', remote, 'publish');
  await publisher.verify();
  git(repo, 'branch', 'drafts');
  await assert.rejects(publisher.verify(), failsWith('DIVERGED'));
  await assert.rejects(publisher.saveDraft(id, files, none, 'owner'), failsWith('DIVERGED'));
  git(repo, 'push', '-q', remote, 'drafts');
  await publisher.verify();
  await assert.rejects(createPublisher({ repo, website, storage: local(join(dir, 'absent.git')) }).verify(), failsWith('STORAGE_UNAVAILABLE'));
  git(repo, 'checkout', '-q', 'drafts');
  await assert.rejects(publisher.verify(), failsWith('CHECKOUT'));
});

test('storage settings accept only scoped credentials and credential-free repository URLs', () => {
  const github = { provider: 'github', branch: 'publish', remote: 'https://github.com/owner/content.git', token: 'github_pat_test' };
  assert(storageSchema.safeParse(github).success);
  for (const change of [
    { token: 'gho_broad' }, { token: undefined }, { remote: 'https://user:secret@github.com/owner/content.git' },
    { remote: 'https://github.com.evil.example/owner/content.git' }, { remote: 'http://github.com/owner/content.git' },
    { branch: '--force' }, { branch: '../main' }, { branch: 'drafts' }, { provider: 'local' },
  ]) assert(!storageSchema.safeParse({ ...github, ...change }).success, JSON.stringify(change));
});

test('separate servers retry unrelated concurrent writes and honor queued cancellation', async t => {
  const { repo, remote, dir } = await setup(t, true);
  const other = join(dir, 'second');
  git(dir, 'init', '-q', '-b', 'publish', other);
  const one = createPublisher({ repo, storage: local(remote), website });
  const two = createPublisher({ repo: other, storage: local(remote), website });
  const abort = new AbortController();
  const a = one.publish(id, files, none, 'one');
  const b = two.publish({ ...id, slug: 'other' }, files, none, 'two');
  const cancelled = one.publish({ ...id, slug: 'cancelled' }, files, none, 'one', abort.signal);
  abort.abort();
  await Promise.all([a, b, assert.rejects(cancelled, failsWith('CANCELLED'))]);
  assert.deepEqual(tree(remote, 'publish'), ['projects/other/index.md', 'projects/test-project/index.md']);
  await Promise.all([one.saveDraft({ ...id, slug: 'x' }, files, none, 'one'), two.saveDraft({ ...id, slug: 'y' }, files, none, 'two')]);
  assert.deepEqual(tree(remote, 'drafts'), ['projects/x/index.md', 'projects/y/index.md']);
});
