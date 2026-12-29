'use strict';

const { createHash } = require('node:crypto');
const {
  closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync
} = require('node:fs');
const { dirname, isAbsolute, join, relative, resolve } = require('node:path');

const JOURNAL = 'di-relay-diagnostic-journal.json';
const LOCK = 'di-relay-diagnostic-journal.lock';
const RETIRED = 'di-relay-diagnostic-retired.json';
const EPOCH = 'di-relay-diagnostic-epoch.json';
const TRANSITION = 'di-relay-diagnostic-transition.json';
const SELECTION = 'diagnostic-epoch-selection.json';
const GENESIS = 'genesis.json';
const LOCK_PREFIX = 'di-rotation-transition-lock-v1:';
const MAX_POINTER = 8192;
const MAX_MARKER = 4096;
const MAX_CONFIG = 32768;
const MAX_JOURNAL = 16384;
const MAX_RECORD = 65536;
const MAX_STORE = 256 * 1024;
const MAX_SELECTION = 8192;
const MAX_LIFECYCLE = 4096;
const MAX_JSON_DEPTH = 16;
const MAX_JSON_NODES = 20000;
const MAX_JSON_ENTRIES = 256;
const MAX_SEQUENCE = 32;
const MAX_ATTEMPTS = 64;
const HEX = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const UINT = /^(0|[1-9][0-9]{0,20})$/;
const PROVIDER_ID = /^[1-9][0-9]{0,20}$/;
const MESSAGE_ID = /^MSG-[A-Z0-9_-]{1,59}$/;
const REF = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const REPOSITORY = /^[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/;
const APP_SLUG = /^[a-z0-9][a-z0-9-]{0,78}$/;
const BINDING_ID = /^[A-Z][A-Z0-9_-]{1,63}$/;
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const invalid = () => { throw new Error('DI diagnostic epoch pointer blocked'); };
const uid = () => {
  if (process.getuid === undefined) return invalid();
  return process.getuid();
};
const sha256 = value => createHash('sha256').update(value).digest('hex');
const isHex = value => typeof value === 'string' && HEX.test(value);
const isUuid = value => typeof value === 'string' && UUID.test(value);
const isUtc = value => typeof value === 'string' && UTC.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(Date.parse(value)).toISOString() === value;
const isInt = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const validRef = value => typeof value === 'string' && REF.test(value) && !value.includes('..') &&
  !value.includes('//') && !/[/.]$/.test(value) &&
  value.split('/').every(part => !part.startsWith('.') && !part.endsWith('.lock'));
const hasControl = value => [...value].some(char => {
  const point = char.codePointAt(0);
  return point < 32 || point === 127;
});
const validUnicode = value => {
  for (const char of value) {
    const point = char.codePointAt(0);
    if (point >= 0xd800 && point <= 0xdfff) return false;
  }
  return true;
};
const permittedKey = key => validUnicode(key) && !['__proto__', 'constructor', 'prototype'].includes(key);
const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).sort().join(',') === [...keys].sort().join(',');
const keysAllowed = (value, required, optional = []) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return required.every(key => Object.prototype.hasOwnProperty.call(value, key)) &&
    keys.every(key => required.includes(key) || optional.includes(key));
};

function decodeStrictJson(bytes, max) {
  if (!Buffer.isBuffer(bytes) || bytes.byteLength === 0 || bytes.byteLength > max) return invalid();
  let source;
  try {
    source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch { return invalid(); }
  let position = 0;
  let nodes = 0;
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
    if (!Number.isSafeInteger(number) || Object.is(number, -0)) invalid();
    return number;
  };
  const result = value(0);
  whitespace();
  if (position !== source.length) invalid();
  return result;
}

function canonicalJson(input) {
  let nodes = 0;
  let bytes = 0;
  const add = text => {
    bytes += Buffer.byteLength(text, 'utf8');
    if (bytes > 512 * 1024) invalid();
    return text;
  };
  const serialize = (value, depth) => {
    if (++nodes > MAX_JSON_NODES || depth > MAX_JSON_DEPTH) invalid();
    if (value === null || typeof value === 'boolean') return add(JSON.stringify(value));
    if (typeof value === 'string') return validUnicode(value) ? add(JSON.stringify(value)) : invalid();
    if (typeof value === 'number') return Number.isSafeInteger(value) && !Object.is(value, -0)
      ? add(JSON.stringify(value)) : invalid();
    if (typeof value !== 'object') invalid();
    const array = Array.isArray(value);
    if (array) {
      if (value.length > MAX_JSON_ENTRIES) invalid();
      const parts = value.map(item => serialize(item, depth + 1));
      add('[');
      add(']');
      return `[${parts.join(',')}]`;
    }
    const keys = Object.keys(value).sort();
    if (keys.length > MAX_JSON_ENTRIES) invalid();
    const parts = [];
    for (const key of keys) {
      if (!permittedKey(key)) invalid();
      parts.push(add(JSON.stringify(key) + ':') + serialize(value[key], depth + 1));
    }
    add('{');
    add('}');
    return `{${parts.join(',')}}`;
  };
  return serialize(input, 0);
}
const same = (left, right) => canonicalJson(left) === canonicalJson(right);
const deliveryDigest = (domain, input) =>
  sha256(Buffer.from(`di:${domain}:v1\n${canonicalJson(input)}`, 'utf8'));

function canonicalPath(path) {
  if (typeof path !== 'string' || path.length === 0 || path.length > 4096 || hasControl(path) ||
    !isAbsolute(path) || resolve(path) !== path || realpathSync(path) !== path) return invalid();
  return path;
}
function normalizeTrustedRoot(trustedRoot) {
  if (typeof trustedRoot !== 'string' || trustedRoot.length === 0 || trustedRoot.length > 4096 ||
    hasControl(trustedRoot) || !isAbsolute(trustedRoot)) return invalid();
  return canonicalPath(realpathSync(trustedRoot));
}
const inside = (root, path) => {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith('../') && rel !== '..' && !isAbsolute(rel));
};
const disjoint = (left, right) => !inside(left, right) && !inside(right, left);
const dirIdentity = stat => ({ device: String(stat.dev), inode: String(stat.ino), uid: String(stat.uid) });
const privateDirectory = (path, modes = [0o700]) => {
  canonicalPath(path);
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== BigInt(uid()) ||
    !modes.includes(Number(stat.mode & 0o7777n))) return invalid();
  return dirIdentity(stat);
};
const parentPrivate0700 = path => {
  const parent = dirname(path);
  canonicalPath(parent);
  const stat = lstatSync(parent, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== BigInt(uid()) ||
    (stat.mode & 0o7777n) !== 0o700n) return invalid();
};
const privateFileBytes = (path, max) => {
  canonicalPath(path);
  let before;
  try { before = lstatSync(path, { bigint: true }); } catch { return invalid(); }
  if (!before.isFile() || before.isSymbolicLink() || before.uid !== BigInt(uid()) ||
    (before.mode & 0o7777n) !== 0o600n || before.nlink !== 1n || before.size <= 0n ||
    before.size > BigInt(max)) return invalid();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino ||
      opened.uid !== before.uid || opened.mode !== before.mode || opened.nlink !== before.nlink ||
      opened.size !== before.size) return invalid();
    const out = Buffer.alloc(Number(opened.size));
    let offset = 0;
    while (offset < out.length) {
      const count = readSync(fd, out, offset, out.length - offset, null);
      if (count === 0) return invalid();
      offset += count;
    }
    const after = fstatSync(fd, { bigint: true });
    if (after.size !== opened.size || after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs) return invalid();
    const linked = lstatSync(path, { bigint: true });
    if (linked.dev !== before.dev || linked.ino !== before.ino || linked.uid !== before.uid ||
      linked.mode !== before.mode || linked.nlink !== before.nlink || linked.size !== before.size) return invalid();
    return out;
  } finally { closeSync(fd); }
};
const readJsonFile = (path, max, canonical = false) => {
  const raw = privateFileBytes(path, max);
  const value = decodeStrictJson(raw, max);
  if (canonical && Buffer.from(canonicalJson(value) + '\n', 'utf8').compare(raw) !== 0) return invalid();
  return { raw, value, sha256: sha256(raw) };
};
const readTextFile = (path, max) => privateFileBytes(path, max).toString('utf8');
const listNames = dir => {
  const handle = opendirSync(dir);
  const names = [];
  try {
    for (let entry = handle.readSync(); entry !== null; entry = handle.readSync()) {
      names.push(entry.name);
      if (names.length > 128) return invalid();
    }
  } finally { handle.closeSync(); }
  return names.sort();
};
const exists = path => {
  try { lstatSync(path); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
};

function parseBinding(value) {
  if (!exactKeys(value, ['schemaVersion', 'mailboxId', 'repositoryId', 'pullRequestNumber',
    'dotPrincipalId', 'agentPrincipalId', 'sessionId', 'taskId', 'runId', 'attempt'])) return invalid();
  if (value.schemaVersion !== 1 ||
    typeof value.mailboxId !== 'string' || !BINDING_ID.test(value.mailboxId) ||
    typeof value.repositoryId !== 'string' || !PROVIDER_ID.test(value.repositoryId) ||
    !isInt(value.pullRequestNumber, 1, 1_000_000_000) ||
    typeof value.dotPrincipalId !== 'string' || !PROVIDER_ID.test(value.dotPrincipalId) ||
    typeof value.agentPrincipalId !== 'string' || !PROVIDER_ID.test(value.agentPrincipalId) ||
    value.dotPrincipalId === value.agentPrincipalId ||
    typeof value.sessionId !== 'string' || !BINDING_ID.test(value.sessionId) ||
    typeof value.taskId !== 'string' || !BINDING_ID.test(value.taskId) ||
    typeof value.runId !== 'string' || !BINDING_ID.test(value.runId) ||
    !isInt(value.attempt, 1, 1000)) return invalid();
  return {
    schemaVersion: 1, mailboxId: value.mailboxId, repositoryId: value.repositoryId,
    pullRequestNumber: value.pullRequestNumber, dotPrincipalId: value.dotPrincipalId,
    agentPrincipalId: value.agentPrincipalId, sessionId: value.sessionId,
    taskId: value.taskId, runId: value.runId, attempt: value.attempt,
  };
}
const bindingDigest = binding => sha256(JSON.stringify(parseBinding(binding)));

function readConfig(path, root) {
  if (!disjoint(root, path)) return invalid();
  parentPrivate0700(path);
  const parsed = readJsonFile(path, MAX_CONFIG);
  if (!exactKeys(parsed.value, ['github', 'privateKeyPath'])) return invalid();
  const github = parsed.value.github;
  if (!exactKeys(github, ['schemaVersion', 'repository', 'appId', 'appSlug', 'installationId', 'binding'])) return invalid();
  if (github.schemaVersion !== 1 ||
    typeof github.repository !== 'string' || !REPOSITORY.test(github.repository) ||
    github.repository.split('/').some(part => part === '.' || part === '..') ||
    typeof github.appId !== 'string' || !PROVIDER_ID.test(github.appId) ||
    typeof github.appSlug !== 'string' || !APP_SLUG.test(github.appSlug) ||
    typeof github.installationId !== 'string' || !PROVIDER_ID.test(github.installationId) ||
    typeof parsed.value.privateKeyPath !== 'string' || parsed.value.privateKeyPath.length === 0 ||
    parsed.value.privateKeyPath.length > 4096 || hasControl(parsed.value.privateKeyPath) ||
    !isAbsolute(parsed.value.privateKeyPath) || resolve(parsed.value.privateKeyPath) !== parsed.value.privateKeyPath) {
    return invalid();
  }
  const binding = parseBinding(github.binding);
  return {
    raw: parsed.raw, sha256: parsed.sha256,
    binding, bindingDigest: bindingDigest(binding),
    provider: {
      repository: github.repository, appId: github.appId, appSlug: github.appSlug,
      installationId: github.installationId,
    },
    privateKeyPath: parsed.value.privateKeyPath,
  };
}

function validateDirectoryIdentity(value) {
  if (!exactKeys(value, ['device', 'inode', 'uid'])) return invalid();
  for (const field of ['device', 'inode', 'uid']) {
    if (typeof value[field] !== 'string' || !UINT.test(value[field])) invalid();
  }
  return value;
}
const sameIdentity = (left, right) =>
  left.device === right.device && left.inode === right.inode && left.uid === right.uid;
const requireIdentity = (value, expected) => {
  if (!sameIdentity(validateDirectoryIdentity(value), expected)) invalid();
  return value;
};

function validatePending(value) {
  if (!exactKeys(value, ['schemaVersion', 'mode', 'transitionId', 'planDigest', 'consentDigest', 'role', 'configSha256'])) return invalid();
  if (value.schemaVersion !== 1 || value.mode !== 'offline-diagnostic-rotation-pending' ||
    !isUuid(value.transitionId) || !isHex(value.planDigest) || !isHex(value.consentDigest) ||
    !['source', 'destination'].includes(value.role) || !isHex(value.configSha256)) return invalid();
  return value;
}
function validateCompleted(value) {
  if (!exactKeys(value, ['schemaVersion', 'mode', 'pendingSha256'])) return invalid();
  if (value.schemaVersion !== 1 || value.mode !== 'offline-diagnostic-rotation-completed' ||
    !isHex(value.pendingSha256)) return invalid();
  return value;
}
function validateRetired(value) {
  if (!exactKeys(value, ['schemaVersion', 'mode', 'transitionId', 'planDigest', 'consentDigest',
    'priorConfigSha256', 'nextConfigSha256', 'priorBindingDigest', 'nextBindingDigest',
    'priorJournalSha256', 'priorPosts', 'priorReservedRequests', 'stateDirectory', 'priorDirectory',
    'nextDirectory', 'journalRetained', 'sourceLockRetained', 'providerVerified', 'executionAuthorized'])) return invalid();
  if (value.schemaVersion !== 1 || value.mode !== 'durable-diagnostic-source-retirement' ||
    !isUuid(value.transitionId) || !isHex(value.planDigest) || !isHex(value.consentDigest) ||
    !isHex(value.priorConfigSha256) || !isHex(value.nextConfigSha256) ||
    !isHex(value.priorBindingDigest) || !isHex(value.nextBindingDigest) ||
    !isHex(value.priorJournalSha256) || !isInt(value.priorPosts, 1, 100) ||
    !isInt(value.priorReservedRequests, 0, 100) ||
    value.journalRetained !== true || value.sourceLockRetained !== true ||
    value.providerVerified !== false || value.executionAuthorized !== false) return invalid();
  validateDirectoryIdentity(value.stateDirectory);
  validateDirectoryIdentity(value.priorDirectory);
  validateDirectoryIdentity(value.nextDirectory);
  return value;
}
function validateEpoch(value) {
  if (!exactKeys(value, ['schemaVersion', 'mode', 'transitionId', 'planDigest', 'consentDigest',
    'directory', 'priorDirectory', 'stateDirectory', 'bindingDigest', 'priorBindingDigest',
    'journalSha256', 'ancestorsSha256', 'ancestorsCount', 'inheritedLastPostAt',
    'inheritedLastFingerprint', 'priorJournalSha256', 'priorPosts', 'priorReservedRequests',
    'retirementSha256', 'sourceLockRetained', 'priorJournalRetained', 'providerVerified',
    'executionAuthorized', 'automaticReplay', 'activationDigest'])) return invalid();
  if (value.schemaVersion !== 1 || value.mode !== 'offline-diagnostic-epoch-activation' ||
    !isUuid(value.transitionId) || !isHex(value.planDigest) || !isHex(value.consentDigest) ||
    !isHex(value.bindingDigest) || !isHex(value.priorBindingDigest) ||
    !isHex(value.journalSha256) || !isHex(value.ancestorsSha256) ||
    !isInt(value.ancestorsCount, 0, 100) || !isUtc(value.inheritedLastPostAt) ||
    !isHex(value.inheritedLastFingerprint) || !isHex(value.priorJournalSha256) ||
    !isInt(value.priorPosts, 1, 100) || !isInt(value.priorReservedRequests, 0, 100) ||
    !isHex(value.retirementSha256) || !isHex(value.activationDigest) ||
    value.sourceLockRetained !== true || value.priorJournalRetained !== true ||
    value.providerVerified !== false || value.executionAuthorized !== false ||
    value.automaticReplay !== false) return invalid();
  validateDirectoryIdentity(value.directory);
  validateDirectoryIdentity(value.priorDirectory);
  validateDirectoryIdentity(value.stateDirectory);
  const { activationDigest: actual, ...base } = value;
  if (deliveryDigest('evidence', { diagnosticRotationActivation: base }) !== actual) return invalid();
  return value;
}
function validateTransition(value) {
  if (!exactKeys(value, ['schemaVersion', 'mode', 'transitionId', 'planDigest', 'consentDigest',
    'directory', 'priorDirectory', 'stateDirectory', 'bindingDigest', 'priorBindingDigest',
    'journalSha256', 'ancestorsSha256', 'ancestorsCount', 'retirementSha256', 'activationDigest',
    'priorJournalRetained', 'sourceLockRetained', 'providerVerified', 'executionAuthorized',
    'automaticReplay'])) return invalid();
  if (value.schemaVersion !== 1 || value.mode !== 'offline-diagnostic-transition-pending' ||
    !isUuid(value.transitionId) || !isHex(value.planDigest) || !isHex(value.consentDigest) ||
    !isHex(value.bindingDigest) || !isHex(value.priorBindingDigest) ||
    !isHex(value.journalSha256) || !isHex(value.ancestorsSha256) ||
    !isInt(value.ancestorsCount, 0, 100) || !isHex(value.retirementSha256) ||
    !isHex(value.activationDigest) || value.priorJournalRetained !== true ||
    value.sourceLockRetained !== true || value.providerVerified !== false ||
    value.executionAuthorized !== false || value.automaticReplay !== false) return invalid();
  validateDirectoryIdentity(value.directory);
  validateDirectoryIdentity(value.priorDirectory);
  validateDirectoryIdentity(value.stateDirectory);
  return value;
}
function validateEvidencePin(value) {
  if (!exactKeys(value, ['schemaVersion', 'storeId', 'genesisSha256', 'sequence', 'head'])) return invalid();
  if (value.schemaVersion !== 1 || !isUuid(value.storeId) || !isHex(value.genesisSha256) ||
    !isInt(value.sequence, 0, MAX_SEQUENCE) || !(value.head === null || isHex(value.head)) ||
    (value.sequence === 0) !== (value.head === null)) return invalid();
  return value;
}
function validateLifecyclePin(value) {
  if (!exactKeys(value, ['schemaVersion', 'mode', 'selectionDigest', 'sequence', 'head'])) return invalid();
  if (value.schemaVersion !== 1 || value.mode !== 'offline-supervisor-lifecycle-head' ||
    !isHex(value.selectionDigest) || !isInt(value.sequence, 0, MAX_ATTEMPTS * 2) ||
    !(value.head === null || isHex(value.head)) ||
    (value.sequence === 0) !== (value.head === null)) return invalid();
  return value;
}
function validateGrantPin(value) {
  if (!exactKeys(value, ['baseRef', 'headRef', 'grantId', 'grantDigest', 'stateDigest'])) return invalid();
  if (!validRef(value.baseRef) || !validRef(value.headRef) || value.baseRef === value.headRef ||
    !isUuid(value.grantId) || !isHex(value.grantDigest) || !isHex(value.stateDigest)) return invalid();
  return value;
}
function validateSelection(value) {
  if (!exactKeys(value, ['schemaVersion', 'mode', 'epoch', 'transitionId', 'planDigest',
    'consentDigest', 'activationDigest', 'nextConfigSha256', 'nextDirectory', 'evidenceDirectory',
    'supervisorDirectory', 'evidencePin', 'v3GrantDigest', 'selectionId', 'selectionDigest'])) return invalid();
  if (value.schemaVersion !== 1 || value.mode !== 'offline-supervisor-epoch-selection' ||
    value.epoch !== 'next' || !isUuid(value.transitionId) || !isHex(value.planDigest) ||
    !isHex(value.consentDigest) || !isHex(value.activationDigest) ||
    !isHex(value.nextConfigSha256) || !isHex(value.selectionDigest) ||
    !isUuid(value.selectionId) || !(value.v3GrantDigest === null || isHex(value.v3GrantDigest))) return invalid();
  validateDirectoryIdentity(value.nextDirectory);
  validateDirectoryIdentity(value.evidenceDirectory);
  validateDirectoryIdentity(value.supervisorDirectory);
  validateEvidencePin(value.evidencePin);
  const { selectionDigest: actual, ...base } = value;
  if (deliveryDigest('evidence', { diagnosticSupervisorSelection: base }) !== actual) return invalid();
  return value;
}
function validateStart(value) {
  if (!exactKeys(value, ['schemaVersion', 'mode', 'sequence', 'selectionDigest', 'previousStopDigest', 'startedAt'])) return invalid();
  if (value.schemaVersion !== 1 || value.mode !== 'offline-supervisor-start-intent' ||
    !isInt(value.sequence, 1, MAX_ATTEMPTS) || !isHex(value.selectionDigest) ||
    !(value.previousStopDigest === null || isHex(value.previousStopDigest)) ||
    !isUtc(value.startedAt)) return invalid();
  return value;
}
function validateStop(value) {
  if (!exactKeys(value, ['schemaVersion', 'mode', 'sequence', 'selectionDigest', 'startDigest', 'stoppedAt'])) return invalid();
  if (value.schemaVersion !== 1 || value.mode !== 'offline-supervisor-stop-confirmed' ||
    !isInt(value.sequence, 1, MAX_ATTEMPTS) || !isHex(value.selectionDigest) ||
    !isHex(value.startDigest) || !isUtc(value.stoppedAt)) return invalid();
  return value;
}

function verifySourceAndDestination(pointer, root, source, destination) {
  const sourceDirs = [...new Set([pointer.sourceStateDir, pointer.sourceJournalDir])].sort();
  const dirIdentities = new Map();
  for (const dir of sourceDirs) {
    const identity = privateDirectory(dir, [0o500]);
    if (!disjoint(root, dir)) invalid();
    dirIdentities.set(dir, identity);
  }
  const destinationIdentity = privateDirectory(pointer.destinationStateDir, [0o700]);
  if (!disjoint(root, pointer.destinationStateDir)) invalid();
  const allDirs = [...sourceDirs, pointer.destinationStateDir, pointer.evidenceDir, pointer.supervisorDir];
  for (let index = 0; index < allDirs.length; index++) {
    for (let other = index + 1; other < allDirs.length; other++) {
      if (!disjoint(allDirs[index], allDirs[other])) invalid();
    }
  }
  for (const dir of allDirs) {
    if (!disjoint(root, dir)) invalid();
    if (!disjoint(dir, pointer.sourceConfig) || !disjoint(dir, pointer.destinationConfig) ||
      !disjoint(dir, source.privateKeyPath) || !disjoint(dir, destination.privateKeyPath)) invalid();
  }
  for (const dir of [pointer.evidenceDir, pointer.supervisorDir]) {
    if (!disjoint(dir, dirname(pointer.sourceConfig)) || !disjoint(dir, dirname(pointer.destinationConfig))) invalid();
  }
  const journal = readJsonFile(join(pointer.sourceJournalDir, JOURNAL), MAX_JOURNAL);
  if (!exactKeys(journal.value, ['schemaVersion', 'bindingDigest', 'lastFingerprint', 'lastPostAt', 'posts', 'requests']) ||
    journal.value.schemaVersion !== 1 || !isHex(journal.value.bindingDigest) ||
    !isHex(journal.value.lastFingerprint) || !isUtc(journal.value.lastPostAt) ||
    !isInt(journal.value.posts, 1, 100) || !Array.isArray(journal.value.requests) ||
    journal.value.requests.length > 100 || journal.value.requests.length > journal.value.posts ||
    journal.value.bindingDigest !== source.bindingDigest) return invalid();
  const requestIds = new Set();
  for (const request of journal.value.requests) {
    if (!exactKeys(request, ['id', 'digest']) || typeof request.id !== 'string' ||
      !MESSAGE_ID.test(request.id) || !isHex(request.digest) || requestIds.has(request.id)) return invalid();
    requestIds.add(request.id);
  }
  let retiredRaw = null;
  let retired = null;
  for (const dir of sourceDirs) {
    const marker = readJsonFile(join(dir, RETIRED), MAX_MARKER, true);
    const value = validateRetired(marker.value);
    if (retiredRaw === null) { retiredRaw = marker.raw; retired = value; }
    else if (marker.raw.compare(retiredRaw) !== 0) return invalid();
    if (value.transitionId !== pointer.transitionId || value.planDigest !== pointer.planDigest ||
      value.consentDigest !== pointer.consentDigest ||
      value.priorConfigSha256 !== source.sha256 || value.nextConfigSha256 !== destination.sha256 ||
      value.priorBindingDigest !== source.bindingDigest || value.nextBindingDigest !== destination.bindingDigest ||
      value.priorJournalSha256 !== journal.sha256 || value.priorPosts !== journal.value.posts ||
      value.priorReservedRequests !== journal.value.requests.length) return invalid();
    requireIdentity(value.stateDirectory, dirIdentities.get(pointer.sourceStateDir));
    requireIdentity(value.priorDirectory, dirIdentities.get(pointer.sourceJournalDir));
    requireIdentity(value.nextDirectory, destinationIdentity);
    const lockRaw = readTextFile(join(dir, LOCK), 160);
    if (lockRaw !== `${LOCK_PREFIX}${pointer.transitionId}:source\n`) return invalid();
    if (exists(join(dir, EPOCH)) || exists(join(dir, TRANSITION))) return invalid();
  }
  const sourcePending = readJsonFile(`${pointer.sourceConfig}.rotation-pending.json`, MAX_MARKER, true);
  const sourcePendingValue = validatePending(sourcePending.value);
  if (sourcePendingValue.role !== 'source' || sourcePendingValue.transitionId !== pointer.transitionId ||
    sourcePendingValue.planDigest !== pointer.planDigest || sourcePendingValue.consentDigest !== pointer.consentDigest ||
    sourcePendingValue.configSha256 !== source.sha256) return invalid();
  if (exists(`${pointer.sourceConfig}.rotation-completed.json`)) return invalid();
  const sourceSend = readTextFile(`${pointer.sourceConfig}.send.lock`, 160);
  if (sourceSend !== `${LOCK_PREFIX}${pointer.transitionId}:source-send\n`) return invalid();

  if (exists(`${pointer.destinationConfig}.send.lock`)) return invalid();
  const destinationPending = readJsonFile(`${pointer.destinationConfig}.rotation-pending.json`, MAX_MARKER, true);
  const destinationPendingValue = validatePending(destinationPending.value);
  if (destinationPendingValue.role !== 'destination' || destinationPendingValue.transitionId !== pointer.transitionId ||
    destinationPendingValue.planDigest !== pointer.planDigest || destinationPendingValue.consentDigest !== pointer.consentDigest ||
    destinationPendingValue.configSha256 !== destination.sha256) return invalid();
  const completed = readJsonFile(`${pointer.destinationConfig}.rotation-completed.json`, MAX_MARKER, true);
  const completedValue = validateCompleted(completed.value);
  if (completedValue.pendingSha256 !== destinationPending.sha256) return invalid();

  const expectedNames = [JOURNAL, EPOCH, TRANSITION].sort();
  if (!same(listNames(pointer.destinationStateDir), expectedNames)) return invalid();
  if (exists(join(pointer.destinationStateDir, LOCK))) return invalid();
  const destinationJournal = readJsonFile(join(pointer.destinationStateDir, JOURNAL), MAX_JOURNAL);
  if (!exactKeys(destinationJournal.value, ['schemaVersion', 'mode', 'bindingDigest',
    'lastFingerprint', 'lastPostAt', 'posts', 'requests', 'ancestors']) ||
    destinationJournal.value.schemaVersion !== 2 ||
    destinationJournal.value.mode !== 'activated-diagnostic-journal' ||
    destinationJournal.value.bindingDigest !== destination.bindingDigest ||
    !isHex(destinationJournal.value.lastFingerprint) ||
    !isUtc(destinationJournal.value.lastPostAt) ||
    !isInt(destinationJournal.value.posts, 0, 100) ||
    !Array.isArray(destinationJournal.value.requests) || destinationJournal.value.requests.length > 100 ||
    destinationJournal.value.requests.length > destinationJournal.value.posts ||
    !Array.isArray(destinationJournal.value.ancestors) || destinationJournal.value.ancestors.length > 100 ||
    !same(destinationJournal.value.ancestors, journal.value.requests)) return invalid();
  const ancestorIds = new Set();
  for (const ancestor of destinationJournal.value.ancestors) {
    if (!exactKeys(ancestor, ['id', 'digest']) || typeof ancestor.id !== 'string' ||
      !MESSAGE_ID.test(ancestor.id) || !isHex(ancestor.digest) || ancestorIds.has(ancestor.id)) return invalid();
    ancestorIds.add(ancestor.id);
  }
  const destinationRequestIds = new Set();
  for (const request of destinationJournal.value.requests) {
    if (!exactKeys(request, ['id', 'digest']) || typeof request.id !== 'string' ||
      !MESSAGE_ID.test(request.id) || !isHex(request.digest) ||
      ancestorIds.has(request.id) || destinationRequestIds.has(request.id)) return invalid();
    destinationRequestIds.add(request.id);
  }
  const epochRead = readJsonFile(join(pointer.destinationStateDir, EPOCH), MAX_MARKER, true);
  const epoch = validateEpoch(epochRead.value);
  if (epoch.transitionId !== pointer.transitionId || epoch.planDigest !== pointer.planDigest ||
    epoch.consentDigest !== pointer.consentDigest || epoch.activationDigest !== pointer.activationDigest ||
    epoch.bindingDigest !== destination.bindingDigest || epoch.priorBindingDigest !== source.bindingDigest ||
    epoch.ancestorsCount !== destinationJournal.value.ancestors.length ||
    epoch.ancestorsSha256 !== sha256(canonicalJson(destinationJournal.value.ancestors)) ||
    epoch.inheritedLastPostAt !== journal.value.lastPostAt ||
    epoch.inheritedLastFingerprint !== journal.value.lastFingerprint ||
    epoch.priorJournalSha256 !== journal.sha256 || epoch.priorPosts !== journal.value.posts ||
    epoch.priorReservedRequests !== journal.value.requests.length ||
    epoch.retirementSha256 !== sha256(retiredRaw)) return invalid();
  requireIdentity(epoch.directory, destinationIdentity);
  requireIdentity(epoch.priorDirectory, dirIdentities.get(pointer.sourceJournalDir));
  requireIdentity(epoch.stateDirectory, dirIdentities.get(pointer.sourceStateDir));
  if (destinationJournal.sha256 === epoch.journalSha256) {
    if (destinationJournal.value.posts !== 0 || destinationJournal.value.requests.length !== 0 ||
      destinationJournal.value.lastPostAt !== epoch.inheritedLastPostAt ||
      destinationJournal.value.lastFingerprint !== epoch.inheritedLastFingerprint) return invalid();
  } else if (destinationJournal.value.posts === 0 ||
    Date.parse(destinationJournal.value.lastPostAt) <= Date.parse(epoch.inheritedLastPostAt)) {
    return invalid();
  }
  const transitionRead = readJsonFile(join(pointer.destinationStateDir, TRANSITION), MAX_MARKER, true);
  const transition = validateTransition(transitionRead.value);
  if (transition.activationDigest !== epoch.activationDigest ||
    transition.transitionId !== epoch.transitionId || transition.planDigest !== epoch.planDigest ||
    transition.consentDigest !== epoch.consentDigest ||
    !same(transition.directory, epoch.directory) ||
    !same(transition.priorDirectory, epoch.priorDirectory) ||
    !same(transition.stateDirectory, epoch.stateDirectory) ||
    transition.bindingDigest !== epoch.bindingDigest ||
    transition.priorBindingDigest !== epoch.priorBindingDigest ||
    transition.journalSha256 !== epoch.journalSha256 ||
    transition.ancestorsSha256 !== epoch.ancestorsSha256 ||
    transition.ancestorsCount !== epoch.ancestorsCount ||
    transition.retirementSha256 !== epoch.retirementSha256) return invalid();
  const expectedPlanDigest = deliveryDigest('evidence', {
    diagnosticRotation: {
      root,
      paths: {
        stateDir: pointer.sourceStateDir,
        priorConfig: pointer.sourceConfig,
        priorJournalDir: pointer.sourceJournalDir,
        nextConfig: pointer.destinationConfig,
        nextJournalDir: pointer.destinationStateDir,
      },
      dirs: {
        state: dirIdentities.get(pointer.sourceStateDir),
        prior: dirIdentities.get(pointer.sourceJournalDir),
        next: destinationIdentity,
      },
      summary: {
        schemaVersion: 1,
        mode: 'offline-first-rotation-plan',
        priorJournalSha256: journal.sha256,
        priorConfigSha256: source.sha256,
        nextConfigSha256: destination.sha256,
        priorBindingDigest: source.bindingDigest,
        nextBindingDigest: destination.bindingDigest,
        priorPosts: journal.value.posts,
        priorReservedRequests: journal.value.requests.length,
        priorJournalRetained: true,
        providerVerified: false,
        executionAuthorized: false,
        externalNetworkUsed: false,
      },
    },
  });
  if (expectedPlanDigest !== pointer.planDigest) return invalid();

  return {
    retired, retiredRaw, journal, destinationJournal, epoch, transition,
    destinationIdentity, sourceDirs,
  };
}

function samePrincipal(left, right) {
  return left.repositoryId === right.repositoryId &&
    left.dotPrincipalId === right.dotPrincipalId &&
    left.agentPrincipalId === right.agentPrincipalId &&
    left.sessionId === right.sessionId &&
    left.taskId === right.taskId &&
    left.runId === right.runId &&
    left.attempt === right.attempt;
}
function validateProviderValue(value) {
  if (!exactKeys(value, ['repository', 'appId', 'appSlug', 'installationId']) ||
    typeof value.repository !== 'string' || !REPOSITORY.test(value.repository) ||
    typeof value.appId !== 'string' || !PROVIDER_ID.test(value.appId) ||
    typeof value.appSlug !== 'string' || !APP_SLUG.test(value.appSlug) ||
    typeof value.installationId !== 'string' || !PROVIDER_ID.test(value.installationId)) return invalid();
  return value;
}
function validatePlanValue(value) {
  if (!exactKeys(value, ['schemaVersion', 'mode', 'planDigest', 'priorJournalSha256',
    'priorConfigSha256', 'nextConfigSha256', 'priorBindingDigest', 'nextBindingDigest',
    'priorPosts', 'priorReservedRequests', 'priorJournalRetained', 'providerVerified',
    'executionAuthorized', 'externalNetworkUsed']) ||
    value.schemaVersion !== 1 || value.mode !== 'offline-first-rotation-plan' ||
    !isHex(value.planDigest) || !isHex(value.priorJournalSha256) ||
    !isHex(value.priorConfigSha256) || !isHex(value.nextConfigSha256) ||
    !isHex(value.priorBindingDigest) || !isHex(value.nextBindingDigest) ||
    !isInt(value.priorPosts, 1, 100) || !isInt(value.priorReservedRequests, 0, 100) ||
    value.priorJournalRetained !== true || value.providerVerified !== false ||
    value.executionAuthorized !== false || value.externalNetworkUsed !== false) return invalid();
  return value;
}
function validateReservations(value) {
  if (!Array.isArray(value) || value.length > 100) return invalid();
  const ids = new Set();
  for (const row of value) {
    if (!exactKeys(row, ['id', 'digest']) || typeof row.id !== 'string' ||
      !MESSAGE_ID.test(row.id) || !isHex(row.digest) || ids.has(row.id)) return invalid();
    ids.add(row.id);
  }
  return value;
}
function validateJournalValue(value, binding) {
  if (!exactKeys(value, ['schemaVersion', 'bindingDigest', 'lastFingerprint', 'lastPostAt', 'posts', 'requests']) &&
    !exactKeys(value, ['schemaVersion', 'mode', 'bindingDigest', 'lastFingerprint', 'lastPostAt', 'posts', 'requests', 'ancestors'])) {
    return invalid();
  }
  if (!isHex(value.bindingDigest) || !(value.lastFingerprint === null || isHex(value.lastFingerprint)) ||
    !(value.lastPostAt === null || isUtc(value.lastPostAt)) || !isInt(value.posts, 0, 100) ||
    !validateReservations(value.requests) || value.requests.length > value.posts ||
    value.bindingDigest !== bindingDigest(binding)) return invalid();
  if (value.schemaVersion === 1) {
    if (!exactKeys(value, ['schemaVersion', 'bindingDigest', 'lastFingerprint', 'lastPostAt', 'posts', 'requests'])) return invalid();
    return value;
  }
  if (value.schemaVersion === 2) {
    if (value.mode !== 'activated-diagnostic-journal' ||
      !exactKeys(value, ['schemaVersion', 'mode', 'bindingDigest', 'lastFingerprint', 'lastPostAt', 'posts', 'requests', 'ancestors']) ||
      !validateReservations(value.ancestors) ||
      value.ancestors.some(ancestor => value.requests.some(request => request.id === ancestor.id))) return invalid();
    return value;
  }
  return invalid();
}
function parseJournalRaw(raw, binding) {
  if (typeof raw !== 'string' || raw.length === 0) return invalid();
  const bytes = Buffer.from(raw, 'utf8');
  if (bytes.length === 0 || bytes.length > MAX_JOURNAL || bytes.toString('utf8') !== raw) return invalid();
  const value = decodeStrictJson(bytes, MAX_JOURNAL);
  validateJournalValue(value, binding);
  return { ...value, bytes, sha256: sha256(bytes) };
}
function validateEventShape(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event) ||
    typeof event.observedAt !== 'string' || !isUtc(event.observedAt)) return invalid();
  if (event.kind === 'intent') {
    if (!exactKeys(event, ['kind', 'observedAt', 'operatorConsentDigest', 'provider', 'plan',
      'priorBinding', 'nextBinding', 'priorJournalRaw']) ||
      !isHex(event.operatorConsentDigest)) return invalid();
    validateProviderValue(event.provider);
    validatePlanValue(event.plan);
    parseBinding(event.priorBinding);
    parseBinding(event.nextBinding);
    if (typeof event.priorJournalRaw !== 'string' || event.priorJournalRaw.length === 0) return invalid();
    return event;
  }
  if (event.kind === 'retirement-evidence') {
    if (!exactKeys(event, ['kind', 'observedAt', 'intentDigest', 'evidenceDigest',
      'priorJournalSha256', 'declaration']) ||
      !isHex(event.intentDigest) || !isHex(event.evidenceDigest) ||
      !isHex(event.priorJournalSha256) ||
      event.declaration !== 'operator-reported-source-retired-and-restart-blocked') return invalid();
    return event;
  }
  if (event.kind === 'destination-evidence') {
    if (!exactKeys(event, ['kind', 'observedAt', 'intentDigest', 'evidenceDigest',
      'priorJournalSha256', 'nextConfigSha256', 'nextJournalRaw', 'declaration']) ||
      !isHex(event.intentDigest) || !isHex(event.evidenceDigest) ||
      !isHex(event.priorJournalSha256) || !isHex(event.nextConfigSha256) ||
      typeof event.nextJournalRaw !== 'string' ||
      event.declaration !== 'operator-reported-target-staged-not-started') return invalid();
    return event;
  }
  if (event.kind === 'reconciliation-evidence') {
    if (!exactKeys(event, ['kind', 'observedAt', 'intentDigest', 'evidenceDigest',
      'priorJournalSha256', 'nextConfigSha256', 'nextJournalSha256', 'declaration']) ||
      !isHex(event.intentDigest) || !isHex(event.evidenceDigest) ||
      !isHex(event.priorJournalSha256) || !isHex(event.nextConfigSha256) ||
      !isHex(event.nextJournalSha256) ||
      event.declaration !== 'operator-reported-retention-and-target-review') return invalid();
    return event;
  }
  return invalid();
}
function verifyEvidence(pointer, root, source, destination, markers) {
  const evidenceDir = pointer.evidenceDir;
  privateDirectory(evidenceDir, [0o700]);
  const sourceBinding = parseBinding(source.binding);
  const destinationBinding = parseBinding(destination.binding);
  const pin = validateEvidencePin(pointer.evidencePin);
  const listed = listNames(evidenceDir);
  if (listed.length < 1 || listed[0] !== GENESIS || listed.length !== pin.sequence + 1) return invalid();
  for (let index = 1; index < listed.length; index++) {
    if (listed[index] !== `record-${String(index).padStart(4, '0')}.json`) return invalid();
  }
  const genesisRead = readJsonFile(join(evidenceDir, GENESIS), 4096, true);
  if (!exactKeys(genesisRead.value, ['schemaVersion', 'mode', 'storeId', 'directory']) ||
    genesisRead.value.schemaVersion !== 1 ||
    genesisRead.value.mode !== 'offline-diagnostic-rotation-evidence' ||
    !isUuid(genesisRead.value.storeId) || genesisRead.value.storeId !== pin.storeId ||
    genesisRead.sha256 !== pin.genesisSha256) return invalid();
  requireIdentity(genesisRead.value.directory, privateDirectory(evidenceDir, [0o700]));
  const records = [];
  let total = genesisRead.raw.length;
  for (let index = 1; index <= pin.sequence; index++) {
    const read = readJsonFile(join(evidenceDir, `record-${String(index).padStart(4, '0')}.json`), MAX_RECORD, true);
    total += read.raw.length;
    if (total > MAX_STORE) return invalid();
    records.push(read.value);
  }
  if (pin.sequence < 4 || pin.sequence > MAX_SEQUENCE) return invalid();
  let head = null;
  let previousTime = null;
  const epochs = [];
  const requestIds = new Set();
  const ancestors = [];
  const mailboxes = new Set();
  const prs = new Set();
  const plans = new Set();
  const configs = new Set();
  const evidenceIds = new Set();
  for (const [index, record] of records.entries()) {
    if (!exactKeys(record, ['schemaVersion', 'sequence', 'previousDigest', 'event', 'recordDigest']) ||
      record.schemaVersion !== 1 || record.sequence !== index + 1 ||
      record.previousDigest !== head || !isHex(record.recordDigest)) return invalid();
    const { recordDigest: actual, ...content } = record;
    if (deliveryDigest('evidence', { diagnosticRotationRecord: content }) !== actual) return invalid();
    const event = validateEventShape(record.event);
    if (previousTime !== null && event.observedAt <= previousTime) return invalid();
    previousTime = event.observedAt;
    head = actual;
    const priorEpoch = epochs.at(-1);
    if (event.kind === 'intent') {
      if (epochs.length >= 8 ||
        (priorEpoch && priorEpoch.state !== 'reconciliation-declared') ||
        plans.has(event.plan.planDigest) || evidenceIds.has(event.operatorConsentDigest)) return invalid();
      const plan = event.plan;
      const priorBinding = parseBinding(event.priorBinding);
      const nextBinding = parseBinding(event.nextBinding);
      const journal = parseJournalRaw(event.priorJournalRaw, priorBinding);
      if (journal.schemaVersion === 2 && !same(journal.ancestors, ancestors)) return invalid();
      if (!samePrincipal(priorBinding, nextBinding) ||
        priorBinding.mailboxId === nextBinding.mailboxId ||
        priorBinding.pullRequestNumber === nextBinding.pullRequestNumber ||
        plan.priorConfigSha256 === plan.nextConfigSha256 ||
        plan.priorBindingDigest !== bindingDigest(priorBinding) ||
        plan.nextBindingDigest !== bindingDigest(nextBinding) ||
        plan.priorJournalSha256 !== sha256(journal.bytes) ||
        plan.priorPosts !== journal.posts ||
        plan.priorReservedRequests !== journal.requests.length ||
        journal.posts === 0 || journal.lastPostAt === null ||
        journal.lastFingerprint === null || journal.lastPostAt > event.observedAt) return invalid();
      if (priorEpoch) {
        if (!same(priorEpoch.nextBinding, priorBinding) ||
          !same(priorEpoch.intent.provider, event.provider) ||
          priorEpoch.intent.plan.nextConfigSha256 !== plan.priorConfigSha256 ||
          journal.lastPostAt <= priorEpoch.prior.lastPostAt) return invalid();
      } else {
        mailboxes.add(priorBinding.mailboxId);
        prs.add(priorBinding.pullRequestNumber);
        configs.add(plan.priorConfigSha256);
      }
      if (mailboxes.has(nextBinding.mailboxId) ||
        prs.has(nextBinding.pullRequestNumber) ||
        configs.has(plan.nextConfigSha256) ||
        journal.requests.some(request => requestIds.has(request.id))) return invalid();
      for (const request of journal.requests) {
        requestIds.add(request.id);
        ancestors.push({ id: request.id, digest: request.digest });
      }
      mailboxes.add(nextBinding.mailboxId);
      prs.add(nextBinding.pullRequestNumber);
      plans.add(plan.planDigest);
      configs.add(plan.nextConfigSha256);
      evidenceIds.add(event.operatorConsentDigest);
      epochs.push({
        intent: event, digest: actual, prior: journal, priorBinding, nextBinding,
        nextJournalSha256: null, nextJournalVersion: null, state: 'intent-recorded',
      });
      continue;
    }
    if (!priorEpoch || event.intentDigest !== priorEpoch.digest ||
      event.priorJournalSha256 !== priorEpoch.intent.plan.priorJournalSha256 ||
      evidenceIds.has(event.evidenceDigest)) return invalid();
    evidenceIds.add(event.evidenceDigest);
    if (event.kind === 'retirement-evidence') {
      if (priorEpoch.state !== 'intent-recorded') return invalid();
      priorEpoch.state = 'retirement-declared';
    } else if (event.kind === 'destination-evidence') {
      if (priorEpoch.state !== 'retirement-declared' ||
        event.nextConfigSha256 !== priorEpoch.intent.plan.nextConfigSha256) return invalid();
      const next = parseJournalRaw(event.nextJournalRaw, priorEpoch.nextBinding);
      if (next.schemaVersion !== 2 || next.posts !== 0 || next.requests.length !== 0 ||
        next.lastPostAt !== priorEpoch.prior.lastPostAt ||
        next.lastFingerprint !== priorEpoch.prior.lastFingerprint ||
        !same(next.ancestors, ancestors)) return invalid();
      priorEpoch.nextJournalSha256 = sha256(next.bytes);
      priorEpoch.nextJournalVersion = next.schemaVersion;
      priorEpoch.state = 'destination-declared';
    } else {
      if (priorEpoch.state !== 'destination-declared' ||
        event.nextConfigSha256 !== priorEpoch.intent.plan.nextConfigSha256 ||
        event.nextJournalSha256 !== priorEpoch.nextJournalSha256) return invalid();
      priorEpoch.state = 'reconciliation-declared';
    }
  }
  if (head !== pin.head) return invalid();
  const last = epochs.at(-1);
  if (!last || last.state !== 'reconciliation-declared' || records.length !== epochs.length * 4) return invalid();
  const intent = last.intent;
  if (intent.plan.planDigest !== pointer.planDigest ||
    intent.operatorConsentDigest !== pointer.consentDigest ||
    !same(intent.provider, destination.provider) ||
    intent.plan.priorConfigSha256 !== source.sha256 ||
    intent.plan.nextConfigSha256 !== destination.sha256 ||
    intent.plan.priorBindingDigest !== source.bindingDigest ||
    intent.plan.nextBindingDigest !== destination.bindingDigest ||
    intent.plan.priorJournalSha256 !== markers.journal.sha256 ||
    !same(last.priorBinding, sourceBinding) ||
    !same(last.nextBinding, destinationBinding) ||
    !Buffer.from(intent.priorJournalRaw, 'utf8').equals(markers.journal.raw) ||
    last.nextJournalVersion !== 2 ||
    last.nextJournalSha256 !== markers.epoch.journalSha256 ||
    markers.transition.journalSha256 !== markers.epoch.journalSha256) return invalid();
  return pin;
}

function verifySelectionAndLifecycle(pointer, destination, evidencePin) {
  const supervisorDir = pointer.supervisorDir;
  privateDirectory(supervisorDir, [0o700]);
  const selectionRead = readJsonFile(join(supervisorDir, SELECTION), MAX_SELECTION, true);
  const selection = validateSelection(selectionRead.value);
  if (selection.selectionDigest !== pointer.selectionDigest ||
    selection.transitionId !== pointer.transitionId ||
    selection.planDigest !== pointer.planDigest ||
    selection.consentDigest !== pointer.consentDigest ||
    selection.activationDigest !== pointer.activationDigest ||
    selection.nextConfigSha256 !== destination.sha256 ||
    !same(selection.evidencePin, evidencePin)) return invalid();
  requireIdentity(selection.nextDirectory, privateDirectory(pointer.destinationStateDir, [0o700]));
  requireIdentity(selection.evidenceDirectory, privateDirectory(pointer.evidenceDir, [0o700]));
  requireIdentity(selection.supervisorDirectory, privateDirectory(supervisorDir, [0o700]));
  const grantDigest = pointer.grant === null ? null : sha256(canonicalJson(pointer.grant));
  if (selection.v3GrantDigest !== grantDigest) return invalid();
  const names = listNames(supervisorDir);
  const starts = new Map();
  const stops = new Map();
  for (const name of names) {
    if (name === SELECTION) continue;
    let match = /^start-([0-9]{4})\.json$/.exec(name);
    if (match) {
      const read = readJsonFile(join(supervisorDir, name), MAX_LIFECYCLE, true);
      const start = validateStart(read.value);
      if (start.sequence !== Number(match[1]) || starts.has(start.sequence)) return invalid();
      starts.set(start.sequence, { raw: read.raw, value: start });
      continue;
    }
    match = /^stop-([0-9]{4})\.json$/.exec(name);
    if (match) {
      const read = readJsonFile(join(supervisorDir, name), MAX_LIFECYCLE, true);
      const stop = validateStop(read.value);
      if (stop.sequence !== Number(match[1]) || stops.has(stop.sequence)) return invalid();
      stops.set(stop.sequence, { raw: read.raw, value: stop });
      continue;
    }
    return invalid();
  }
  if (starts.size > MAX_ATTEMPTS || stops.size > starts.size ||
    starts.size > stops.size + 1) return invalid();
  let previousStopDigest = null;
  let chainLength = 0;
  let lifecycleHead = null;
  let openStart = null;
  for (let sequence = 1; sequence <= starts.size; sequence++) {
    const start = starts.get(sequence);
    if (!start || start.value.selectionDigest !== selection.selectionDigest ||
      start.value.previousStopDigest !== previousStopDigest) return invalid();
    const startDigest = sha256(start.raw);
    const stop = stops.get(sequence);
    if (stop) {
      if (stop.value.selectionDigest !== selection.selectionDigest ||
        stop.value.startDigest !== startDigest) return invalid();
      previousStopDigest = sha256(stop.raw);
      lifecycleHead = previousStopDigest;
      chainLength += 2;
    } else {
      if (sequence !== starts.size || starts.size !== stops.size + 1) return invalid();
      openStart = { sequence, startDigest };
      lifecycleHead = startDigest;
      chainLength = stops.size * 2 + 1;
    }
  }
  const lifecycle = validateLifecyclePin(pointer.lifecyclePin);
  if (lifecycle.selectionDigest !== pointer.selectionDigest ||
    lifecycle.sequence !== chainLength || lifecycle.head !== lifecycleHead) return invalid();
  return { selection, lifecycle, openStart };
}

function verifyPointerValue(valueInput, trustedRoot) {
  const trusted = normalizeTrustedRoot(trustedRoot);
  if (!lstatSync(trusted).isDirectory()) return invalid();
  const value = decodeStrictJson(Buffer.from(canonicalJson(valueInput) + '\n', 'utf8'), MAX_POINTER);
  const required = ['schemaVersion', 'mode', 'root', 'sourceConfig', 'sourceStateDir',
    'destinationConfig', 'destinationStateDir', 'evidenceDir', 'supervisorDir', 'planDigest',
    'consentDigest', 'transitionId', 'activationDigest', 'selectionDigest', 'evidencePin',
    'lifecyclePin', 'grant'];
  if (!keysAllowed(value, required, ['sourceJournalDir']) ||
    value.schemaVersion !== 1 || value.mode !== 'offline-diagnostic-epoch-pointer' ||
    !isHex(value.planDigest) || !isHex(value.consentDigest) || !isUuid(value.transitionId) ||
    !isHex(value.activationDigest) || !isHex(value.selectionDigest)) return invalid();
  validateEvidencePin(value.evidencePin);
  validateLifecyclePin(value.lifecyclePin);
  if (value.grant !== null) validateGrantPin(value.grant);
  const paths = ['root', 'sourceConfig', 'sourceStateDir', 'sourceJournalDir',
    'destinationConfig', 'destinationStateDir', 'evidenceDir', 'supervisorDir'];
  for (const field of paths) {
    if (value[field] !== undefined && (typeof value[field] !== 'string' || value[field].length === 0 ||
      value[field].length > 4096 || hasControl(value[field]) || !isAbsolute(value[field]) ||
      resolve(value[field]) !== value[field])) return invalid();
  }
  if (value.root !== trusted) return invalid();
  const root = trusted;
  const sourceJournalDir = value.sourceJournalDir ?? value.sourceStateDir;
  const sourceConfig = canonicalPath(value.sourceConfig);
  const sourceStateDir = canonicalPath(value.sourceStateDir);
  const sourceJournal = canonicalPath(sourceJournalDir);
  const destinationConfig = canonicalPath(value.destinationConfig);
  const destinationStateDir = canonicalPath(value.destinationStateDir);
  const evidenceDir = canonicalPath(value.evidenceDir);
  const supervisorDir = canonicalPath(value.supervisorDir);
  for (const dir of [evidenceDir, supervisorDir]) {
    if (!disjoint(root, dir)) return invalid();
  }
  const normalized = {
    ...value, root, sourceConfig, sourceStateDir, sourceJournalDir: sourceJournal,
    destinationConfig, destinationStateDir, evidenceDir, supervisorDir,
  };
  const source = readConfig(sourceConfig, root);
  const destination = readConfig(destinationConfig, root);
  if (sourceConfig === destinationConfig || source.privateKeyPath !== destination.privateKeyPath) return invalid();
  if (!same(source.provider, destination.provider) ||
    source.binding.repositoryId !== destination.binding.repositoryId ||
    source.binding.dotPrincipalId !== destination.binding.dotPrincipalId ||
    source.binding.agentPrincipalId !== destination.binding.agentPrincipalId ||
    source.binding.sessionId !== destination.binding.sessionId ||
    source.binding.taskId !== destination.binding.taskId ||
    source.binding.runId !== destination.binding.runId ||
    source.binding.attempt !== destination.binding.attempt ||
    source.binding.mailboxId === destination.binding.mailboxId ||
    source.binding.pullRequestNumber === destination.binding.pullRequestNumber) return invalid();
  const markers = verifySourceAndDestination(normalized, root, source, destination);
  const evidencePin = verifyEvidence(normalized, root, source, destination, markers);
  const lifecycleResult = verifySelectionAndLifecycle(normalized, destination, evidencePin);
  return {
    schemaVersion: 1, mode: 'offline-diagnostic-epoch-handoff', status: 'verified',
    handoffVerified: true,
    root, sourceConfig, sourceStateDir, sourceJournalDir, destinationConfig,
    destinationStateDir, evidenceDir, supervisorDir,
    planDigest: normalized.planDigest, consentDigest: normalized.consentDigest,
    transitionId: normalized.transitionId, activationDigest: normalized.activationDigest,
    selectionDigest: normalized.selectionDigest,
    evidencePin: JSON.parse(JSON.stringify(evidencePin)),
    lifecyclePin: JSON.parse(JSON.stringify(normalized.lifecyclePin)),
    grant: normalized.grant === null ? null : JSON.parse(JSON.stringify(normalized.grant)),
    lifecycleOpen: lifecycleResult.openStart !== null,
    lifecycleSequence: lifecycleResult.lifecycle.sequence,
    ancestorsCount: markers.destinationJournal.value.ancestors.length,
    priorPosts: markers.journal.value.posts,
    priorReservedRequests: markers.journal.value.requests.length,
    providerVerified: false, executionAuthorized: false, automaticActivation: false,
    automaticReplay: false, externalNetworkUsed: false,
  };
}

function verifyPointerDocument(pointerPath, trustedRoot) {
  canonicalPath(pointerPath);
  parentPrivate0700(pointerPath);
  const trusted = normalizeTrustedRoot(trustedRoot);
  if (!lstatSync(trusted).isDirectory()) return invalid();
  const parsed = readJsonFile(pointerPath, MAX_POINTER);
  if (!disjoint(trusted, pointerPath)) return invalid();
  return verifyPointerValue(parsed.value, trusted);
}

function verifyDiagnosticEpochPointer(pointerPath, trustedRoot) {
  try {
    return Object.freeze(verifyPointerDocument(pointerPath, trustedRoot));
  } catch {
    throw new Error('DI diagnostic epoch pointer blocked');
  }
}

function verifyDiagnosticEpochPointerValue(value, trustedRoot) {
  try {
    return Object.freeze(verifyPointerValue(value, trustedRoot));
  } catch {
    throw new Error('DI diagnostic epoch pointer blocked');
  }
}

module.exports = { verifyDiagnosticEpochPointer, verifyDiagnosticEpochPointerValue };
