import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { TokenRef } from './cloudflare.ts';

export const modes = ['login', 'manual', 'demand'] as const;
export type Mode = typeof modes[number];
export const container = 'personal-web-publish';
const previewContainer = 'personal-web-publish-preview';
export const publicPort = 47831;
const backendPort = 47832;
const agent = 'com.personal-web-publish.wake';
const root = resolve(import.meta.dirname, '..');

/** Host preferences only; credentials stay in the Docker volume. */
export type HostState = { mode: Mode; websiteRevision?: string; artifactsToken?: TokenRef };
export function readState(file = join(root, '.state/host.json')): HostState {
  if (!existsSync(file)) return { mode: 'login' };
  const state = JSON.parse(readFileSync(file, 'utf8')) as HostState;
  if (!modes.includes(state.mode)) throw new Error(`Unknown startup mode in ${file}.`);
  return state;
}
export function writeState(state: HostState, file = join(root, '.state/host.json')) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(`${file}.tmp`, JSON.stringify(state, null, 2) + '\n');
  renameSync(`${file}.tmp`, file);
}

export function run(command: string, args: string[], options: { env?: NodeJS.ProcessEnv; quiet?: boolean; allowFailure?: boolean } = {}) {
  const result = spawnSync(command, args, {
    cwd: root, encoding: 'utf8', stdio: options.quiet ? 'pipe' : 'inherit', env: { ...process.env, ...options.env },
  });
  if (result.error) throw new Error(`Cannot run ${command}. Is it installed?`);
  if (result.status !== 0 && !options.allowFailure) {
    throw new Error(`${command} ${args[0]} failed.${result.stderr ? `\n${result.stderr.trim()}` : ''}`);
  }
  return { status: result.status, output: result.stdout ?? '' };
}

export function composeEnv(mode: Mode) {
  return {
    PORTFOLIO_RESTART: mode === 'login' ? 'unless-stopped' : 'no',
    PORTFOLIO_PORT: String(mode === 'demand' ? backendPort : publicPort),
  };
}

export function build(websiteRevision?: string) {
  run('bash', ['scripts/build.sh'], { env: { WEBSITE_REVISION: websiteRevision ?? '' } });
}

/** Runs an owner command beside the service, so it works while the service is stopped. Input is never in argv. */
export function admin(args: string[], input = ''): Record<string, unknown> {
  const result = spawnSync('docker', ['compose', 'run', '--rm', '--no-deps', '-T', '--quiet-pull', 'publisher', 'node', 'src/admin.ts', ...args], {
    cwd: root, encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'], timeout: 120_000, killSignal: 'SIGKILL',
  });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') {
    throw new Error('Docker stopped responding. Restart Docker or OrbStack, then try again.');
  }
  let reply: { ok: boolean; message?: string } & Record<string, unknown>;
  try { reply = JSON.parse(result.stdout.trim().split('\n').at(-1) ?? ''); } catch {
    throw new Error(`Could not run the server image. Start Docker and run \`pnpm run deploy\`.\n${result.stderr?.trim() ?? ''}`);
  }
  if (!reply.ok) throw new Error(reply.message);
  return reply;
}

const escape = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
export function launchAgent(helper: string, log: string, path: string) {
  const strings = (values: string[]) => values.map(value => `<string>${escape(value)}</string>`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${agent}</string>
<key>ProgramArguments</key><array>${strings(['/usr/bin/env', 'node', helper, String(publicPort), String(backendPort), container, previewContainer])}</array>
<key>EnvironmentVariables</key><dict><key>PATH</key><string>${escape(path)}</string></dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ProcessType</key><string>Background</string>
<key>StandardErrorPath</key><string>${escape(log)}</string>
</dict></plist>
`;
}

const plist = join(homedir(), 'Library/LaunchAgents', `${agent}.plist`);
const support = join(homedir(), 'Library/Application Support/personal-web-publish');
const domain = () => `gui/${process.getuid!()}`;

function removeHelper() {
  if (process.platform !== 'darwin' || !existsSync(plist)) return;
  run('launchctl', ['bootout', `${domain()}/${agent}`], { quiet: true, allowFailure: true });
  rmSync(plist);
  rmSync(support, { recursive: true, force: true });
}

function installHelper() {
  mkdirSync(support, { recursive: true, mode: 0o700 });
  mkdirSync(dirname(plist), { recursive: true });
  const helper = join(support, 'wake.ts');
  copyFileSync(join(root, 'scripts/wake.ts'), helper);
  // Resolve Node through PATH so a package-manager upgrade does not break the agent.
  writeFileSync(plist, launchAgent(helper, join(support, 'wake.log'), `${dirname(process.execPath)}:${process.env.PATH}`));
  // bootout returns before launchd finishes unloading, so a prompt bootstrap can fail briefly.
  for (let attempt = 0; ; attempt++) {
    const { status } = run('launchctl', ['bootstrap', domain(), plist], { quiet: true, allowFailure: true });
    if (status === 0) return;
    if (attempt === 10) throw new Error('macOS refused the on-demand helper. Use login or manual mode instead.');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
  }
}

/** Fixed container names make a second server impossible; every mode recreates the same two containers. */
export function applyMode(mode: Mode) {
  if (mode === 'demand' && process.platform !== 'darwin') throw new Error('On-demand mode is available on macOS only.');
  removeHelper();
  run('docker', ['compose', 'up', '-d', '--wait', '--wait-timeout', '45', 'publisher', 'preview'], { env: composeEnv(mode) });
  if (mode === 'demand') installHelper();
  writeState({ ...readState(), mode });
}

export function status() {
  const { output, status: code } = run('docker', ['container', 'inspect', '--format', '{{.State.Status}}', container], { quiet: true, allowFailure: true });
  return code === 0 ? output.trim() : 'not running or Docker is stopped';
}
