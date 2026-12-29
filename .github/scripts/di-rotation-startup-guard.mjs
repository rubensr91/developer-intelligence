import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import directoryLock from '../../apps/api/src/delivery/directory-lock.js';

const { acquireDirectoryLocks } = directoryLock;

const SELECTION = 'diagnostic-epoch-selection.json';
const RETIRED = 'di-relay-diagnostic-retired.json';
const EPOCH = 'di-relay-diagnostic-epoch.json';
const TRANSITION = 'di-relay-diagnostic-transition.json';
const JOURNAL = 'di-relay-diagnostic-journal.json';
const LEGACY_JOURNAL_LOCK = 'di-relay-diagnostic-journal.lock';
const MAX_ENTRIES = 4096;
const MAX_JOURNAL = 16384;
const MAX_JSON_DEPTH = 16;
const MAX_JSON_NODES = 20000;
const MAX_JSON_ENTRIES = 256;
const LEGACY_JOURNAL_KEYS = 'bindingDigest,lastFingerprint,lastPostAt,posts,requests,schemaVersion';
const ACTIVATED_JOURNAL_KEYS = 'ancestors,bindingDigest,lastFingerprint,lastPostAt,mode,posts,requests,schemaVersion';
const REPO_ROOT = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '../..'));
const WATCHER_SCRIPT = '.github/scripts/di-diagnostic-relay.mjs';

const PRIORITY = [
  ['unverified', 'rotation-state-unverified'],
  ['selection', 'rotation-selection-marker'],
  ['retired', 'rotation-retired'],
  ['epoch', 'rotation-epoch-marker'],
  ['transition', 'rotation-handoff-marker'],
  ['config', 'rotation-config-marker'],
  ['journal', 'rotation-journal-state'],
  ['legacyLock', 'rotation-legacy-lock'],
];

function decision(state, reason, observed) {
  return Object.freeze({
    schemaVersion: 1,
    mode: 'di-rotation-startup-guard',
    state,
    reason,
    rotationObserved: observed,
    legacyCompatible: state === 'clear',
    blockLaunch: state !== 'clear',
    executionAuthorized: false,
    providerVerified: false,
    automaticActivation: false,
    automaticReplay: false,
    externalNetworkUsed: false,
  });
}

function canonicalPath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096 ||
      !isAbsolute(value) || resolve(value) !== value) throw new Error('invalid path');
  return value;
}

function collectDirectories(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('invalid guard input');
  }
  const directories = new Set();
  for (const value of [input.stateDir, input.diagnosticDir, input.controlDir]) {
    if (value !== undefined && value !== null) directories.add(canonicalPath(value));
  }
  if (input.relayConfig !== undefined && input.relayConfig !== null) {
    directories.add(dirname(canonicalPath(input.relayConfig)));
  }
  if (directories.size === 0) throw new Error('missing guard directories');
  return [...directories].sort();
}

function validUnicode(value) {
  for (const char of value) {
    const point = char.codePointAt(0);
    if (point >= 0xd800 && point <= 0xdfff) return false;
  }
  return true;
}

const permittedKey = key => validUnicode(key) && !['__proto__', 'constructor', 'prototype'].includes(key);

function decodeStrictJson(bytes) {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_JOURNAL) throw new Error('invalid journal bytes');
  let source;
  try {
    source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error('invalid journal encoding');
  }
  let position = 0;
  let nodes = 0;
  const invalid = () => { throw new Error('invalid journal json'); };
  const whitespace = () => {
    while (position < source.length && ' \t\r\n'.includes(source[position])) position++;
  };
  const expected = character => {
    whitespace();
    if (source[position++] !== character) invalid();
  };
  const string = () => {
    whitespace();
    if (source[position] !== '"') invalid();
    const start = position++;
    while (position < source.length) {
      const character = source[position++];
      if (character === '\\') {
        if (position >= source.length) invalid();
        position++;
        continue;
      }
      if (character === '"') {
        let value;
        try { value = JSON.parse(source.slice(start, position)); } catch { invalid(); }
        return validUnicode(value) ? value : invalid();
      }
    }
    return invalid();
  };
  const value = depth => {
    if (++nodes > MAX_JSON_NODES || depth > MAX_JSON_DEPTH) invalid();
    whitespace();
    const character = source[position];
    if (character === '"') return string();
    if (character === '{') {
      position++;
      const out = Object.create(null);
      const keys = new Set();
      whitespace();
      if (source[position] === '}') { position++; return out; }
      do {
        const name = string();
        if (!permittedKey(name) || keys.has(name) || keys.size >= MAX_JSON_ENTRIES) invalid();
        keys.add(name);
        expected(':');
        out[name] = value(depth + 1);
        whitespace();
        if (source[position] === '}') { position++; return out; }
        expected(',');
      } while (position < source.length);
      return invalid();
    }
    if (character === '[') {
      position++;
      const out = [];
      whitespace();
      if (source[position] === ']') { position++; return out; }
      do {
        if (out.length >= MAX_JSON_ENTRIES) invalid();
        out.push(value(depth + 1));
        whitespace();
        if (source[position] === ']') { position++; return out; }
        expected(',');
      } while (position < source.length);
      return invalid();
    }
    for (const [literal, data] of [['true', true], ['false', false], ['null', null]]) {
      if (source.startsWith(literal, position)) {
        position += literal.length;
        return data;
      }
    }
    const start = position;
    if (source[position] === '-') position++;
    while (position < source.length && source[position] >= '0' && source[position] <= '9') position++;
    const literal = source.slice(start, position);
    if (!/^(0|-?[1-9][0-9]*)$/.test(literal)) invalid();
    const number = Number(literal);
    if (!Number.isSafeInteger(number)) invalid();
    return number;
  };
  const result = value(0);
  whitespace();
  if (position !== source.length) invalid();
  return result;
}

const isHex64 = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const isMessageId = value => typeof value === 'string' && /^MSG-[A-Z0-9_-]{1,59}$/.test(value);
const isIso = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) &&
  new Date(Date.parse(value)).toISOString() === value;

function validReservations(value) {
  if (!Array.isArray(value) || value.length > 100) return false;
  const ids = new Set();
  for (const row of value) {
    if (!row || typeof row !== 'object' || Array.isArray(row) ||
        Object.keys(row).sort().join(',') !== 'digest,id' ||
        !isMessageId(row.id) || !isHex64(row.digest) || ids.has(row.id)) return false;
    ids.add(row.id);
  }
  return true;
}

function validLegacyJournal(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).sort().join(',') !== LEGACY_JOURNAL_KEYS ||
      value.schemaVersion !== 1 ||
      !isHex64(value.bindingDigest) ||
      !(value.lastFingerprint === null || isHex64(value.lastFingerprint)) ||
      !(value.lastPostAt === null || isIso(value.lastPostAt)) ||
      !Number.isInteger(value.posts) || value.posts < 0 || value.posts > 100 ||
      !validReservations(value.requests) || value.requests.length > value.posts ||
      value.posts === 0 && value.lastPostAt !== null) return false;
  return true;
}

function readJournalBytes(path) {
  let before;
  try { before = lstatSync(path, { bigint: true }); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!before.isFile() || before.isSymbolicLink() || process.getuid === undefined ||
      before.uid !== BigInt(process.getuid()) || (before.mode & 0o077n) !== 0n ||
      before.nlink !== 1n || before.size <= 0n || before.size > BigInt(MAX_JOURNAL)) return 'unverified';
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino ||
        opened.uid !== before.uid || opened.mode !== before.mode ||
        opened.nlink !== before.nlink || opened.size !== before.size) return 'unverified';
    const raw = Buffer.alloc(Number(opened.size));
    let offset = 0;
    while (offset < raw.length) {
      const count = readSync(fd, raw, offset, raw.length - offset, null);
      if (count === 0) return 'unverified';
      offset += count;
    }
    const after = fstatSync(fd, { bigint: true });
    if (after.size !== opened.size || after.mtimeNs !== opened.mtimeNs ||
        after.ctimeNs !== opened.ctimeNs) return 'unverified';
    return raw;
  } catch {
    return 'unverified';
  } finally {
    closeSync(fd);
  }
}

function readJournalKind(path) {
  const raw = readJournalBytes(path);
  if (raw === null || raw === 'unverified') return raw;
  try {
    const value = decodeStrictJson(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return 'unverified';
    const keys = Object.keys(value).sort().join(',');
    if (keys === LEGACY_JOURNAL_KEYS) return validLegacyJournal(value) ? 'legacy' : 'unverified';
    if (keys === ACTIVATED_JOURNAL_KEYS || value.schemaVersion === 2) return 'rotated';
    return 'unverified';
  } catch {
    return 'unverified';
  }
}

function scanDirectory(root, findings) {
  let info;
  try { info = lstatSync(root); }
  catch (error) {
    if (error.code === 'ENOENT') return;
    findings.add('unverified');
    return;
  }
  try {
    if (!info.isDirectory() || info.isSymbolicLink() || process.getuid === undefined ||
        info.uid !== process.getuid() || (info.mode & 0o077) !== 0 ||
        realpathSync(root) !== root) {
      findings.add('unverified');
      return;
    }
    const directory = opendirSync(root);
    const names = [];
    try {
      for (let entry = directory.readSync(); entry !== null; entry = directory.readSync()) {
        names.push(entry.name);
        if (names.length > MAX_ENTRIES) {
          findings.add('unverified');
          return;
        }
      }
    } finally {
      directory.closeSync();
    }
    for (const name of names) {
      if (name === SELECTION || /^start-\d{4}\.json$/.test(name) || /^stop-\d{4}\.json$/.test(name)) {
        findings.add('selection');
      } else if (name === RETIRED) {
        findings.add('retired');
      } else if (name === EPOCH) {
        findings.add('epoch');
      } else if (name === TRANSITION) {
        findings.add('transition');
      } else if (name.endsWith('.rotation-pending.json') || name.endsWith('.rotation-completed.json')) {
        findings.add('config');
      } else if (name === LEGACY_JOURNAL_LOCK || name.endsWith('.send.lock')) {
        findings.add('legacyLock');
      } else if (name === JOURNAL) {
        const kind = readJournalKind(resolve(root, name));
        if (kind === 'unverified') findings.add('unverified');
        else if (kind === 'rotated') findings.add('journal');
      }
    }
  } catch {
    findings.add('unverified');
  }
}

function scanAll(directories) {
  const findings = new Set();
  for (const directory of directories) scanDirectory(directory, findings);
  return findings;
}

function fromFindings(findings) {
  if (findings.size === 0) return decision('clear', 'legacy-no-rotation', false);
  const match = PRIORITY.find(([key]) => findings.has(key));
  return decision('blocked', match ? match[1] : 'rotation-state-unverified', true);
}

export function rotationStartupGuard(input) {
  try {
    return fromFindings(scanAll(collectDirectories(input)));
  } catch {
    return decision('blocked', 'rotation-state-unverified', true);
  }
}

export function beginRotationStartupGuard(input) {
  const noRelease = () => {};
  let lock = null;
  try {
    const directories = collectDirectories(input);
    const existing = directories.filter(directory => {
      try { lstatSync(directory); return true; }
      catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    });
    if (existing.length > 0) lock = acquireDirectoryLocks(existing);
    const findings = scanAll(directories);
    if (findings.size > 0) {
      if (lock) {
        const held = lock;
        lock = null;
        held.releaseAll();
      }
      return { decision: fromFindings(findings), release: noRelease, locked: false };
    }
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (lock) {
        const held = lock;
        lock = null;
        held.releaseAll();
      }
    };
    return { decision: decision('clear', 'legacy-no-rotation', false), release, locked: existing.length > 0 };
  } catch (error) {
    if (lock) {
      const held = lock;
      lock = null;
      try { held.releaseAll(); } catch { /* unknown residue remains fail-closed */ }
    }
    const reason = error && error.code === 'DI_EXCLUSION_BUSY'
      ? 'rotation-state-busy' : 'rotation-state-unverified';
    return { decision: decision('blocked', reason, true), release: noRelease, locked: false };
  }
}

export function probeRotationStartupGuard(input) {
  const gate = beginRotationStartupGuard(input);
  if (gate.decision.state !== 'clear') return gate.decision;
  try {
    gate.release();
    return gate.decision;
  } catch {
    return decision('blocked', 'rotation-state-unverified', true);
  }
}

export async function revalidateRotationStartupAfter(input, awaited) {
  const value = await awaited;
  return { value, decision: rotationStartupGuard(input) };
}

function procText(procRoot, name) {
  try { return readFileSync(join(procRoot, name), 'utf8'); } catch { return null; }
}

function linuxDevice(dev) {
  const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & ~0xfffn);
  const minor = (dev & 0xffn) | ((dev >> 12n) & ~0xffn);
  return `${major.toString(10)}:${minor.toString(10)}`;
}

function flockKey(tokens) {
  if (tokens.length < 7 || tokens[0] !== 'FLOCK') return null;
  const [type, mode, op, pid, dev, start, end] = tokens;
  if (type !== 'FLOCK' || !['ADVISORY', 'MANDATORY'].includes(mode) || !['READ', 'WRITE'].includes(op) ||
      !/^\d+$/.test(pid) || !/^[0-9a-f]+:[0-9a-f]+:\d+$/.test(dev) ||
      !/^\d+$/.test(start) || !/^(?:\d+|EOF)$/.test(end)) return null;
  const [major, minor, inode] = dev.split(':');
  return `${mode}|${op}|${pid}|${parseInt(major, 16)}:${parseInt(minor, 16)}:${BigInt(inode)}|${start}|${end}`;
}

function procLockEntries(procRoot) {
  const raw = procText(procRoot, 'locks');
  if (raw === null) return null;
  const entries = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const tokens = trimmed.split(/\s+/);
    if (tokens.length < 8 || !tokens[0].endsWith(':')) continue;
    const key = flockKey(tokens.slice(1));
    if (key) entries.push(key);
  }
  return entries;
}

function fdLockKeys(procRoot, pid, fd) {
  const raw = procText(procRoot, `${pid}/fdinfo/${fd}`);
  if (raw === null) return null;
  const keys = [];
  for (const line of raw.split('\n')) {
    if (!line.startsWith('lock:')) continue;
    const tokens = line.slice(5).trim().split(/\s+/);
    if (tokens.length < 8 || !tokens[0].endsWith(':')) continue;
    const key = flockKey(tokens.slice(1));
    if (key) keys.push(key);
  }
  return keys;
}

function protectedDirectoryKeys(input, procRoot) {
  const targets = new Map();
  for (const directory of collectDirectories(input)) {
    let info;
    try { info = lstatSync(directory, { bigint: true }); }
    catch (error) { if (error.code === 'ENOENT') continue; return null; }
    if (!info.isDirectory() || info.isSymbolicLink() || process.getuid === undefined ||
        info.uid !== BigInt(process.getuid()) || (info.mode & 0o077n) !== 0n || realpathSync(directory) !== directory) return null;
    targets.set(`${linuxDevice(info.dev)}:${info.ino}`, directory);
  }
  if (targets.size === 0) return null;
  const keys = procLockEntries(procRoot);
  if (keys === null) return null;
  const relevant = keys.filter(key => targets.has(key.split('|')[3]));
  if (relevant.length === 0) return null;
  const holders = [];
  let pids;
  try { pids = readdirSync(procRoot).filter(name => /^\d+$/.test(name)); } catch { return null; }
  for (const pid of pids) {
    let fds;
    try { fds = readdirSync(join(procRoot, pid, 'fd')); } catch { continue; }
    for (const fd of fds) {
      let target;
      try { target = readlinkSync(join(procRoot, pid, 'fd', fd)); } catch { continue; }
      if (![...targets.values()].includes(target)) continue;
      const keysHere = fdLockKeys(procRoot, pid, fd);
      if (!keysHere) continue;
      for (const key of keysHere) {
        if (!relevant.includes(key)) continue;
        const directory = targets.get(key.split('|')[3]);
        if (directory !== target) continue;
        holders.push({ key, directory, pid: Number(pid), fd });
      }
    }
  }
  const owners = new Map();
  for (const key of relevant) {
    const matching = holders.filter(holder => holder.key === key);
    if (matching.length === 0) return null;
    const directory = targets.get(key.split('|')[3]);
    for (const holder of matching) {
      const owner = owners.get(holder.pid) ?? { pid: holder.pid, locks: [] };
      owner.locks.push({ key, directory, fd: holder.fd });
      owners.set(holder.pid, owner);
    }
  }
  return [...owners.values()].sort((a, b) => a.pid - b.pid);
}

function allowedWatcherScript(script, input) {
  if (script === join(REPO_ROOT, WATCHER_SCRIPT)) return true;
  if (typeof input.stateDir !== 'string') return false;
  let stateDir;
  try { stateDir = canonicalPath(input.stateDir); } catch { return false; }
  if (script === join(stateDir, WATCHER_SCRIPT)) return true;
  const prefix = `${stateDir}/release-`;
  return script.startsWith(prefix) &&
    /^[a-f0-9]{7,64}\/repo\/\.github\/scripts\/di-diagnostic-relay\.mjs$/.test(script.slice(prefix.length));
}

function watcherIdentity(input, owner, options = {}) {
  const procRoot = options.procRoot ?? '/proc';
  const uid = options.uid ?? process.getuid?.();
  if (!Number.isSafeInteger(uid) || !Number.isSafeInteger(owner.pid) || owner.pid <= 1 || owner.pid === process.pid) return null;
  let config;
  let stateDir;
  try {
    config = canonicalPath(input.relayConfig);
    stateDir = canonicalPath(input.diagnosticDir);
  } catch { return null; }
  const pid = String(owner.pid);
  const status = procText(procRoot, `${pid}/status`);
  const uidMatch = status && /^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/m.exec(status);
  if (!uidMatch || Number(uidMatch[1]) !== uid || Number(uidMatch[2]) !== uid) return null;
  const stat = procText(procRoot, `${pid}/stat`);
  if (!stat) return null;
  const close = stat.lastIndexOf(')');
  if (close < 0) return null;
  const fields = stat.slice(close + 2).trim().split(/\s+/);
  if (fields.length < 20 || ['Z', 'X', 'x'].includes(fields[0]) || !/^\d+$/.test(fields[19])) return null;
  const start = fields[19];
  const boot = procText(procRoot, 'sys/kernel/random/boot_id')?.trim();
  if (!boot) return null;
  let exe;
  let expectedExe;
  try {
    exe = readlinkSync(join(procRoot, pid, 'exe'));
    expectedExe = realpathSync(process.execPath);
    if (exe.endsWith(' (deleted)') || realpathSync(exe) !== expectedExe) return null;
  } catch { return null; }
  let cwd;
  try { cwd = realpathSync(readlinkSync(join(procRoot, pid, 'cwd'))); } catch { return null; }
  const raw = procText(procRoot, `${pid}/cmdline`);
  if (!raw) return null;
  const args = raw.split('\0');
  if (args.length > 0 && args.at(-1) === '') args.pop();
  if (args.length < 4) return null;
  const scriptArgs = args.map((arg, index) => ({ arg, index }))
    .filter(({ arg }) => arg.split('/').pop() === 'di-diagnostic-relay.mjs');
  if (scriptArgs.length !== 1) return null;
  const scriptIndex = scriptArgs[0].index;
  let cursor = 1;
  while (cursor < scriptIndex) {
    if (args[cursor] !== '--import' || cursor + 1 >= scriptIndex || args[cursor + 1].startsWith('--')) return null;
    cursor += 2;
  }
  let script;
  try {
    script = resolve(cwd, scriptArgs[0].arg);
    if (realpathSync(script) !== script || !allowedWatcherScript(script, input)) return null;
    const info = lstatSync(script);
    if (!info.isFile() || info.isSymbolicLink() || info.uid !== uid || (info.mode & 0o022) !== 0) return null;
  } catch { return null; }
  const values = new Map();
  const valueFlags = ['--config', '--state-dir', '--expect', '--agent-observation-dir',
    '--agent-observation-base-ref', '--agent-observation-head-ref', '--agent-observation-grant-id',
    '--agent-observation-expected-digest', '--agent-observation-state-digest'];
  for (let index = scriptIndex + 1; index < args.length; index++) {
    const flag = args[index];
    if (flag === '--execute') {
      if (values.has(flag)) return null;
      values.set(flag, true);
      continue;
    }
    if (flag === '--preview-agent-observation' || !valueFlags.includes(flag) || values.has(flag) ||
        index + 1 >= args.length || args[index + 1].startsWith('--')) return null;
    values.set(flag, args[++index]);
  }
  if (!values.has('--execute') || values.get('--config') !== config || values.get('--state-dir') !== stateDir) return null;
  const allowedDirectories = new Set([stateDir, dirname(config)]);
  if (owner.locks.some(lock => !allowedDirectories.has(lock.directory))) return null;
  for (const lock of owner.locks) {
    let target;
    try { target = readlinkSync(join(procRoot, pid, 'fd', String(lock.fd))); } catch { return null; }
    if (target !== lock.directory) return null;
    const keys = fdLockKeys(procRoot, pid, lock.fd);
    if (!keys || !keys.includes(lock.key)) return null;
  }
  const fingerprint = JSON.stringify([uid, boot, start, exe, script, cwd, args, config, stateDir,
    owner.locks.map(lock => [lock.fd, lock.key, lock.directory]).sort()]);
  return { fingerprint };
}

function authenticatedWatchers(input, options = {}) {
  const procRoot = options.procRoot ?? '/proc';
  let owners;
  try { owners = protectedDirectoryKeys(input, procRoot); } catch { return null; }
  if (!owners || owners.length === 0) return null;
  return owners.map(owner => {
    const identity = watcherIdentity(input, owner, { ...options, procRoot });
    if (!identity) return null;
    return { ...owner, fingerprint: identity.fingerprint };
  });
}

const blockedBusyGate = coordinated => () => ({
  decision: decision('blocked', 'rotation-state-busy', true),
  release: () => {},
  locked: false,
  coordinated,
});

export async function coordinateRotationStartupGuard(input, options = {}) {
  const initial = beginRotationStartupGuard(input);
  if (initial.decision.state === 'clear' || initial.decision.reason !== 'rotation-state-busy') return initial;
  const procRoot = options.procRoot ?? '/proc';
  const owners = authenticatedWatchers(input, { ...options, procRoot });
  if (!owners || owners.some(owner => owner === null)) return blockedBusyGate(false)();
  const observed = rotationStartupGuard(input);
  if (observed.state !== 'clear') {
    return { decision: observed, release: () => {}, locked: false, coordinated: false };
  }
  try { if (typeof options.beforeSignal === 'function') options.beforeSignal(); } catch { return blockedBusyGate(false)(); }
  for (const owner of owners) {
    const fresh = watcherIdentity(input, owner, { ...options, procRoot });
    if (!fresh || fresh.fingerprint !== owner.fingerprint) return blockedBusyGate(false)();
  }
  const signal = typeof options.signal === 'function'
    ? options.signal : (pid, signalName) => process.kill(pid, signalName);
  for (const owner of owners) {
    const fresh = watcherIdentity(input, owner, { ...options, procRoot });
    if (!fresh || fresh.fingerprint !== owner.fingerprint) return blockedBusyGate(false)();
    try { signal(owner.pid, 'SIGTERM'); }
    catch (error) { if (!error || error.code !== 'ESRCH') return blockedBusyGate(false)(); }
  }
  const timeoutMs = Number.isSafeInteger(options.timeoutMs) && options.timeoutMs >= 0 ? options.timeoutMs : 10000;
  const pollMs = Number.isSafeInteger(options.pollMs) && options.pollMs > 0 ? options.pollMs : 50;
  const sleep = typeof options.sleep === 'function'
    ? options.sleep : ms => new Promise(resolve => setTimeout(resolve, ms));
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const deadline = now() + timeoutMs;
  while (true) {
    const attempt = beginRotationStartupGuard(input);
    if (attempt.decision.state === 'clear' || attempt.decision.reason !== 'rotation-state-busy') {
      return { ...attempt, coordinated: true };
    }
    if (now() >= deadline) return { ...attempt, coordinated: true };
    await sleep(pollMs);
  }
}

export async function withRotationStartupAfterAwait(input, awaited, action, options = {}) {
  const awaitedValue = await awaited;
  const gate = options.coordinate === true
    ? await coordinateRotationStartupGuard(input, options)
    : beginRotationStartupGuard(input);
  if (gate.decision.state !== 'clear') {
    return {
      awaitedValue,
      decision: gate.decision,
      ran: false,
      result: undefined,
      coordinated: gate.coordinated === true,
    };
  }
  let result;
  let actionError = null;
  let releaseError = null;
  try { result = action(awaitedValue); }
  catch (error) { actionError = error; }
  try { gate.release(); }
  catch (error) { releaseError = error; }
  if (actionError) throw actionError;
  if (releaseError) {
    return {
      awaitedValue,
      decision: decision('blocked', 'rotation-state-unverified', true),
      ran: true,
      result,
      coordinated: gate.coordinated === true,
    };
  }
  return {
    awaitedValue,
    decision: gate.decision,
    ran: true,
    result,
    coordinated: gate.coordinated === true,
  };
}
