import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyDiagnosticEpochPointer } from './delivery/diagnostic-epoch-pointer';
import {
  activateDiagnosticRotation, previewDiagnosticRotationActivation,
} from './delivery/diagnostic-rotation-activation';
import {
  appendDiagnosticRotationStore, initializeDiagnosticRotationStore,
  type DiagnosticRotationStorePinV1,
} from './delivery/diagnostic-rotation-store';
import { selectDiagnosticSupervisorEpoch } from './delivery/diagnostic-rotation-supervisor';
import { canonicalDeliveryJson } from './delivery/snapshots';
import { parseRelayBinding } from './delivery/relay';

const sha = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex');
const JOURNAL = 'di-relay-diagnostic-journal.json';
const RETIRED = 'di-relay-diagnostic-retired.json';
const TRANSITION = 'di-relay-diagnostic-transition.json';
const lastPostAt = '2026-01-01T10:00:00.000Z';
const consentDigest = 'c'.repeat(64);
const oldBinding = {
  schemaVersion: 1 as const, mailboxId: 'MAILBOX-OLD', sessionId: 'SESSION-TEST', taskId: 'TASK-TEST',
  runId: 'RUN-TEST', attempt: 1, repositoryId: '101', pullRequestNumber: 2,
  dotPrincipalId: '11', agentPrincipalId: '22',
};
const nextBinding = { ...oldBinding, mailboxId: 'MAILBOX-NEW', pullRequestNumber: 3 };
const provider = { repository: 'fixture/private', appId: '51', appSlug: 'fixture-app', installationId: '61' };
const proofText = canonicalProviderProof();
const verificationNow = new Date('2026-01-01T10:00:10.000Z');
const stamp = (offset: number) => new Date(Date.parse(lastPostAt) + offset).toISOString();
const bindingHash = (binding: unknown) => sha(JSON.stringify(parseRelayBinding(binding)));
const canonicalWrite = (path: string, value: unknown, mode = 0o600) =>
  writeFileSync(path, canonicalDeliveryJson(value) + '\n', { mode });

function canonicalProviderProof() {
  return JSON.stringify({
    schemaVersion: 1, mode: 'declared-provider-mailbox-evidence', ...provider,
    mailboxId: nextBinding.mailboxId, pullRequestNumber: nextBinding.pullRequestNumber,
    observedAt: '2026-01-01T10:00:05.000Z', evidenceDigest: 'e'.repeat(64),
  });
}

function fixture(t: TestContext) {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'di-epoch-pointer-')));
  const dirs = {
    root: join(parent, 'checkout'), state: join(parent, 'logs'), prior: join(parent, 'epoch-a'),
    next: join(parent, 'epoch-b'), control: join(parent, 'control'), evidence: join(parent, 'evidence'),
    supervisor: join(parent, 'supervisor'),
  };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { mode: 0o700 });
  const priorConfig = join(dirs.control, 'prior.json');
  const nextConfig = join(dirs.control, 'next.json');
  const privateKeyPath = join(dirs.control, 'not-opened.pem');
  const github = { schemaVersion: 1 as const, ...provider, binding: oldBinding };
  const writeConfig = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
  writeConfig(priorConfig, { github, privateKeyPath });
  writeConfig(nextConfig, { github: { ...github, binding: nextBinding }, privateKeyPath });
  const priorJournal = {
    schemaVersion: 1 as const, bindingDigest: bindingHash(oldBinding), lastFingerprint: 'a'.repeat(64),
    lastPostAt, posts: 1, requests: [{ id: 'MSG-OLD-RESERVED', digest: 'b'.repeat(64) }],
  };
  const priorRaw = JSON.stringify(priorJournal);
  writeFileSync(join(dirs.prior, JOURNAL), priorRaw, { mode: 0o600 });
  const rotationInput = {
    stateDir: dirs.state, priorConfig, priorJournalDir: dirs.prior, nextConfig, nextJournalDir: dirs.next,
  };
  const plan = previewDiagnosticRotationActivation(rotationInput, dirs.root);
  const activated = activateDiagnosticRotation(rotationInput, dirs.root, { planDigest: plan.planDigest, consentDigest });
  const nextJournalRaw = readFileSync(join(dirs.next, JOURNAL));
  const init = initializeDiagnosticRotationStore(dirs.evidence, dirs.root);
  const intent = appendDiagnosticRotationStore(dirs.evidence, dirs.root, init.pin, {
    kind: 'intent', observedAt: stamp(1000), operatorConsentDigest: consentDigest, provider,
    plan, priorBinding: oldBinding, nextBinding, priorJournalRaw: priorRaw,
  });
  const retirement = appendDiagnosticRotationStore(dirs.evidence, dirs.root, intent.pin, {
    kind: 'retirement-evidence', observedAt: stamp(2000), intentDigest: intent.pin.head!,
    evidenceDigest: sha('retirement'), priorJournalSha256: plan.priorJournalSha256,
    declaration: 'operator-reported-source-retired-and-restart-blocked',
  });
  const destination = appendDiagnosticRotationStore(dirs.evidence, dirs.root, retirement.pin, {
    kind: 'destination-evidence', observedAt: stamp(3000), intentDigest: intent.pin.head!,
    evidenceDigest: sha('destination'), priorJournalSha256: plan.priorJournalSha256,
    nextConfigSha256: plan.nextConfigSha256, nextJournalRaw: nextJournalRaw.toString('utf8'),
    declaration: 'operator-reported-target-staged-not-started',
  });
  const reconciled = appendDiagnosticRotationStore(dirs.evidence, dirs.root, destination.pin, {
    kind: 'reconciliation-evidence', observedAt: stamp(4000), intentDigest: intent.pin.head!,
    evidenceDigest: sha('reconciliation'), priorJournalSha256: plan.priorJournalSha256,
    nextConfigSha256: plan.nextConfigSha256, nextJournalSha256: sha(nextJournalRaw.toString('utf8')),
    declaration: 'operator-reported-retention-and-target-review',
  });
  const evidencePin: DiagnosticRotationStorePinV1 = reconciled.pin;
  const selection = selectDiagnosticSupervisorEpoch({
    supervisorDir: dirs.supervisor, stateDir: dirs.state, priorConfig, priorJournalDir: dirs.prior,
    nextConfig, nextJournalDir: dirs.next, evidenceDir: dirs.evidence,
  }, dirs.root, {
    planDigest: plan.planDigest, consentDigest, activationDigest: activated.activationDigest,
    transitionId: activated.transitionId, evidencePin, agentObservationGrant: null,
  }, proofText, verificationNow);
  const pointerPath = join(dirs.control, 'diagnostic-epoch.json');
  const pointer = {
    schemaVersion: 1, mode: 'offline-diagnostic-epoch-pointer', root: dirs.root,
    sourceConfig: priorConfig, sourceStateDir: dirs.state, sourceJournalDir: dirs.prior,
    destinationConfig: nextConfig, destinationStateDir: dirs.next,
    evidenceDir: dirs.evidence, supervisorDir: dirs.supervisor,
    planDigest: plan.planDigest, consentDigest, transitionId: activated.transitionId,
    activationDigest: activated.activationDigest, selectionDigest: selection.selectionDigest,
    evidencePin, lifecyclePin: selection.lifecyclePin, grant: null,
  };
  canonicalWrite(pointerPath, pointer);
  const cleanup = () => {
    for (const dir of Object.values(dirs)) {
      try { chmodSync(dir, 0o700); } catch { /* fixture cleanup best effort */ }
    }
    try { chmodSync(parent, 0o700); } catch { /* fixture cleanup best effort */ }
    rmSync(parent, { recursive: true, force: true });
  };
  t.after(cleanup);
  return {
    parent, ...dirs, priorConfig, nextConfig, pointerPath, pointer, plan, activated, selection,
    evidencePin, proofText, writePointer: (overrides: Record<string, unknown> = {}) => {
      canonicalWrite(pointerPath, { ...pointer, ...overrides });
    },
    restorePointer: () => canonicalWrite(pointerPath, pointer),
  };
}

test('verified epoch pointer proves complete B.4 handoff, evidence and supervisor selection offline', t => {
  const f = fixture(t);
  const beforePointer = readFileSync(f.pointerPath);
  const result = verifyDiagnosticEpochPointer(f.pointerPath, f.root);
  assert.equal(result.status, 'verified');
  assert.equal(result.handoffVerified, true);
  assert.equal(result.transitionId, f.activated.transitionId);
  assert.equal(result.activationDigest, f.activated.activationDigest);
  assert.equal(result.selectionDigest, f.selection.selectionDigest);
  assert.equal(result.planDigest, f.plan.planDigest);
  assert.equal(result.consentDigest, consentDigest);
  assert.equal(result.ancestorsCount, 1);
  assert.equal(result.priorPosts, 1);
  assert.equal(result.priorReservedRequests, 1);
  assert.equal(result.providerVerified, false);
  assert.equal(result.executionAuthorized, false);
  assert.equal(result.automaticActivation, false);
  assert.equal(result.automaticReplay, false);
  assert.equal(result.externalNetworkUsed, false);
  assert.equal(readFileSync(f.pointerPath).compare(beforePointer), 0);
  const rootLink = join(f.parent, 'trusted-root-link');
  symlinkSync(f.root, rootLink);
  const normalized = verifyDiagnosticEpochPointer(f.pointerPath, rootLink);
  assert.equal(normalized.root, f.root);
  assert.equal(normalized.status, 'verified');
});

test('epoch pointer verifies sealed transition evidence independently from a legal live journal reservation', t => {
  const f = fixture(t);
  const journalPath = join(f.next, JOURNAL);
  const sealed = JSON.parse(readFileSync(journalPath, 'utf8'));
  const evolved = {
    ...sealed, posts: 1, lastPostAt: stamp(7000), lastFingerprint: 'd'.repeat(64),
    requests: [{ id: 'MSG-NEW-RESERVED', digest: 'e'.repeat(64) }],
  };
  canonicalWrite(journalPath, evolved);
  const evolvedRaw = readFileSync(journalPath);
  const markers = {
    epoch: readFileSync(join(f.next, 'di-relay-diagnostic-epoch.json')),
    transition: readFileSync(join(f.next, TRANSITION)),
    evidence: [1, 2, 3, 4].map(index => readFileSync(join(f.evidence, `record-${String(index).padStart(4, '0')}.json`))),
  };
  const verified = verifyDiagnosticEpochPointer(f.pointerPath, f.root);
  assert.equal(verified.status, 'verified');
  assert.equal(verified.handoffVerified, true);
  assert.equal(verified.ancestorsCount, 1);
  assert.equal(verified.priorPosts, 1);
  assert.equal(verified.priorReservedRequests, 1);
  assert.equal(verified.executionAuthorized, false);
  assert.equal(verified.providerVerified, false);
  assert.deepEqual(readFileSync(journalPath), evolvedRaw);
  assert.deepEqual(readFileSync(join(f.next, 'di-relay-diagnostic-epoch.json')), markers.epoch);
  assert.deepEqual(readFileSync(join(f.next, TRANSITION)), markers.transition);
  [1, 2, 3, 4].forEach((index) => {
    assert.deepEqual(
      readFileSync(join(f.evidence, `record-${String(index).padStart(4, '0')}.json`)),
      markers.evidence[index - 1],
    );
  });

  const cases: Array<[string, (f: ReturnType<typeof fixture>) => void]> = [
    ['binding substituted', f => canonicalWrite(join(f.next, JOURNAL), {
      ...evolved, bindingDigest: bindingHash(oldBinding),
    })],
    ['ancestor digest substituted', f => canonicalWrite(join(f.next, JOURNAL), {
      ...evolved, ancestors: [{ id: 'MSG-OLD-RESERVED', digest: 'f'.repeat(64) }],
    })],
    ['ancestor request duplicated as new reservation', f => canonicalWrite(join(f.next, JOURNAL), {
      ...evolved, requests: [{ id: 'MSG-OLD-RESERVED', digest: 'e'.repeat(64) }],
    })],
    ['cooldown not advanced', f => canonicalWrite(join(f.next, JOURNAL), {
      ...evolved, lastPostAt,
    })],
    ['cooldown regressed', f => canonicalWrite(join(f.next, JOURNAL), {
      ...evolved, lastPostAt: '2025-12-31T10:00:00.000Z',
    })],
    ['cooldown cleared', f => canonicalWrite(join(f.next, JOURNAL), { ...evolved, lastPostAt: null })],
    ['fingerprint cleared', f => canonicalWrite(join(f.next, JOURNAL), { ...evolved, lastFingerprint: null })],
    ['duplicate live reservation', f => canonicalWrite(join(f.next, JOURNAL), {
      ...evolved, posts: 2, requests: [
        { id: 'MSG-NEW-RESERVED', digest: 'e'.repeat(64) },
        { id: 'MSG-NEW-RESERVED', digest: 'e'.repeat(64) },
      ],
    })],
    ['invalid reservation digest', f => canonicalWrite(join(f.next, JOURNAL), {
      ...evolved, requests: [{ id: 'MSG-NEW-RESERVED', digest: 'z'.repeat(64) }],
    })],
    ['reservations exceed posts', f => canonicalWrite(join(f.next, JOURNAL), {
      ...evolved, posts: 1, requests: [
        { id: 'MSG-NEW-ONE', digest: 'e'.repeat(64) },
        { id: 'MSG-NEW-TWO', digest: 'f'.repeat(64) },
      ],
    })],
    ['posts above bounded limit', f => canonicalWrite(join(f.next, JOURNAL), { ...evolved, posts: 101 })],
    ['sealed initial journal bytes altered with posts zero', f => writeFileSync(join(f.next, JOURNAL),
      JSON.stringify(sealed, null, 2) + '\n', { mode: 0o600 })],
    ['sealed initial posts zero with live reservation', f => canonicalWrite(join(f.next, JOURNAL), {
      ...sealed, requests: [{ id: 'MSG-NEW-RESERVED', digest: 'e'.repeat(64) }],
    })],
    ['epoch sealed journal hash substituted', f => {
      const path = join(f.next, 'di-relay-diagnostic-epoch.json');
      const epoch = JSON.parse(readFileSync(path, 'utf8'));
      canonicalWrite(path, { ...epoch, journalSha256: sha(evolvedRaw) });
    }],
    ['evidence destination record altered', f => {
      const path = join(f.evidence, 'record-0003.json');
      const record = JSON.parse(readFileSync(path, 'utf8'));
      canonicalWrite(path, {
        ...record, event: { ...record.event, declaration: 'operator-modified-sealed-evidence' },
      });
    }],
  ];
  for (const [label, mutate] of cases) {
    const subject = fixture(t);
    canonicalWrite(join(subject.next, JOURNAL), evolved);
    mutate(subject);
    const before = readFileSync(join(subject.next, JOURNAL));
    assert.throws(() => verifyDiagnosticEpochPointer(subject.pointerPath, subject.root), /blocked/, label);
    assert.deepEqual(readFileSync(join(subject.next, JOURNAL)), before, `${label} mutated live journal`);
  }
});

test('epoch pointer rejects missing or mismatched destination markers and journal lineage', t => {
  const cases: Array<[string, (f: ReturnType<typeof fixture>) => void]> = [
    ['epoch without destination completed', f => rmSync(`${f.nextConfig}.rotation-completed.json`)],
    ['completed does not match pending', f => canonicalWrite(`${f.nextConfig}.rotation-completed.json`, {
      schemaVersion: 1, mode: 'offline-diagnostic-rotation-completed', pendingSha256: 'f'.repeat(64),
    })],
    ['epoch and transition uncorrelated', f => {
      const transition = JSON.parse(readFileSync(join(f.next, TRANSITION), 'utf8'));
      canonicalWrite(join(f.next, TRANSITION), { ...transition, activationDigest: 'f'.repeat(64) });
    }],
    ['journal without ancestors', f => {
      const journal = JSON.parse(readFileSync(join(f.next, JOURNAL), 'utf8'));
      delete journal.ancestors;
      canonicalWrite(join(f.next, JOURNAL), journal);
    }],
    ['journal cooldown not inherited', f => {
      const journal = JSON.parse(readFileSync(join(f.next, JOURNAL), 'utf8'));
      canonicalWrite(join(f.next, JOURNAL), { ...journal, lastPostAt: '2025-12-31T10:00:00.000Z' });
    }],
    ['source without retired marker', f => {
      chmodSync(f.prior, 0o700);
      rmSync(join(f.prior, RETIRED));
      chmodSync(f.prior, 0o500);
    }],
    ['source with completed marker', f => canonicalWrite(`${f.priorConfig}.rotation-completed.json`, {
      schemaVersion: 1, mode: 'offline-diagnostic-rotation-completed', pendingSha256: 'f'.repeat(64),
    })],
    ['destination pending on source config', f => canonicalWrite(`${f.priorConfig}.rotation-pending.json`, {
      schemaVersion: 1, mode: 'offline-diagnostic-rotation-pending', transitionId: f.activated.transitionId,
      planDigest: f.plan.planDigest, consentDigest, role: 'destination', configSha256: f.plan.priorConfigSha256,
    })],
    ['destination directory replaced', f => {
      const moved = `${f.next}-moved`;
      renameSync(f.next, moved);
      mkdirSync(f.next, { mode: 0o700 });
      t.after(() => rmSync(moved, { recursive: true, force: true }));
    }],
  ];
  for (const [label, mutate] of cases) {
    const f = fixture(t);
    mutate(f);
    assert.throws(() => verifyDiagnosticEpochPointer(f.pointerPath, f.root), /blocked/, label);
    assert.equal(existsSync(f.pointerPath), true, label);
  }
});

test('epoch pointer rejects pointer path, pin, selection and schema discrepancies without mutation', t => {
  const pathCases: Array<[string, (f: ReturnType<typeof fixture>) => void]> = [
    ['missing pointer with markers present', f => { rmSync(f.pointerPath); }],
    ['non-canonical source path', f => f.writePointer({
      sourceStateDir: `${f.state}/../${f.state.split('/').at(-1)}`,
    })],
    ['non-private pointer permissions', f => chmodSync(f.pointerPath, 0o644)],
    ['different lifecycle pin', f => {
      const lifecyclePin = { ...(f.pointer.lifecyclePin as Record<string, unknown>), sequence: 2, head: 'f'.repeat(64) };
      f.writePointer({ lifecyclePin });
    }],
    ['different selection digest', f => f.writePointer({ selectionDigest: 'd'.repeat(64) })],
    ['non-derivable plan digest', f => f.writePointer({ planDigest: 'd'.repeat(64) })],
    ['self-declared different trusted root', f => {
      const fakeRoot = join(f.parent, 'fake-root');
      mkdirSync(fakeRoot, { mode: 0o700 });
      f.writePointer({ root: fakeRoot });
    }],
    ['different evidence pin', f => f.writePointer({
      evidencePin: { ...f.evidencePin, sequence: 3, head: 'e'.repeat(64) },
    })],
    ['non-null unverified grant', f => f.writePointer({
      grant: {
        baseRef: 'develop', headRef: 'relay/private', grantId: '11111111-2222-4333-8444-555555555555',
        grantDigest: 'a'.repeat(64), stateDigest: 'b'.repeat(64),
      },
    })],
    ['unexpected pointer key', f => f.writePointer({ extra: true })],
    ['pointer path symlink', f => {
      const link = join(f.control, 'diagnostic-epoch-link.json');
      symlinkSync(f.pointerPath, link);
      f.pointerPath = link;
    }],
  ];
  for (const [label, mutate] of pathCases) {
    const f = fixture(t);
    mutate(f);
    assert.throws(() => verifyDiagnosticEpochPointer(f.pointerPath, f.root), /blocked/, label);
  }
  const f = fixture(t);
  const snapshot = readFileSync(f.pointerPath);
  assert.throws(() => verifyDiagnosticEpochPointer(join(f.control, 'absent.json'), f.root), /blocked/);
  assert.equal(readFileSync(f.pointerPath).compare(snapshot), 0);
});


test('epoch pointer accepts exactly one open start lifecycle and rejects invalid open chains', t => {
  const f = fixture(t);
  const start1 = {
    schemaVersion: 1, mode: 'offline-supervisor-start-intent', sequence: 1,
    selectionDigest: f.selection.selectionDigest, previousStopDigest: null,
    startedAt: '2026-01-01T10:00:06.000Z',
  };
  const start1Raw = canonicalDeliveryJson(start1) + '\n';
  writeFileSync(join(f.supervisor, 'start-0001.json'), start1Raw, { mode: 0o600 });
  const openPin1 = {
    schemaVersion: 1, mode: 'offline-supervisor-lifecycle-head',
    selectionDigest: f.selection.selectionDigest, sequence: 1, head: sha(start1Raw),
  };
  f.writePointer({ lifecyclePin: openPin1 });
  const openVerified = verifyDiagnosticEpochPointer(f.pointerPath, f.root);
  assert.equal(openVerified.lifecycleOpen, true);
  assert.equal(openVerified.lifecycleSequence, 1);

  const invalidPins = [
    { ...openPin1, head: 'f'.repeat(64) },
    { ...openPin1, sequence: 0, head: null },
    { ...openPin1, sequence: 2, head: sha(start1Raw) },
    { ...openPin1, sequence: 3, head: sha(start1Raw) },
    { ...openPin1, sequence: 4, head: sha(start1Raw) },
  ];
  for (const pin of invalidPins) {
    f.writePointer({ lifecyclePin: pin });
    assert.throws(() => verifyDiagnosticEpochPointer(f.pointerPath, f.root), /epoch pointer blocked/);
  }

  const start2 = {
    schemaVersion: 1, mode: 'offline-supervisor-start-intent', sequence: 2,
    selectionDigest: f.selection.selectionDigest, previousStopDigest: null,
    startedAt: '2026-01-01T10:00:07.000Z',
  };
  const start2Raw = canonicalDeliveryJson(start2) + '\n';
  writeFileSync(join(f.supervisor, 'start-0002.json'), start2Raw, { mode: 0o600 });
  f.writePointer({ lifecyclePin: {
    ...openPin1, sequence: 3, head: sha(start2Raw),
  } });
  assert.throws(() => verifyDiagnosticEpochPointer(f.pointerPath, f.root), /epoch pointer blocked/);
  rmSync(join(f.supervisor, 'start-0002.json'));

  const stop1 = {
    schemaVersion: 1, mode: 'offline-supervisor-stop-confirmed', sequence: 1,
    selectionDigest: f.selection.selectionDigest, startDigest: sha(start1Raw),
    stoppedAt: '2026-01-01T10:00:08.000Z',
  };
  const stop1Raw = canonicalDeliveryJson(stop1) + '\n';
  writeFileSync(join(f.supervisor, 'stop-0001.json'), stop1Raw, { mode: 0o600 });
  f.writePointer({ lifecyclePin: {
    ...openPin1, sequence: 2, head: sha(stop1Raw),
  } });
  const closed = verifyDiagnosticEpochPointer(f.pointerPath, f.root);
  assert.equal(closed.lifecycleOpen, false);
  assert.equal(closed.lifecycleSequence, 2);

  const start2AfterStop = {
    schemaVersion: 1, mode: 'offline-supervisor-start-intent', sequence: 2,
    selectionDigest: f.selection.selectionDigest, previousStopDigest: sha(stop1Raw),
    startedAt: '2026-01-01T10:00:09.000Z',
  };
  const start2AfterRaw = canonicalDeliveryJson(start2AfterStop) + '\n';
  writeFileSync(join(f.supervisor, 'start-0002.json'), start2AfterRaw, { mode: 0o600 });
  const openPin2 = {
    ...openPin1, sequence: 3, head: sha(start2AfterRaw),
  };
  f.writePointer({ lifecyclePin: openPin2 });
  const reopened = verifyDiagnosticEpochPointer(f.pointerPath, f.root);
  assert.equal(reopened.lifecycleOpen, true);
  assert.equal(reopened.lifecycleSequence, 3);
  for (const stale of [
    { ...openPin1 },
    { ...openPin1, sequence: 2, head: sha(stop1Raw) },
    { ...openPin2, sequence: 4, head: sha(start2AfterRaw) },
    { ...openPin2, sequence: 5, head: sha(start2AfterRaw) },
  ]) {
    f.writePointer({ lifecyclePin: stale });
    assert.throws(() => verifyDiagnosticEpochPointer(f.pointerPath, f.root), /epoch pointer blocked/);
  }
  const stop2 = {
    schemaVersion: 1, mode: 'offline-supervisor-stop-confirmed', sequence: 2,
    selectionDigest: f.selection.selectionDigest, startDigest: sha(start2AfterRaw),
    stoppedAt: '2026-01-01T10:00:10.000Z',
  };
  const stop2Raw = canonicalDeliveryJson(stop2) + '\n';
  writeFileSync(join(f.supervisor, 'stop-0002.json'), stop2Raw, { mode: 0o600 });
  f.writePointer({ lifecyclePin: {
    ...openPin1, sequence: 4, head: sha(stop2Raw),
  } });
  const closed2 = verifyDiagnosticEpochPointer(f.pointerPath, f.root);
  assert.equal(closed2.lifecycleOpen, false);
  assert.equal(closed2.lifecycleSequence, 4);
});
