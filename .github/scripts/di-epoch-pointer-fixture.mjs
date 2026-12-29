import { createHash } from 'node:crypto';
import {
  chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const sha = value => createHash('sha256').update(value).digest('hex');
const validUnicode = value => {
  for (const char of value) {
    const point = char.codePointAt(0);
    if (point >= 0xd800 && point <= 0xdfff) return false;
  }
  return true;
};
function canonical(value) {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && (!Number.isSafeInteger(value) || Object.is(value, -0))) throw new Error('invalid fixture number');
    if (typeof value === 'string' && !validUnicode(value)) throw new Error('invalid fixture string');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(item => canonical(item)).join(',')}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}
export const canonicalJson = value => canonical(value);
export const fixtureSha = sha;
export const fixtureDigest = (domain, input) => sha(Buffer.from(`di:${domain}:v1\n${canonical(input)}`, 'utf8'));
const writeCanonical = (path, value, mode = 0o600) => writeFileSync(path, canonical(value) + '\n', { mode });
const identity = path => {
  const stat = lstatSync(path, { bigint: true });
  return { device: String(stat.dev), inode: String(stat.ino), uid: String(stat.uid) };
};
const normalizedBinding = value => ({
  schemaVersion: value.schemaVersion, mailboxId: value.mailboxId, repositoryId: value.repositoryId,
  pullRequestNumber: value.pullRequestNumber, dotPrincipalId: value.dotPrincipalId,
  agentPrincipalId: value.agentPrincipalId, sessionId: value.sessionId, taskId: value.taskId,
  runId: value.runId, attempt: value.attempt,
});
const bindingDigest = binding => sha(JSON.stringify(normalizedBinding(binding)));

export function createHandoffFixture(t, options = {}) {
  const owned = !options.base;
  const parent = owned ? realpathSync(mkdtempSync(join(tmpdir(), 'di-epoch-fixture-'))) : realpathSync(options.base);
  const base = owned ? join(parent, 'state') : parent;
  if (owned) mkdirSync(base, { mode: 0o700 });
  const root = realpathSync(options.trustedRoot ?? process.cwd());
  const dirs = {
    state: join(base, 'di-diagnostics'), prior: join(base, 'epoch-a'),
    next: join(base, 'epoch-b'), control: join(base, 'di-up'), evidence: join(base, 'di-rotation-evidence'),
    supervisor: join(base, 'di-rotation-supervisor'), release: join(base, 'di-releases'),
    localRelease: join(base, 'di-releases-local'), relay: join(base, 'di-relay'),
    doctorState: join(base, 'di-doctor-state'), registry: join(base, 'di-agent-registry'),
    history: join(base, 'di-relay-history'),
  };
  for (const dir of Object.values(dirs)) {
    try { mkdirSync(dir, { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  const rotationAnchor = join(base, 'di-rotation-anchor');
  writeFileSync(rotationAnchor, '', { mode: 0o600 });
  const sourceConfig = join(dirs.relay, 'relay.json');
  const destinationConfig = options.sameConfigDir
    ? join(dirs.relay, 'next.json') : join(dirs.control, 'next.json');
  const privateKeyPath = join(dirs.control, 'not-opened.pem');
  writeFileSync(privateKeyPath, 'fixture-private-key-material\n', { mode: 0o600 });
  const provider = {
    repository: 'fixture/private', appId: '51', appSlug: 'fixture-app', installationId: '61',
  };
  const oldBinding = {
    schemaVersion: 1, mailboxId: 'MAILBOX-OLD', repositoryId: '101', pullRequestNumber: 2,
    dotPrincipalId: '11', agentPrincipalId: '22', sessionId: 'SESSION-TEST',
    taskId: 'TASK-TEST', runId: 'RUN-TEST', attempt: 1,
  };
  const nextBinding = { ...oldBinding, mailboxId: 'MAILBOX-NEW', pullRequestNumber: 3 };
  const github = { schemaVersion: 1, ...provider, binding: oldBinding };
  writeFileSync(sourceConfig, JSON.stringify({ github, privateKeyPath }), { mode: 0o600 });
  writeFileSync(destinationConfig, JSON.stringify({ github: { ...github, binding: nextBinding }, privateKeyPath }), { mode: 0o600 });
  const lastPostAt = '2026-01-01T10:00:00.000Z';
  const lastFingerprint = 'a'.repeat(64);
  const priorJournal = {
    schemaVersion: 1, bindingDigest: bindingDigest(oldBinding), lastFingerprint,
    lastPostAt, posts: 1, requests: [{ id: 'MSG-OLD-RESERVED', digest: 'b'.repeat(64) }],
  };
  const priorJournalRaw = JSON.stringify(priorJournal);
  writeFileSync(join(dirs.prior, 'di-relay-diagnostic-journal.json'), priorJournalRaw, { mode: 0o600 });
  const sourceConfigRaw = readFileSync(sourceConfig);
  const destinationConfigRaw = readFileSync(destinationConfig);
  const sourceConfigSha = sha(sourceConfigRaw);
  const destinationConfigSha = sha(destinationConfigRaw);
  const priorJournalSha = sha(priorJournalRaw);
  const transitionId = '22222222-3333-4444-8555-666666666666';
  const consentDigest = 'c'.repeat(64);
  const stateIdentity = identity(dirs.state);
  const priorIdentity = identity(dirs.prior);
  const nextIdentity = identity(dirs.next);
  const planDigest = fixtureDigest('evidence', {
    diagnosticRotation: {
      root,
      paths: {
        stateDir: dirs.state, priorConfig: sourceConfig, priorJournalDir: dirs.prior,
        nextConfig: destinationConfig, nextJournalDir: dirs.next,
      },
      dirs: { state: stateIdentity, prior: priorIdentity, next: nextIdentity },
      summary: {
        schemaVersion: 1, mode: 'offline-first-rotation-plan',
        priorJournalSha256: priorJournalSha, priorConfigSha256: sourceConfigSha,
        nextConfigSha256: destinationConfigSha, priorBindingDigest: bindingDigest(oldBinding),
        nextBindingDigest: bindingDigest(nextBinding), priorPosts: 1, priorReservedRequests: 1,
        priorJournalRetained: true, providerVerified: false, executionAuthorized: false,
        externalNetworkUsed: false,
      },
    },
  });
  const retired = {
    schemaVersion: 1, mode: 'durable-diagnostic-source-retirement', transitionId, planDigest,
    consentDigest, priorConfigSha256: sourceConfigSha, nextConfigSha256: destinationConfigSha,
    priorBindingDigest: bindingDigest(oldBinding), nextBindingDigest: bindingDigest(nextBinding),
    priorJournalSha256: priorJournalSha, priorPosts: 1, priorReservedRequests: 1,
    stateDirectory: stateIdentity, priorDirectory: priorIdentity, nextDirectory: nextIdentity,
    journalRetained: true, sourceLockRetained: true, providerVerified: false, executionAuthorized: false,
  };
  const retiredRaw = canonical(retired) + '\n';
  const ancestors = [{ id: 'MSG-OLD-RESERVED', digest: 'b'.repeat(64) }];
  const nextJournal = {
    schemaVersion: 2, mode: 'activated-diagnostic-journal',
    bindingDigest: bindingDigest(nextBinding), lastFingerprint, lastPostAt,
    posts: 0, requests: [], ancestors,
  };
  const nextJournalRaw = canonical(nextJournal) + '\n';
  const activationBase = {
    schemaVersion: 1, mode: 'offline-diagnostic-epoch-activation', transitionId, planDigest, consentDigest,
    directory: nextIdentity, priorDirectory: priorIdentity, stateDirectory: stateIdentity,
    bindingDigest: bindingDigest(nextBinding), priorBindingDigest: bindingDigest(oldBinding),
    journalSha256: sha(nextJournalRaw), ancestorsSha256: sha(canonical(ancestors)), ancestorsCount: ancestors.length,
    inheritedLastPostAt: lastPostAt, inheritedLastFingerprint: lastFingerprint,
    priorJournalSha256: priorJournalSha, priorPosts: 1, priorReservedRequests: 1,
    retirementSha256: sha(retiredRaw), sourceLockRetained: true, priorJournalRetained: true,
    providerVerified: false, executionAuthorized: false, automaticReplay: false,
  };
  const activationDigest = fixtureDigest('evidence', { diagnosticRotationActivation: activationBase });
  const epoch = { ...activationBase, activationDigest };
  const transition = {
    schemaVersion: 1, mode: 'offline-diagnostic-transition-pending', transitionId, planDigest, consentDigest,
    directory: nextIdentity, priorDirectory: priorIdentity, stateDirectory: stateIdentity,
    bindingDigest: bindingDigest(nextBinding), priorBindingDigest: bindingDigest(oldBinding),
    journalSha256: sha(nextJournalRaw), ancestorsSha256: sha(canonical(ancestors)),
    ancestorsCount: ancestors.length, retirementSha256: sha(retiredRaw), activationDigest,
    priorJournalRetained: true, sourceLockRetained: true,
    providerVerified: false, executionAuthorized: false, automaticReplay: false,
  };
  writeCanonical(join(dirs.next, 'di-relay-diagnostic-journal.json'), nextJournal);
  writeCanonical(join(dirs.next, 'di-relay-diagnostic-epoch.json'), epoch);
  writeCanonical(join(dirs.next, 'di-relay-diagnostic-transition.json'), transition);
  for (const dir of [dirs.state, dirs.prior]) {
    writeFileSync(join(dir, 'di-relay-diagnostic-retired.json'), retiredRaw, { mode: 0o600 });
    writeFileSync(join(dir, 'di-relay-diagnostic-journal.lock'),
      `di-rotation-transition-lock-v1:${transitionId}:source\n`, { mode: 0o600 });
  }
  writeFileSync(`${sourceConfig}.send.lock`, `di-rotation-transition-lock-v1:${transitionId}:source-send\n`, { mode: 0o600 });
  writeCanonical(`${sourceConfig}.rotation-pending.json`, {
    schemaVersion: 1, mode: 'offline-diagnostic-rotation-pending', transitionId, planDigest,
    consentDigest, role: 'source', configSha256: sourceConfigSha,
  });
  writeCanonical(`${destinationConfig}.rotation-pending.json`, {
    schemaVersion: 1, mode: 'offline-diagnostic-rotation-pending', transitionId, planDigest,
    consentDigest, role: 'destination', configSha256: destinationConfigSha,
  });
  const destinationPendingRaw = readFileSync(`${destinationConfig}.rotation-pending.json`);
  writeCanonical(`${destinationConfig}.rotation-completed.json`, {
    schemaVersion: 1, mode: 'offline-diagnostic-rotation-completed', pendingSha256: sha(destinationPendingRaw),
  });
  const plan = {
    schemaVersion: 1, mode: 'offline-first-rotation-plan', planDigest,
    priorJournalSha256: priorJournalSha, priorConfigSha256: sourceConfigSha,
    nextConfigSha256: destinationConfigSha, priorBindingDigest: bindingDigest(oldBinding),
    nextBindingDigest: bindingDigest(nextBinding), priorPosts: 1, priorReservedRequests: 1,
    priorJournalRetained: true, providerVerified: false, executionAuthorized: false, externalNetworkUsed: false,
  };
  const storeId = '11111111-2222-4333-8444-555555555555';
  const evidenceIdentity = identity(dirs.evidence);
  const genesis = { schemaVersion: 1, mode: 'offline-diagnostic-rotation-evidence', storeId, directory: evidenceIdentity };
  const genesisRaw = canonical(genesis) + '\n';
  writeFileSync(join(dirs.evidence, 'genesis.json'), genesisRaw, { mode: 0o600 });
  const stamp = offset => new Date(Date.parse(lastPostAt) + offset).toISOString();
  const events = [
    {
      kind: 'intent', observedAt: stamp(1000), operatorConsentDigest: consentDigest, provider, plan,
      priorBinding: oldBinding, nextBinding, priorJournalRaw,
    },
    {
      kind: 'retirement-evidence', observedAt: stamp(2000), intentDigest: null,
      evidenceDigest: sha('retirement'), priorJournalSha256: priorJournalSha,
      declaration: 'operator-reported-source-retired-and-restart-blocked',
    },
    {
      kind: 'destination-evidence', observedAt: stamp(3000), intentDigest: null,
      evidenceDigest: sha('destination'), priorJournalSha256: priorJournalSha,
      nextConfigSha256: destinationConfigSha, nextJournalRaw,
      declaration: 'operator-reported-target-staged-not-started',
    },
    {
      kind: 'reconciliation-evidence', observedAt: stamp(4000), intentDigest: null,
      evidenceDigest: sha('reconciliation'), priorJournalSha256: priorJournalSha,
      nextConfigSha256: destinationConfigSha, nextJournalSha256: sha(nextJournalRaw),
      declaration: 'operator-reported-retention-and-target-review',
    },
  ];
  let recordEvents = events.map(event => ({ ...event }));
  if (options.evidenceMode === 'observed-at') {
    recordEvents[0] = { ...recordEvents[0], observedAt: '2025-12-31T10:00:00.000Z' };
  } else if (options.evidenceMode === 'destination-posts') {
    const badJournal = canonical({
      ...nextJournal, posts: 1, requests: [{ id: 'MSG-NEW-RESERVATION', digest: 'e'.repeat(64) }],
    }) + '\n';
    recordEvents[2] = { ...recordEvents[2], nextJournalRaw: badJournal };
    recordEvents[3] = { ...recordEvents[3], nextJournalSha256: sha(badJournal) };
  } else if (options.evidenceMode === 'duplicate-evidence') {
    recordEvents[2] = { ...recordEvents[2], evidenceDigest: recordEvents[1].evidenceDigest };
  } else if (options.evidenceMode === 'previous-epoch-invalid') {
    const prior = events.map((event, index) => ({
      ...event,
      observedAt: new Date(Date.parse(lastPostAt) - 4000 + index * 500).toISOString(),
    }));
    prior[0] = { ...prior[0], plan: { ...prior[0].plan, priorPosts: 2 } };
    recordEvents = [...prior, ...recordEvents];
  }
  let previousDigest = null;
  let intentDigest = null;
  const records = [];
  for (let index = 0; index < recordEvents.length; index++) {
    const event = { ...recordEvents[index] };
    if (index % 4 === 0) intentDigest = null;
    if (index % 4 !== 0) event.intentDigest = intentDigest;
    const content = { schemaVersion: 1, sequence: index + 1, previousDigest, event };
    const recordDigest = fixtureDigest('evidence', { diagnosticRotationRecord: content });
    const record = { ...content, recordDigest };
    records.push({ raw: canonical(record) + '\n', value: record });
    if (index % 4 === 0) intentDigest = recordDigest;
    previousDigest = recordDigest;
  }
  records.forEach((record, index) => writeFileSync(
    join(dirs.evidence, `record-${String(index + 1).padStart(4, '0')}.json`), record.raw, { mode: 0o600 },
  ));
  const evidencePin = {
    schemaVersion: 1, storeId, genesisSha256: sha(genesisRaw), sequence: records.length, head: previousDigest,
  };
  const selectionId = '33333333-4444-4555-8666-777777777777';
  const selectionBase = {
    schemaVersion: 1, mode: 'offline-supervisor-epoch-selection', epoch: 'next', transitionId,
    planDigest, consentDigest, activationDigest, nextConfigSha256: destinationConfigSha,
    nextDirectory: nextIdentity, evidenceDirectory: evidenceIdentity,
    supervisorDirectory: identity(dirs.supervisor), evidencePin, v3GrantDigest: null,
    selectionId,
  };
  const selectionDigest = fixtureDigest('evidence', { diagnosticSupervisorSelection: selectionBase });
  const selection = { ...selectionBase, selectionDigest };
  writeCanonical(join(dirs.supervisor, 'diagnostic-epoch-selection.json'), selection);
  const lifecyclePin = {
    schemaVersion: 1, mode: 'offline-supervisor-lifecycle-head',
    selectionDigest, sequence: 0, head: null,
  };
  const pointerPath = join(dirs.control, 'diagnostic-epoch.json');
  const pointer = {
    schemaVersion: 1, mode: 'offline-diagnostic-epoch-pointer', root,
    sourceConfig, sourceStateDir: dirs.state, sourceJournalDir: dirs.prior,
    destinationConfig, destinationStateDir: dirs.next,
    evidenceDir: dirs.evidence, supervisorDir: dirs.supervisor,
    planDigest, consentDigest, transitionId, activationDigest, selectionDigest,
    evidencePin, lifecyclePin, grant: null,
  };
  writeCanonical(pointerPath, pointer);
  chmodSync(dirs.state, 0o500);
  chmodSync(dirs.prior, 0o500);
  const restore = () => {
    for (const dir of Object.values(dirs)) {
      try { chmodSync(dir, 0o700); } catch { /* fixture cleanup best effort */ }
    }
    try { chmodSync(base, 0o700); } catch { /* fixture cleanup best effort */ }
    if (owned) {
      try { chmodSync(parent, 0o700); } catch { /* fixture cleanup best effort */ }
      rmSync(parent, { recursive: true, force: true });
    }
  };
  t.after(restore);
  const fixture = {
    parent, base, root, ...dirs, rotationAnchor, sourceConfig, destinationConfig, relayConfig: sourceConfig,
    pointerPath, epochPointer: pointerPath, pointer, selection, evidencePin, lifecyclePin,
    transitionId, planDigest, consentDigest, activationDigest, selectionDigest, records,
    paths: {
      base, control: dirs.control, diagnostics: dirs.state, relay: dirs.relay,
      release: dirs.release, localRelease: dirs.localRelease, relayConfig: sourceConfig,
      anchor: rotationAnchor, doctorState: dirs.doctorState, epochPointer: pointerPath,
      registry: dirs.registry, history: dirs.history,
    },
    writePointer: overrides => writeCanonical(pointerPath, { ...pointer, ...overrides }),
    guardInput: () => ({
      stateDir: dirs.release, diagnosticDir: dirs.state, controlDir: dirs.control,
      relayConfig: sourceConfig, rotationAnchor, root, epochPointer: pointerPath,
    }),
  };
  return fixture;
}
