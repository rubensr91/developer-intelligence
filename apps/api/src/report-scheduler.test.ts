import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { periods, runReportTick, schedulerConfig } from './report-scheduler';

const time = (date: string) => Date.parse(date);
const noFetch: typeof fetch = async () => { throw new Error('unexpected network'); };
const envFor = (path: string) => ({
  REPORT_SCHEDULER_ENABLED: 'true', REPORT_STATE_DIR: path, REPORT_RADAR_SOURCES: 'angular-releases',
  REPORT_DAILY_UTC: '07:00', REPORT_WEEKLY_UTC: '1@08:00', REPORT_RETRY_MINUTES: '15', REPORT_MAX_ATTEMPTS: '3',
  // These must have no effect on scheduler.
  AI_PROVIDER: 'openai', OPENAI_API_KEY: 'example-credential', RADAR_SOURCES: 'none',
});
const response = (tag = 'example') => new Response(JSON.stringify([{
  draft: false, prerelease: false, html_url: `https://github.com/angular/angular/releases/tag/${tag}?ignored=synthetic`,
  published_at: '2026-01-01T00:00:00Z', tag_name: tag, name: 'Release ![[private]] #tag',
}]), { status: 200 });
async function withStore(fn: (path: string, dir: string) => Promise<void>) {
  const path = await mkdtemp(join(await realpath(tmpdir()), 'di-report-test-'));
  try { await fn(path, join(path, 'di-scheduler-v1')); } finally { await rm(path, { recursive: true, force: true }); }
}

test('scheduler config defaults disabled and requires explicit catalog, absolute path and bounded UTC schedule', () => {
  assert.equal(schedulerConfig({}), null);
  const env = envFor('/tmp/example');
  assert.equal(schedulerConfig(env)!.daily, 420);
  for (const change of [
    { REPORT_SCHEDULER_ENABLED: 'yes' }, { REPORT_RADAR_SOURCES: '' }, { REPORT_RADAR_SOURCES: 'none' },
    { REPORT_RADAR_SOURCES: 'angular-releases,angular-releases' }, { REPORT_RADAR_SOURCES: 'https://evil.example' },
    { REPORT_STATE_DIR: '../private' }, { REPORT_STATE_DIR: '/tmp/../home' }, { REPORT_DAILY_UTC: '24:00' },
    { REPORT_WEEKLY_UTC: '0@08:00' }, { REPORT_RETRY_MINUTES: '0' }, { REPORT_MAX_ATTEMPTS: '6' },
  ]) assert.throws(() => schedulerConfig({ ...env, ...change }), /Invalid/);
});

test('UTC period boundaries, latest due week, custom weekday and no daylight-saving shift', () => {
  const config = schedulerConfig(envFor('/tmp/example'))!;
  const before = periods(time('2026-01-05T06:59:59Z'), config);
  assert.equal(before.dailyDue, false);
  assert.equal(before.weekEnd, '2025-12-29');
  const atDaily = periods(time('2026-01-05T07:00:00Z'), config);
  assert.equal(atDaily.dailyDue, true);
  assert.equal(atDaily.weekEnd, '2025-12-29');
  const atWeek = periods(time('2026-01-05T08:00:00Z'), config);
  assert.deepEqual(atWeek.days, ['2025-12-29','2025-12-30','2025-12-31','2026-01-01','2026-01-02','2026-01-03','2026-01-04']);
  assert.equal(periods(time('2026-01-08T22:00:00Z'), config).weekEnd, '2026-01-05');
  const sunday = schedulerConfig({ ...envFor('/tmp/example'), REPORT_WEEKLY_UTC: '7@09:30' })!;
  assert.equal(periods(time('2026-03-29T09:30:00Z'), sunday).weekEnd, '2026-03-29');
});

test('disabled and preview do not touch files or fetch, then scheduled tick fetches once and persists immutable reports', async () => {
  await withStore(async (path, dir) => {
    const env = envFor(path);
    let calls = 0;
    const fetcher: typeof fetch = async (input, init) => {
      calls++;
      assert.equal(String(input), 'https://api.github.com/repos/angular/angular/releases?per_page=5');
      assert.equal(init?.redirect, 'error');
      return response();
    };
    assert.deepEqual(await runReportTick(['--execute'], {}, { fetcher }), { status: 'disabled' });
    assert.deepEqual(await runReportTick([], env, { fetcher }), { status: 'preview' });
    assert.deepEqual(await readdir(path), []);
    const before = await runReportTick(['--execute'], env, { now: time('2026-01-04T06:59:00Z'), fetcher });
    assert.equal(before.status === 'completed' && before.daily, 'not-due');
    assert.equal(calls, 0);
    const now = time('2026-01-04T07:00:00Z');
    const first = await runReportTick(['--execute'], env, { now, fetcher });
    assert.equal(first.status === 'completed' && first.daily, 'created');
    assert.equal(calls, 1);
    const note = await readFile(join(dir, 'daily-2026-01-04.md'), 'utf8');
    assert.match(note, /Elementos observados: 1/);
    assert.doesNotMatch(note, /!\[\[|#tag|ignored=|example-credential/);
    const repeat = await runReportTick(['--execute'], env, { now: now + 60_000, fetcher });
    assert.equal(repeat.status === 'completed' && repeat.daily, 'already-reported');
    assert.equal(calls, 1);
    assert.equal(await readFile(join(dir, 'daily-2026-01-04.md'), 'utf8'), note);
    assert.ok(!(await readdir(dir)).some(name => name.startsWith('.')));
  });
});

test('unavailable sources retry on later ticks after backoff, persist attempts across runs and cap retries', async () => {
  await withStore(async (path, dir) => {
    const env = envFor(path);
    let calls = 0;
    const fetcher: typeof fetch = async () => { calls++; return new Response('synthetic unavailable', { status: 503 }); };
    const tick = (date: string) => runReportTick(['--execute'], env, { now: time(date), fetcher });
    const first = await tick('2026-01-05T07:00:00Z');
    assert.equal(first.status === 'completed' && first.daily, 'retry-scheduled');
    assert.equal(first.status === 'completed' && first.nextRetryAt, '2026-01-05T07:15:00.000Z');
    await tick('2026-01-05T07:14:59Z');
    assert.equal(calls, 1);
    await tick('2026-01-05T07:15:00Z');
    const last = await tick('2026-01-05T07:30:00Z');
    assert.equal(last.status === 'completed' && last.daily, 'exhausted');
    assert.equal(calls, 3);
    const note = await readFile(join(dir, 'daily-2026-01-05.md'), 'utf8');
    assert.match(note, /Fuentes no disponibles/);
    assert.doesNotMatch(note, /synthetic unavailable/);
    await tick('2026-01-05T10:00:00Z');
    assert.equal(calls, 3);
    assert.equal((await readdir(dir)).filter(name => name.startsWith('attempt-2026-01-05')).length, 3);
  });
});

test('partial observations are final with visible coverage; weekly deduplicates observed articles and does not fetch again', async () => {
  await withStore(async (path, dir) => {
    const env = { ...envFor(path), REPORT_RADAR_SOURCES: 'angular-releases,typescript-releases' };
    let calls = 0;
    const fetcher: typeof fetch = async input => {
      calls++;
      return String(input).includes('angular/angular') ? response() : new Response('', { status: 503 });
    };
    for (const day of ['2026-01-03','2026-01-04']) {
      const result = await runReportTick(['--execute'], env, { now: time(day + 'T09:00:00Z'), fetcher });
      assert.equal(result.status === 'completed' && result.daily, 'partial');
      assert.match(await readFile(join(dir, `daily-${day}.md`), 'utf8'), /Fuentes fallidas: 1/);
    }
    const beforeWeek = calls;
    const weeklyOnlyEnv = { ...env, REPORT_DAILY_UTC: '09:00' };
    const week = await runReportTick(['--execute'], weeklyOnlyEnv, { now: time('2026-01-05T08:00:00Z'), fetcher });
    assert.equal(week.status === 'completed' && week.weekly, 'created');
    assert.equal(calls, beforeWeek);
    const note = await readFile(join(dir, 'weekly-before-2026-01-05.md'), 'utf8');
    assert.match(note, /Días con consulta válida: 2\/7 \(parciales: 2\)/);
    assert.match(note, /Elementos únicos observados: 1/);
    assert.match(note, /2026-01-02: sin datos/);
    assert.equal((note.match(/https:\/\/github\.com/g) ?? []).length, 1);
    const repeated = await runReportTick(['--execute'], weeklyOnlyEnv, { now: time('2026-01-05T08:01:00Z'), fetcher });
    assert.equal(repeated.status === 'completed' && repeated.weekly, 'already-reported');
    assert.equal(calls, beforeWeek);
  });
});

test('crash reservation is counted, lock prevents overlap, and successful snapshot repairs missing Markdown without refetch', async () => {
  await withStore(async (path, dir) => {
    const env = envFor(path);
    await mkdir(dir, { mode: 0o700 });
    await writeFile(join(dir, 'attempt-2026-01-05-1.json'), JSON.stringify({ version: 1, attempt: 1, startedAt: '2026-01-05T07:00:00.000Z' }));
    await mkdir(join(dir, '.lock'));
    assert.deepEqual(await runReportTick(['--execute'], env, { now: time('2026-01-05T07:15:00Z'), fetcher: noFetch }), { status: 'busy' });
    await rm(join(dir, '.lock'), { recursive: true });
    const wait = await runReportTick(['--execute'], env, { now: time('2026-01-05T07:01:00Z'), fetcher: noFetch });
    assert.equal(wait.status === 'completed' && wait.attempts, 1);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let started!: () => void;
    const fetching = new Promise<void>(resolve => { started = resolve; });
    const first = runReportTick(['--execute'], env, { now: time('2026-01-05T07:15:00Z'), fetcher: async () => { started(); await gate; return response(); } });
    await fetching;
    try {
      assert.deepEqual(await runReportTick(['--execute'], env, { now: time('2026-01-05T07:15:00Z'), fetcher: noFetch }), { status: 'busy' });
    } finally { release(); }
    const done = await first;
    assert.equal(done.status === 'completed' && done.attempts, 2);
    await rm(join(dir, 'daily-2026-01-05.md'));
    const repaired = await runReportTick(['--execute'], env, { now: time('2026-01-05T07:16:00Z'), fetcher: noFetch });
    assert.equal(repaired.status === 'completed' && repaired.daily, 'already-reported');
    assert.match(await readFile(join(dir, 'daily-2026-01-05.md'), 'utf8'), /Elementos observados: 1/);
  });
});

test('unsafe directories, symlink destinations and conflicts fail without overwriting user files', async () => {
  await withStore(async (path, dir) => {
    const outside = join(path, 'outside');
    await mkdir(outside, { mode: 0o700 });
    await symlink(outside, dir, 'dir');
    await assert.rejects(runReportTick(['--execute'], envFor(path), { fetcher: noFetch }), /Invalid/);
    assert.deepEqual(await readdir(outside), []);
    await rm(dir); await mkdir(dir, { mode: 0o700 });
    const personal = join(outside, 'personal.md'); await writeFile(personal, 'private note');
    await symlink(personal, join(dir, 'daily-2026-01-05.json'));
    await assert.rejects(runReportTick(['--execute'], envFor(path), { now: time('2026-01-05T07:00:00Z'), fetcher: noFetch }), /Invalid/);
    assert.equal(await readFile(personal, 'utf8'), 'private note');
  });
});

test('real CLI reports disabled, busy and invalid configuration without contacting external sources', async () => {
  await withStore(async (path, dir) => {
    const cli = (env: NodeJS.ProcessEnv, args: string[] = []) => spawnSync(process.execPath, ['--import', 'tsx', 'src/report-cli.ts', ...args], { cwd: join(__dirname, '..'), env: { ...process.env, ...env }, encoding: 'utf8' });
    const disabled = cli({ REPORT_SCHEDULER_ENABLED: 'false' }, ['--execute']);
    assert.equal(disabled.status, 0); assert.deepEqual(JSON.parse(disabled.stdout), { status: 'disabled' });
    await mkdir(dir, { mode: 0o700 }); await mkdir(join(dir, '.lock'));
    const busy = cli(envFor(path), ['--execute']);
    assert.equal(busy.status, 0); assert.deepEqual(JSON.parse(busy.stdout), { status: 'busy' });
    const error = cli({ ...envFor(path), REPORT_RADAR_SOURCES: 'invalid' }, ['--execute']);
    assert.equal(error.status, 1);
    assert.doesNotMatch(error.stderr, /di-report-test|example-credential|invalid/);
  });
});

test('RSS with the full bounded category list and new approved catalog selection work without mixing weekly history', async () => {
  await withStore(async (path, dir) => {
    const categories = Array.from({ length: 20 }, (_, i) => `<category>Example ${i}</category>`).join('');
    const rssEnv = { ...envFor(path), REPORT_RADAR_SOURCES: 'python-blog' };
    const rssFetcher: typeof fetch = async input => {
      assert.equal(String(input), 'https://blog.python.org/rss.xml');
      return new Response(`<rss version="2.0"><channel><title>Example</title><item><title>Example article</title><link>https://blog.python.org/2026/01/example.html</link><pubDate>Sat, 03 Jan 2026 10:00:00 GMT</pubDate>${categories}</item></channel></rss>`);
    };
    const result = await runReportTick(['--execute'], rssEnv, { now: time('2026-01-03T11:00:00Z'), fetcher: rssFetcher });
    assert.equal(result.status === 'completed' && result.daily, 'created');
    const data = JSON.parse(await readFile(join(dir, 'daily-2026-01-03.json'), 'utf8'));
    assert.equal(data.items[0].categories.length, 20);
    const changed = await runReportTick(['--execute'], { ...envFor(path), REPORT_DAILY_UTC: '09:00' }, { now: time('2026-01-05T08:00:00Z'), fetcher: noFetch });
    assert.equal(changed.status === 'completed' && changed.weeklyObservedDays, 0);
    const week = await readFile(join(dir, 'weekly-before-2026-01-05.md'), 'utf8');
    assert.doesNotMatch(week, /Example article|blog.python.org/);
    assert.match(week, /2026-01-03: sin datos/);
  });
});
