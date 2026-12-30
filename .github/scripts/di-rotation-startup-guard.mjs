import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import epochPointerCore from '../../apps/api/src/delivery/diagnostic-epoch-pointer-core.js';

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
    handoffVerified: state === 'handoff',
    blockLaunch: !['clear', 'handoff'].includes(state),
    executionAuthorized: false,
    providerVerified: false,
    automaticActivation: false,
    automaticReplay: false,
    externalNetworkUsed: false,
  });
}

export function rotationLaunchAllowed(decision) {
  return Boolean(decision && ['clear', 'handoff'].includes(decision.state));
}

const comparePath = (left, right) => left < right ? -1 : left > right ? 1 : 0;

function canonicalPath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096 ||
      !isAbsolute(value) || resolve(value) !== value) throw new Error('invalid path');
  return value;
}

export const ROTATION_LAYOUT_WRITERS = Object.freeze([
  Object.freeze({ path: '.github/scripts/di-rotation-startup-guard.mjs', anchorBound: true }),
  Object.freeze({ path: '.github/scripts/di-rotation-startup-bootstrap.mjs', anchorBound: true }),
  Object.freeze({ path: '.github/scripts/di-release-supervisor.mjs', anchorBound: true }),
  Object.freeze({ path: '.github/scripts/di-up.mjs', anchorBound: true }),
  Object.freeze({ path: '.github/scripts/di-diagnostic-relay.mjs', anchorBound: false, status: 'legacy-unverified', supervisedAnchorBound: true }),
  Object.freeze({ path: 'apps/api/src/delivery/diagnostic-rotation-activation.ts', anchorBound: false, status: 'legacy-unverified' }),
  Object.freeze({ path: 'apps/api/src/delivery/relay-local-config.ts', anchorBound: false, status: 'legacy-unverified' }),
  Object.freeze({ path: 'apps/api/src/delivery/diagnostic-rotation-supervisor.ts', anchorBound: false, status: 'legacy-unverified' })
]);

function guardInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('invalid guard input');
  }
  for (const value of [input.stateDir, input.diagnosticDir, input.controlDir, input.relayConfig, input.rotationAnchor]) {
    if (typeof value !== 'string') throw new Error('missing guard directories');
  }
  const directories = new Set([
    canonicalPath(input.stateDir),
    canonicalPath(input.diagnosticDir),
    canonicalPath(input.controlDir),
    dirname(canonicalPath(input.relayConfig))
  ]);
  let epochPointer = null;
  if (Object.prototype.hasOwnProperty.call(input, 'epochPointer') && input.epochPointer !== undefined) {
    const value = input.epochPointer;
    if (typeof value !== 'string' || value.length === 0 || value.length > 4096 ||
        [...value].some(char => char.codePointAt(0) < 32 || char.codePointAt(0) === 127) ||
        !isAbsolute(value) || resolve(value) !== value) throw new Error('invalid guard input');
    epochPointer = value;
    const parent = dirname(value);
    canonicalPath(parent);
    directories.add(parent);
  }
  let root = null;
  if (Object.prototype.hasOwnProperty.call(input, 'root') && input.root !== undefined) {
    if (typeof input.root !== 'string' || input.root.length === 0 || input.root.length > 4096) {
      throw new Error('invalid guard input');
    }
    root = input.root;
  }
  return {
    directories: [...directories].sort(comparePath),
    anchor: canonicalPath(input.rotationAnchor),
    epochPointer,
    root,
    diagnosticDir: canonicalPath(input.diagnosticDir),
    relayConfig: canonicalPath(input.relayConfig)
  };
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

function createFindings() {
  const findings = new Set();
  findings.entries = [];
  return findings;
}

function addFinding(findings, key, directory, name = null) {
  findings.add(key);
  findings.entries.push({ directory, name, key });
}

function addName(name, findings, journalDirectory, directory) {
  if (name === SELECTION || /^start-\d{4}\.json$/.test(name) || /^stop-\d{4}\.json$/.test(name)) {
    addFinding(findings, 'selection', directory, name);
  } else if (name === RETIRED) {
    addFinding(findings, 'retired', directory, name);
  } else if (name === EPOCH) {
    addFinding(findings, 'epoch', directory, name);
  } else if (name === TRANSITION) {
    addFinding(findings, 'transition', directory, name);
  } else if (name.endsWith('.rotation-pending.json') || name.endsWith('.rotation-completed.json')) {
    addFinding(findings, 'config', directory, name);
  } else if (name === LEGACY_JOURNAL_LOCK || name.endsWith('.send.lock')) {
    addFinding(findings, 'legacyLock', directory, name);
  } else if (name === JOURNAL) {
    const kind = readJournalKind(join(journalDirectory, name));
    if (kind === 'unverified') addFinding(findings, 'unverified', directory, name);
    else if (kind === 'rotated') addFinding(findings, 'journal', directory, name);
  }
}

function listedNames(directory) {
  const handle = opendirSync(directory);
  const names = [];
  try {
    for (let entry = handle.readSync(); entry !== null; entry = handle.readSync()) {
      names.push(entry.name);
      if (names.length > MAX_ENTRIES) return null;
    }
  } finally {
    handle.closeSync();
  }
  return names;
}

function scanDirectory(root, findings) {
  let info;
  try { info = lstatSync(root); }
  catch (error) {
    if (error.code === 'ENOENT') return;
    addFinding(findings, 'unverified', root);
    return;
  }
  try {
    if (!info.isDirectory() || info.isSymbolicLink() || process.getuid === undefined ||
        info.uid !== process.getuid() || (info.mode & 0o077) !== 0 ||
        realpathSync(root) !== root) {
      addFinding(findings, 'unverified', root);
      return;
    }
    const names = listedNames(root);
    if (names === null) {
      addFinding(findings, 'unverified', root);
      return;
    }
    for (const name of names) addName(name, findings, root, root);
  } catch {
    addFinding(findings, 'unverified', root);
  }
}

function scanAll(directories) {
  const findings = createFindings();
  for (const directory of directories) scanDirectory(directory, findings);
  return findings;
}

const CONFLICT = 75;
const FLOCK_TIMEOUT_MS = 5000;
const FLOCK_BINARY = '/usr/bin/flock';

function verifiedFlockBinary() {
  let real;
  let info;
  try { real = realpathSync(FLOCK_BINARY); info = lstatSync(FLOCK_BINARY); }
  catch { throw blockedError(); }
  if (real !== FLOCK_BINARY || !info.isFile() || info.isSymbolicLink() ||
      (info.mode & 0o022) !== 0 || (info.mode & 0o100) === 0) throw blockedError();
  if (process.getuid !== undefined && process.getuid() !== 0 &&
      info.uid !== 0 && info.uid !== process.getuid()) throw blockedError();
  try { accessSync(FLOCK_BINARY, constants.X_OK); } catch { throw blockedError(); }
  return FLOCK_BINARY;
}

function blockedError() {
  return new Error('DI startup exclusion blocked');
}

function busyError() {
  const error = new Error('DI startup exclusion busy');
  error.code = 'DI_EXCLUSION_BUSY';
  return error;
}

function sameIdentity(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.uid === b.uid;
}

function validateDirectory(info, path) {
  if (!info.isDirectory() || info.isSymbolicLink() || process.getuid === undefined ||
      info.uid !== BigInt(process.getuid()) || (info.mode & 0o077n) !== 0n) throw blockedError();
  if (!isAbsolute(path) || resolve(path) !== path || realpathSync(path) !== path) throw blockedError();
}

function flockFd(fd) {
  const result = spawnSync(verifiedFlockBinary(), ['-n', '-E', String(CONFLICT), '3'], {
    stdio: ['ignore', 'ignore', 'pipe', fd], encoding: 'utf8',
    timeout: FLOCK_TIMEOUT_MS, maxBuffer: 4096
  });
  if (result.error || result.status === null) throw blockedError();
  if (result.status === 0) return true;
  if (result.status === CONFLICT) return false;
  throw blockedError();
}

function deviceParts(dev) {
  const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & ~0xfffn);
  const minor = (dev & 0xffn) | ((dev >> 12n) & ~0xfffn);
  return { major: Number(major), minor: Number(minor) };
}

function fdHoldsFlock(fd, dev, ino) {
  let raw;
  try { raw = readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8'); } catch { return false; }
  const expected = deviceParts(dev);
  for (const line of raw.split('\n')) {
    if (!line.startsWith('lock:')) continue;
    const tokens = line.slice(5).trim().split(/\s+/);
    if (tokens.length < 8 || !tokens[0].endsWith(':') || tokens[1] !== 'FLOCK' || tokens[3] !== 'WRITE') continue;
    const parts = tokens[5].split(':');
    if (parts.length !== 3 || !/^[0-9a-f]+$/i.test(parts[0]) || !/^[0-9a-f]+$/i.test(parts[1]) ||
        !/^\d+$/.test(parts[2])) continue;
    if (parseInt(parts[0], 16) === expected.major && parseInt(parts[1], 16) === expected.minor &&
        BigInt(parts[2]) === ino) return true;
  }
  return false;
}

function assertIndependentLockBusy(path, directory) {
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | (directory ? constants.O_DIRECTORY : 0);
  const probe = openSync(path, flags);
  try {
    if (flockFd(probe)) throw blockedError();
  } finally {
    closeSync(probe);
  }
}

function validateAnchorInfo(info, path) {
  if (!info.isFile() || info.isSymbolicLink() || process.getuid === undefined ||
      info.uid !== BigInt(process.getuid()) || (info.mode & 0o7777n) !== 0o600n || info.nlink !== 1n) {
    throw blockedError();
  }
  if (!isAbsolute(path) || resolve(path) !== path || realpathSync(path) !== path) throw blockedError();
}

function anchorIdentity(anchor) {
  let before;
  try { before = lstatSync(anchor, { bigint: true }); }
  catch { throw blockedError(); }
  validateAnchorInfo(before, anchor);
  return { path: anchor, dev: before.dev, ino: before.ino, uid: before.uid, mode: before.mode, nlink: before.nlink };
}

function verifyAnchorLease(lease) {
  let linked;
  let opened;
  try {
    linked = lstatSync(lease.path, { bigint: true });
    opened = fstatSync(lease.fd, { bigint: true });
    validateAnchorInfo(linked, lease.path);
    if (!opened.isFile() || opened.uid !== BigInt(process.getuid()) ||
        (opened.mode & 0o7777n) !== 0o600n || opened.nlink !== 1n) return false;
  } catch {
    return false;
  }
  return sameIdentity(linked, opened) && sameIdentity(linked, lease) &&
    linked.mode === lease.mode && opened.mode === lease.mode &&
    fdHoldsFlock(lease.fd, opened.dev, opened.ino);
}

function acquireAnchorLease(anchor) {
  const expected = anchorIdentity(anchor);
  const fd = openSync(anchor, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(fd, { bigint: true });
    validateAnchorInfo(opened, anchor);
    if (!sameIdentity(expected, opened) || expected.mode !== opened.mode) throw blockedError();
    if (!flockFd(fd)) throw busyError();
    if (!flockFd(fd)) throw blockedError();
    const probe = openSync(anchor, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      if (flockFd(probe)) throw blockedError();
    } finally {
      closeSync(probe);
    }
    const current = lstatSync(anchor, { bigint: true });
    const locked = fstatSync(fd, { bigint: true });
    if (!sameIdentity(opened, current) || !sameIdentity(opened, locked) ||
        current.mode !== expected.mode || locked.mode !== expected.mode) throw blockedError();
    return { ...expected, fd };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function acquireHeldDirectory(path) {
  const before = lstatSync(path, { bigint: true });
  validateDirectory(before, path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(fd, { bigint: true });
    validateDirectory(opened, path);
    if (!sameIdentity(before, opened)) throw blockedError();
    if (!flockFd(fd)) throw busyError();
    const locked = fstatSync(fd, { bigint: true });
    const linked = lstatSync(path, { bigint: true });
    if (!sameIdentity(opened, locked) || !sameIdentity(opened, linked)) throw blockedError();
    const probe = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      if (flockFd(probe)) throw blockedError();
    } finally {
      closeSync(probe);
    }
    const current = lstatSync(path, { bigint: true });
    if (!sameIdentity(opened, current)) throw blockedError();
    return { path, fd, dev: opened.dev, ino: opened.ino, uid: opened.uid, mode: opened.mode };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function verifyHeldDirectory(held) {
  let linked;
  let opened;
  try {
    linked = lstatSync(held.path, { bigint: true });
    opened = fstatSync(held.fd, { bigint: true });
    validateDirectory(linked, held.path);
    if (!opened.isDirectory() || opened.uid !== BigInt(process.getuid()) || (opened.mode & 0o077n) !== 0n) return false;
  } catch {
    return false;
  }
  return sameIdentity(linked, opened) && sameIdentity(linked, held) &&
    linked.mode === held.mode && opened.mode === held.mode &&
    fdHoldsFlock(held.fd, opened.dev, opened.ino);
}

function closeHeldDirectories(helds) {
  for (const held of [...helds].reverse()) {
    try { closeSync(held.fd); } catch { /* descriptor already closed */ }
  }
}

function scanHeldDirectory(held, findings) {
  const root = `/proc/self/fd/${held.fd}`;
  const names = listedNames(root);
  if (names === null) {
    addFinding(findings, 'unverified', held.path);
    return;
  }
  for (const name of names) addName(name, findings, root, held.path);
}

function scanHeldAll(helds) {
  const findings = createFindings();
  for (const held of helds) {
    if (!verifyHeldDirectory(held)) {
      addFinding(findings, 'unverified', held.path);
      continue;
    }
    try {
      scanHeldDirectory(held, findings);
    } catch {
      addFinding(findings, 'unverified', held.path);
    }
    if (!verifyHeldDirectory(held)) addFinding(findings, 'unverified', held.path);
  }
  return findings;
}

const HANDOFF_FINDINGS = new Set(['retired', 'epoch', 'transition', 'config', 'legacyLock', 'journal', 'selection']);
function allowedHandoffFinding(entry, verified) {
  if (!entry || typeof entry.directory !== 'string' || typeof entry.name !== 'string') return false;
  const { directory, name, key } = entry;
  let allowed = false;
  if (directory === verified.sourceStateDir || directory === verified.sourceJournalDir) {
    allowed = allowed || (name === RETIRED && key === 'retired') ||
      (name === LEGACY_JOURNAL_LOCK && key === 'legacyLock');
  }
  if (directory === verified.destinationStateDir) {
    allowed = allowed || (name === EPOCH && key === 'epoch') ||
      (name === TRANSITION && key === 'transition') ||
      (name === JOURNAL && key === 'journal');
  }
  if (directory === dirname(verified.sourceConfig)) {
    const base = basename(verified.sourceConfig);
    allowed = allowed || (name === `${base}.rotation-pending.json` && key === 'config') ||
      (name === `${base}.send.lock` && key === 'legacyLock');
  }
  if (directory === dirname(verified.destinationConfig)) {
    const base = basename(verified.destinationConfig);
    allowed = allowed || (name === `${base}.rotation-pending.json` && key === 'config') ||
      (name === `${base}.rotation-completed.json` && key === 'config');
  }
  if (directory === verified.supervisorDir) {
    allowed = allowed || ((name === SELECTION || /^start-\d{4}\.json$/.test(name) ||
      /^stop-\d{4}\.json$/.test(name)) && key === 'selection');
  }
  return allowed;
}
function decisionFromFindings(findings, info) {
  if (!info.epochPointer) {
    if (findings.size === 0) return decision('clear', 'legacy-no-rotation', false);
    const match = PRIORITY.find(([key]) => findings.has(key));
    return decision('blocked', match ? match[1] : 'rotation-state-unverified', true);
  }
  try {
    const verified = epochPointerCore.verifyDiagnosticEpochPointer(info.epochPointer, info.root);
    if (!verified || verified.status !== 'verified' || verified.handoffVerified !== true ||
      verified.root !== realpathSync(info.root) ||
      verified.sourceConfig !== info.relayConfig ||
      (verified.sourceStateDir !== info.diagnosticDir && verified.sourceJournalDir !== info.diagnosticDir)) {
      throw blockedError();
    }
    if ([...findings].some(key => !HANDOFF_FINDINGS.has(key))) throw blockedError();
    if (!Array.isArray(findings.entries)) throw blockedError();
    for (const entry of findings.entries) {
      if (!allowedHandoffFinding(entry, verified)) throw blockedError();
    }
    return decision('handoff', 'verified-diagnostic-handoff', true);
  } catch {
    return decision('blocked', 'rotation-handoff-unverified', true);
  }
}

export function rotationStartupGuard(input) {
  try {
    const info = guardInput(input);
    anchorIdentity(info.anchor);
    return decisionFromFindings(scanAll(info.directories), info);
  } catch {
    return decision('blocked', 'rotation-state-unverified', true);
  }
}

export function diagnosticLeaseDecision(input, checked) {
  if (checked?.state === 'blocked') return checked;
  if (checked?.state !== 'clear' || input.epochPointer) return decision('blocked', 'rotation-state-unverified', true);
  for (const name of ['diagnostic-epoch.json', 'stop-unconfirmed.json']) {
    try { lstatSync(join(input.controlDir, name)); }
    catch (error) {
      if (error.code === 'ENOENT') continue;
    }
    return decision('blocked', 'rotation-state-unverified', true);
  }
  return checked;
}

export function beginRotationStartupGuard(input) {
  const noRelease = () => {};
  let helds = [];
  let anchorLease = null;
  try {
    const info = guardInput(input);
    const { directories, anchor } = info;
    for (const directory of directories) {
      try { lstatSync(directory); }
      catch (error) {
        if (error.code === 'ENOENT') {
          return { decision: decision('blocked', 'rotation-state-unverified', true), release: noRelease, locked: false };
        }
        throw error;
      }
    }
    anchorLease = acquireAnchorLease(anchor);
    for (const directory of directories) helds.push(acquireHeldDirectory(directory));
    const findings = scanHeldAll(helds);
    const verifyAll = () => {
      if (!verifyAnchorLease(anchorLease)) return false;
      return helds.every(verifyHeldDirectory);
    };
    const initial = decisionFromFindings(findings, info);
    if (!rotationLaunchAllowed(initial) || !verifyAll()) {
      closeHeldDirectories(helds);
      helds = [];
      closeSync(anchorLease.fd);
      anchorLease = null;
      return { decision: rotationLaunchAllowed(initial) ? decision('blocked', 'rotation-state-unverified', true) : initial,
        release: noRelease, locked: false };
    }
    let released = false;
    const ownedDirs = helds;
    const lease = anchorLease;
    helds = [];
    anchorLease = null;
    const assertCurrent = () => {
      if (released) throw blockedError();
      if (!verifyAnchorLease(lease)) throw blockedError();
      for (const held of ownedDirs) if (!verifyHeldDirectory(held)) throw blockedError();
      return true;
    };
    const recheck = () => {
      if (released) return decision('blocked', 'rotation-state-unverified', true);
      if (!verifyAnchorLease(lease)) return decision('blocked', 'rotation-state-unverified', true);
      for (const held of ownedDirs) if (!verifyHeldDirectory(held)) return decision('blocked', 'rotation-state-unverified', true);
      const current = scanHeldAll(ownedDirs);
      if (!verifyAnchorLease(lease) || !ownedDirs.every(verifyHeldDirectory)) {
        return decision('blocked', 'rotation-state-unverified', true);
      }
      return decisionFromFindings(current, info);
    };
    const release = () => {
      if (released) return;
      released = true;
      let mismatch = false;
      if (!verifyAnchorLease(lease)) mismatch = true;
      for (const held of ownedDirs) if (!verifyHeldDirectory(held)) mismatch = true;
      closeHeldDirectories(ownedDirs);
      closeSync(lease.fd);
      if (mismatch) throw blockedError();
    };
    return {
      decision: initial,
      release,
      locked: true,
      assertCurrent,
      recheck,
      leaseFd: lease.fd,
      anchorIdentity: { path: lease.path, dev: lease.dev, ino: lease.ino, uid: lease.uid, mode: lease.mode },
      layoutIdentities: ownedDirs.map(held => ({
        path: held.path, dev: held.dev, ino: held.ino, uid: held.uid, mode: held.mode
      })),
      layoutFds: ownedDirs.map(held => ({ path: held.path, fd: held.fd }))
    };
  } catch (error) {
    closeHeldDirectories(helds);
    if (anchorLease) {
      try { closeSync(anchorLease.fd); } catch { /* already closed */ }
    }
    const reason = error && error.code === 'DI_EXCLUSION_BUSY'
      ? 'rotation-state-busy' : 'rotation-state-unverified';
    return { decision: decision('blocked', reason, true), release: noRelease, locked: false };
  }
}

export function probeRotationStartupGuard(input) {
  const gate = beginRotationStartupGuard(input);
  if (!rotationLaunchAllowed(gate.decision)) return gate.decision;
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

export async function withRotationStartupAfterAwait(input, awaited, action) {
  const awaitedValue = await awaited;
  const gate = beginRotationStartupGuard(input);
  if (!rotationLaunchAllowed(gate.decision)) {
    return { awaitedValue, decision: gate.decision, ran: false, result: undefined };
  }
  let checked;
  try {
    gate.assertCurrent();
    checked = gate.recheck();
  } catch {
    checked = decision('blocked', 'rotation-state-unverified', true);
  }
  if (!rotationLaunchAllowed(checked)) {
    try { gate.release(); } catch { /* identity already changed */ }
    return { awaitedValue, decision: checked, ran: false, result: undefined };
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
    };
  }
  return { awaitedValue, decision: gate.decision, ran: true, result };
}


export function validateInheritedRotationLease(input, expected, fd, directoryFds) {
  try {
    if (!Number.isSafeInteger(fd) || fd < 3 || !Array.isArray(directoryFds) ||
        directoryFds.length !== expected?.layoutIdentities?.length) throw blockedError();
    const info = guardInput(input);
    const { directories, anchor } = info;
    if (!expected || typeof expected !== 'object' ||
        !expected.anchorIdentity || !Array.isArray(expected.layoutIdentities)) throw blockedError();
    const expectedAnchor = expected.anchorIdentity;
    const expectedLayout = expected.layoutIdentities;
    if (expectedAnchor.path !== anchor || expectedLayout.length !== directories.length) throw blockedError();
    const matchesExpected = (info, item) =>
      info.dev === BigInt(item.dev) && info.ino === BigInt(item.ino) &&
      info.uid === BigInt(item.uid) && info.mode === BigInt(item.mode);
    const verifyAnchor = () => {
      const pathInfo = lstatSync(anchor, { bigint: true });
      validateAnchorInfo(pathInfo, anchor);
      const fdInfo = fstatSync(fd, { bigint: true });
      validateAnchorInfo(fdInfo, anchor);
      if (!sameIdentity(pathInfo, fdInfo) || !matchesExpected(pathInfo, expectedAnchor) ||
          !matchesExpected(fdInfo, expectedAnchor)) throw blockedError();
      if (!fdHoldsFlock(fd, fdInfo.dev, fdInfo.ino)) throw blockedError();
    };
    verifyAnchor();
    assertIndependentLockBusy(anchor, false);
    const sortedExpected = [...expectedLayout].sort((a, b) => comparePath(a.path, b.path));
    const inherited = [];
    for (let index = 0; index < sortedExpected.length; index++) {
      const item = sortedExpected[index];
      const directory = directories[index];
      if (!item || item.path !== directory) throw blockedError();
      const dirFd = directoryFds[index];
      if (!Number.isSafeInteger(dirFd) || dirFd < 3 || dirFd === fd || directoryFds.indexOf(dirFd) !== index) {
        throw blockedError();
      }
      const pathInfo = lstatSync(directory, { bigint: true });
      validateDirectory(pathInfo, directory);
      if (!matchesExpected(pathInfo, item)) throw blockedError();
      const dirInfo = fstatSync(dirFd, { bigint: true });
      validateDirectory(dirInfo, directory);
      if (!sameIdentity(pathInfo, dirInfo) || !matchesExpected(dirInfo, item)) throw blockedError();
      if (!fdHoldsFlock(dirFd, dirInfo.dev, dirInfo.ino)) throw blockedError();
      assertIndependentLockBusy(directory, true);
      inherited.push({ path: directory, fd: dirFd, dev: dirInfo.dev, ino: dirInfo.ino,
        uid: dirInfo.uid, mode: dirInfo.mode });
    }
    const findings = scanHeldAll(inherited);
    for (const held of inherited) if (!verifyHeldDirectory(held)) addFinding(findings, 'unverified', held.path);
    verifyAnchor();
    return decisionFromFindings(findings, info);
  } catch (error) {
    if (error && error.code === 'DI_EXCLUSION_BUSY') return decision('blocked', 'rotation-state-busy', true);
    return decision('blocked', 'rotation-state-unverified', true);
  }
}
