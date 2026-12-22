import { dirname } from 'node:path/posix';
import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';
import { extract, pack } from 'tar-stream';
import { Failure } from './process.ts';

/** One entry folder. Paths are relative to it and use forward slashes. */
export type Files = Map<string, Buffer>;

const maxFiles = 500;
export const maxBytes = 12 * 1024 * 1024;

export function safePath(path: string) {
  return !/[\\:\p{Cc}]/u.test(path) && Buffer.byteLength(path) <= 1024 &&
    path.split('/').every(part => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git');
}

/** Storage safety only. The website decides which files belong in an entry. */
export function checkFiles(files: Files) {
  if (!files.size) throw new Failure('INVALID', 'The folder is empty.');
  if (files.size > maxFiles) throw new Failure('LIMIT', `An entry can hold at most ${maxFiles} files.`);
  let total = 0;
  const spellings = new Map<string, string>();
  for (const [path, bytes] of files) {
    if (!safePath(path)) throw new Failure('INVALID', 'The folder contains an unsafe path.');
    total += bytes.length;
    // macOS checkouts cannot hold paths that differ only by case.
    for (let part = path; part !== '.'; part = dirname(part)) {
      if (part !== path && files.has(part)) throw new Failure('INVALID', `${part} is both a file and a folder.`);
      const key = part.toLowerCase();
      const previous = spellings.get(key);
      if (previous === part) break;
      if (previous !== undefined) throw new Failure('INVALID', `Paths cannot differ only by case: ${part}`);
      spellings.set(key, part);
    }
  }
  if (total > maxBytes) throw new Failure('LIMIT', 'The folder exceeds 12 MiB.');
  return files;
}

export async function packFiles(files: Files) {
  const archive = pack();
  for (const [name, bytes] of files) archive.entry({ name, mode: 0o644 }, bytes);
  archive.finalize();
  const chunks: Buffer[] = [];
  for await (const chunk of archive) chunks.push(chunk as Buffer);
  return promisify(gzip)(Buffer.concat(chunks));
}

export async function unpackFiles(archive: Buffer) {
  let tar: Buffer;
  // Bound decompression before parsing; headers and padding need some room beyond the content limit.
  try { tar = await promisify(gunzip)(archive, { maxOutputLength: maxBytes + 2 * 1024 * 1024 }); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') throw new Failure('LIMIT', 'The folder exceeds 12 MiB.');
    throw new Failure('INVALID', 'Send the folder as a .tar.gz archive.');
  }
  const files: Files = new Map();
  const reader = extract();
  reader.end(tar);
  try {
    for await (const entry of reader) {
      const { name, type } = entry.header;
      const chunks: Buffer[] = [];
      for await (const chunk of entry) chunks.push(chunk as Buffer);
      if (type === 'directory') continue;
      const path = name.replace(/^(?:\.\/)+/, '');
      const file = path.split('/').at(-1)!;
      // Finder and bsdtar add these on macOS.
      if (file === '.DS_Store' || file.startsWith('._')) continue;
      if (type !== 'file') throw new Failure('INVALID', `Only regular files are allowed: ${path}`);
      if (files.has(path)) throw new Failure('INVALID', `Duplicate file: ${path}`);
      files.set(path, Buffer.concat(chunks));
    }
  } catch (error) {
    if (error instanceof Failure) throw error;
    throw new Failure('INVALID', 'The archive is damaged.');
  }
  return checkFiles(files);
}
