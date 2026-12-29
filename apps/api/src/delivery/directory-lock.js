'use strict';

const { spawnSync } = require('node:child_process');
const { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, realpathSync } = require('node:fs');
const { isAbsolute, resolve } = require('node:path');

const CONFLICT = 75;
const TIMEOUT_MS = 5000;
const FLOCK_BINARY = '/usr/bin/flock';

const blocked = () => new Error('DI directory exclusion blocked');
const busy = () => {
  const error = new Error('DI directory exclusion busy');
  error.code = 'DI_EXCLUSION_BUSY';
  return error;
};

function sameIdentity(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.uid === b.uid;
}

function validDirectory(stat, path) {
  if (!stat.isDirectory() || stat.isSymbolicLink() || process.getuid === undefined ||
    stat.uid !== BigInt(process.getuid()) || (stat.mode & 0o077n) !== 0n) throw blocked();
  if (!isAbsolute(path) || resolve(path) !== path || realpathSync(path) !== path) throw blocked();
}

function verifiedFlockBinary() {
  let real;
  let info;
  try { real = realpathSync(FLOCK_BINARY); info = lstatSync(FLOCK_BINARY); }
  catch { throw blocked(); }
  if (real !== FLOCK_BINARY || !info.isFile() || info.isSymbolicLink() ||
    (info.mode & 0o022) !== 0 || (info.mode & 0o100) === 0) throw blocked();
  if (process.getuid !== undefined && process.getuid() !== 0 &&
    info.uid !== 0 && info.uid !== process.getuid()) throw blocked();
  try { accessSync(FLOCK_BINARY, constants.X_OK); } catch { throw blocked(); }
  return FLOCK_BINARY;
}

function flock(fd) {
  const result = spawnSync(verifiedFlockBinary(), ['-n', '-E', String(CONFLICT), '3'], {
    stdio: ['ignore', 'ignore', 'pipe', fd],
    encoding: 'utf8',
    timeout: TIMEOUT_MS,
    maxBuffer: 4096,
  });
  if (result.error || result.status === null) throw blocked();
  if (result.status === 0) return true;
  if (result.status === CONFLICT) return false;
  throw blocked();
}

function verifyPrimitive(path) {
  const probe = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(probe, { bigint: true });
    validDirectory(stat, path);
    const conflict = !flock(probe);
    if (!conflict) throw blocked();
  } finally {
    closeSync(probe);
  }
}

function acquireDirectoryLock(path) {
  if (typeof path !== 'string' || path.length === 0 || path.length > 4096 ||
    [...path].some(c => c.codePointAt(0) < 32 || c.codePointAt(0) === 127)) throw blocked();
  const before = lstatSync(path, { bigint: true });
  validDirectory(before, path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  let released = false;
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!sameIdentity(before, opened)) throw blocked();
    if (!flock(fd)) throw busy();
    const locked = fstatSync(fd, { bigint: true });
    const linked = lstatSync(path, { bigint: true });
    if (!sameIdentity(opened, locked) || !sameIdentity(opened, linked)) throw blocked();
    verifyPrimitive(path);
    const current = lstatSync(path, { bigint: true });
    if (!sameIdentity(opened, current)) throw blocked();
    return Object.freeze({
      path,
      matchesIdentity(stat) {
        return sameIdentity(opened, stat);
      },
      assertCurrent() {
        if (released) throw blocked();
        const current = lstatSync(path, { bigint: true });
        if (!sameIdentity(opened, current) || !current.isDirectory() ||
          (current.mode & 0o077n) !== 0n) throw blocked();
      },
      release() {
        if (released) return;
        released = true;
        let mismatch = false;
        try {
          const current = lstatSync(path, { bigint: true });
          mismatch = !sameIdentity(opened, current) || !current.isDirectory() || (current.mode & 0o077n) !== 0n;
        } catch {
          mismatch = true;
        } finally {
          closeSync(fd);
        }
        if (mismatch) throw blocked();
      },
    });
  } catch (error) {
    if (!released) {
      released = true;
      try { closeSync(fd); } catch { /* already closed */ }
    }
    throw error;
  }
}

function acquireDirectoryLocks(paths) {
  if (!Array.isArray(paths) || paths.length === 0 || paths.length > 32) throw blocked();
  const sorted = [...new Set(paths)].sort();
  if (sorted.some(path => typeof path !== 'string')) throw blocked();
  const held = [];
  try {
    for (const path of sorted) held.push(acquireDirectoryLock(path));
  } catch (error) {
    for (const lock of held.reverse()) {
      try { lock.release(); } catch { /* unknown residue remains fail-closed */ }
    }
    throw error;
  }
  const owned = sorted.slice();
  let released = false;
  return Object.freeze({
    assertHeld(path) {
      let lock;
      if (owned.includes(path)) lock = held.find(item => item.path === path);
      else {
        let current;
        try { current = lstatSync(path, { bigint: true }); } catch { return false; }
        if (!current.isDirectory() || process.getuid === undefined ||
          current.uid !== BigInt(process.getuid()) || (current.mode & 0o077n) !== 0n) return false;
        lock = held.find(item => item.matchesIdentity(current));
      }
      if (!lock) return false;
      if (released) throw blocked();
      lock.assertCurrent();
      return true;
    },
    releaseAll() {
      if (released) return;
      released = true;
      let failure;
      for (const lock of held.reverse()) {
        try { lock.release(); } catch (error) { failure = failure || error; }
      }
      if (failure) throw failure;
    },
  });
}

function tryAcquireDirectoryLocks(paths) {
  try {
    return acquireDirectoryLocks(paths);
  } catch (error) {
    if (error && error.code === 'DI_EXCLUSION_BUSY') return null;
    throw error;
  }
}

function probeDirectoryLock(path) {
  const lock = acquireDirectoryLock(path);
  lock.release();
}

module.exports = { acquireDirectoryLock, acquireDirectoryLocks, tryAcquireDirectoryLocks, probeDirectoryLock };
