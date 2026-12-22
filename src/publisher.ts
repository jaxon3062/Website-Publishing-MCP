import { mkdir, mkdtemp, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { contract, planSchema, type Query } from './contract.ts';
import { checkCancellation, Failure, run } from './process.ts';
import { credentials, recovery, type Storage } from './storage.ts';

export type Settings = {
  repo: string;
  website: string;
  websiteRevision?: string;
  /** Read for every operation, so replaced credentials apply without a restart. */
  storage: () => Promise<Storage>;
};
const sections = { projects: true, research: true, writing: true, about: true, playground: true };
const gitEnv = {
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
  GIT_NO_REPLACE_OBJECTS: '1', GIT_LITERAL_PATHSPECS: '1', GIT_ALLOW_PROTOCOL: 'https:file',
};

function checkedPath(root: string, path: string, prefix?: string) {
  if ((prefix && !path.startsWith(prefix + '/')) || /[\\:\p{Cc}]/u.test(path) ||
    path.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) {
    throw new Failure('CONTRACT', 'Unexpected path in the content entry.');
  }
  return join(root, path);
}

const regularMode = (mode: string) => mode === '100644' || mode === '100755';
type TreeItem = { mode: string; oid: string; size: number };

function rejectCaseAliases(prefix: string, paths: Iterable<string>) {
  const seen = new Map<string, string>();
  for (const path of paths) {
    let part = path;
    while (part.length > prefix.length) {
      const key = part.toLowerCase();
      const previous = seen.get(key);
      if (previous === part) break;
      if (previous !== undefined) {
        throw new Failure('INVALID', 'Asset paths cannot differ only by case, including from existing paths.');
      }
      seen.set(key, part);
      part = dirname(part);
    }
  }
}

function stagingMismatch() {
  return new Failure('CONTRACT', 'The staged tree does not match the validated content plan. Nothing was published.');
}

export interface Publisher {
  guide(section?: string): Promise<Record<string, unknown>>;
  query(request: Query, workspace: string, signal?: AbortSignal): Promise<Record<string, unknown>>;
  /** Confirms the checkout and remote are readable now. */
  check(): Promise<void>;
  /** Setup only: also proves push authorization and compatible history, without publishing. */
  verify(): Promise<void>;
}

export function createPublisher(settings: Settings): Publisher {
  const { website, websiteRevision = 'development' } = settings;

  async function open(signal?: AbortSignal) {
    checkCancellation(signal);
    const storage = await settings.storage();
    const { remote } = storage;
    const branch = `refs/heads/${storage.branch}`;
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

    async function head(write: boolean) {
      if (await git(['rev-parse', '--show-toplevel']) !== repo || await git(['symbolic-ref', 'HEAD']) !== branch) {
        throw new Failure('CHECKOUT', `Use a dedicated portfolio-content checkout on the ${storage.branch} branch.`);
      }
      if (write) {
        const status = await gitBytes(['status', '--porcelain=v1', '-z', '--ignored', '--untracked-files=all']);
        if (status.toString().split('\0').some(row => row && !(
          (row.startsWith('?? ') || row.startsWith('!! ')) && row.slice(3).split('/').at(-1) === '.DS_Store'
        ))) {
          throw new Failure('CHECKOUT', 'Commit or remove local changes in the content checkout before writing.');
        }
      }
      return git(['rev-parse', '--verify', '--quiet', 'HEAD'], { allow: 1 });
    }

    const reading = {
      network: true,
      message: 'Cannot reach the content repository. Nothing was read or published. Retry when the connection returns; your MCP login is still valid.',
    };
    async function remoteHead() {
      if (!remote) return '';
      return (await git(['ls-remote', '--heads', '--', remote, branch], reading)).split('\t', 1)[0] ?? '';
    }

    async function upstream() {
      if (!remote || !await remoteHead()) return '';
      await git(['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--', remote, branch], reading);
      return git(['rev-parse', '--verify', 'FETCH_HEAD']);
    }
    return { remote, branch, gitBytes, git, head, remoteHead, upstream, reading };
  }

  async function check() {
    const { head, remoteHead } = await open();
    await head(false);
    await remoteHead();
  }

  async function verify() {
    const { remote, branch, git, head, remoteHead, reading } = await open();
    const local = await head(false);
    if (!remote) return;
    const base = await remoteHead();
    const scratch = await mkdtemp(join(tmpdir(), 'portfolio-'));
    try {
      // A dry run negotiates push access but never updates a ref. The probe commit stays in a scratch repository.
      const env = { GIT_DIR: scratch };
      await git(['init', '--quiet', '--bare', scratch]);
      const identity = { GIT_AUTHOR_NAME: 'Portfolio MCP', GIT_AUTHOR_EMAIL: 'mcp@localhost',
        GIT_COMMITTER_NAME: 'Portfolio MCP', GIT_COMMITTER_EMAIL: 'mcp@localhost' };
      const probe = await git(['commit-tree', await git(['mktree'], { env, input: '' }), '-m', 'Access check'], { env: { ...env, ...identity } });
      await git(['push', '--dry-run', '--', remote, `${probe}:refs/heads/portfolio-mcp-access-check`], {
        env, network: true, message: 'The credential can read the content repository but cannot write to it.',
      });
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
    if (!local || local === base) return;
    const message = 'The local checkout has commits the remote does not. Setup never uploads or discards them; reconcile the histories first.';
    if (!base) throw new Failure('DIVERGED', message);
    await git(['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--', remote, branch], reading);
    await git(['merge-base', '--is-ancestor', local, base], { message });
  }

  async function transact(request: Query, workspace: string, signal?: AbortSignal) {
    const { remote, branch, gitBytes, git, head, upstream } = await open(signal);
    const merge = (revision: string, message?: string) => git(['merge', '--ff-only', '--no-edit', revision], { publish: true, message });

    async function synchronize(write: boolean) {
      const local = await head(write);
      if (!remote) return local;
      const base = await upstream();
      if (!write || base === local) return base;
      if (local && !base) throw new Failure('DIVERGED', 'Remote branch missing. Explicitly publish or archive local history before connecting.');
      if (local) await git(['merge-base', '--is-ancestor', local, base], {
        message: 'Local history is ahead of or diverges from the remote. Reconcile it before publishing.',
      });
      if (await head(true) !== local) throw new Failure('CONFLICT', 'Content checkout changed. Read the current version and try again.');
      checkCancellation(signal);
      await merge(base);
      return base;
    }

    async function manifest(tree: string) {
      const files = new Map<string, TreeItem>();
      if (!tree) return files;
      const listing = await gitBytes(['ls-tree', '-rlz', tree]);
      const paths = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
      for (const row of paths.decode(listing).split('\0')) {
        if (!row) continue;
        const tab = row.indexOf('\t');
        const path = row.slice(tab + 1);
        const [mode, , oid, size] = row.slice(0, tab).trim().split(/ +/);
        if (!mode || !oid) throw new Failure('GIT', 'Could not read the Git tree.');
        if (Object.hasOwn(sections, path.split('/', 1)[0] ?? '') && !regularMode(mode)) {
          throw new Failure('CHECKOUT', 'Content sections must contain only regular files.');
        }
        files.set(path, { mode, oid, size: Number(size) });
      }
      return files;
    }

    async function materialize(root: string, files: Map<string, TreeItem>, puts?: Map<string, Buffer>) {
      await mkdir(root);
      // Read raw objects, not checkout filters or git archive attributes. Bound each batch's output.
      let batch: [string, TreeItem][] = [];
      let size = 0;
      async function flush() {
        const data = await gitBytes(['cat-file', '--batch'], { input: batch.map(([, file]) => file.oid + '\n').join('') });
        let offset = 0;
        for (const [path, file] of batch) {
          checkCancellation(signal);
          const header = `${file.oid} blob ${file.size}\n`;
          const start = offset + header.length;
          const end = start + file.size;
          if (data.toString('ascii', offset, start) !== header || data[end] !== 10) {
            throw new Failure('GIT', 'Could not export a content blob from the Git tree.');
          }
          const bytes = data.subarray(start, end);
          const expected = puts?.get(path);
          if (expected && !bytes.equals(expected)) throw stagingMismatch();
          const destination = checkedPath(root, path);
          await mkdir(dirname(destination), { recursive: true });
          await writeFile(destination, bytes, { flag: 'wx', mode: file.mode === '100755' ? 0o755 : 0o644 });
          offset = end + 1;
        }
        batch = [];
        size = 0;
      }
      for (const [path, file] of files) {
        if (!Object.hasOwn(sections, path.split('/', 1)[0] ?? '')) continue;
        if (batch.length && size + file.size + 128 > 12 * 1024 * 1024) await flush();
        batch.push([path, file]);
        size += file.size + 128;
      }
      if (batch.length) await flush();
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      const base = await synchronize(request.op === 'plan');
      const scratch = await mkdtemp(join(tmpdir(), 'portfolio-'));
      try {
        const root = join(scratch, 'snapshot');
        const original = await manifest(base);
        await materialize(root, original);
        const result = await contract(website, { ...request, root }, signal);
        if (request.op !== 'plan') return { ...result, revision: base || null };
        const { mutation } = request;
        const plan = planSchema.safeParse(result);
        if (!plan.success || plan.data.baseVersion !== mutation.expectedVersion) {
          throw new Failure('CONFLICT', 'Plan does not match the requested version. Read the entry again.');
        }
        const { action, section, slug, expectedVersion } = mutation;
        const prefix = `${section}/${slug}`;
        const { puts, deletes } = plan.data;
        if (!puts.length && !deletes.length) {
          return { action, section, slug, version: expectedVersion, revision: base, websiteRevision, delivery: 'unchanged' };
        }
        const removed = new Set(deletes);
        const replacement = new Map<string, Buffer>();
        for (const path of deletes) checkedPath(root, path, prefix);
        for (const { path, base64 } of puts) {
          checkedPath(root, path, prefix);
          if (replacement.has(path) || removed.has(path)) throw stagingMismatch();
          replacement.set(path, Buffer.from(base64, 'base64'));
        }
        if (action !== 'delete') {
          rejectCaseAliases(prefix, [...original.keys()].filter(path => path.startsWith(prefix + '/')).concat([...replacement.keys()]));
        }
        for (const path of removed) await unlink(checkedPath(root, path, prefix));
        for (const [path, bytes] of replacement) {
          const file = checkedPath(root, path, prefix);
          await mkdir(dirname(file), { recursive: true });
          await writeFile(file, bytes);
        }
        const env = {
          GIT_INDEX_FILE: join(scratch, 'index'), GIT_WORK_TREE: root, GIT_DIR: await git(['rev-parse', '--absolute-git-dir']),
        };
        if (base) await git(['read-tree', base], { env });
        await git(['add', '--all', '--force', '--', prefix], { env });
        const tree = await git(['write-tree'], { env });
        const staged = await manifest(tree);
        // The contract validated the post-plan snapshot. Prove the staged tree matches that snapshot,
        // including deletions and files outside the target, before reading the resulting entry version.
        for (const [path, file] of original) {
          if (replacement.has(path)) continue;
          const actual = staged.get(path);
          if (removed.has(path) ? actual !== undefined : !actual || actual.oid !== file.oid || actual.mode !== file.mode) {
            throw stagingMismatch();
          }
        }
        for (const [path, file] of staged) {
          if (!original.has(path) && !replacement.has(path)) throw stagingMismatch();
          if (replacement.has(path) && (!regularMode(file.mode) || file.mode !== (original.get(path)?.mode ?? '100644'))) {
            throw stagingMismatch();
          }
        }
        for (const path of replacement.keys()) if (!staged.has(path)) throw stagingMismatch();
        let version: string | null = null;
        if (action === 'delete') {
          if (replacement.size || [...staged.keys()].some(path => path.startsWith(prefix + '/'))) throw stagingMismatch();
        } else {
          const stagedRoot = join(scratch, 'staged');
          await materialize(stagedRoot, staged, replacement);
          const entry = await contract(website, { op: 'read', section, slug, root: stagedRoot }, signal);
          if (typeof entry.version !== 'string' || entry.errors !== undefined) throw stagingMismatch();
          version = entry.version;
        }
        const revision = await git(['commit-tree', tree, ...(base ? ['-p', base] : []), '-m', `${action} ${prefix} (${workspace})`], {
          env: { GIT_AUTHOR_NAME: workspace, GIT_AUTHOR_EMAIL: 'agent@localhost',
            GIT_COMMITTER_NAME: 'Portfolio MCP', GIT_COMMITTER_EMAIL: 'mcp@localhost' },
        });
        if (await head(true) !== base) continue;
        checkCancellation(signal);
        if (remote) {
          try {
            await git(['push', '--no-follow-tags', '--', remote, `${revision}:${branch}`], { network: true, publish: true });
          } catch (error) {
            const code = error instanceof Failure ? error.errors[0]?.code : undefined;
            if (code === 'CANCELLED' || code === 'STORAGE_AUTH') throw error;
            // A rejected fast-forward warrants replanning only if someone actually moved the ref.
            const current = await upstream().catch(() => null);
            if (current && current !== base && current !== revision) continue;
            if (current !== revision) throw new Failure('PUSH_FAILED', 'Push not confirmed. Read the entry again before retrying.');
          }
        }
        await merge(revision, remote ? `Pushed ${revision}, but the local checkout needs synchronization.` :
          'Local checkout changed. Read again before retrying.');
        return { action, section, slug, version, revision, websiteRevision, delivery: remote ? 'pushed' : 'local-only' };
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    }
    throw new Failure('CONFLICT', 'Content changed during publication. Read the current version and try again.');
  }

  // A shared stateless HTTP endpoint can receive concurrent calls from multiple projects.
  let tail = Promise.resolve();
  return {
    check,
    verify,
    async guide(section?: string) {
      return { ...await contract(website, { op: 'guide', section }), websiteRevision };
    },
    query(request: Query, workspace: string, signal?: AbortSignal) {
      const next = tail.then(() => transact(request, workspace, signal));
      tail = next.then(() => {}, () => {});
      return next;
    },
  };
}
