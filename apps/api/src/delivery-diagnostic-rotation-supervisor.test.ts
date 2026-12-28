import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  assertRealDiagnosticSupervisorActivationBlocked, evaluateDiagnosticSupervisorEpoch,
  recordDiagnosticSupervisorStart, recordDiagnosticSupervisorStop,
  selectDiagnosticSupervisorEpoch,
} from './delivery/diagnostic-rotation-supervisor';
import {
  activateDiagnosticRotation, previewDiagnosticRotationActivation,
} from './delivery/diagnostic-rotation-activation';
import { acquireDirectoryLocks } from './delivery/directory-lock.js';
import {
  appendDiagnosticRotationStore, initializeDiagnosticRotationStore,
  type DiagnosticRotationStorePinV1,
} from './delivery/diagnostic-rotation-store';
import {
  rotationCompletedPath, rotationPendingPath,
} from './delivery/diagnostic-rotation-markers';
import { parseRelayBinding } from './delivery/relay';

const sha = (v: Uint8Array | string) => createHash('sha256').update(v).digest('hex');
const JOURNAL = 'di-relay-diagnostic-journal.json';
const EPOCH = 'di-relay-diagnostic-epoch.json';
const TRANSITION = 'di-relay-diagnostic-transition.json';
const retiredId = 'MSG-OLD-RESERVED';
const lastPostAt = '2026-01-01T10:00:00.000Z';
const consentDigest = 'c'.repeat(64);
const oldBinding = {
  schemaVersion: 1 as const, mailboxId: 'MAILBOX-OLD', sessionId: 'SESSION-TEST', taskId: 'TASK-TEST',
  runId: 'RUN-TEST', attempt: 1, repositoryId: '101', pullRequestNumber: 2,
  dotPrincipalId: '11', agentPrincipalId: '22',
};
const nextBinding = { ...oldBinding, mailboxId: 'MAILBOX-NEW', pullRequestNumber: 3 };
const provider = { repository: 'fixture/private', appId: '51', appSlug: 'fixture-app', installationId: '61' };
const proof = {
  schemaVersion: 1 as const, mode: 'verified-provider-mailbox-evidence' as const, providerVerified: true as const,
  ...provider, mailboxId: nextBinding.mailboxId, pullRequestNumber: nextBinding.pullRequestNumber,
  observedAt: '2026-01-01T10:00:05.000Z', evidenceDigest: 'e'.repeat(64),
};
const verificationNow = new Date('2026-01-01T10:00:10.000Z');

const stamp = (offset: number) => new Date(Date.parse(lastPostAt) + offset).toISOString();
const bindingHash = (binding: unknown) => sha(JSON.stringify(parseRelayBinding(binding)));
const names = (dir: string) => readdirSync(dir).sort();
const snap = (dir: string) => Object.fromEntries(names(dir).map(name => [name, readFileSync(join(dir, name)).toString('base64')]));
const stateDigestFor = (dir: string) => {
  const info = lstatSync(dir);
  return sha('di-agent-observation-state-v1\0' + JSON.stringify({ path: dir, dev: info.dev, ino: info.ino, uid: info.uid }));
};

function fixture(t: TestContext, options: { evidencePlan?: (plan: Record<string, unknown>) => Record<string, unknown>; evidenceIncomplete?: boolean } = {}) {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'di-rotation-supervisor-')));
  const dirs = {
    root: join(parent, 'checkout'), state: join(parent, 'logs'), prior: join(parent, 'epoch-a'),
    next: join(parent, 'epoch-b'), control: join(parent, 'control'), evidence: join(parent, 'evidence'),
    supervisor: join(parent, 'supervisor'),
  };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { mode: 0o700 });
  const priorConfig = join(dirs.control, 'prior.json'), nextConfig = join(dirs.control, 'next.json');
  const privateKeyPath = join(dirs.control, 'not-opened.pem');
  const github = { schemaVersion: 1 as const, ...provider, binding: oldBinding };
  const oldConfig = { github, privateKeyPath }, newConfig = { github: { ...github, binding: nextBinding }, privateKeyPath };
  const writeConfig = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
  writeConfig(priorConfig, oldConfig); writeConfig(nextConfig, newConfig);
  const priorJournal = {
    schemaVersion: 1 as const, bindingDigest: bindingHash(oldBinding), lastFingerprint: 'a'.repeat(64),
    lastPostAt, posts: 1, requests: [{ id: retiredId, digest: 'b'.repeat(64) }],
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
  const eventPlan = options.evidencePlan ? options.evidencePlan(plan as unknown as Record<string, unknown>) : plan;
  const intent = appendDiagnosticRotationStore(dirs.evidence, dirs.root, init.pin, {
    kind: 'intent', observedAt: stamp(1000), operatorConsentDigest: consentDigest, provider,
    plan: eventPlan, priorBinding: oldBinding, nextBinding, priorJournalRaw: priorRaw,
  });
  let evidencePin: DiagnosticRotationStorePinV1 = intent.pin;
  if (!options.evidenceIncomplete) {
    const retirement = appendDiagnosticRotationStore(dirs.evidence, dirs.root, evidencePin, {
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
      nextConfigSha256: plan.nextConfigSha256, nextJournalSha256: sha(nextJournalRaw),
      declaration: 'operator-reported-retention-and-target-review',
    });
    evidencePin = reconciled.pin;
  }
  for (const dir of [dirs.state, dirs.prior]) chmodSync(dir, 0o500);
  const paths = {
    supervisorDir: dirs.supervisor, stateDir: dirs.state, priorConfig, priorJournalDir: dirs.prior,
    nextConfig, nextJournalDir: dirs.next, evidenceDir: dirs.evidence,
  };
  const pins = {
    planDigest: plan.planDigest, consentDigest, activationDigest: activated.activationDigest,
    transitionId: activated.transitionId, evidencePin, agentObservationGrant: null as null | {
      baseRef: string; headRef: string; grantId: string; grantDigest: string; stateDigest: string;
    },
  };
  const verify = (verifier: unknown = () => proof, now: Date = verificationNow) =>
    evaluateDiagnosticSupervisorEpoch(paths, dirs.root, pins, verifier, now);
  const cleanup = () => {
    for (const dir of [dirs.state, dirs.prior, ...Object.values(dirs)]) {
      try { chmodSync(dir, 0o700); } catch { /* fixture cleanup best effort */ }
    }
    rmSync(parent, { recursive: true, force: true });
  };
  t.after(cleanup);
  return {
    parent, ...dirs, priorConfig, nextConfig, rotationInput, plan, activated, priorRaw, nextJournalRaw,
    evidencePin, paths, pins, verify, writeConfig, oldConfig, newConfig,
  };
}

test('durable optimistic selection, clean stop/restart and crash ambiguity block old resurrection without sending', t => {
  const f = fixture(t);
  const journalBefore = readFileSync(join(f.next, JOURNAL));
  assert.equal(f.verify().reason, 'retired-source-without-selection');
  assert.equal(f.verify().selectedEpoch, null);
  assert.throws(() => recordDiagnosticSupervisorStart(f.paths, f.root, f.pins, () => proof, verificationNow));
  assert.deepEqual(names(f.supervisor), []);

  const selected = selectDiagnosticSupervisorEpoch(f.paths, f.root, f.pins, () => proof, verificationNow);
  assert.equal(selected.state, 'offline-ready');
  assert.equal(selected.reason, 'selection-recorded');
  assert.equal(selected.selectionStatus, 'sealed');
  assert.equal(selected.selectedEpoch, 'next');
  assert.equal(selected.handoffVerified, true);
  assert.equal(selected.pinsVerified, true);
  assert.equal(selected.evidenceStoreVerified, true);
  assert.equal(selected.providerEvidenceGate, 'matched-injected-verifier');
  assert.equal(selected.realActivationBlocked, true);
  assert.equal(selected.executionAuthorized, false);
  assert.equal(selected.providerVerified, false);
  assert.equal(selected.externalNetworkUsed, false);
  assert.equal(selected.inferenceUsed, false);
  assert.equal(selected.automaticActivation, false);
  assert.equal(selected.automaticReplay, false);
  assert.equal(selected.globalWriterExclusion, false);
  assert.deepEqual(names(f.supervisor), ['diagnostic-epoch-selection.json']);
  const selectionText = readFileSync(join(f.supervisor, 'diagnostic-epoch-selection.json'), 'utf8');
  assert.equal(selectionText.includes(f.parent), false);
  assert.equal(selectionText.includes(retiredId), false);

  assert.throws(() => selectDiagnosticSupervisorEpoch(f.paths, f.root, f.pins, () => proof, verificationNow));
  const ready = f.verify();
  assert.equal(ready.state, 'offline-ready');
  assert.equal(ready.reason, 'offline-gates-satisfied');
  assert.equal(ready.lifecycle, 'selected-not-started');
  assert.equal(ready.selectedEpoch, 'next');
  assert.equal(ready.sequence, 0);

  const started = recordDiagnosticSupervisorStart(f.paths, f.root, f.pins, () => proof, new Date('2026-01-01T10:00:11.000Z'));
  assert.equal(started.reason, 'start-intent-recorded');
  assert.equal(started.sequence, 1);
  assert.equal(started.lifecycle, 'ambiguous');
  assert.match(started.startDigest, /^[a-f0-9]{64}$/);
  const afterStart = snap(f.supervisor);
  const ambiguous = f.verify();
  assert.equal(ambiguous.state, 'blocked');
  assert.equal(ambiguous.reason, 'crash-ambiguous');
  assert.equal(ambiguous.lifecycle, 'ambiguous');
  assert.throws(() => recordDiagnosticSupervisorStart(f.paths, f.root, f.pins, () => proof, verificationNow));
  // Before the explicit operator-confirmed stop, every automatic restart
  // attempt leaves selection/lifecycle/journal unchanged.
  assert.deepEqual(snap(f.supervisor), afterStart);
  assert.equal(readFileSync(join(f.next, JOURNAL)).compare(journalBefore), 0);

  const stopped = recordDiagnosticSupervisorStop(f.paths, f.root, new Date('2026-01-01T10:00:13.000Z'));
  assert.equal(stopped.reason, 'stop-confirmed');
  assert.equal(stopped.lifecycle, 'stopped');
  assert.equal(stopped.sequence, 1);
  assert.equal(f.verify().state, 'offline-ready');
  assert.equal(f.verify().lifecycle, 'stopped');
  assert.equal(f.verify().sequence, 1);

  const restarted = recordDiagnosticSupervisorStart(f.paths, f.root, f.pins, () => proof, new Date('2026-01-01T10:00:14.000Z'));
  assert.equal(restarted.sequence, 2);
  assert.equal(restarted.reason, 'start-intent-recorded');
  const stopped2 = recordDiagnosticSupervisorStop(f.paths, f.root, new Date('2026-01-01T10:00:15.000Z'));
  assert.equal(stopped2.sequence, 2);
  const final = f.verify();
  assert.equal(final.state, 'offline-ready');
  assert.equal(final.sequence, 2);
  assert.equal(final.selectedEpoch, 'next');
  assert.equal(final.realActivationBlocked, true);
  assert.throws(() => assertRealDiagnosticSupervisorActivationBlocked(), /real activation blocked/);
  assert.equal(readFileSync(join(f.next, JOURNAL)).compare(journalBefore), 0);
});

test('simulated supervisor restart does not launch or send after crash or partial writes', t => {
  const f = fixture(t);
  selectDiagnosticSupervisorEpoch(f.paths, f.root, f.pins, () => proof, verificationNow);
  const moduleUrl = pathToFileURL(join(__dirname, 'delivery/diagnostic-rotation-supervisor.ts')).href;
  const childScript = `
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
const input=JSON.parse(fs.readFileSync(0,'utf8'));
const markerFor=data=>Buffer.isBuffer(data)&&(
 data.includes(Buffer.from('"offline-supervisor-epoch-selection"'))&&input.fault==='partial-selection'||
 data.includes(Buffer.from('"offline-supervisor-start-intent"'))&&input.fault.startsWith('partial-start')||
 data.includes(Buffer.from('"offline-supervisor-start-intent"'))&&input.fault==='crash-after-start');
const write=fs.writeFileSync;
fs.writeFileSync=(fd,data,...rest)=>{
 if(markerFor(data)){
  if(input.fault==='partial-selection'||input.fault.startsWith('partial-start')){
   write(fd,data.subarray(0,Math.floor(data.length/2)),...rest);process.exit(77);
  }
  write(fd,data,...rest);process.exit(77);
 }
 return write(fd,data,...rest);
};
syncBuiltinESMExports();
const m=await import(${JSON.stringify(moduleUrl)});
const verifier=()=>input.proof;
const now=new Date(input.now);
try{
 let r;
 if(input.action==='select')r=m.selectDiagnosticSupervisorEpoch(input.paths,input.root,input.pins,verifier,now);
 else if(input.action==='start')r=m.recordDiagnosticSupervisorStart(input.paths,input.root,input.pins,verifier,now);
 console.log(JSON.stringify(r));
}catch{process.exit(1);}
`;
  const childArgs = ['--import', 'tsx', '--input-type=module', '-e', childScript];
  const run = (fault: string, action = 'start', paths = f.paths, pins = f.pins) => spawnSync(
    process.execPath, childArgs, {
      input: JSON.stringify({ action, paths, root: f.root, pins, proof, now: verificationNow.toISOString(), fault }),
      encoding: 'utf8', timeout: 12000,
    },
  );
  const journalBefore = readFileSync(join(f.next, JOURNAL));
  const partialStart = run('partial-start');
  assert.equal(partialStart.status, 77, partialStart.stderr);
  assert.equal(names(f.supervisor).some(name => name.startsWith('start-')), true);
  const partialSnapshot = snap(f.supervisor);
  const blockedPartial = f.verify();
  assert.equal(blockedPartial.state, 'blocked');
  assert.equal(blockedPartial.reason, 'state-unverified');
  let launches = 0, sends = 0;
  const decision = f.verify();
  if (decision.state === 'offline-ready') {
    recordDiagnosticSupervisorStart(f.paths, f.root, f.pins, () => proof, verificationNow);
    launches++; sends++;
  }
  assert.equal(decision.state, 'blocked');
  assert.equal(launches + sends, 0);
  assert.deepEqual(snap(f.supervisor), partialSnapshot);
  assert.equal(readFileSync(join(f.next, JOURNAL)).compare(journalBefore), 0);

  const crash = fixture(t);
  selectDiagnosticSupervisorEpoch(crash.paths, crash.root, crash.pins, () => proof, verificationNow);
  const crashRun = spawnSync(process.execPath, childArgs, {
    input: JSON.stringify({
      action: 'start', paths: crash.paths, root: crash.root, pins: crash.pins,
      proof, now: verificationNow.toISOString(), fault: 'crash-after-start',
    }),
    encoding: 'utf8', timeout: 12000,
  });
  assert.equal(crashRun.status, 77, crashRun.stderr);
  const crashSnapshot = snap(crash.supervisor);
  const crashed = crash.verify();
  assert.equal(crashed.state, 'blocked');
  assert.equal(crashed.reason, 'crash-ambiguous');
  assert.equal(crashed.lifecycle, 'ambiguous');
  assert.throws(() => recordDiagnosticSupervisorStart(crash.paths, crash.root, crash.pins, () => proof, verificationNow));
  assert.deepEqual(snap(crash.supervisor), crashSnapshot);
  assert.equal(readFileSync(join(crash.next, JOURNAL)).compare(crash.nextJournalRaw), 0);

  const partial = fixture(t);
  const partialSelect = spawnSync(process.execPath, childArgs, {
    input: JSON.stringify({
      action: 'select', paths: partial.paths, root: partial.root, pins: partial.pins,
      proof, now: verificationNow.toISOString(), fault: 'partial-selection',
    }),
    encoding: 'utf8', timeout: 12000,
  });
  assert.equal(partialSelect.status, 77, partialSelect.stderr);
  assert.deepEqual(names(partial.supervisor), ['diagnostic-epoch-selection.json']);
  const partialSelectionSnapshot = snap(partial.supervisor);
  assert.equal(partial.verify().state, 'blocked');
  assert.equal(partial.verify().reason, 'state-unverified');
  assert.throws(() => selectDiagnosticSupervisorEpoch(partial.paths, partial.root, partial.pins, () => proof, verificationNow));
  assert.throws(() => recordDiagnosticSupervisorStart(partial.paths, partial.root, partial.pins, () => proof, verificationNow));
  assert.deepEqual(snap(partial.supervisor), partialSelectionSnapshot);
});

test('handoff, journal, pins, trusted evidence and provider evidence all gate destination start', t => {
  const cases: Array<{ mutate: (f: ReturnType<typeof fixture>) => void; reason: string; now?: Date }> = [];
  cases.push({ mutate: f => rmSync(rotationCompletedPath(f.nextConfig)), reason: 'handoff-unverified' });
  cases.push({ mutate: f => writeFileSync(join(f.next, EPOCH), '{"torn":', { mode: 0o600 }), reason: 'handoff-unverified' });
  cases.push({ mutate: f => writeFileSync(join(f.next, TRANSITION), '{"torn":', { mode: 0o600 }), reason: 'handoff-unverified' });
  cases.push({ mutate: f => writeFileSync(join(f.next, JOURNAL), f.nextJournalRaw.toString('utf8') + '\n', { mode: 0o600 }), reason: 'activation-unverified' });
  cases.push({ mutate: f => { f.pins.planDigest = 'f'.repeat(64); }, reason: 'retirement-unverified' });
  cases.push({ mutate: f => { f.pins.consentDigest = 'f'.repeat(64); }, reason: 'retirement-unverified' });
  cases.push({ mutate: f => { f.pins.activationDigest = 'f'.repeat(64); }, reason: 'handoff-unverified' });
  cases.push({ mutate: f => { f.pins.transitionId = '123e4567-e89b-42d3-a456-426614174000'; }, reason: 'retirement-unverified' });
  cases.push({ mutate: f => { f.pins.evidencePin = { ...f.pins.evidencePin, head: 'f'.repeat(64) }; }, reason: 'evidence-store-unverified' });
  cases.push({ mutate: f => writeFileSync(join(f.next, 'unrelated'), 'x', { mode: 0o600 }), reason: 'handoff-unverified' });
  for (const item of cases) {
    const f = fixture(t);
    item.mutate(f);
    const before = snap(f.supervisor);
    const result = f.verify(() => proof, item.now ?? verificationNow);
    assert.equal(result.state, 'blocked', item.reason);
    assert.equal(result.reason, item.reason);
    assert.equal(result.selectedEpoch, null);
    assert.equal(result.executionAuthorized, false);
    assert.throws(() => selectDiagnosticSupervisorEpoch(f.paths, f.root, f.pins, () => proof, verificationNow));
    assert.deepEqual(snap(f.supervisor), before);
  }

  const incomplete = fixture(t, { evidenceIncomplete: true });
  assert.equal(incomplete.verify().reason, 'evidence-store-unverified');
  assert.throws(() => selectDiagnosticSupervisorEpoch(incomplete.paths, incomplete.root, incomplete.pins, () => proof, verificationNow));

  const wrongPlan = fixture(t, {
    evidencePlan: plan => ({ ...plan, planDigest: '1'.repeat(64) }),
  });
  const title = wrongPlan.verify();
  assert.equal(title.state, 'blocked');
  assert.equal(title.reason, 'evidence-mismatch');
  assert.throws(() => selectDiagnosticSupervisorEpoch(wrongPlan.paths, wrongPlan.root, wrongPlan.pins, () => proof, verificationNow));

  const noVerifier = fixture(t);
  assert.equal(noVerifier.verify(null).reason, 'provider-unverified');
  assert.equal(noVerifier.verify(() => ({ ...proof, repository: 'fixture/other' })).reason, 'provider-evidence-mismatch');
  assert.equal(noVerifier.verify(() => ({ ...proof, mailboxId: 'MAILBOX-OTHER' })).reason, 'provider-evidence-mismatch');
  assert.equal(noVerifier.verify(() => ({ ...proof, observedAt: stamp(500000) })).reason, 'provider-evidence-mismatch');
  assert.equal(noVerifier.verify(() => ({ ...proof, observedAt: stamp(0) }), new Date(Date.parse(lastPostAt) + 121000)).reason, 'provider-evidence-mismatch');
  assert.throws(() => selectDiagnosticSupervisorEpoch(noVerifier.paths, noVerifier.root, noVerifier.pins, () => ({ ...proof, pullRequestNumber: 99 }), verificationNow));
  assert.deepEqual(names(noVerifier.supervisor), []);

  const changed = fixture(t);
  changed.writeConfig(changed.nextConfig, { ...changed.newConfig, privateKeyPath: join(changed.control, 'different.pem') });
  assert.notEqual(changed.verify().state, 'offline-ready');
  assert.equal(changed.verify().state, 'blocked');
});

test('V3 grant is never migrated implicitly and stale artifacts/locks are preserved', t => {
  const f = fixture(t);
  const grantDir = join(f.control, 'grant-marker');
  mkdirSync(grantDir, { mode: 0o700 });
  writeFileSync(join(grantDir, 'marker'), 'untouched', { mode: 0o600 });
  const grantBefore = snap(grantDir);
  const oldGrant = {
    baseRef: 'develop', headRef: 'relay/private', grantId: '11111111-2222-4333-8444-555555555555',
    grantDigest: 'd'.repeat(64), stateDigest: stateDigestFor(f.prior),
  };
  const withOld = { ...f.pins, agentObservationGrant: oldGrant };
  const oldResult = evaluateDiagnosticSupervisorEpoch(f.paths, f.root, withOld, () => proof, verificationNow);
  assert.equal(oldResult.state, 'blocked');
  assert.equal(oldResult.reason, 'v3-grant-requires-explicit-new-preview');
  assert.equal(oldResult.v3Grant, 'requires-explicit-new-preview');
  assert.deepEqual(names(f.supervisor), []);
  assert.throws(() => selectDiagnosticSupervisorEpoch(f.paths, f.root, withOld, () => proof, verificationNow));
  assert.deepEqual(snap(grantDir), grantBefore);
  assert.deepEqual(JSON.parse(JSON.stringify(withOld.agentObservationGrant)), oldGrant);

  const explicitGrant = { ...oldGrant, stateDigest: stateDigestFor(f.next) };
  const withNew = { ...f.pins, agentObservationGrant: explicitGrant };
  const selected = selectDiagnosticSupervisorEpoch(f.paths, f.root, withNew, () => proof, verificationNow);
  assert.equal(selected.state, 'offline-ready');
  assert.equal(selected.v3Grant, 'explicit-for-selected-directory');
  assert.equal(f.verify(() => proof).state, 'offline-ready');
  const expired = evaluateDiagnosticSupervisorEpoch(f.paths, f.root, withNew, () => proof,
    new Date(Date.parse(proof.observedAt) + 121000));
  assert.equal(expired.state, 'blocked');
  assert.equal(expired.reason, 'provider-evidence-mismatch');
  const started = recordDiagnosticSupervisorStart(f.paths, f.root, withNew, () => proof, new Date('2026-01-01T10:00:11.000Z'));
  assert.equal(started.v3Grant, 'explicit-for-selected-directory');
  assert.deepEqual(snap(grantDir), grantBefore);
  const stopped = recordDiagnosticSupervisorStop(f.paths, f.root, new Date('2026-01-01T10:05:00.000Z'));
  assert.equal(stopped.reason, 'stop-confirmed');
  assert.deepEqual(snap(grantDir), grantBefore);
});

test('directory locks fail closed without touching foreign files or other processes', t => {
  const f = fixture(t);
  const held = acquireDirectoryLocks([f.next]);
  try {
    const before = snap(f.supervisor);
    assert.throws(() => selectDiagnosticSupervisorEpoch(f.paths, f.root, f.pins, () => proof, verificationNow));
    assert.deepEqual(snap(f.supervisor), before);
    assert.equal(f.verify().state, 'blocked');
  } finally { held.releaseAll(); }
  selectDiagnosticSupervisorEpoch(f.paths, f.root, f.pins, () => proof, verificationNow);
  const lock = acquireDirectoryLocks([f.next]);
  try {
    const before = snap(f.supervisor);
    assert.throws(() => recordDiagnosticSupervisorStart(f.paths, f.root, f.pins, () => proof, verificationNow));
    assert.deepEqual(snap(f.supervisor), before);
  } finally { lock.releaseAll(); }

  const foreign = fixture(t);
  writeFileSync(join(foreign.supervisor, 'foreign.lock'), 'foreign-content', { mode: 0o600 });
  assert.equal(foreign.verify().reason, 'state-unverified');
  assert.throws(() => selectDiagnosticSupervisorEpoch(foreign.paths, foreign.root, foreign.pins, () => proof, verificationNow));
  assert.equal(readFileSync(join(foreign.supervisor, 'foreign.lock'), 'utf8'), 'foreign-content');
});

test('legacy pristine state remains unmanaged; retired source requires selection and tampered selection blocks', t => {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'di-rotation-supervisor-legacy-')));
  const root = join(parent, 'checkout'), state = join(parent, 'logs'), prior = join(parent, 'epoch-a');
  const next = join(parent, 'epoch-b'), control = join(parent, 'control'), evidence = join(parent, 'evidence'), supervisor = join(parent, 'supervisor');
  for (const dir of [root, state, prior, next, control, evidence, supervisor]) mkdirSync(dir, { mode: 0o700 });
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const priorConfig = join(control, 'prior.json'), nextConfig = join(control, 'next.json');
  const github = { schemaVersion: 1 as const, ...provider, binding: oldBinding };
  writeFileSync(priorConfig, JSON.stringify({ github, privateKeyPath: join(control, 'not-opened.pem') }), { mode: 0o600 });
  writeFileSync(nextConfig, JSON.stringify({ github: { ...github, binding: nextBinding }, privateKeyPath: join(control, 'not-opened.pem') }), { mode: 0o600 });
  writeFileSync(join(prior, JOURNAL), JSON.stringify({
    schemaVersion: 1, bindingDigest: bindingHash(oldBinding), lastFingerprint: 'a'.repeat(64),
    lastPostAt, posts: 1, requests: [{ id: retiredId, digest: 'b'.repeat(64) }],
  }), { mode: 0o600 });
  const paths = {
    supervisorDir: supervisor, stateDir: state, priorConfig, priorJournalDir: prior,
    nextConfig, nextJournalDir: next, evidenceDir: evidence,
  };
  const pins = {
    planDigest: 'f'.repeat(64), consentDigest, activationDigest: 'f'.repeat(64),
    transitionId: '123e4567-e89b-42d3-a456-426614174000',
    evidencePin: { schemaVersion: 1, storeId: '123e4567-e89b-42d3-a456-426614174000', genesisSha256: 'f'.repeat(64), sequence: 0, head: null },
  };
  const legacy = evaluateDiagnosticSupervisorEpoch(paths, root, pins, undefined, verificationNow);
  assert.equal(legacy.state, 'unmanaged-legacy');
  assert.equal(legacy.reason, 'pristine-no-rotation');
  assert.equal(legacy.selectedEpoch, null);
  assert.equal(legacy.realActivationBlocked, true);

  const f = fixture(t);
  selectDiagnosticSupervisorEpoch(f.paths, f.root, f.pins, () => proof, verificationNow);
  const selectionPath = join(f.supervisor, 'diagnostic-epoch-selection.json');
  const original = readFileSync(selectionPath);
  const altered = JSON.parse(original.toString('utf8'));
  altered.epoch = 'prior';
  writeFileSync(selectionPath, JSON.stringify(altered), { mode: 0o600 });
  const blocked = f.verify();
  assert.equal(blocked.state, 'blocked');
  assert.equal(blocked.reason, 'state-unverified');
  assert.throws(() => recordDiagnosticSupervisorStart(f.paths, f.root, f.pins, () => proof, verificationNow));
  writeFileSync(selectionPath, original, { mode: 0o600 });
  assert.equal(f.verify().state, 'offline-ready');
  assert.equal(existsSync(join(f.prior, 'di-relay-diagnostic-retired.json')), true);
  assert.equal(existsSync(rotationPendingPath(f.priorConfig)), true);
  assert.equal(lstatSync(f.prior).mode & 0o777, 0o500);
});
