import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { posix } from 'node:path';
import { z } from 'zod';

const folderName = z.string().regex(/^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,95}$/u);
const packageName = z.string().max(128).regex(/^(?:@[a-z\d][a-z\d._-]*\/)?[a-z\d][a-z\d._-]*$/i);
const packageVersion = z.string().max(80).regex(/^\d+\.\d+\.\d+(?:-[a-z\d.-]+)?(?:\+[a-z\d.-]+)?$/i);
export const observedWorkspaceSchema = z.strictObject({
  folder: folderName,
  name: packageName.optional(),
  version: packageVersion.optional()
});

const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const fileFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const maxManifestBytes = 64 * 1024;
const fdPath = (fd: number) => `/proc/self/fd/${fd}`;

function packageMetadata(root: number) {
  const path = `${fdPath(root)}/package.json`;
  const entry = lstatSync(path);
  if (!entry.isFile() || entry.nlink !== 1 || entry.size > maxManifestBytes) return {};
  const file = openSync(path, fileFlags);
  try {
    const stat = fstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== entry.ino || stat.dev !== entry.dev) return {};
    const buffer = Buffer.alloc(maxManifestBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = readSync(file, buffer, length, buffer.length - length, length);
      if (!read) break;
      length += read;
    }
    if (length > maxManifestBytes) return {};
    const raw: unknown = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(buffer.subarray(0, length)));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const {name, version} = raw as Record<string, unknown>;
    const parsedName = packageName.safeParse(name);
    const parsedVersion = packageVersion.safeParse(version);
    if ((name !== undefined && !parsedName.success) || (version !== undefined && !parsedVersion.success)) return {};
    return {
      ...(parsedName.success ? {name:parsedName.data} : {}),
      ...(parsedVersion.success ? {version:parsedVersion.data} : {})
    };
  } finally { closeSync(file); }
}

export function observeAgentWorkspace(directory: unknown, roots: ReadonlySet<string>): z.infer<typeof observedWorkspaceSchema> | undefined {
  if (process.platform !== 'linux' || typeof directory !== 'string' || directory.length > 4096 ||
    !roots.has(directory) || !directory.startsWith('/') || directory.includes('\\') || /[\p{Cc}]/u.test(directory)) return;
  const segments = directory.slice(1).split('/');
  if (segments.length > 64 || segments.some(segment => !segment || segment === '.' || segment === '..')) return;
  const folder = folderName.safeParse(posix.basename(directory));
  if (!folder.success) return;
  let fd: number | undefined;
  try {
    fd = openSync('/', directoryFlags);
    for (const segment of segments) {
      const next = openSync(`${fdPath(fd)}/${segment}`, directoryFlags);
      closeSync(fd);
      fd = next;
    }
    if (realpathSync(fdPath(fd)) !== directory) return;
    try { return {folder:folder.data, ...packageMetadata(fd)}; }
    catch { return {folder:folder.data}; }
  } catch { return undefined; }
  finally { if (fd !== undefined) closeSync(fd); }
}
