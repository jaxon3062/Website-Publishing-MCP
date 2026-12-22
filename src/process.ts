import { execFile } from 'node:child_process';

export type Problem = { code: string; pointer: string; message: string; file?: string; line?: number };

export class Failure extends Error {
  readonly errors: Problem[];
  constructor(code: string, message: string, errors?: Problem[]) {
    super(message);
    this.errors = errors ?? [{ code, pointer: '', message }];
  }
}

export function checkCancellation(signal?: AbortSignal) {
  if (signal?.aborted) throw new Failure('CANCELLED', 'Request cancelled. Read the current entry before retrying a write.');
}

// Keep binary output intact for Git blobs. Never propagate child stderr, argv, or environment to clients.
export async function run(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, input?: string, signal?: AbortSignal) {
  checkCancellation(signal);
  const { promise, resolve, reject } = Promise.withResolvers<{ status: number; output: Buffer; authRejected: boolean }>();
  const child = execFile(command, args, {
    cwd, env: { PATH: process.env.PATH, LANG: 'C', ...env },
    timeout: 30_000, maxBuffer: 24 * 1024 * 1024, encoding: 'buffer', signal,
  }, (error, stdout, stderr) => {
    if (signal?.aborted) {
      try { checkCancellation(signal); } catch (failure) { reject(failure); }
      return;
    }
    const status = error ? error.code : 0;
    if (typeof status !== 'number') {
      reject(new Failure('UNAVAILABLE', 'Failed to run the website validator or Git. Check the server installation and connection.'));
      return;
    }
    resolve({ status, output: stdout, authRejected: status !== 0 &&
      /(?:returned error: (?:401|403)\b|authentication failed|could not read username|repository .*not found|token (?:has )?expired)/i.test(stderr.toString()) });
  });
  child.stdin!.on('error', (error: NodeJS.ErrnoException) => {
    // A child may reject the request and close stdin before consuming the body.
    if (!signal?.aborted && error.code !== 'EPIPE') reject(new Failure('UNAVAILABLE', 'Could not send request to the validator.'));
  });
  child.stdin!.end(input);
  return promise;
}
