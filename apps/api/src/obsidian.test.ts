import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { exportRadarNote, renderRadarNote, runObsidianExport } from './obsidian';
import { analyzeRadar } from './ai/service';
import { loadAiConfig } from './ai/config';
import type { AiResult } from './ai/service';

const config = loadAiConfig({
  AI_PROVIDER: 'openai', AI_MODEL: 'example-model', OPENAI_API_KEY: 'example-credential',
  AI_RADAR_SOURCES: 'angular-releases', AI_MAX_INPUT_TOKENS: '1024', AI_MAX_OUTPUT_TOKENS: '256',
  AI_MAX_COST_USD: '0.01', AI_INPUT_USD_PER_MILLION: '2', AI_OUTPUT_USD_PER_MILLION: '5',
})!;
async function fixture(): Promise<AiResult> {
  const result = await analyzeRadar(config, {
    async countInput() { return 200; },
    async generate() {
      return { state: 'ok', text: JSON.stringify({ items: [{ evidenceId: 'e1', summary: 'Revisión técnica.', priority: 'medium', nextStep: 'Revisar la fuente.' }] }),
        usage: { inputTokens: 200, outputTokens: 50, cachedInputTokens: null, cacheWriteTokens: null } };
    },
  }, {
    status: 'partial', checkedAt: '2026-01-01T12:00:00Z', failedSources: ['blog.python.org'],
    items: [{ title: 'Release de ejemplo', url: 'https://github.com/angular/angular/releases/tag/example', source: 'angular/angular', categories: ['frontend'], publishedAt: '2026-01-01T00:00:00Z' }],
  });
  assert.equal(result.status, 'ok');
  return result;
}
async function withVault(fn: (vault: string, outside: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'di-obsidian-test-'));
  const vault = join(dir, 'vault'), outside = join(dir, 'outside');
  await mkdir(vault); await mkdir(outside);
  try { await fn(vault, outside); } finally { await rm(dir, { recursive: true, force: true }); }
}
async function* stdin(value: unknown) { yield Buffer.from(JSON.stringify(value)); }

test('export actual validated synthetic AI result, deterministic note with source, partial caveat and metrics', async () => {
  const data = await fixture();
  const rendered = renderRadarNote(data);
  assert.match(rendered.name, /^di-radar-2026-01-01-[a-f0-9]{64}\.md$/);
  assert.match(rendered.content, /resultado parcial/);
  assert.match(rendered.content, /Tokens de entrada: 200/);
  assert.match(rendered.content, /Tokens de salida: 50/);
  assert.match(rendered.content, /0\.000650 USD/);
  assert.match(rendered.content, /https:\/\/github\.com\/angular\/angular\/releases\/tag\/example/);
  await withVault(async vault => {
    const first = await exportRadarNote(vault, data);
    assert.deepEqual(first, { status: 'created', note: 'AI Radar/' + rendered.name });
    const path = join(vault, first.note!);
    assert.equal(await readFile(path, 'utf8'), rendered.content);
    const mtime = (await stat(path)).mtimeMs;
    assert.deepEqual(await exportRadarNote(vault, data), { ...first, status: 'unchanged' });
    assert.equal((await stat(path)).mtimeMs, mtime);
    assert.deepEqual(await readdir(join(vault, 'AI Radar')), [rendered.name]);
  });
});

test('export preserves vault index and refuses conflicting user note without overwrite', async () => {
  await withVault(async vault => {
    const data = await fixture();
    const folder = join(vault, 'AI Radar');
    await mkdir(folder);
    const index = join(folder, 'Index.md'), collision = join(folder, renderRadarNote(data).name);
    await writeFile(index, '# Índice personal');
    await writeFile(collision, 'Nota personal');
    await assert.rejects(exportRadarNote(vault, data), /conflict/);
    assert.equal(await readFile(index, 'utf8'), '# Índice personal');
    assert.equal(await readFile(collision, 'utf8'), 'Nota personal');
    assert.deepEqual((await readdir(folder)).sort(), ['Index.md', renderRadarNote(data).name].sort());
  });
});

test('export refuses path traversal, relative path, symlink root, symlink folder and symlink destination', async () => {
  await withVault(async (vault, outside) => {
    const data = await fixture();
    await assert.rejects(exportRadarNote('relative', data), /Unsafe vault/);
    await assert.rejects(exportRadarNote(vault + '/../outside', data), /Unsafe vault/);
    await symlink(outside, join(vault, 'alias'), 'dir');
    await assert.rejects(exportRadarNote(join(vault, 'alias'), data), /Unsafe vault/);
    const folder = join(vault, 'AI Radar');
    await symlink(outside, folder, 'dir');
    await assert.rejects(exportRadarNote(vault, data), /Unsafe vault/);
    assert.deepEqual(await readdir(outside), []);
    await rm(folder); await mkdir(folder);
    const external = join(outside, 'private.md');
    await writeFile(external, 'do not alter');
    await symlink(external, join(folder, renderRadarNote(data).name));
    await assert.rejects(exportRadarNote(vault, data), /conflict/);
    assert.equal(await readFile(external, 'utf8'), 'do not alter');
  });
});

test('concurrent exporters publish exactly one note; no temporary files remain', async () => {
  await withVault(async vault => {
    const data = await fixture();
    const results = await Promise.all(Array.from({ length: 5 }, () => exportRadarNote(vault, data)));
    assert.equal(results.filter(r => r.status === 'created').length, 1);
    assert.equal(results.filter(r => r.status === 'unchanged').length, 4);
    assert.deepEqual(await readdir(join(vault, 'AI Radar')), [renderRadarNote(data).name]);
  });
});

test('input errors fail closed and untrusted markdown is escaped; only original source links, no query', async () => {
  const data = await fixture();
  const changed = structuredClone(data);
  changed.evidence[0].title = '![evil](https://evil.example/x) ![[private]] #tag';
  changed.evidence[0].url += '?ignored=example';
  changed.report!.items[0].summary = '![[file]] [x](javascript:alert(1))';
  const rendered = renderRadarNote(changed);
  assert.doesNotMatch(rendered.content, /!\[|\[\[|javascript:|evil\.example|ignored=|#tag/);
  assert.match(rendered.content, /&#33;&#91;/);
  for (const change of [
    { ...data, status: 'preview' },
    { ...data, checkedAt: '../../outside' },
    { ...data, usage: null },
    { ...data, estimatedCostUsd: null },
    { ...data, evidence: [{ ...data.evidence[0], url: 'https://evil.example/report' }] },
    { ...data, evidence: [{ ...data.evidence[0], url: 'https://github.com/other/repo/releases/tag/example' }] },
    { ...data, report: { items: [{ ...data.report!.items[0], evidenceId: 'e99' }] } },
  ]) assert.throws(() => renderRadarNote(change), /Invalid/);
  assert.equal(renderRadarNote({ ...data, profile: { skills: ['private-example'] }, credential: 'example-private-value' }).content, renderRadarNote(data).content);
});

test('disabled and preview do not read input, invalid/oversized input makes no writes', async () => {
  const forbidden = { async *[Symbol.asyncIterator]() { yield (() => { throw new Error('must not read'); })(); } };
  assert.deepEqual(await runObsidianExport(['--execute'], {}, forbidden), { status: 'not-configured' });
  await withVault(async vault => {
    const env = { OBSIDIAN_VAULT_PATH: vault };
    assert.deepEqual(await runObsidianExport([], env, forbidden), { status: 'preview' });
    await assert.rejects(runObsidianExport(['--execute'], env, stdin('x'.repeat(65_536))), /Invalid/);
    await assert.rejects(runObsidianExport(['--execute'], env, stdin({ status: 'preview' })), /Invalid/);
    assert.deepEqual(await readdir(vault), []);
  });
});

test('real command entry point reads stdin, exports and refuses invalid input without reporting paths', async () => {
  await withVault(async vault => {
    const data = await fixture();
    const env = { ...process.env, OBSIDIAN_VAULT_PATH: vault };
    const cli = (input: string) => spawnSync(process.execPath, ['--import', 'tsx', 'src/obsidian-cli.ts', '--execute'], { cwd: join(__dirname, '..'), env, input, encoding: 'utf8' });
    const first = cli(JSON.stringify(data));
    assert.equal(first.status, 0, first.stderr);
    assert.equal(JSON.parse(first.stdout).status, 'created');
    const invalid = cli('invalid input');
    assert.equal(invalid.status, 1);
    assert.doesNotMatch(invalid.stderr, /invalid input|di-obsidian-test-/);
  });
});
