import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { contract, type Base, type Identity } from './contract.ts';
import { checkFiles, safePath, type Files } from './files.ts';
import { checkCancellation, Failure, run, type Problem } from './process.ts';
import { credentials, draftsBranch, recovery, type Storage } from './storage.ts';

export type Settings = {
  repo: string;
  website: string;
  websiteRevision?: string;
  /** Read for every operation, so replaced credentials apply without a restart. */
  storage: () => Promise<Storage>;
};
/** The website reads only `publish`. Unfinished work lives on `drafts` until it replaces the published folder. */
type Target = 'publish' | 'drafts';
type Heads = Record<Target, string>;
type TreeItem = { mode: string; oid: string; size: number };

const sections = { projects: true, research: true, writing: true, about: true, playground: true };
const trailer = 'Published-Version';
const gitEnv = {
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
  GIT_NO_REPLACE_OBJECTS: '1', GIT_LITERAL_PATHSPECS: '1', GIT_ALLOW_PROTOCOL: 'https:file',
};
const isManaged = (path: string) => Object.hasOwn(sections, path.split('/', 1)[0]!);
const prefixOf = ({ section, slug }: Identity) => `${section}/${slug}`;

async function writeFolder(root: string, prefix: string, files: Files | null) {
  await rm(join(root, prefix), { recursive: true, force: true });
  for (const [path, bytes] of files ?? []) {
    const file = join(root, prefix, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
}

async function withScratch<T>(use: (dir: string) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), 'portfolio-'));
  try { return await use(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

export type Delivery = 'pushed' | 'local-only' | 'unchanged';
export type Checked = { card: Record<string, unknown> | null; errors: Problem[]; warnings: Problem[] };
type Saved = { version: string | null; revision: string; delivery: Delivery };
export type Opened = {
  files: Files; from: 'draft' | 'published' | 'new'; base: Base; current: Base; outdated: boolean;
};

export type Publisher = ReturnType<typeof createPublisher>;

export function createPublisher(settings: Settings) {
  const { website, websiteRevision = 'development' } = settings;

  async function connect(signal?: AbortSignal) {
    checkCancellation(signal);
    const storage = await settings.storage();
    const { remote } = storage;
    const refs: Heads = { publish: `refs/heads/${storage.branch}`, drafts: `refs/heads/${draftsBranch}` };
    if (storage.token && !/^[0-9a-f]{40}$/.test(websiteRevision)) {
      throw new Failure('STORAGE_LOCKED', 'Remote publishing requires a build pinned to a website commit. The owner must run `pnpm run deploy`.');
    }
    const repo = await realpath(settings.repo).catch(() => {
      throw new Failure('CHECKOUT', 'The portfolio-content checkout is missing.');
    });
    const gitBytes = async (args: string[], options: {
      env?: NodeJS.ProcessEnv; allow?: number; message?: string; input?: string; publish?: boolean; network?: boolean;
    } = {}) => {
      const env = options.network ? { ...options.env, ...credentials(storage) } : options.env;
      checkCancellation(options.publish && !options.network ? undefined : signal);
      const result = await run('git', ['-c', `safe.directory=${repo}`, '-c', 'core.hooksPath=/dev/null',
        '-c', 'http.followRedirects=false', '-c', 'credential.helper=', '-c', 'core.autocrlf=false',
        '-c', 'submodule.recurse=false', ...args],
      repo, { ...gitEnv, ...env }, options.input, options.publish ? undefined : signal);
      if (result.status !== 0 && result.status !== options.allow) {
        if (options.network && storage.token && result.authRejected) {
          throw new Failure('STORAGE_AUTH', `The content repository rejected the stored credential. ${recovery}`);
        }
        if (options.network) throw new Failure('STORAGE_UNAVAILABLE', options.message ?? 'Cannot reach the content repository.');
        throw new Failure('GIT', options.message ?? `Git ${args[0]} failed. Check the dedicated content checkout.`);
      }
      return result.output;
    };
    const git = async (args: string[], options?: Parameters<typeof gitBytes>[1]) => (await gitBytes(args, options)).toString().trim();
    const reading = {
      network: true,
      message: 'Cannot reach the content repository. Nothing was read or published. Retry when the connection returns; your MCP login is still valid.',
    };

    /** The checkout stays on the published branch. Drafts move as a ref only, so your folder shows what is live. */
    async function checkout(write: boolean) {
      if (await git(['rev-parse', '--show-toplevel']) !== repo || await git(['symbolic-ref', 'HEAD']) !== refs.publish) {
        throw new Failure('CHECKOUT', `Use a dedicated portfolio-content checkout on the ${storage.branch} branch.`);
      }
      if (!write) return;
      const status = await gitBytes(['status', '--porcelain=v1', '-z', '--ignored', '--untracked-files=all']);
      if (status.toString().split('\0').some(row => row && !(
        (row.startsWith('?? ') || row.startsWith('!! ')) && row.slice(3).split('/').at(-1) === '.DS_Store'
      ))) {
        throw new Failure('CHECKOUT', 'Commit or remove local changes in the content checkout before writing.');
      }
    }
    const local = (target: Target) => git(['rev-parse', '--verify', '--quiet', refs[target]], { allow: 1 });

    async function remoteHeads(): Promise<Heads> {
      const heads: Heads = { publish: '', drafts: '' };
      for (const row of (await git(['ls-remote', '--heads', '--', remote!, refs.publish, refs.drafts], reading)).split('\n')) {
        const [oid = '', ref] = row.split('\t');
        if (ref === refs.publish) heads.publish = oid;
        if (ref === refs.drafts) heads.drafts = oid;
      }
      return heads;
    }
    const fetch = (targets: Target[]) => git(['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head',
      '--', remote!, ...targets.map(target => refs[target])], reading);
    const move = (target: Target, from: string, to: string, message?: string) => target === 'publish'
      ? git(['merge', '--ff-only', '--no-edit', to], { publish: true, message })
      : git(['update-ref', refs.drafts, to, from], { publish: true, message });

    return { remote, refs, gitBytes, git, checkout, local, remoteHeads, fetch, move };
  }
  type Session = Awaited<ReturnType<typeof connect>>;

  /** Current commits, fetched if needed. Writing also brings that local branch up to date. */
  async function synchronize(session: Session, write?: Target): Promise<Heads> {
    const { remote, git, checkout, local, remoteHeads, fetch, move } = session;
    await checkout(write === 'publish');
    const own: Heads = { publish: await local('publish'), drafts: await local('drafts') };
    if (!remote) return own;
    const heads = await remoteHeads();
    const missing = (['publish', 'drafts'] as const).filter(target => heads[target] && heads[target] !== own[target]);
    if (missing.length) await fetch(missing);
    if (!write || heads[write] === own[write]) return heads;
    if (own[write]) {
      if (!heads[write]) {
        throw new Failure('DIVERGED', `The ${write} branch is missing from the remote. Publish or archive the local history before continuing.`);
      }
      await git(['merge-base', '--is-ancestor', own[write], heads[write]], {
        message: `The local ${write} branch is ahead of or diverges from the remote. Reconcile it first.`,
      });
    }
    await move(write, own[write], heads[write]);
    return heads;
  }

  const folder = (session: Session, commit: string, prefix: string) => commit
    ? session.git(['rev-parse', '--verify', '--quiet', `${commit}:${prefix}`], { allow: 1 }).then(oid => oid || null)
    : Promise.resolve(null);

  /** A folder's Git tree ID is its version: identical bytes have the same version on both branches. */
  async function versions(session: Session, heads: Heads, id: Identity) {
    const prefix = prefixOf(id);
    const published = await folder(session, heads.publish, prefix);
    const draft = await folder(session, heads.drafts, prefix);
    let draftBase: string | null = null;
    if (draft) {
      const log = await session.git(['log', '-20', `--format=%(trailers:key=${trailer},valueonly=true)`, heads.drafts, '--', prefix]);
      const recorded = log.split('\n').find(line => line.trim())?.trim();
      draftBase = recorded && recorded !== 'none' ? recorded : null;
    }
    return { published, draft, draftBase };
  }

  async function manifest({ gitBytes }: Session, tree: string) {
    const files = new Map<string, TreeItem>();
    if (!tree) return files;
    const listing = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await gitBytes(['ls-tree', '-rlz', tree]));
    for (const row of listing.split('\0')) {
      if (!row) continue;
      const tab = row.indexOf('\t');
      const path = row.slice(tab + 1);
      const [mode, , oid, size] = row.slice(0, tab).trim().split(/ +/);
      if (!mode || !oid) throw new Failure('GIT', 'Could not read the Git tree.');
      files.set(path, { mode, oid, size: Number(size) });
    }
    return files;
  }

  /** Raw objects, not checkout filters or attributes, in batches that bound memory. */
  async function* blobs({ gitBytes }: Session, items: Iterable<[string, TreeItem]>): AsyncGenerator<[string, Buffer]> {
    let batch: [string, TreeItem][] = [];
    let size = 0;
    async function* flush(): AsyncGenerator<[string, Buffer]> {
      const data = await gitBytes(['cat-file', '--batch'], { input: batch.map(([, file]) => file.oid + '\n').join('') });
      let offset = 0;
      for (const [path, file] of batch) {
        const header = `${file.oid} blob ${file.size}\n`;
        const start = offset + header.length;
        const end = start + file.size;
        if (data.toString('ascii', offset, start) !== header || data[end] !== 10) {
          throw new Failure('GIT', 'Could not export a content blob from the Git tree.');
        }
        yield [path, data.subarray(start, end)];
        offset = end + 1;
      }
      batch = [];
      size = 0;
    }
    for (const item of items) {
      const cost = item[1].size + 128;
      if (batch.length && size + cost > 12 * 1024 * 1024) yield* flush();
      batch.push(item);
      size += cost;
    }
    if (batch.length) yield* flush();
  }

  async function materialize(session: Session, commit: string, root: string) {
    await mkdir(root);
    const items = [...await manifest(session, commit)].filter(([path]) => isManaged(path));
    for (const [path, { mode }] of items) {
      if (mode !== '100644' && mode !== '100755') throw new Failure('CHECKOUT', 'Content sections must contain only regular files.');
      if (!safePath(path)) throw new Failure('CHECKOUT', 'The content repository contains an unsafe path.');
    }
    for await (const [path, bytes] of blobs(session, items)) {
      const file = join(root, path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, bytes, { flag: 'wx' });
    }
    return root;
  }

  async function readFolder(session: Session, tree: string): Promise<Files> {
    const files: Files = new Map();
    for await (const [path, bytes] of blobs(session, await manifest(session, tree))) files.set(path, Buffer.from(bytes));
    return files;
  }

  /** Builds the commit with plumbing from the exact files that were checked, without touching the checkout. */
  async function commitFolder(session: Session, scratch: string, parent: string, id: Identity, files: Files | null, root: string,
    action: string, label: string, notes = '') {
    const { git } = session;
    const prefix = prefixOf(id);
    const env = { GIT_INDEX_FILE: join(scratch, `index-${action}`) };
    await git(['read-tree', ...(parent ? [parent] : ['--empty'])], { env });
    const old = parent ? [...(await manifest(session, parent)).keys()].filter(path => path.startsWith(prefix + '/')) : [];
    const paths = [...files?.keys() ?? []];
    const oids = paths.length ? (await git(['hash-object', '-w', '--no-filters', '--stdin-paths'], {
      input: paths.map(path => join(root, prefix, path) + '\n').join(''),
    })).split('\n') : [];
    await git(['update-index', '-z', '--index-info'], { env, input: [
      ...old.map(path => `0 ${'0'.repeat(40)}\t${path}\0`),
      ...paths.map((path, index) => `100644 ${oids[index]}\t${prefix}/${path}\0`),
    ].join('') });
    const tree = await git(['write-tree'], { env });
    return git(['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', `${action} ${prefix} (${label})`, ...(notes ? ['-m', notes] : [])], {
      env: { GIT_AUTHOR_NAME: label, GIT_AUTHOR_EMAIL: 'agent@localhost', GIT_COMMITTER_NAME: 'Personal Website Publish MCP', GIT_COMMITTER_EMAIL: 'mcp@localhost' },
    });
  }

  /** Pushes, then moves the local branch. Returns false if someone else moved the branch first. */
  async function deliver(session: Session, target: Target, parent: string, revision: string, signal?: AbortSignal) {
    const { remote, refs, git, checkout, local, remoteHeads, move } = session;
    if (target === 'publish') await checkout(true);
    if (await local(target) !== parent) return false;
    checkCancellation(signal);
    if (remote) {
      try {
        await git(['push', '--no-follow-tags', '--', remote, `${revision}:${refs[target]}`], { network: true, publish: true });
      } catch (error) {
        const code = error instanceof Failure ? error.errors[0]?.code : undefined;
        if (code === 'CANCELLED' || code === 'STORAGE_AUTH') throw error;
        const current = await remoteHeads().then(heads => heads[target], () => null);
        // A rejected fast-forward warrants another attempt only if someone actually moved the branch.
        if (current && current !== parent && current !== revision) return false;
        if (current !== revision) throw new Failure('PUSH_FAILED', 'Push not confirmed. Open the entry again before retrying.');
      }
    }
    await move(target, parent, revision, remote ? `Pushed ${revision}, but the local ${target} branch needs synchronization.`
      : 'The local checkout changed. Open the entry again before retrying.');
    return true;
  }

  async function attempt<T>(change: () => Promise<T | false>) {
    for (let count = 0; count < 2; count++) {
      const result = await change();
      if (result !== false) return result;
    }
    throw new Failure('CONFLICT', 'The content changed during the write. Open the entry again and retry.');
  }

  function expectVersion(which: 'published' | 'draft', expected: string | null, actual: string | null) {
    if (expected === actual) return;
    throw new Failure('CONFLICT', which === 'published'
      ? 'The published version is not the one your files started from. Open it with from: "published" into another folder, merge the changes, then retry with that base.published.'
      : 'The saved draft is not the one your files started from. Open the draft into another folder, merge the changes, then retry with that base.draft.');
  }
  const inspectRoot = async (request: Identity & { root: string; publishedRoot?: string }, signal?: AbortSignal): Promise<Checked> => {
    const { card, errors, warnings } = await contract(website, 'check', request, signal);
    return { card, errors, warnings };
  };
  const delivery = (session: Session): Delivery => session.remote ? 'pushed' : 'local-only';

  async function writeDraft(id: Identity, files: Files | null, expected: string | null, publishedBase: string | null, label: string, signal?: AbortSignal) {
    return attempt<Saved & { check?: Checked }>(() => withScratch(async scratch => {
      const session = await connect(signal);
      const heads = await synchronize(session, 'drafts');
      const now = await versions(session, heads, id);
      expectVersion('draft', expected, now.draft);
      if (!files && !now.draft) throw new Failure('NOT_FOUND', 'There is no saved draft.');
      const root = await materialize(session, heads.drafts, join(scratch, 'drafts'));
      await writeFolder(root, prefixOf(id), files);
      // Unfinished work may be saved with problems; they are reported and block publication.
      const check = files ? await inspectRoot({ ...id, root, publishedRoot: await materialize(session, heads.publish, join(scratch, 'published')) }, signal) : undefined;
      const revision = await commitFolder(session, scratch, heads.drafts, id, files, root, files ? 'draft' : 'discard', label,
        files ? `${trailer}: ${publishedBase ?? 'none'}` : '');
      const version = await folder(session, revision, prefixOf(id));
      if (files && version === now.draft && publishedBase === now.draftBase) {
        return { version, revision: heads.drafts, delivery: 'unchanged', check };
      }
      if (!await deliver(session, 'drafts', heads.drafts, revision, signal)) return false;
      return { version, revision, delivery: delivery(session), check };
    }));
  }

  /** The change to the live site is confirmed first. A leftover draft is harmless, so failing to clear it is only reported. */
  async function writePublished(id: Identity, files: Files | null | undefined, base: Base, label: string, signal?: AbortSignal) {
    const saved = await attempt<Saved & { check: Checked }>(() => withScratch(async scratch => {
      const session = await connect(signal);
      const heads = await synchronize(session, 'publish');
      const now = await versions(session, heads, id);
      expectVersion('published', base.published, now.published);
      if (files !== null) expectVersion('draft', base.draft, now.draft);
      if (files === null && !now.published) throw new Failure('NOT_FOUND', 'This entry is not published.');
      if (files === undefined && !now.draft) throw new Failure('NOT_FOUND', 'There is no saved draft to publish. Upload the files first.');
      const next = files === undefined ? checkFiles(await readFolder(session, now.draft!)) : files;
      const root = await materialize(session, heads.publish, join(scratch, 'published'));
      await writeFolder(root, prefixOf(id), next);
      const check = await inspectRoot({ ...id, root }, signal);
      const site = await contract(website, 'list', { root }, signal);
      const errors = [...check.errors, ...next ? site.errors ?? [] : []];
      if (errors.length) throw new Failure('INVALID', 'The website rejected the entry.', errors);
      // The website keeps serving its last valid version while any published entry is broken.
      const broken = site.entries.filter(entry => entry.errors?.length && prefixOf(entry) !== prefixOf(id)).map(prefixOf);
      if (broken.length) check.warnings.push({ code: 'SITE_BLOCKED', pointer: '',
        message: `The public site will not update until these published entries are fixed: ${broken.join(', ')}` });
      const revision = await commitFolder(session, scratch, heads.publish, id, next, root, next ? 'publish' : 'delete', label);
      const version = await folder(session, revision, prefixOf(id));
      if (version === now.published) return { version, revision: heads.publish, delivery: 'unchanged', check };
      if (!await deliver(session, 'publish', heads.publish, revision, signal)) return false;
      return { version, revision, delivery: delivery(session), check };
    }));
    if (files === null || !base.draft) return { ...saved, draft: base.draft ? 'kept' : 'none' };
    const cleared = await writeDraft(id, null, base.draft, null, label).then(() => true, () => false);
    return { ...saved, draft: cleared ? 'cleared' : 'kept' };
  }

  async function open(id: Identity, from?: 'draft' | 'published', signal?: AbortSignal): Promise<Opened> {
    const session = await connect(signal);
    const heads = await synchronize(session);
    const { published, draft, draftBase } = await versions(session, heads, id);
    const current = { published, draft };
    const outdated = draft !== null && draftBase !== published;
    const source = from ?? (draft ? 'draft' : published ? 'published' : 'new');
    if (source === 'new') return { files: new Map(), from: source, base: current, current, outdated };
    const tree = current[source];
    if (!tree) throw new Failure('NOT_FOUND', source === 'draft' ? 'There is no saved draft.' : 'This entry is not published.');
    // A draft keeps the published version it started from, so publishing it cannot silently undo later changes.
    const base = source === 'draft' ? { published: draftBase, draft } : current;
    return { files: await readFolder(session, tree), from: source, base, current, outdated };
  }

  async function list(section?: string, signal?: AbortSignal) {
    return withScratch(async scratch => {
      const session = await connect(signal);
      const heads = await synchronize(session);
      const publishedRoot = await materialize(session, heads.publish, join(scratch, 'published'));
      const root = await materialize(session, heads.drafts, join(scratch, 'drafts'));
      const live = await contract(website, 'list', { root: publishedRoot, section }, signal);
      const saved = await contract(website, 'list', { root, section, publishedRoot }, signal);
      const rows = new Map<string, Record<string, unknown>>();
      for (const [key, { entries }] of [['published', live], ['draft', saved]] as const) {
        for (const { section, slug, card, errors } of entries) {
          const id = `${section}/${slug}`;
          rows.set(id, { section, slug, published: null, draft: null, ...rows.get(id), [key]: { card, ...(errors?.length ? { errors } : {}) } });
        }
      }
      const errors = [...live.errors ?? [], ...saved.errors ?? []];
      return { entries: [...rows.values()], ...(errors.length ? { errors } : {}) };
    });
  }

  /** Checks files, or the saved draft, as if published now. Optionally leaves that version of the site in `site`. */
  async function inspect(id: Identity, files: Files | undefined, site?: { dir: string; others: Iterable<[Identity, Files]> }, signal?: AbortSignal) {
    return withScratch(async scratch => {
      const session = await connect(signal);
      const heads = await synchronize(session);
      const draft = files ? null : await folder(session, heads.drafts, prefixOf(id));
      if (!files && !draft) throw new Failure('NOT_FOUND', 'There is no saved draft. Upload the files first.');
      const candidate = files ?? checkFiles(await readFolder(session, draft!));
      const root = await materialize(session, heads.publish, join(scratch, 'published'));
      await writeFolder(root, prefixOf(id), candidate);
      const check = await inspectRoot({ ...id, root }, signal);
      if (site) {
        const next = join(site.dir, 'next');
        const old = join(site.dir, 'old');
        await rm(next, { recursive: true, force: true });
        await rm(old, { recursive: true, force: true });
        await materialize(session, heads.publish, next);
        for (const [other, overlay] of site.others) await writeFolder(next, prefixOf(other), overlay);
        await writeFolder(next, prefixOf(id), candidate);
        await rename(join(site.dir, 'site'), old).catch(() => {});
        await rename(next, join(site.dir, 'site'));
        await rm(old, { recursive: true, force: true });
      }
      return { ...check, files: candidate };
    });
  }

  async function check() {
    const session = await connect();
    await session.checkout(false);
    if (session.remote) await session.remoteHeads();
  }

  /** Setup only: also proves push authorization and compatible history, without publishing. */
  async function verify() {
    const session = await connect();
    const { remote, git, checkout, local, remoteHeads, fetch } = session;
    await checkout(false);
    if (!remote) return;
    const heads = await remoteHeads();
    await withScratch(async scratch => {
      // A dry run negotiates push access but never updates a ref. The probe commit stays in a scratch repository.
      const env = { GIT_DIR: scratch };
      await git(['init', '--quiet', '--bare', scratch]);
      const identity = { GIT_AUTHOR_NAME: 'Personal Website Publish MCP', GIT_AUTHOR_EMAIL: 'mcp@localhost',
        GIT_COMMITTER_NAME: 'Personal Website Publish MCP', GIT_COMMITTER_EMAIL: 'mcp@localhost' };
      const probe = await git(['commit-tree', await git(['mktree'], { env, input: '' }), '-m', 'Access check'], { env: { ...env, ...identity } });
      await git(['push', '--dry-run', '--', remote, `${probe}:refs/heads/personal-web-publish-access-check`], {
        env, network: true, message: 'The credential can read the content repository but cannot write to it.',
      });
    });
    for (const target of ['publish', 'drafts'] as const) {
      const own = await local(target);
      if (!own || own === heads[target]) continue;
      const message = `The local ${target} branch has commits the remote does not. Setup never uploads or discards them; reconcile the histories first.`;
      if (!heads[target]) throw new Failure('DIVERGED', message);
      await fetch([target]);
      await git(['merge-base', '--is-ancestor', own, heads[target]], { message });
    }
  }

  // One queue: a shared HTTP endpoint receives concurrent calls from several projects.
  let tail = Promise.resolve();
  function queued<A extends unknown[], R>(work: (...args: A) => Promise<R>) {
    return (...args: A) => {
      const next = tail.then(() => work(...args));
      tail = next.then(() => {}, () => {});
      return next;
    };
  }
  return {
    guide: async (section?: string) => ({ ...await contract(website, 'guide', { section }), websiteRevision }),
    /** Confirms the checkout and remote are readable now. */
    check,
    verify,
    list: queued(list),
    open: queued(open),
    inspect: queued(inspect),
    saveDraft: queued((id: Identity, files: Files, base: Base, label: string, signal?: AbortSignal) =>
      writeDraft(id, files, base.draft, base.published, label, signal)),
    /** Without files, publishes the saved draft. */
    publish: queued((id: Identity, files: Files | undefined, base: Base, label: string, signal?: AbortSignal) =>
      writePublished(id, files, base, label, signal)),
    remove: queued((id: Identity, from: 'draft' | 'published', base: Base, label: string, signal?: AbortSignal) => from === 'draft'
      ? writeDraft(id, null, base.draft, null, label, signal)
      : writePublished(id, null, base, label, signal)),
  };
}
