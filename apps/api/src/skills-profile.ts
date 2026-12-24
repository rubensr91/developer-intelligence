import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { canonicalSkill, type SkillId } from './skill-taxonomy';

const MAX_BYTES = 16 * 1024;
const MAX_SKILLS = 100;

export function parseSkillsProfile(value: unknown): ReadonlySet<SkillId> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid skills profile');
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== 1 || !Array.isArray(record.skills) || record.skills.length > MAX_SKILLS) {
    throw new Error('Invalid skills profile');
  }
  const result = new Set<SkillId>();
  for (const entry of record.skills) {
    const id = typeof entry === 'string' && entry.length <= 100 ? canonicalSkill(entry) : undefined;
    if (!id) throw new Error('Invalid or unknown profile skill');
    result.add(id);
  }
  return result;
}

/** Server-only operator configuration; never return filenames or profile contents on error. */
export function loadSkillsProfile(path: string | undefined): ReadonlySet<SkillId> | null {
  if (!path?.trim()) return null;
  let fd: number | undefined;
  try {
    if (!isAbsolute(path) || path.split(/[\\/]/).includes('..')) throw new Error();
    const canonical = resolve(path);
    const repo = resolve(__dirname, '../../..');
    const rel = relative(repo, canonical);
    if (rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))) throw new Error();
    if (realpathSync(canonical) !== canonical) throw new Error();
    fd = openSync(canonical, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.size > MAX_BYTES ||
        (process.platform !== 'win32' && ((stats.mode & 0o077) !== 0 || stats.uid !== process.getuid?.()))) throw new Error();
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    let size = 0;
    while (size < buffer.length) {
      const count = readSync(fd, buffer, size, buffer.length - size, null);
      if (count === 0) break;
      size += count;
    }
    if (size > MAX_BYTES) throw new Error();
    const content = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size));
    return parseSkillsProfile(JSON.parse(content));
  } catch {
    throw new Error('Invalid SKILLS_PROFILE_PATH: expected a private, canonical local JSON profile outside project with supported skills');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
