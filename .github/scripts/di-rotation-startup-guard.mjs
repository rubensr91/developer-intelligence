import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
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
    for (const directory of directories) {
      try { lstatSync(directory); }
      catch (error) {
        if (error.code === 'ENOENT') {
          return { decision: decision('blocked', 'rotation-state-unverified', true), release: noRelease, locked: false };
        }
        throw error;
      }
    }
    lock = acquireDirectoryLocks(directories);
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
    return { decision: decision('clear', 'legacy-no-rotation', false), release, locked: true };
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

export async function withRotationStartupAfterAwait(input, awaited, action) {
  const awaitedValue = await awaited;
  const gate = beginRotationStartupGuard(input);
  if (gate.decision.state !== 'clear') {
    return { awaitedValue, decision: gate.decision, ran: false, result: undefined };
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
