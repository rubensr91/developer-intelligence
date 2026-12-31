import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { opencodeMetricsAdapter as adapter, importOpencodeTaskInventory } from './metrics/opencode';
import { weeklyObservedUsage } from './metrics/weekly-observed';

const uuid = (n: number) => '00000000-0000-0000-0000-' + String(n).padStart(12, '0');
const timestamp = (n: number) => '2026-01-01T00:00:' + String(n).padStart(2, '0') + '.000Z';
const task = uuid(1);
const base = (n: number, type: string, taskId = task, time = n) => ({
  version: 1, id: uuid(n), task: taskId, type, time: timestamp(time),
});
const start = { ...base(1, 'start'), project: 'project-' + 'a'.repeat(32), branch: 'branch-' + 'b'.repeat(32),
  session: 'session-' + 'c'.repeat(32), role: 'orquestador', model: 'desconocido' };
const finish = { ...base(4, 'finish'), outcome: 'completed' };
const native = { ...base(2, 'usage'), session: start.session, role: start.role,
  model: 'opencode-go/deepseek-v4.1-flash', source: 'native', kind: 'primary',
  input: 100, output: 40, reasoning: 10, cache_read: 20, cache_write: 5,
  cost: 0.001, list_cost: null, allowance: null, billing_source: 'unknown' };
const go = { ...native, ...base(3, 'usage'), source: 'go', cost: 0, list_cost: 0.001, allowance: 0.0007, billing_source: 'go-plus' };

async function temp(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'di-metrics-test-'));
  try { await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}
async function event(dir: string, value: Record<string, unknown>, mode = 0o600) {
  await writeFile(join(dir, value.id + '.json'), JSON.stringify(value), { mode });
}

test('inventory retains observed lifecycle events without attributing attempts or inferring acceptance', async () => {
  await temp(async dir => {
    const failedTask = uuid(10);
    for (const value of [
      start, native, go, finish,
      { ...base(5, 'retry'), session: start.session, role: start.role },
      { ...base(6, 'retry'), session: start.session, role: start.role },
      { ...base(7, 'review'), session: start.session, role: start.role, outcome: 'changes-requested' },
      { ...base(8, 'validation'), session: start.session, role: start.role, check: 'tests', outcome: 'failed' },
      { ...base(11, 'finish', failedTask), outcome: 'failed' },
    ]) await event(dir, value);
    const result = importOpencodeTaskInventory(dir);
    assert.deepEqual(result, importOpencodeTaskInventory(dir));
    assert.equal(result.coverage, 'partial');
    assert.equal(result.tasks.length, 2);
    const complete = result.tasks.find(x => x.metrics.outcome === 'completed')!;
    const failed = result.tasks.find(x => x.metrics.outcome === 'failed')!;
    assert.equal(complete.metrics.streams.length, 2);
    assert.equal(complete.activity.retries.observed, 2);
    assert.equal(complete.activity.retries.coverage, 'partial');
    assert.equal(complete.activity.reviews.changesRequested, 1);
    assert.equal(complete.activity.validations.failed, 1);
    assert.equal(complete.attempts, null);
    assert.equal(complete.acceptance, null);
    assert.equal(complete.ciWaitMs, null);
    assert.equal(failed.metrics.durationMs, null);
    assert.equal(failed.activity.retries.observed, 0);
    assert.equal(failed.activity.retries.coverage, 'partial');
    assert.doesNotMatch(JSON.stringify(result), /session-[a-f0-9]{32}|orquestador/);
  });
});

test('inventory CLI reads only explicitly selected private source and reports omitted records', async () => {
  await temp(async dir => {
    await event(dir, start);
    await event(dir, { ...native, ...base(5, 'usage'), prompt: 'private-marker' });
    const run = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', join(__dirname, 'metrics-cli.ts'), ...args], { encoding: 'utf8' });
    const result = run('--opencode-inventory', dir);
    assert.equal(result.status, 0);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.omittedEvents, 1);
    assert.equal(parsed.tasks[0].acceptance, null);
    assert.doesNotMatch(result.stdout, /private-marker|session-[a-f0-9]{32}/);
    const invalid = run('--opencode-inventory', 'relative');
    assert.notEqual(invalid.status, 0);
    assert.doesNotMatch(invalid.stderr, /relative/);
  });
});

test('schema v1 separates native and Go observations, avoids reasoning double count and retains real zero balance charge', async () => {
  await temp(async dir => {
    for (const value of [go, native, finish, start]) await event(dir, value);
    const before = await Promise.all((await readdir(dir)).sort().map(f => readFile(join(dir,f), 'utf8')));
    const result = adapter.import(dir);
    assert.deepEqual(result, adapter.import(dir));
    assert.deepEqual(result.adapter, { id: 'myopencode-events', version: 1 });
    assert.equal(result.schemaVersion, 1);
    assert.equal(result.coverage, 'partial');
    assert.equal(result.omittedEvents, 0);
    const row = result.tasks[0];
    assert.match(row.taskId, /^[0-9a-f]{64}$/);
    assert.notEqual(row.taskId, task);
    assert.equal(row.durationMs, 3000);
    assert.equal(row.outcome, 'completed');
    assert.equal(row.usageCoverage, 'partial');
    const [a,b] = row.streams;
    assert.equal(a.id, 'native');
    assert.equal(b.id, 'go');
    assert.equal(a.tokens.totalExcludingDoubleCount.observedValue, 165);
    assert.equal(b.tokens.totalExcludingDoubleCount.observedValue, 165);
    assert.equal(a.tokens.reasoningIncludedInOutput.observedValue, 10);
    assert.equal(a.money.estimatedCost.observedValue, .001);
    assert.equal(a.money.balanceCharge.observedValue, null);
    assert.equal(b.money.balanceCharge.observedValue, 0);
    assert.equal(b.money.listPrice.observedValue, .001);
    assert.equal(b.money.allowanceConsumption.observedValue, .0007);
    assert.equal(b.money.estimatedCost.observedValue, null);
    assert.equal(a.byModel[0].model, native.model);
    assert.equal(a.byModel[0].usage.tokens.totalExcludingDoubleCount.observedValue, 165);
    assert.doesNotMatch(JSON.stringify(result), /project-[a-f0-9]{32}|branch-[a-f0-9]{32}|session-[a-f0-9]{32}|orquestador/);
    assert.deepEqual(await Promise.all((await readdir(dir)).sort().map(f => readFile(join(dir,f), 'utf8'))), before);
  });
});

test('missing and ambiguous native zero values do not create a total; subtotal preserved; model grouping separate', async () => {
  await temp(async dir => {
    await event(dir, start);
    await event(dir, native);
    await event(dir, { ...native, ...base(5,'usage'), model: 'desconocido', input: null, cost: 0 });
    await event(dir, { ...go, ...base(6,'usage'), billing_source: 'byok', cost: 0.05, list_cost: null, allowance: null });
    const [row] = adapter.import(dir).tasks;
    const [a,b] = row.streams;
    assert.equal(row.finishedAt, null);
    assert.equal(row.durationMs, null);
    assert.equal(row.outcome, 'unknown');
    assert.deepEqual(a.tokens.totalExcludingDoubleCount,
      { knownSubtotal: 165, observedValue: null, knownObservations: 1, missingObservations: 1 });
    assert.deepEqual(a.money.estimatedCost,
      { knownSubtotal: .001, observedValue: null, knownObservations: 1, missingObservations: 1 });
    assert.equal(a.byModel.length, 2);
    assert.ok(a.byModel.some(x => x.model === null));
    assert.equal(b.money.balanceCharge.knownSubtotal, null);
    assert.equal(b.money.listPrice.observedValue, null);
  });
});

test('empty source, no usage, pruned start and bounded token overflow remain unknown', async () => {
  await temp(async dir => {
    assert.deepEqual(adapter.import(dir).tasks, []);
    await event(dir, start);
    const orphan = uuid(10);
    await event(dir, { ...native, ...base(11, 'usage', orphan), input: Number.MAX_SAFE_INTEGER });
    await event(dir, { ...native, ...base(12, 'usage', orphan), input: Number.MAX_SAFE_INTEGER });
    const rows = adapter.import(dir).tasks;
    const none = rows.find(row => row.usageCoverage === 'none')!;
    assert.equal(none.streams.length, 0);
    const row = rows.find(r => r.startedAt === null)!;
    assert.equal(row.outcome, 'unknown');
    assert.equal(row.durationMs, null);
    assert.equal(row.streams[0].tokens.uncachedInput.observedValue, null);
    assert.equal(row.streams[0].tokens.totalExcludingDoubleCount.observedValue, null);
  });
});

test('unknown fields, raw labels, unsupported versions, malformed and oversized bytes, permissions and symlinks are omitted without leaking', async () => {
  await temp(async dir => {
    await event(dir, start);
    await event(dir, { ...native, ...base(5,'usage'), prompt: 'private-marker' });
    await event(dir, { ...native, ...base(6,'usage'), model: 'private-marker' });
    await event(dir, { ...native, ...base(7,'usage'), version: 2 });
    await event(dir, { ...native, ...base(8,'usage'), cost: -1 });
    await event(dir, { ...native, ...base(9,'usage') }, 0o644);
    await writeFile(join(dir, uuid(10) + '.json'), '{private-marker', { mode: 0o600 });
    await writeFile(join(dir, uuid(11) + '.json'), 'x'.repeat(4097), { mode: 0o600 });
    await symlink(join(dir, start.id + '.json'), join(dir, uuid(12) + '.json'));
    await event(dir, { ...native, ...base(13, 'usage'), input: 2.5 });
    const result = adapter.import(dir);
    assert.equal(result.omittedEvents, 9);
    assert.equal(result.tasks[0].usageCoverage, 'none');
    assert.doesNotMatch(JSON.stringify(result), /private-marker/);
  });
});

test('explicit canonical private POSIX path required and directory symlink rejected', async () => {
  await temp(async dir => {
    const child = join(dir,'events');
    await mkdir(child,{mode:0o700});
    await symlink(child,join(dir,'alias'));
    assert.throws(() => adapter.import(join(dir,'alias')));
    assert.throws(() => adapter.import('relative'));
    assert.throws(() => adapter.import(child + '/..'));
    await chmod(child,0o755);
    assert.throws(() => adapter.import(child));
  });
});

test('CLI is preview-only by default and actual explicit invocation never writes or exposes source path', async () => {
  await temp(async dir => {
    const run = (...args: string[]) => spawnSync(process.execPath, ['--import','tsx',join(__dirname,'metrics-cli.ts'),...args], { encoding:'utf8' });
    const preview = run();
    assert.equal(preview.status, 0);
    assert.equal(JSON.parse(preview.stdout).status,'preview');
    await event(dir,start);
    await event(dir,native);
    const result = run('--opencode-events',dir);
    assert.equal(result.status,0,result.stderr);
    assert.deepEqual(JSON.parse(result.stdout),{ status:'ok',...adapter.import(dir) });
    assert.deepEqual((await readdir(dir)).sort(),[start.id + '.json', native.id + '.json'].sort());
    const failed = run('--opencode-events',join(dir,'private-marker'));
    assert.equal(failed.status,1);
    assert.equal(failed.stdout,'');
    assert.doesNotMatch(failed.stderr,/private-marker|di-metrics-test/);
  });
});

test('weekly observed cohort includes failures, keeps native and Go separate and never counts completed as accepted', async()=>{
  await temp(async dir=>{
    const failed=uuid(20),open=uuid(21),unknown=uuid(22),out=uuid(23);
    for(const v of [start,native,go,finish,
      {...base(5,'retry'),session:start.session,role:start.role},
      {...start,...base(20,'start',failed,6)},
      {...native,...base(7,'usage',failed,7),input:null},
      {...base(8,'finish',failed,8),outcome:'failed'},
      {...start,...base(21,'start',open,9)},
      {...native,...base(10,'usage',unknown,10)},
      {...base(11,'finish',out,11),time:'2026-01-03T00:00:00.000Z',outcome:'cancelled'},
      {...native,...base(12,'usage'),prompt:'private-marker'},
    ])await event(dir,v);
    const run=(...args:string[])=>spawnSync(process.execPath,['--import','tsx',join(__dirname,'metrics-cli.ts'),...args],{encoding:'utf8'});
    const r=run('--opencode-weekly',dir,'2026-01-03');assert.equal(r.status,0,r.stderr);const j=JSON.parse(r.stdout);
    assert.deepEqual(j.period,{start:'2025-12-27T00:00:00.000Z',end:'2026-01-03T00:00:00.000Z'});
    assert.equal(j.totalImportedTasks,5);assert.equal(j.ended.tasks,2);assert.equal(j.startedWithoutObservedFinish,1);assert.equal(j.unknownStartAndFinish,1);assert.equal(j.otherImportedTasks,1);assert.equal(j.omittedEvents,1);
    assert.equal(j.ended.duration.medianMs,2500);assert.equal(j.ended.observedActivity.retries,1);assert.equal(j.byOutcome.find((x:{outcome:string})=>x.outcome==='failed').tasks,1);
    const [n,g]=j.ended.streams;assert.equal(n.id,'native');assert.equal(n.taskStreams,2);assert.equal(n.tokens.knownSubtotal,165);assert.equal(n.tokens.unknownTaskStreams,1);assert.equal(n.tokens.completeTaskTotal,null);
    assert.equal(g.id,'go');assert.equal(g.taskStreams,1);assert.equal(g.withoutStream,1);assert.equal(g.money.balanceCharge.knownSubtotal,0);assert.equal(g.money.allowanceConsumption.knownSubtotal,0.0007);
    assert.equal(j.crossStreamTotal,null);assert.equal(j.acceptedTasks,null);assert.equal(j.actualCostSavings,null);assert.equal(j.modelCalls,0);assert.doesNotMatch(r.stdout,/private-marker|deepseek|session-|00000000-0000|taskId|byModel/);
    const empty=JSON.parse(run('--opencode-weekly',dir,'2026-05-01').stdout);assert.equal(empty.ended.tasks,0);assert.equal(empty.ended.duration.medianMs,null);assert.equal(empty.ended.streams[0].tokens.knownSubtotal,null);
    for(const arg of ['2026-02-31','2026-2-01','private-marker']){const bad=run('--opencode-weekly',dir,arg);assert.equal(bad.status,1);assert.equal(bad.stdout,'');assert.doesNotMatch(bad.stderr,/private-marker/);}
  });
});


test('weekly full-task cohort includes cancellation, crossing date boundary and safe aggregate overflow',async()=>{
 await temp(async dir=>{
  const a=uuid(30),b=uuid(31);
  for(const row of [
   {...start,...base(30,'start',a,1),time:'2025-12-01T00:00:00.000Z'},
   {...native,...base(32,'usage',a,2),time:'2025-12-01T00:00:01.000Z',input:Number.MAX_SAFE_INTEGER,output:0,reasoning:0,cache_read:0,cache_write:0},
   {...base(33,'finish',a,3),outcome:'cancelled'},
   {...start,...base(31,'start',b,4)},
   {...native,...base(34,'usage',b,5),input:1,output:0,reasoning:0,cache_read:0,cache_write:0},
   {...base(35,'finish',b,6),outcome:'blocked'},
  ])await event(dir,row);
  const report=weeklyObservedUsage(importOpencodeTaskInventory(dir),'2026-01-03');
  assert.equal(report.ended.tasks,2);assert.equal(report.byOutcome.find(x=>x.outcome==='cancelled')?.tasks,1);assert.equal(report.byOutcome.find(x=>x.outcome==='blocked')?.tasks,1);
  const nativeTotal=report.ended.streams[0].tokens;assert.equal(nativeTotal.knownTaskStreams,2);assert.equal(nativeTotal.knownObservations,2);assert.equal(nativeTotal.knownSubtotal,null);assert.equal(nativeTotal.aggregateOverflow,true);
  assert.equal(report.wholeTaskUsage,true);assert.equal(report.ended.duration.known,2);assert.equal(report.acceptedTasks,null);
 });
});
