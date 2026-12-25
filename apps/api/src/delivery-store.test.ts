import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { catalogFixture } from './delivery/catalog-fixtures';
import { deliveryFixture } from './delivery/fixtures';
import { encodeDraftPlanExchange, PrivateDeliveryStore } from './delivery/private-store';
import { canonicalDeliveryJson, policySnapshot, sealPlan, specificationSnapshot } from './delivery/snapshots';

const encode = (v: unknown) => Buffer.from(canonicalDeliveryJson(v), 'utf8');
const when = '2026-01-01T10:00:15.000Z';
const then = '2026-01-01T10:00:30.000Z';
const command = { roleId: 'ROLE-OPERATOR', actorId: 'ACTOR-3', id: 'APPROVAL-01', at: when, decision: 'approved' as const };
function sandbox() {
  const parent = mkdtempSync(join(tmpdir(), 'di-delivery-fixture-'));
  const data = join(parent, 'data'), authority = join(parent, 'authority');
  mkdirSync(data, { mode: 0o700 }); mkdirSync(authority, { mode: 0o700 });
  const store = new PrivateDeliveryStore({ dataRoot: data, authorityRoot: authority });
  const f = catalogFixture('backend');
  const bytes = encodeDraftPlanExchange(f.bundle);
  return { parent, data, authority, store, f, bytes, remove: () => rmSync(parent, { recursive: true, force: true }) };
}
const storeError = /Unsafe or unavailable private delivery storage/;
const recordConflict = /Private delivery record conflict/;
test('explicit import is idempotent and only protected approval permits export', () => {
  const s = sandbox();
  try {
    const { store, f, bytes } = s;
    const { taskId, planDigest } = f.bundle.plan;
    const trusted = { catalog: f.catalog, roster: f.roster };
    assert.deepEqual(store.importPlan(bytes, f.catalog), { taskId, planDigest, status: 'created' });
    assert.equal(store.importPlan(bytes, f.catalog).status, 'unchanged');
    for (const name of readdirSync(s.data)) assert.equal(lstatSync(join(s.data, name)).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(s.authority), []);
    assert.deepEqual(store.readPlan(taskId, planDigest), f.bundle);
    assert.throws(() => store.exportApprovedPlan(taskId, planDigest, trusted, then), /No current/);
    const original = JSON.parse(bytes.toString('utf8'));
    assert.throws(() => store.importPlan(encode({ ...original, approval: 'forged' }), f.catalog), /Invalid delivery plan exchange/);
    const approval = store.decide(taskId, planDigest, trusted, command);
    assert.equal(approval.decision, 'approved');
    const exported = store.exportApprovedPlan(taskId, planDigest, trusted, then);
    assert.deepEqual(exported, bytes);
    assert.ok(!exported.toString().includes('approvalDigest'));
    assert.equal(readdirSync(s.authority).length, 1);
    const reopened = new PrivateDeliveryStore({ dataRoot: s.data, authorityRoot: s.authority });
    assert.deepEqual(reopened.exportApprovedPlan(taskId, planDigest, trusted, then), bytes);
    reopened.decide(taskId, planDigest, trusted, { ...command, at: then, id: 'APPROVAL-02', decision: 'revoked' });
    assert.throws(() => reopened.exportApprovedPlan(taskId, planDigest, trusted, then), /No current/);
  } finally { s.remove(); }
});
test('same spec revision with different content conflicts, spec gaps and obsolete approvals block', () => {
  const s = sandbox();
  try {
    const { f, store } = s;
    const { taskId, planDigest } = f.bundle.plan;
    const trusted = { catalog: f.catalog, roster: f.roster };
    store.importPlan(s.bytes, f.catalog);
    store.decide(taskId, planDigest, trusted, command);
    const altered = { ...f.spec, objective: 'Different content' };
    const conflictBundle = sealPlan(altered, f.policy, { ...f.preimage, specDigest: specificationSnapshot(altered).digest });
    assert.throws(() => store.importPlan(encodeDraftPlanExchange(conflictBundle), f.catalog), recordConflict);
    // Store remains intact.
    assert.deepEqual(store.exportApprovedPlan(taskId, planDigest, trusted, then), s.bytes);
    const next = { ...f.spec, specVersion: 2, previousSpecDigest: specificationSnapshot(f.spec).digest, objective: 'Revised' };
    const nextBundle = sealPlan(next, f.policy, { ...f.preimage, specVersion: 2, specDigest: specificationSnapshot(next).digest });
    const future = { ...next, specVersion: 3, previousSpecDigest: specificationSnapshot(next).digest };
    const futureBundle = sealPlan(future, f.policy, { ...f.preimage, specVersion: 3, specDigest: specificationSnapshot(future).digest });
    assert.throws(() => store.importPlan(encodeDraftPlanExchange(futureBundle), f.catalog), recordConflict);
    store.importPlan(encodeDraftPlanExchange(nextBundle), f.catalog);
    assert.throws(() => store.exportApprovedPlan(taskId, planDigest, trusted, then), /No current/);
    assert.throws(() => store.decide(taskId, planDigest, trusted, { ...command, id: 'APPROVAL-02', at: then }), /obsolete/);
    store.decide(taskId, nextBundle.plan.planDigest, trusted, { ...command, id: 'APPROVAL-02', at: then });
    assert.deepEqual(store.exportApprovedPlan(taskId, nextBundle.plan.planDigest, trusted, then), encodeDraftPlanExchange(nextBundle));
  } finally { s.remove(); }
});
test('reports are inert and correlated; conflict, gate/origin claims and mismatched evidence cannot overwrite records', () => {
  const s = sandbox();
  try {
    const { f, store } = s;
    const plan = f.bundle.plan;
    const { receipt, evidence } = deliveryFixture('backend');
    Object.assign(receipt, { taskId: plan.taskId, projectId: plan.projectId, specDigest: plan.specDigest,
      planDigest: plan.planDigest, policyDigest: plan.policy.digest, base: { ...plan.base } });
    Object.assign(evidence, { taskId: plan.taskId, projectId: plan.projectId, specDigest: plan.specDigest,
      planDigest: plan.planDigest, policyDigest: plan.policy.digest, base: { ...plan.base } });
    store.importPlan(s.bytes, f.catalog);
    assert.throws(() => store.importEvidence(encode(evidence)), /Missing reported receipt/);
    assert.throws(() => store.importReceipt(encode({ ...receipt, profileId: 'PROFILE-OTHER' })), recordConflict);
    assert.deepEqual(store.importReceipt(encode(receipt)), { id: receipt.runId, status: 'created', source: 'reported' });
    assert.equal(store.importReceipt(encode(receipt)).status, 'unchanged');
    assert.throws(() => store.importReceipt(encode({ ...receipt, status: 'failed' })), recordConflict);
    assert.throws(() => store.importEvidence(encode({ ...evidence, sourceClass: 'verified-runner' })), /Invalid delivery document/);
    assert.throws(() => store.importEvidence(encode({ ...evidence, gateId: 'GT-FALSE' })), recordConflict);
    assert.deepEqual(store.importEvidence(encode(evidence)), { id: evidence.id, status: 'created', source: 'reported' });
    assert.deepEqual(store.readReceipt(plan.taskId, receipt.runId), receipt);
    assert.deepEqual(store.readEvidence(plan.taskId, evidence.id), evidence);
    assert.deepEqual(readdirSync(s.authority), []); // no approval or execution on receipt import
    assert.throws(() => store.exportApprovedPlan(plan.taskId, plan.planDigest, { catalog: f.catalog, roster: f.roster }, then), /No current/);
  } finally { s.remove(); }
});
test('reject unsafe directory paths, unsafe modes, linked or oversized files without overwriting', () => {
  const s = sandbox();
  try {
    const { f, store, data, authority } = s;
    const { taskId, planDigest } = f.bundle.plan;
    const name = 'bundle.' + taskId + '.' + planDigest + '.json';
    const target = join(data, name);
    assert.throws(() => new PrivateDeliveryStore({ dataRoot: data, authorityRoot: data }), storeError);
    assert.throws(() => new PrivateDeliveryStore({ dataRoot: data, authorityRoot: authority, projectRoot: s.parent }), storeError);
    assert.throws(() => new PrivateDeliveryStore({ dataRoot: data + '/', authorityRoot: authority }), storeError);
    chmodSync(data, 0o755);
    assert.throws(() => store.importPlan(s.bytes, f.catalog), storeError);
    chmodSync(data, 0o700);
    const alias = join(s.parent, 'alias'); symlinkSync(data, alias);
    assert.throws(() => new PrivateDeliveryStore({ dataRoot: alias, authorityRoot: authority }), storeError);
    const outside = join(s.parent, 'control.txt');
    writeFileSync(outside, 'literal fixture', { mode: 0o600 });
    symlinkSync(outside, target);
    assert.throws(() => store.importPlan(s.bytes, f.catalog), storeError);
    assert.equal(readFileSync(outside, 'utf8'), 'literal fixture');
    rmSync(target); linkSync(outside, target);
    assert.throws(() => store.importPlan(s.bytes, f.catalog), storeError);
    assert.equal(readFileSync(outside, 'utf8'), 'literal fixture');
    rmSync(target);
    writeFileSync(target, Buffer.alloc(256*1024+1), { mode: 0o600 });
    assert.throws(() => store.importPlan(s.bytes, f.catalog), storeError);
    assert.equal(lstatSync(target).size, 256*1024+1);
    rmSync(target);
    store.importPlan(s.bytes, f.catalog);
    chmodSync(target, 0o644);
    assert.throws(() => store.readPlan(taskId, planDigest), storeError);
  } finally { s.remove(); }
});
test('stale lock, root replacement and journal sequence gaps require fail-closed recovery', () => {
  const s = sandbox();
  try {
    const { store, f, data, authority } = s;
    const { taskId, planDigest } = f.bundle.plan;
    const trusted = { catalog: f.catalog, roster: f.roster };
    const lock = join(authority, '.delivery-lock');
    mkdirSync(lock, { mode: 0o700 });
    assert.throws(() => store.importPlan(s.bytes, f.catalog), /busy/);
    assert.deepEqual(readdirSync(data), []);
    rmSync(lock, { recursive: true });
    store.importPlan(s.bytes, f.catalog);
    store.decide(taskId, planDigest, trusted, command);
    store.decide(taskId, planDigest, trusted, { ...command, id: 'APPROVAL-02', at: then, decision: 'revoked' });
    const names = readdirSync(authority).sort();
    rmSync(join(authority, names[0]));
    assert.throws(() => store.exportApprovedPlan(taskId, planDigest, trusted, then), recordConflict);
    renameSync(data, join(s.parent, 'original'));
    mkdirSync(data, { mode: 0o700 });
    assert.throws(() => store.readPlan(taskId, planDigest), storeError);
  } finally { s.remove(); }
});
test('changed plan invalidates previous selection even with same spec; bad inputs never create records', () => {
  const s = sandbox();
  try {
    const { f, store } = s;
    const { taskId, planDigest } = f.bundle.plan;
    const trusted = { catalog: f.catalog, roster: f.roster };
    assert.throws(() => store.importPlan(Buffer.from('{"schemaVersion":1,"schemaVersion":1}'), f.catalog), /Invalid delivery JSON/);
    assert.throws(() => store.importPlan(Buffer.alloc(256*1024+1), f.catalog), /Invalid delivery JSON/);
    assert.equal(readdirSync(s.data).length, 0);
    store.importPlan(s.bytes, f.catalog);
    store.decide(taskId, planDigest, trusted, command);
    const newPolicy = { ...f.policy, revision: 2 };
    const plan = sealPlan(f.spec, newPolicy, { ...f.preimage,
      policy: { ...f.preimage.policy, revision: 2, digest: policySnapshot(newPolicy).digest } });
    const badPolicy = { ...f.policy, scope: { ...f.policy.scope, approvedSensitivePrefixes: [] } };
    const changedPolicy = sealPlan(f.spec, badPolicy, { ...f.preimage,
      policy: { ...f.preimage.policy, digest: policySnapshot(badPolicy).digest } });
    assert.throws(() => store.importPlan(encodeDraftPlanExchange(changedPolicy), f.catalog), recordConflict);
    store.importPlan(encodeDraftPlanExchange(plan), f.catalog);
    assert.throws(() => store.exportApprovedPlan(taskId, planDigest, trusted, then), /No current/);
    store.decide(taskId, plan.plan.planDigest, trusted, { ...command, id: 'APPROVAL-02', at: then });
    assert.throws(() => store.exportApprovedPlan(taskId, planDigest, trusted, then), /No current/);
    assert.throws(() => store.decide(taskId, planDigest, trusted, { ...command, id: 'APPROVAL-03', at: then }), /obsolete/);
    const narrowed = sealPlan(f.spec, newPolicy, { ...f.preimage,
      policy: { ...f.preimage.policy, revision: 2, digest: policySnapshot(newPolicy).digest },
      scope: { ...f.preimage.scope, excludedPrefixes: ['src/private', 'src/config'] } });
    store.importPlan(encodeDraftPlanExchange(narrowed), f.catalog);
    store.decide(taskId, narrowed.plan.planDigest, trusted, { ...command, id: 'APPROVAL-03', at: then });
    assert.throws(() => store.exportApprovedPlan(taskId, plan.plan.planDigest, trusted, then), /No current/);
    assert.deepEqual(store.exportApprovedPlan(taskId, narrowed.plan.planDigest, trusted, then), encodeDraftPlanExchange(narrowed));
  } finally { s.remove(); }
});
