import { z } from 'zod';
import { Failure, run } from './process.ts';

const segment = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(255);
export const filter = z.strictObject({ section: segment.optional() });
export const identity = z.strictObject({ section: segment, slug: segment });
export type Identity = z.infer<typeof identity>;

const version = z.string().regex(/^[0-9a-f]{40,64}$/).nullable();
export const base = z.strictObject({ published: version, draft: version })
  .describe('The base returned by open_entry, unchanged. It identifies the versions your files started from.');
export type Base = z.infer<typeof base>;

const problem = z.object({
  code: z.string(), pointer: z.string(), message: z.string(), file: z.string().optional(), line: z.number().optional(),
});
const response = z.discriminatedUnion('ok', [
  z.object({ v: z.literal(2), ok: z.literal(true), data: z.record(z.string(), z.unknown()) }),
  z.object({ v: z.literal(2), ok: z.literal(false), errors: z.array(problem).min(1) }),
]);

const card = z.record(z.string(), z.unknown()).nullable();
const results = {
  guide: z.looseObject({ sections: z.array(z.string()) }),
  list: z.object({
    entries: z.array(z.object({
      section: z.string(), slug: z.string(), card,
      errors: z.array(problem).optional(),
    })),
    errors: z.array(problem).optional(),
  }),
  check: z.object({
    exists: z.boolean(), card, errors: z.array(problem), warnings: z.array(problem),
  }),
};
type Requests = {
  guide: { section?: string };
  list: { root: string; section?: string; publishedRoot?: string };
  check: Identity & { root: string; publishedRoot?: string };
};

/** The website owns the format. It runs as a separate process and never sees Git or credentials. */
export async function contract<Op extends keyof Requests>(website: string, op: Op, request: Requests[Op], signal?: AbortSignal) {
  const result = await run(process.execPath, ['scripts/content-contract.mjs'], website, {}, JSON.stringify({ v: 2, op, ...request }), signal);
  const unavailable = new Failure('CONTRACT', 'Website contract v2 unavailable or incompatible. Check the website checkout and its dependencies.');
  if (result.status > 1) throw unavailable;
  let body: unknown;
  try { body = JSON.parse(result.output.toString()); } catch { throw unavailable; }
  const reply = response.safeParse(body);
  if (!reply.success) throw unavailable;
  if (!reply.data.ok) throw new Failure('INVALID', 'Website rejected the request.', reply.data.errors);
  const data = results[op].safeParse(reply.data.data);
  if (result.status !== 0 || !data.success) throw unavailable;
  return data.data as z.infer<typeof results[Op]>;
}
