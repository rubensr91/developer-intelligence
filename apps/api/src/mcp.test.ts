import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, symlink, chmod, link, unlink, readdir, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { analyzeSkills } from './skills-service';
import { prepareLearningPlan, decodeLearningPlan, learningPlanView } from './mcp/learning';
import { reportView, validDate } from './mcp/reports';
import { readPrivateSnapshot, privateDirectory } from './mcp/private-read';
import { createReadOnlyMcp } from './mcp/server';
import { runReportTick } from './report-scheduler';

const cli = join(__dirname, 'mcp-cli.ts');
const date = '2026-01-05';
const checkedAt = `${date}T08:00:00.000Z`;
const synthetic = () => ({ status: 'partial', checkedAt, ...analyzeSkills([
  { id: 'example-1', title: 'Private synthetic evidence', source: 'lever:demo@global', url: 'https://jobs.lever.co/demo/example-1', requirements: ['Docker and TypeScript'] },
  { id: 'example-2', title: 'Second synthetic evidence', source: 'lever:demo@global', url: 'https://jobs.lever.co/demo/example-2', requirements: ['Docker and Java'] },
], new Set(['typescript'])) });
async function withStore(fn: (root: string, report: string, plan: string) => Promise<void>) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'di-mcp-test-'));
  const report = join(root, 'reports'), plan = join(root, 'plan');
  try { await mkdir(report, { mode: 0o700 }); await mkdir(plan, { mode: 0o700 }); await fn(root, report, plan); }
  finally { await rm(root, { recursive: true, force: true }); }
}
const writePlan = async (plan: string) => writeFile(join(plan, 'learning-plan.json'), JSON.stringify(prepareLearningPlan(synthetic())), { mode: 0o600 });
async function tick(report: string, day: string, sources = 'angular-releases') {
  const result = await runReportTick(['--execute'], { REPORT_SCHEDULER_ENABLED: 'true', REPORT_STATE_DIR: report, REPORT_RADAR_SOURCES: sources }, {
    now: Date.parse(`${day}T08:30:00Z`), fetcher: async input => String(input).includes('angular/angular')
      ? new Response(JSON.stringify([{ draft: false, prerelease: false, html_url: 'https://github.com/angular/angular/releases/tag/example?discard=example', published_at: '2026-01-01T00:00:00Z', tag_name: 'example', name: 'Synthetic release <b>example</b>' }]))
      : new Response('', { status: 503 }),
  });
  assert.equal(result.status, 'completed');
}
function runCli(args: string[], input = '', env: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, ['--import', 'tsx', cli, ...args], { input, encoding: 'utf8', env: { PATH: process.env.PATH, ...env }, timeout: 10000 });
}

test('learning snapshot projects only taxonomy and observed counts from actual skill analyzer output', () => {
  const original = { ...synthetic(), profile: 'private-example', failedSources: ['private-source'] };
  const plan = prepareLearningPlan(original);
  assert.equal(plan.status, 'partial');
  assert.equal(plan.jobsWithRequirements, 2);
  assert.deepEqual(plan.items.map(x => [x.id, x.recommendation, x.jobCount]), [['docker','review',2],['java','review',1],['typescript','maintain',1]]);
  assert.doesNotMatch(JSON.stringify(plan), /private|evidence|https|source|profile/i);
  const view = learningPlanView(plan, 1);
  assert.equal(view.items[0].frequency, 1);
  assert.equal(view.recommendationCount, 3);
  assert.ok(view.items[0].suggestedSteps.length);
  const disabled = prepareLearningPlan({ status: 'not-configured', items: [] });
  assert.equal(disabled.checkedAt, null);
  assert.deepEqual(disabled.items, []);
  const unavailable = prepareLearningPlan({ status: 'unavailable', checkedAt, ...analyzeSkills([], new Set()) });
  assert.equal(unavailable.status, 'unavailable');
  assert.deepEqual(learningPlanView(unavailable, 5).items, []);
});

test('learning validation rejects unknown IDs, inconsistent counts, arbitrary fields, duplicates and versions', () => {
  const plan = prepareLearningPlan(synthetic());
  for (const bad of [
    { ...plan, version: 2 }, { ...plan, items: [{ ...plan.items[0], id: 'private-value' }] },
    { ...plan, items: [...plan.items, plan.items[0]] }, { ...plan, jobsWithRequirements: 0 },
    { ...plan, items: [{ ...plan.items[0], jobCount: 3 }] }, { ...plan, items: [] },
    { ...plan, items: [{ ...plan.items[0], evidence: ['private'] }] }, { ...plan, path: '/private/example' },
    { ...plan, status: 'unavailable' }, { ...plan, checkedAt: '2026-01-35' },
    { ...plan, items: [{ ...plan.items[0], jobCount: 1.5 }] },
  ]) assert.throws(() => decodeLearningPlan(bad), /^Error: Invalid learning plan snapshot$/);
  assert.throws(() => prepareLearningPlan({ ...synthetic(), items: [{ ...synthetic().items[0], inProfile: true }] }), /Invalid/);
});

test('MCP disabled by default, explicit independent directory grants required, no repo or permissive directories', async () => {
  await withStore(async (root, report, plan) => {
    for (const env of [{}, { DI_MCP_ENABLED: 'true' }, { DI_MCP_PLAN_DIR: plan }, { DI_MCP_ENABLED: 'true', DI_MCP_PLAN_DIR: '.' },
      { DI_MCP_ENABLED: 'true', DI_MCP_PLAN_DIR: join(__dirname, '..', '..') },
      { DI_MCP_ENABLED: 'true', DI_MCP_REPORT_DIR: report }]) await assert.rejects(createReadOnlyMcp(env));
    await chmod(plan, 0o755);
    await assert.rejects(createReadOnlyMcp({ DI_MCP_ENABLED: 'true', DI_MCP_PLAN_DIR: plan }));
    await chmod(plan, 0o700);
    const alias = join(root, 'alias'); await symlink(plan, alias);
    await assert.rejects(privateDirectory(alias));
    assert.deepEqual(await readdir(report), []);
  });
});

test('private readers reject symlink, hardlink, public file, oversized and noncanonical paths', async () => {
  await withStore(async (root, _report, plan) => {
    const path = join(plan, 'learning-plan.json'), other = join(root, 'example.json');
    assert.equal(await readPrivateSnapshot(plan, 'learning-plan.json'), null);
    await assert.rejects(readPrivateSnapshot(plan, '../example.json'));
    await writeFile(other, '{}', { mode: 0o600 });
    await symlink(other, path); await assert.rejects(readPrivateSnapshot(plan, 'learning-plan.json')); await unlink(path);
    await link(other, path); await assert.rejects(readPrivateSnapshot(plan, 'learning-plan.json')); await unlink(path);
    await writeFile(path, '{}', { mode: 0o644 }); await assert.rejects(readPrivateSnapshot(plan, 'learning-plan.json'));
    await chmod(path, 0o600); await writeFile(path, ' '.repeat(256 * 1024 + 1)); await assert.rejects(readPrivateSnapshot(plan, 'learning-plan.json'));
    await writeFile(path, Buffer.from([0xff])); await assert.rejects(readPrivateSnapshot(plan, 'learning-plan.json'));
    await writeFile(path, '{}'); assert.equal(await readPrivateSnapshot(plan, 'learning-plan.json'), '{}');
  });
});

test('reports consume actual scheduler JSON, indicate missing/partial/incompatible days and deduplicate, never read Markdown', async () => {
  await withStore(async (_root, report) => {
    await tick(report, '2026-01-01', 'angular-releases,typescript-releases');
    await tick(report, '2026-01-02');
    await tick(report, '2026-01-03');
    const dir = join(report, 'di-scheduler-v1');
    const before = await readdir(dir);
    const daily = await reportView(dir, 'daily', '2026-01-01', 5);
    assert.equal(daily.status, 'partial');
    assert.equal(daily.uniqueItems, 1);
    assert.equal(daily.coverage[0].failedSources.length, 1);
    assert.doesNotMatch(JSON.stringify(daily), /discard=|<b>/);
    const week = await reportView(dir, 'weekly', date, 5);
    assert.equal(week.status, 'partial');
    assert.equal(week.uniqueItems, 1);
    assert.deepEqual(week.coverage.map(x => x.status), ['missing','missing','missing','incompatible','ok','ok','missing']);
    assert.equal((await reportView(dir, 'daily', date, 5)).status, 'missing');
    for (const invalid of ['../learning-plan','2026-02-29','2026-01-99','2026-1-01']) assert.equal(validDate(invalid), false);
    assert.equal(validDate('2028-02-29'), true);
    await assert.rejects(reportView(dir, 'daily', '../example', 1));
    assert.deepEqual(await readdir(dir), before);
  });
});

test('CLI requires explicit serve mode; prepare stdin yields minimal validated snapshot and redacted errors', () => {
  const disabled = runCli(['--serve']);
  assert.equal(disabled.status, 1); assert.equal(disabled.stdout, ''); assert.match(disabled.stderr, /disabled/);
  const result = runCli(['--prepare-learning-plan'], JSON.stringify(synthetic()));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), prepareLearningPlan(synthetic()));
  const malformed = runCli(['--prepare-learning-plan'], '{"private-example":bad}');
  assert.equal(malformed.status, 1); assert.equal(malformed.stdout, ''); assert.doesNotMatch(malformed.stderr, /private-example/);
  assert.equal(runCli(['--prepare-learning-plan'], ' '.repeat(256 * 1024 + 1)).status, 1);
});

async function openClient(env: Record<string, string>) {
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', 'tsx', cli, '--serve'], env, stderr: 'pipe' });
  const client = new Client({ name: 'synthetic-integration-test', version: '1.0.0' });
  try { await client.connect(transport, { timeout: 10000 }); return client; }
  catch (error) { await transport.close(); throw error; }
}

test('real MCP stdio handshake, discovery and tools read only scoped snapshots, reject path injection and invalid files', { timeout: 20000 }, async () => {
  await withStore(async (_root, report, plan) => {
    await tick(report, date); await writePlan(plan);
    const file = join(plan, 'learning-plan.json'), original = await readFile(file, 'utf8');
    const client = await openClient({ DI_MCP_ENABLED: 'true', DI_MCP_REPORT_DIR: report, DI_MCP_PLAN_DIR: plan });
    try {
      const available = (await client.listTools()).tools;
      assert.deepEqual(available.map(t => t.name).sort(), ['learning_plan','radar_report']);
      assert.ok(available.every(t => t.annotations?.readOnlyHint && t.annotations?.destructiveHint === false));
      const daily = await client.callTool({ name: 'radar_report', arguments: { kind: 'daily', date } });
      assert.equal(daily.isError, undefined); assert.equal((daily.structuredContent as Record<string, unknown> | undefined)?.status, 'ok');
      const planResult = await client.callTool({ name: 'learning_plan', arguments: { limit: 1 } });
      assert.equal(planResult.isError, undefined); assert.match(JSON.stringify(planResult), /docker/); assert.doesNotMatch(JSON.stringify(planResult), /synthetic evidence|jobs.lever.co/);
      for (const request of [{ name: 'radar_report', arguments: { kind: 'daily', date: '../plan' } },
        { name: 'learning_plan', arguments: { path: '/etc/passwd' } }, { name: 'learning_plan', arguments: { limit: 21 } }, { name: 'merge', arguments: {} }]) {
        const rejected = await client.callTool(request).catch(() => ({ isError: true }));
        assert.equal(rejected.isError, true);
      }
      assert.equal(await readFile(file, 'utf8'), original);
      await writeFile(file, '{"private-example":bad}');
      const invalid = await client.callTool({ name: 'learning_plan', arguments: {} });
      assert.equal(invalid.isError, true); assert.doesNotMatch(JSON.stringify(invalid), /private-example|di-mcp-test/);
      await unlink(file);
      const missing = await client.callTool({ name: 'learning_plan', arguments: {} });
      assert.equal((missing.structuredContent as Record<string, unknown> | undefined)?.status, 'missing');
    } finally { await client.close(); }
    const scoped = await openClient({ DI_MCP_ENABLED: 'true', DI_MCP_PLAN_DIR: plan });
    try { assert.deepEqual((await scoped.listTools()).tools.map(x => x.name), ['learning_plan']); } finally { await scoped.close(); }
  });
});

test('historical taxonomy v1 snapshots remain readable; new v2 IDs cannot be relabeled as v1',()=>{
 const original=prepareLearningPlan(synthetic());assert.equal(original.taxonomyVersion,2);const old=decodeLearningPlan({...original,taxonomyVersion:1});assert.equal(old.taxonomyVersion,1);assert.deepEqual(old.items,original.items);
 const next=prepareLearningPlan({...synthetic(),...analyzeSkills([{id:'ai',source:'fixture',title:'Fixture',url:'https://example.invalid/ai',requirements:['Prompt engineering']}],new Set())});assert.equal(next.taxonomyVersion,2);assert.equal(next.items[0].id,'prompt-engineering');assert.throws(()=>decodeLearningPlan({...next,taxonomyVersion:1}),/Invalid/);
});
