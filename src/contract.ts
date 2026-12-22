import { z } from 'zod';
import { Failure, run } from './process.ts';

const segment = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(255);
export const filter = z.strictObject({ section: segment.optional() });
export const identity = z.strictObject({ section: segment, slug: segment });
export const mutation = identity.extend({
  action: z.enum(['create', 'update', 'delete']),
  expectedVersion: z.string().min(1).max(256).nullable().describe('null on create; otherwise the version returned by read_entry.'),
  entry: z.record(z.string(), z.unknown()).optional().describe('Full replacement per get_guide. Keep an existing asset by including its path and sha256 instead of bytes. Omit entry on delete.'),
});
export type Mutation = z.infer<typeof mutation>;
export type Query = { op: 'list'; section?: string } | { op: 'read'; section: string; slug: string; includeAssetBytes?: boolean } |
  { op: 'validate' | 'plan'; mutation: Mutation };

const response = z.discriminatedUnion('ok', [
  z.object({ v: z.literal(1), ok: z.literal(true), data: z.record(z.string(), z.unknown()) }),
  z.object({ v: z.literal(1), ok: z.literal(false), errors: z.array(z.object({
    code: z.string(), pointer: z.string(), message: z.string(),
  })).min(1) }),
]);

export const planSchema = z.object({
  baseVersion: z.string().nullable(),
  puts: z.array(z.object({ path: z.string(), base64: z.base64() })),
  deletes: z.array(z.string()),
});

export async function contract(website: string, request: { op: 'guide'; section?: string } | (Query & { root: string }), signal?: AbortSignal) {
  const payload = request.op === 'read' ? { ...request, includeAssetBytes: request.includeAssetBytes ?? false } : request;
  const result = await run(process.execPath, ['scripts/content-contract.mjs'], website, {}, JSON.stringify({ v: 1, ...payload }), signal);
  const unavailable = new Failure('CONTRACT', 'Website contract v1 unavailable or incompatible. Check the website checkout and its dependencies.');
  if (result.status > 1) throw unavailable;
  let body: unknown;
  try { body = JSON.parse(result.output.toString()); } catch { throw unavailable; }
  const parsed = response.safeParse(body);
  if (!parsed.success) throw unavailable;
  const reply = parsed.data;
  if (!reply.ok) throw new Failure('INVALID', 'Website rejected the request.', reply.errors);
  if (result.status !== 0) throw unavailable;
  return reply.data;
}
