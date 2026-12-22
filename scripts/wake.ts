// On-demand mode only. A LaunchAgent runs a copy of this file outside the project, because macOS may
// deny background processes access to Documents. Keep it free of project imports.
import { execFile } from 'node:child_process';
import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

export type WakeOptions = {
  backendPort: number;
  start: () => Promise<unknown>;
  stop: () => Promise<unknown>;
  idleMs?: number;
  startTimeoutMs?: number;
};

export function createWake({ backendPort, start, stop, idleMs = 15 * 60_000, startTimeoutMs = 45_000 }: WakeOptions) {
  let active = 0;
  let starting: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;

  const server = createServer(async (req, res) => {
    const host = `127.0.0.1:${req.socket.localPort}`;
    // Web pages must not be able to wake the container.
    if (req.headers.host !== host || (req.headers.origin !== undefined && req.headers.origin !== `http://${host}`)) {
      res.writeHead(403, { Connection: 'close' }).end();
      return;
    }
    active++;
    clearTimeout(timer);
    res.once('close', () => {
      if (--active === 0) idle();
    });
    try {
      await ensureRunning(host);
    } catch {
      if (!res.destroyed) res.writeHead(503, { Connection: 'close', 'Retry-After': '10' }).end('Personal Website Publish MCP could not start. Check Docker.');
      return;
    }
    if (!res.destroyed) forward(req, res);
  });

  function idle() {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (active) return;
      // Requests that arrive while stopping wait, then start the container again.
      stopping = stop().then(() => {}, () => {}).finally(() => { stopping = undefined; });
    }, idleMs);
  }

  function ready(host: string) {
    return new Promise<boolean>(resolve => {
      const probe = request({
        host: '127.0.0.1', port: backendPort, path: '/.well-known/oauth-protected-resource/mcp', headers: { Host: host }, timeout: 2000,
      }, res => { res.resume(); resolve(res.statusCode === 200); });
      probe.on('timeout', () => probe.destroy());
      probe.on('error', () => resolve(false));
      probe.end();
    });
  }

  async function ensureRunning(host: string) {
    await stopping;
    if (!starting && await ready(host)) return;
    // Concurrent first requests share one start.
    starting ??= (async () => {
      await start();
      const deadline = Date.now() + startTimeoutMs;
      while (!await ready(host)) {
        if (Date.now() > deadline) throw new Error('Container did not become ready.');
        await delay(100);
      }
    })().finally(() => { starting = undefined; });
    await starting;
  }

  function forward(req: IncomingMessage, res: ServerResponse) {
    const upstream = request({
      host: '127.0.0.1', port: backendPort, method: req.method, path: req.url, headers: req.headers,
    }, reply => {
      res.writeHead(reply.statusCode ?? 502, reply.headers);
      reply.pipe(res);
      reply.on('error', () => res.destroy());
    });
    upstream.on('error', () => {
      if (res.headersSent) res.destroy();
      else res.writeHead(502, { Connection: 'close' }).end();
    });
    // Propagate a client disconnect so the server can cancel the publication.
    res.once('close', () => { if (!res.writableFinished) upstream.destroy(); });
    req.pipe(upstream);
  }

  server.on('listening', idle);
  server.on('close', () => clearTimeout(timer));
  return server;
}

if (import.meta.main) {
  const [publicPort, backendPort, ...containers] = process.argv.slice(2);
  if (!containers.length || !Number(publicPort) || !Number(backendPort)) throw new Error('Usage: wake.ts <public-port> <backend-port> <container>...');
  const run = promisify(execFile);
  const server = createWake({
    backendPort: Number(backendPort),
    async start() {
      try { await run('docker', ['start', ...containers], { timeout: 20_000 }); } catch {
        // OrbStack may be closed. Starting it does not start unrelated containers without a restart policy.
        await run('orbctl', ['start'], { timeout: 30_000 });
        await run('docker', ['start', ...containers], { timeout: 20_000 });
      }
    },
    // Do not launch Docker just to stop a container that cannot be running.
    stop: () => run('docker', ['stop', ...containers], { timeout: 30_000 }),
  });
  server.listen(Number(publicPort), '127.0.0.1');
}
