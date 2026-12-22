// Owner commands. The host CLI runs these in a one-off container; MCP clients cannot reach them.
import { text } from 'node:stream/consumers';
import { ZodError } from 'zod';
import { issuePairingCode, listClients, revokeClient } from './oauth.ts';
import { Failure } from './process.ts';
import { createPublisher } from './publisher.ts';
import { readStorage, runtime, storageSchema, tokenExpiry, writeStorage } from './storage.ts';

const { stateDir, ...paths } = runtime();

async function main([command, argument]: string[]) {
  switch (command) {
    case 'connect-storage': {
      const candidate = storageSchema.parse(JSON.parse(await text(process.stdin)));
      await createPublisher({ ...paths, storage: async () => candidate }).verify();
      await writeStorage(stateDir, candidate);
      return {};
    }
    case 'storage': {
      const { provider, branch, ...rest } = await readStorage(stateDir);
      return { provider, branch, remote: 'remote' in rest ? rest.remote : undefined };
    }
    case 'check': {
      const storage = await readStorage(stateDir);
      await createPublisher({ ...paths, storage: async () => storage }).check();
      return { expires: 'token' in storage ? tokenExpiry(storage.token) : undefined };
    }
    case 'pair':
      await createPublisher({ ...paths, storage: () => readStorage(stateDir) }).check();
      return { code: issuePairingCode(stateDir, argument ?? '') };
    case 'clients': return { clients: listClients(stateDir) };
    case 'revoke': return { revoked: revokeClient(stateDir, argument ?? '') };
    default: throw new Error('Unknown command.');
  }
}

try {
  console.log(JSON.stringify({ ok: true, ...await main(process.argv.slice(2)) }));
} catch (error) {
  // Schema messages are ours; never echo the rejected input, which may contain a credential.
  const message = error instanceof ZodError ? error.issues.map(issue => issue.message).join(' ')
    : error instanceof SyntaxError ? 'Invalid settings.' : (error as Error).message;
  console.log(JSON.stringify({ ok: false, code: error instanceof Failure ? error.errors[0]?.code : undefined, message }));
}
