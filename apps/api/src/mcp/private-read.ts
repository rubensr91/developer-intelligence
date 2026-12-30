import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

const MAX_BYTES = 256 * 1024;
const repository = resolve(__dirname, '../../../..');
const invalid = () => new Error('Invalid or inaccessible private MCP snapshot');
function inside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}
function privateOwner(info: { mode: number; uid: number }): boolean {
  return typeof process.getuid === 'function' && info.uid === process.getuid() && (info.mode & 0o077) === 0;
}
export async function privateDirectory(path: string): Promise<string> {
  if (!isAbsolute(path) || path !== resolve(path) || path.includes('\0') || inside(repository, path) || inside(path, repository)) throw invalid();
  const info = await lstat(path);
  if (!info.isDirectory() || !privateOwner(info) || await realpath(path) !== path) throw invalid();
  return path;
}
export async function readPrivateSnapshot(dir: string, name: string): Promise<string | null> {
  // Callers construct fixed, validated basenames; never accept filenames from a client.
  if (!/^(?:daily-\d{4}-\d{2}-\d{2}\.json|learning-plan\.json|context-selection\.json|context-gateway\.json)$/.test(name)) throw invalid();
  await privateDirectory(dir);
  const path = join(dir, name);
  const maxBytes = name === 'context-selection.json' ? 2048 : MAX_BYTES;
  const info = await lstat(path).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null;
    throw invalid();
  });
  if (info === null) return null;
  if (!info.isFile() || !privateOwner(info) || info.nlink !== 1 || info.size > maxBytes || await realpath(path) !== path) throw invalid();
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || !privateOwner(stat) || stat.nlink !== 1 || stat.dev !== info.dev || stat.ino !== info.ino || stat.size !== info.size) throw invalid();
    const buffer = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== info.size || (await handle.stat()).mtimeMs !== stat.mtimeMs) throw invalid();
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: name === 'context-selection.json' || name === 'context-gateway.json' }).decode(buffer.subarray(0, offset));
  } finally { await handle.close(); }
}
export async function boundedStdin(input: AsyncIterable<Buffer | string>): Promise<string> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of input) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += buffer.length;
    if (length > MAX_BYTES) throw invalid();
    chunks.push(buffer);
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
}
