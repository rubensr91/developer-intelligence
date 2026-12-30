import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { summarizeCiTiming } from './delivery/ci-timing';

const time = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();
const job = (id: number, start: number, end: number) => ({
  jobId: id, runAttempt: 1, status: 'completed', conclusion: 'success',
  createdAt: time(0), startedAt: time(start), completedAt: time(end),
});
const fixture = () => ({ schemaVersion: 1, runId: 7, runAttempt: 1, inventoryCoverage: 'complete',
  link: { issue: null, pr: null, headSha: null }, jobs: [job(1, 1, 5), job(2, 2, 6)], billing: null });

test('CI timing separates queue, summed job duration, parallel wall and declared billing', () => {
  const f = fixture();
  f.jobs.push(structuredClone(f.jobs[0]));
  const r = summarizeCiTiming(f);
  assert.equal(r.jobs.unique, 2);
  assert.equal(r.jobs.duplicateRows, 1);
  assert.equal(r.queueMs.knownSubtotal, 3000);
  assert.equal(r.queueMs.completeTotal, 3000);
  assert.equal(r.jobElapsedMs.knownSubtotal, 8000);
  assert.equal(r.jobElapsedMs.completeTotal, 8000);
  assert.equal(r.concurrentJobWallMs, 5000);
  assert.equal(r.firstJobCreatedToLastCompletedMs, 6000);
  assert.equal(r.billing.billedMs, null);
  assert.equal(r.executionAuthorized, false);
  assert.equal(r.trust, 'caller-declared-unverified');
});

test('incomplete inventory and unfinished jobs keep totals unknown, not zero', () => {
  const f = { ...fixture(), inventoryCoverage: 'partial',
    jobs: [...fixture().jobs, { ...job(3, 3, 4), status: 'in_progress', conclusion: null, completedAt: null }] };
  const r = summarizeCiTiming(f);
  assert.equal(r.jobs.unique, 3);
  assert.equal(r.jobElapsedMs.knownSubtotal, 8000);
  assert.equal(r.jobElapsedMs.completeTotal, null);
  assert.equal(r.concurrentJobWallMs, null);
  assert.equal(r.firstJobCreatedToLastCompletedMs, null);
  const empty = summarizeCiTiming({ ...fixture(), jobs: [] });
  assert.equal(empty.queueMs.knownSubtotal, null);
  assert.equal(empty.queueMs.completeTotal, null);
  const zero = summarizeCiTiming({ ...fixture(), jobs: [job(1, 0, 0)] });
  assert.equal(zero.queueMs.completeTotal, 0);
  assert.equal(zero.jobElapsedMs.completeTotal, 0);
  assert.equal(zero.concurrentJobWallMs, 0);
});

test('conflicts, wrong run attempt, invalid chronology and unsupported fields fail closed', () => {
  const conflict = fixture();
  conflict.jobs.push({ ...conflict.jobs[0], completedAt: time(6) });
  assert.throws(() => summarizeCiTiming(conflict));
  const attempt = fixture();
  attempt.jobs[0].runAttempt = 2;
  assert.throws(() => summarizeCiTiming(attempt));
  const chronology = fixture();
  chronology.jobs[0].completedAt = time(0);
  assert.throws(() => summarizeCiTiming(chronology));
  assert.throws(() => summarizeCiTiming({ ...fixture(), prompt: 'private-marker' }));
});

test('billing remains a separate explicit declaration and CLI does not echo invalid payload', () => {
  const withBilling = { ...fixture(), billing: { billedMs: 120000, proofRef: 'REF-BILLING' } };
  assert.equal(summarizeCiTiming(withBilling).billing.billedMs, 120000);
  assert.equal(summarizeCiTiming({ ...fixture(), billing: { billedMs: 0, proofRef: 'REF-BILLING' } }).billing.billedMs, 0);
  const run = (input: unknown) => spawnSync(process.execPath, ['--import', 'tsx', join(__dirname, 'delivery-cli.ts'), 'ci-timing'],
    { input: JSON.stringify(input), encoding: 'utf8' });
  const result = run(fixture());
  assert.equal(result.status, 0);
  assert.equal(JSON.parse(result.stdout).jobElapsedMs.completeTotal, 8000);
  const rejected = run({ ...fixture(), prompt: 'private-marker' });
  assert.notEqual(rejected.status, 0);
  assert.doesNotMatch(rejected.stdout + rejected.stderr, /private-marker/);
});
