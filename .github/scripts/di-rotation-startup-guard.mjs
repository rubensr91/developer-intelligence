import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';

const SELECTION = 'diagnostic-epoch-selection.json';
const RETIRED = 'di-relay-diagnostic-retired.json';
const EPOCH = 'di-relay-diagnostic-epoch.json';
const TRANSITION = 'di-relay-diagnostic-transition.json';
const JOURNAL = 'di-relay-diagnostic-journal.json';
const LEGACY_JOURNAL_LOCK = 'di-relay-diagnostic-journal.lock';
const MAX_ENTRIES = 4096;
const MAX_JOURNAL = 16384;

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

function readJournalKind(path) {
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
    const value = JSON.parse(raw.toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) return 'unverified';
    return value.schemaVersion === 1 && !Object.hasOwn(value, 'mode') &&
      !Object.hasOwn(value, 'ancestors') ? 'legacy' : 'rotated';
  } catch {
    return 'unverified';
  } finally {
    closeSync(fd);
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
    let names = [];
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

export function rotationStartupGuard(input) {
  const findings = new Set();
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return decision('blocked', 'rotation-state-unverified', true);
    }
    const directories = new Set();
    for (const value of [input.stateDir, input.diagnosticDir, input.controlDir]) {
      if (value !== undefined && value !== null) directories.add(canonicalPath(value));
    }
    if (input.relayConfig !== undefined && input.relayConfig !== null) {
      directories.add(dirname(canonicalPath(input.relayConfig)));
    }
    if (directories.size === 0) return decision('blocked', 'rotation-state-unverified', true);
    for (const directory of [...directories].sort()) scanDirectory(directory, findings);
    if (findings.size === 0) return decision('clear', 'legacy-no-rotation', false);
    const match = PRIORITY.find(([key]) => findings.has(key));
    return decision('blocked', match ? match[1] : 'rotation-state-unverified', true);
  } catch {
    return decision('blocked', 'rotation-state-unverified', true);
  }
}
