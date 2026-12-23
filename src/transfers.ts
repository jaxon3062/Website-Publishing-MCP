import { randomBytes } from 'node:crypto';
import type { Identity } from './contract.ts';
import type { Files } from './files.ts';
import { Failure } from './process.ts';

type Item = Identity & { label: string; files: Files };
/** With `replaces`, an upload is that one file, and the entry's other files stay as they were opened. */
type Link = Item & { replaces?: string };
const linkLifetime = 60 * 60_000;

/** Keeps the newest items in memory. Clients can always open or upload again. */
function recent<T>(limit: number) {
  const items = new Map<string, T>();
  return {
    items,
    add(value: T) {
      const id = randomBytes(24).toString('base64url');
      items.set(id, value);
      if (items.size > limit) items.delete(items.keys().next().value!);
      return id;
    },
  };
}

/**
 * Files move over short-lived links, so images never pass through a model and the server never reads a project.
 * A link can download and stage one entry. Only an authenticated tool call can save or publish what was staged.
 */
export function createTransfers() {
  const links = recent<Link & { expires: number }>(24);
  const uploads = recent<Item>(12);
  return {
    link(item: Link) {
      const expires = Date.now() + linkLifetime;
      return { token: links.add({ ...item, expires }), expires: new Date(expires).toISOString() };
    },
    find(token: string) {
      const link = links.items.get(token);
      if (link && link.expires > Date.now()) return link;
      links.items.delete(token);
      return undefined;
    },
    stage: (item: Item) => uploads.add(item),
    /** Each upload is immutable, so the version you previewed is the version that gets published. */
    staged(id: string, { section, slug }: Identity, label: string) {
      const upload = uploads.items.get(id);
      if (!upload || upload.label !== label) throw new Failure('NOT_FOUND', 'Unknown or expired upload. Upload the folder again.');
      if (upload.section !== section || upload.slug !== slug) throw new Failure('INVALID', 'This upload belongs to another entry.');
      return upload.files;
    },
  };
}
export type Transfers = ReturnType<typeof createTransfers>;
