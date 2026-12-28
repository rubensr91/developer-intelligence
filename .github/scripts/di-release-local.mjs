import { accessSync, constants, lstatSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { isAbsolute, relative, resolve, sep } from 'node:path';

const GIT = '/usr/bin/git';
const SHA = /^[a-f0-9]{40}$/;
const zero = '0'.repeat(40);
export const LOCAL_HEAD_MODE = 'local-head';

export class LocalHeadError extends Error {
  constructor(reason = 'local-head-source-invalid') {
    super('DI local head release blocked');
    this.reason = reason;
  }
}

export function parseLocalReleaseConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
      Object.keys(raw).sort().join(',') !== 'mode,repo,schemaVersion' ||
      raw.schemaVersion !== 1 || raw.mode !== LOCAL_HEAD_MODE ||
      typeof raw.repo !== 'string' || !isAbsolute(raw.repo) || resolve(raw.repo) !== raw.repo) {
    throw new Error('DI local release config invalid');
  }
  return Object.freeze({ schemaVersion: 1, mode: LOCAL_HEAD_MODE, repo: raw.repo });
}

const within = (a, b) => {
  const r = relative(a, b);
  return r === '' || (!isAbsolute(r) && r !== '..' && !r.startsWith('..' + sep));
};

function trustedGit() {
  if (process.getuid === undefined) throw new LocalHeadError('local-repo-permissions');
  let info;
  try { info = lstatSync(GIT); accessSync(GIT, constants.X_OK); }
  catch { throw new LocalHeadError('local-repo-git-unavailable'); }
  if (!info.isFile() || ![0, process.getuid()].includes(info.uid) || (info.mode & 0o022) !== 0) {
    throw new LocalHeadError('local-repo-git-untrusted');
  }
}

export function verifyLocalHeadRepo(path, protectedRoots = []) {
  const config = parseLocalReleaseConfig({ schemaVersion: 1, mode: LOCAL_HEAD_MODE, repo: path });
  if (process.getuid === undefined) throw new LocalHeadError('local-repo-permissions');
  let info, real;
  try { info = lstatSync(path); real = realpathSync(path); }
  catch { throw new LocalHeadError('local-repo-unavailable'); }
  if (real !== path || !info.isDirectory()) throw new LocalHeadError('local-repo-not-canonical');
  if (info.uid !== process.getuid() || (info.mode & 0o002) !== 0) {
    throw new LocalHeadError('local-repo-permissions');
  }
  for (const protectedRoot of protectedRoots.filter(Boolean)) {
    if (typeof protectedRoot !== 'string' || !isAbsolute(protectedRoot)) {
      throw new LocalHeadError('local-repo-overlap');
    }
    if (within(path, protectedRoot) || within(protectedRoot, path)) {
      throw new LocalHeadError('local-repo-overlap');
    }
  }
  trustedGit();
  const env = {
    PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ALLOW_PROTOCOL: '', GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_TERMINAL_PROMPT: '0'
  };
  const git = args => spawnSync(GIT, [
    '--no-pager', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'credential.helper=', ...args
  ], { cwd: path, env, encoding: 'utf8', timeout: 4000, maxBuffer: 4096, stdio: ['ignore', 'pipe', 'ignore'] });
  const top = git(['rev-parse', '--show-toplevel']);
  const head = git(['rev-parse', '--verify', 'HEAD']);
  const tree = git(['rev-parse', '--verify', 'HEAD^{tree}']);
  if (top.status !== 0 || top.stdout.trim() !== path) throw new LocalHeadError('local-repo-not-root');
  if (head.status !== 0 || !SHA.test(head.stdout.trim()) || head.stdout.trim() === zero) {
    throw new LocalHeadError('local-repo-head-unavailable');
  }
  if (tree.status !== 0 || !SHA.test(tree.stdout.trim()) || tree.stdout.trim() === zero) {
    throw new LocalHeadError('local-repo-head-unavailable');
  }
  return Object.freeze({
    schemaVersion: 1, mode: LOCAL_HEAD_MODE, repo: config.repo,
    sha: head.stdout.trim(), tree: tree.stdout.trim(), observedAt: new Date().toISOString()
  });
}
