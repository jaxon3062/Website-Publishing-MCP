import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';

export const endpoint = 'http://127.0.0.1:47831/mcp';
const name = 'personal-web-publish';
type Servers = Record<string, { url?: string } | undefined>;

function cli(command: string, args: string[]) {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  if (result.error) throw new Error(`Cannot run ${command}.`);
  return result;
}
function interactive(command: string, args: string[]) {
  return () => spawnSync(command, args, { stdio: 'inherit' }).status === 0;
}

function readJson(file: string): { mcpServers?: Servers } & Record<string, unknown> {
  if (!existsSync(file)) return {};
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch { /* Report below; never overwrite a file we cannot parse. */ }
  throw new Error(`Cannot read ${file}. Fix it, then try again.`);
}

/** True when already registered here; throws if the name belongs to a different server. */
function registered(url: string | undefined, exists: boolean) {
  if (exists && url !== endpoint) throw new Error(`An MCP server named "${name}" already exists with other settings. Rename or remove it first.`);
  return exists;
}

/** Adds only the missing entry through each client's user-level configuration. `login` starts its own OAuth flow. */
export const clients: Record<string, { register: () => void; login?: () => boolean; hint: string }> = {
  claude: {
    register() {
      const entry = readJson(join(process.env.CLAUDE_CONFIG_DIR ?? homedir(), '.claude.json')).mcpServers?.[name];
      if (registered(entry?.url, entry !== undefined)) return;
      const result = cli('claude', ['mcp', 'add', '--scope', 'user', '--transport', 'http', name, endpoint]);
      if (result.status !== 0) throw new Error(`Claude Code refused the registration.\n${result.stderr.trim()}`);
    },
    login: interactive('claude', ['mcp', 'login', name]),
    hint: `claude mcp login ${name}`,
  },
  codex: {
    // `codex mcp add` also starts the login, so it is deferred until a pairing code exists.
    register() {
      const result = cli('codex', ['mcp', 'get', name, '--json']);
      if (result.status === 0) registered(JSON.parse(result.stdout).transport?.url, true);
      else if (!result.stderr.includes('No MCP server named')) throw new Error(`Cannot read Codex settings.\n${result.stderr.trim()}`);
    },
    login() {
      const exists = cli('codex', ['mcp', 'get', name, '--json']).status === 0;
      return interactive('codex', exists ? ['mcp', 'login', name] : ['mcp', 'add', name, '--url', endpoint])();
    },
    hint: `codex mcp login ${name}`,
  },
  omp: {
    register() {
      const result = cli('omp', ['config', 'path']);
      const directory = result.stdout.trim();
      if (result.status !== 0 || !directory) throw new Error('Cannot locate the omp settings folder.');
      const file = join(directory, 'mcp.json');
      const config = readJson(file);
      const entry = config.mcpServers?.[name];
      if (registered(entry?.url, entry !== undefined)) return;
      config.mcpServers = { ...config.mcpServers, [name]: { type: 'http', url: endpoint } as { url: string } };
      mkdirSync(directory, { recursive: true });
      writeFileSync(`${file}.tmp`, JSON.stringify(config, null, 2) + '\n', { mode: existsSync(file) ? statSync(file).mode : 0o600 });
      renameSync(`${file}.tmp`, file);
    },
    hint: `inside omp: /mcp reload, then /mcp reauth ${name}`,
  },
};

const skill = resolve(import.meta.dirname, '../skills/publish-to-website');

/** Links the workflow skill, so every app reads this one copy. Codex and omp share a skills folder. */
export function installSkill(app: string) {
  const folder = app === 'claude'
    ? join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'skills')
    : join(homedir(), '.agents', 'skills');
  const link = join(folder, basename(skill));
  if (existsSync(link)) {
    if (realpathSync(link) === realpathSync(skill)) return link;
    throw new Error(`${link} is a different skill. Rename or remove it, then run \`pnpm personal-web-publish skill ${app}\`.`);
  }
  // Only a broken link can remain here, for example after this folder moved.
  if (lstatSync(link, { throwIfNoEntry: false })) unlinkSync(link);
  mkdirSync(folder, { recursive: true });
  symlinkSync(skill, link, 'dir');
  return link;
}

export function availableClients() {
  return Object.keys(clients).filter(client => !spawnSync(client, ['--version'], { stdio: 'ignore' }).error);
}
