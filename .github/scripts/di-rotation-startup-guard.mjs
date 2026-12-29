import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, isAbsolute, join, resolve } from 'node:path';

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
  for (const value of [input.stateDir, input.diagnosticDir, input.controlDir, input.relayConfig]) {
    if (typeof value !== 'string') throw new Error('missing guard directories');
  }
  const directories = new Set([
    canonicalPath(input.stateDir),
    canonicalPath(input.diagnosticDir),
    canonicalPath(input.controlDir),
    dirname(canonicalPath(input.relayConfig))
  ]);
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

function addName(name, findings, journalDirectory) {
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
    const kind = readJournalKind(join(journalDirectory, name));
    if (kind === 'unverified') findings.add('unverified');
    else if (kind === 'rotated') findings.add('journal');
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
    const names = listedNames(root);
    if (names === null) {
      findings.add('unverified');
      return;
    }
    for (const name of names) addName(name, findings, root);
  } catch {
    findings.add('unverified');
  }
}

function scanAll(directories) {
  const findings = new Set();
  for (const directory of directories) scanDirectory(directory, findings);
  return findings;
}

const CONFLICT = 75;
const FLOCK_TIMEOUT_MS = 5000;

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
  const result = spawnSync('flock', ['-n', '-E', String(CONFLICT), '3'], {
    stdio: ['ignore', 'ignore', 'pipe', fd], encoding: 'utf8',
    timeout: FLOCK_TIMEOUT_MS, maxBuffer: 4096
  });
  if (result.error || result.status === null) throw blockedError();
  if (result.status === 0) return true;
  if (result.status === CONFLICT) return false;
  throw blockedError();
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
    return { path, fd, dev: opened.dev, ino: opened.ino, uid: opened.uid };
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
  return sameIdentity(linked, opened) && sameIdentity(linked, held);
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
    findings.add('unverified');
    return;
  }
  for (const name of names) addName(name, findings, root);
}

function scanHeldAll(helds) {
  const findings = new Set();
  for (const held of helds) {
    if (!verifyHeldDirectory(held)) {
      findings.add('unverified');
      continue;
    }
    try {
      scanHeldDirectory(held, findings);
    } catch {
      findings.add('unverified');
    }
    if (!verifyHeldDirectory(held)) findings.add('unverified');
  }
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
  let helds = [];
  try {
    const directories = collectDirectories(input);
    for (const directory of directories) {
      try { lstatSync(directory); }
      catch (error) {
        if (error.code === 'ENOENT') {
          return { decision: decision('blocked', 'rotation-state-unverified', true), release: noRelease, locked: false };
        }
        throw error;
      }
    }
    for (const directory of directories) helds.push(acquireHeldDirectory(directory));
    const findings = scanHeldAll(helds);
    if (findings.size > 0) {
      closeHeldDirectories(helds);
      helds = [];
      return { decision: fromFindings(findings), release: noRelease, locked: false };
    }
    let released = false;
    const owned = helds;
    helds = [];
    const recheck = () => {
      if (released) return decision('blocked', 'rotation-state-unverified', true);
      for (const held of owned) if (!verifyHeldDirectory(held)) return decision('blocked', 'rotation-state-unverified', true);
      return fromFindings(scanHeldAll(owned));
    };
    const assertCurrent = () => {
      if (released) throw blockedError();
      for (const held of owned) if (!verifyHeldDirectory(held)) throw blockedError();
      return true;
    };
    const release = () => {
      if (released) return;
      released = true;
      let mismatch = false;
      for (const held of owned) if (!verifyHeldDirectory(held)) mismatch = true;
      closeHeldDirectories(owned);
      if (mismatch) throw blockedError();
    };
    return {
      decision: decision('clear', 'legacy-no-rotation', false),
      release,
      locked: true,
      assertCurrent,
      recheck
    };
  } catch (error) {
    closeHeldDirectories(helds);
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

export async function withRotationStartupAfterAwait(input, awaited, action) {
  const awaitedValue = await awaited;
  const gate = beginRotationStartupGuard(input);
  if (gate.decision.state !== 'clear') {
    return { awaitedValue, decision: gate.decision, ran: false, result: undefined };
  }
  let checked;
  try {
    gate.assertCurrent();
    checked = gate.recheck();
  } catch {
    checked = decision('blocked', 'rotation-state-unverified', true);
  }
  if (checked.state !== 'clear') {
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
