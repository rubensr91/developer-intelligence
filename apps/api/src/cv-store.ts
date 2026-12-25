import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync, type Stats } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseCvProfile, type CvProfile, type CvStoreState } from './cv-profile';

const FILE = 'cv-profile.json';
const MAX_BYTES = 4096;
const reject = () => new Error('Profile action rejected');
const digest = (profile: CvProfile) => createHash('sha256').update(JSON.stringify(profile)).digest('hex');
function privateMode(info: Stats) {
  return process.platform !== 'win32' && info.uid === process.getuid?.() && (info.mode & 0o077) === 0;
}
function contained(parent: string, child: string) {
  const rel = relative(parent, child);
  return !rel || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
}
/** Single local operator, owner-only directory; no original PDF or unconfirmed draft ever crosses this boundary. */
export class CvStore {
  constructor(private readonly directory: string | undefined, private readonly enabled: boolean) {}
  private target(): string {
    if (!this.enabled || !this.directory || !isAbsolute(this.directory) || this.directory.split(/[\\/]/).includes('..')) throw reject();
    const directory = resolve(this.directory), repo = resolve(__dirname, '../../..');
    if (contained(repo,directory) || contained(directory,repo) || realpathSync(directory) !== directory) throw reject();
    const info = lstatSync(directory);
    if (!info.isDirectory() || !privateMode(info)) throw reject();
    return join(directory,FILE);
  }
  private read(target: string): { revision: string | null; profile: CvProfile | null } {
    let fd: number;
    try { fd = openSync(target, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { revision: null, profile: null };
      throw reject();
    }
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || !privateMode(info) || info.nlink !== 1 || info.size > MAX_BYTES) throw reject();
      const data = Buffer.alloc(MAX_BYTES + 1);
      let offset = 0;
      while (offset < data.length) { const n = readSync(fd, data, offset, data.length - offset, null); if (!n) break; offset += n; }
      if (!offset || offset > MAX_BYTES) throw reject();
      const profile = parseCvProfile(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0,offset))));
      return { revision: digest(profile), profile };
    } finally { closeSync(fd); }
  }
  snapshot(): CvStoreState {
    if (!this.enabled || !this.directory) return { status: 'disabled' };
    try { return { status: 'ready', ...this.read(this.target()) }; }
    catch { return { status: 'unavailable' }; }
  }
  apply(value: unknown): CvStoreState {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw reject();
    const request = value as Record<string,unknown>;
    const keys = Object.keys(request).sort().join(',');
    if (!(request.expectedRevision === null || typeof request.expectedRevision === 'string' && /^[a-f0-9]{64}$/.test(request.expectedRevision))) throw reject();
    const target = this.target(), prior = this.read(target);
    if (request.expectedRevision !== prior.revision) throw reject();
    if (request.action === 'delete' && keys === 'action,confirmation,expectedRevision' && request.confirmation === 'delete-profile') {
      if (prior.profile) unlinkSync(target);
      return { status:'ready', revision:null, profile:null };
    }
    if (request.action !== 'save' || keys !== 'action,confirmation,expectedRevision,profile' || request.confirmation !== 'save-confirmed-profile') throw reject();
    const profile = parseCvProfile(request.profile);
    const data = Buffer.from(JSON.stringify(profile) + '\n', 'utf8');
    if (data.length > MAX_BYTES) throw reject();
    const temporary = target + '.' + randomUUID() + '.tmp';
    const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    let renamed = false;
    try {
      try { writeFileSync(fd,data); fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(temporary,target);
      renamed = true;
    } finally { if (!renamed) { try { unlinkSync(temporary); } catch { /* No raw file information. */ } } }
    return { status:'ready', revision:digest(profile), profile };
  }
}
