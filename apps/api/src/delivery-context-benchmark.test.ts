import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { retrieveCommittedContext, type ContextRetrievalInputV1 } from './delivery/context-retrieval';

type Gold = { path: string; start: number; end: number };
type Scenario = {
  id: string;
  objective: string;
  requirement: string;
  focusPaths: string[];
  gold: Gold[];
};
type Fixture = { files: Record<string, string>; scenarios: Scenario[] };
const lines = (...parts: string[]) => parts.join('\n') + '\n';
const gold = (path: string, start: number, end: number): Gold => ({path, start, end});

// Gold ranges are manually labeled from the task semantics, never taken
// from the retrieval scores or result. No production source or model calls.
const frontend: Fixture = {
  files: {
    'src/cart/cart-view.ts': lines(
      'import { formatSubtotal } from "./money";',
      'export function renderCart(prices: number[]) {',
      '  const subtotal = prices.reduce((a, b) => a + b, 0);',
      '  return formatSubtotal(subtotal);',
      '}'),
    'src/cart/money.ts': lines(
      'export function formatSubtotal(cents: number) {',
      '  return (cents / 100).toFixed(2);',
      '}'),
    'src/cart/money.test.ts': lines(
      'import { formatSubtotal } from "./money";',
      'assert.equal(formatSubtotal(123), "1.23");'),
    'src/catalog/catalog-view.ts': lines(
      'import { filterProducts } from "./filters";',
      'export function renderCatalog(products, query) {',
      '  return filterProducts(products, query).map(p => p.title);',
      '}'),
    'src/catalog/filters.ts': lines(
      'export function filterProducts(products, query) {',
      '  const needle = query.trim().toLowerCase();',
      '  return products.filter(p => p.title.toLowerCase().includes(needle));',
      '}'),
    'src/catalog/filters.test.ts': lines(
      'import { filterProducts } from "./filters";',
      'const products = [{title: "Pencil"}, {title: "Notebook"}];',
      'assert.equal(filterProducts(products, "PEN").length, 1);'),
    'src/profile/preferences.ts': lines(
      'export function defaultPreferences() {',
      '  return {locale: "en", theme: "dark", showHints: true};',
      '}',
      'export function mergePreferences(previous, incoming) {',
      '  return {...previous, ...incoming};',
      '}'),
    'src/navigation/router.ts': lines(
      'export const routes = [',
      '  {path: "/account", component: "AccountPage"},',
      '  {path: "/help", component: "HelpPage"},',
      '  {path: "/privacy", component: "PrivacyPage"},',
      '];'),
    // Same-name lexical distractor, unrelated to app currency behavior.
    'src/experiments/money.ts': lines(
      'export const moneyIllustration = {width: 200, height: 100};',
      'export const palette = ["silver", "gold", "bronze"];'),
    'src/theme/colors.css': lines(
      ':root {',
      '  --foreground: #efefef;',
      '  --background: #191919;',
      '  --accent: #9dc1f0;',
      '  --muted: #9d9d9d;',
      '}',
      '.badge { color: var(--accent); background: var(--background); }'),
  },
  scenarios: [
    {id: 'frontend-currency', objective: 'Corregir formatSubtotal y renderCart con céntimos',
      requirement: 'Mantener formatSubtotal(123) en la prueba.', focusPaths: ['src/cart/cart-view.ts'],
      gold: [gold('src/cart/cart-view.ts', 3, 4), gold('src/cart/money.ts', 1, 2), gold('src/cart/money.test.ts', 2, 2)]},
    {id: 'frontend-catalog', objective: 'filterProducts debe ignorar mayúsculas',
      requirement: 'Preservar renderCatalog y comprobar el caso PEN.', focusPaths: [],
      gold: [gold('src/catalog/catalog-view.ts', 2, 3), gold('src/catalog/filters.ts', 2, 3), gold('src/catalog/filters.test.ts', 2, 3)]},
  ],
};

const backend: Fixture = {
  files: {
    'src/orders/handler.ts': lines(
      'import { validateQuantity } from "./validation";',
      'export async function createOrder(dto, store) {',
      '  if (!validateQuantity(dto.quantity)) return {status: 400};',
      '  return store.save(dto);',
      '}'),
    'src/orders/validation.ts': lines(
      'export function validateQuantity(value: number) {',
      '  return Number.isInteger(value) && value > 0;',
      '}'),
    'src/orders/validation.test.ts': lines(
      'import { validateQuantity } from "./validation";',
      'assert.equal(validateQuantity(-1), false);',
      'assert.equal(validateQuantity(1), true);'),
    'src/shipping/quote.ts': lines(
      'import { shippingFee } from "./rates";',
      'export function quoteShipping(zone: string, weight: number) {',
      '  return {fee: shippingFee(zone, weight)};',
      '}'),
    'src/shipping/rates.ts': lines(
      'export function shippingFee(zone: string, weight: number) {',
      '  const base = zone === "local" ? 5 : 10;',
      '  return base + Math.max(0, weight - 1);',
      '}'),
    'src/shipping/rates.test.ts': lines(
      'import { shippingFee } from "./rates";',
      'assert.equal(shippingFee("local", 1), 5);',
      'assert.equal(shippingFee("remote", 2), 11);'),
    'src/storage/connection.ts': lines(
      'export async function createConnection(config, connector) {',
      '  const pool = await connector.open(config);',
      '  await pool.ping();',
      '  return pool;',
      '}',
      'export async function shutdown(pool) { await pool.close(); }'),
    'src/account/profile.ts': lines(
      'export function normalizeDisplayName(value: string) {',
      '  return value.trim().replace(/ +/g, " ");',
      '}',
      'export function profileResponse(row) {',
      '  return {id: row.id, displayName: normalizeDisplayName(row.name)};',
      '}'),
    'src/maintenance/validation.ts': lines(
      'export function validateSchedule(hour: number) {',
      '  return hour >= 0 && hour < 24;',
      '}'),
    'src/status/response.ts': lines(
      'export async function statusResponse(health) {',
      '  const ready = await health.check();',
      '  return {status: ready ? "ready" : "unavailable"};',
      '}'),
  },
  scenarios: [
    {id: 'backend-quantity', objective: 'validateQuantity rechaza decimales en createOrder',
      requirement: 'Conservar los tests de validateQuantity.', focusPaths: ['src/orders/handler.ts'],
      gold: [gold('src/orders/handler.ts', 2, 3), gold('src/orders/validation.ts', 1, 2), gold('src/orders/validation.test.ts', 2, 3)]},
    {id: 'backend-quote', objective: 'quoteShipping y shippingFee calculan surcharge según weight',
      requirement: 'Comprobar shippingFee para las zonas local/remote.', focusPaths: [],
      gold: [gold('src/shipping/quote.ts', 2, 3), gold('src/shipping/rates.ts', 2, 3), gold('src/shipping/rates.test.ts', 2, 3)]},
  ],
};

function checkout(t: TestContext, files: Record<string, string>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'di-context-benchmark-')));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const env = {
    PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
  };
  function git(...args: string[]) {
    const r = spawnSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args], {cwd: root, env, encoding: 'utf8', timeout: 5000});
    assert.equal(r.status, 0, 'synthetic Git setup failed');
    return r.stdout.trim();
  }
  git('init', '-q', '--initial-branch=develop', '--object-format=sha1');
  git('config', 'user.name', 'Synthetic Benchmark');
  git('config', 'user.email', 'fixture@example.invalid');
  for (const [path, content] of Object.entries(files)) {
    const target = join(root, path);
    mkdirSync(dirname(target), {recursive: true});
    writeFileSync(target, content);
  }
  git('add', '-A');
  git('commit', '-qm', 'Synthetic context benchmark v1');
  return {root, hash: git('rev-parse', 'HEAD')};
}

function measure(t: TestContext, repo: ReturnType<typeof checkout>, scenario: Scenario, files: Record<string, string>, maxOutputBytes = 8192) {
  const input: ContextRetrievalInputV1 = {
    schemaVersion: 1, checkout: repo.root, allowedPrefixes: ['src'], maxOutputBytes,
    task: {taskId: 'TASK-BENCHMARK', revision: {algorithm: 'sha1', hash: repo.hash},
      objective: scenario.objective, requirements: [{id: 'REQ-BENCHMARK', text: scenario.requirement}], focusPaths: scenario.focusPaths},
  };
  const result = retrieveCommittedContext(input);
  assert.deepEqual(result, retrieveCommittedContext(input), 'deterministic report and pack');
  const foundPaths = new Set(result.pack.fragments.map(f => f.source.path));
  const goldPaths = new Set(scenario.gold.map(g => g.path));
  const goldLines = new Set<string>();
  for (const g of scenario.gold) {
    const source = files[g.path];
    assert.ok(source && g.start >= 1 && g.end >= g.start && g.end <= source.trimEnd().split('\n').length);
    for (let n = g.start; n <= g.end; n++) goldLines.add(g.path + ':' + n);
  }
  const foundLines = new Set<string>();
  for (const f of result.pack.fragments) {
    const source = files[f.source.path];
    assert.ok(source);
    assert.equal(f.content, (source.match(/[^\n]*\n|[^\n]+$/g) ?? []).slice(f.source.startLine - 1, f.source.endLine).join(''));
    for (let n = f.source.startLine; n <= f.source.endLine; n++) foundLines.add(f.source.path + ':' + n);
  }
  const pathHits = [...goldPaths].filter(path => foundPaths.has(path)).length;
  const lineHits = [...goldLines].filter(line => foundLines.has(line)).length;
  const independentEligibleBytes = Object.entries(files).filter(([p, s]) => p.startsWith('src/') && Buffer.byteLength(s) <= 32768)
    .reduce((sum, [,s]) => sum + Buffer.byteLength(s), 0);
  assert.equal(result.report.consideredTextBytes, independentEligibleBytes);
  const selectedRawBytes = result.pack.fragments.reduce((sum, f) => sum + Buffer.byteLength(f.content), 0);
  assert.equal(selectedRawBytes, result.report.selectedContentBytes);
  assert.ok(result.report.selectedSerializedBytes <= maxOutputBytes);
  const report = {
    id: scenario.id, coverage: result.report.coverage,
    pathHits, goldPaths: goldPaths.size, lineHits, goldLines: goldLines.size,
    selectedRawBytes, eligibleTrackedRawBytes: independentEligibleBytes,
    rawByteReduction: independentEligibleBytes ? 1 - selectedRawBytes / independentEligibleBytes : null,
    serializedPackBytes: result.report.selectedSerializedBytes,
    roughOutputTokens: result.report.estimatedOutputTextTokens,
    tokenEstimationMethod: result.report.tokenEstimationMethod,
    executionAuthorized: false, actualTokenSavings: null,
  };
  t.diagnostic(JSON.stringify(report));
  return report;
}

test('gold benchmark: frontend/backend path and line recall and raw-byte reduction (synthetic only)', t => {
  const rows = [frontend, backend].flatMap(f => {
    const repo = checkout(t, f.files);
    return f.scenarios.map(s => measure(t, repo, s, f.files));
  });
  assert.ok(rows.every(r => r.coverage === 'admitted-scope-scanned' && r.rawByteReduction !== null));
  const macro = (fn: (r: typeof rows[number]) => number) => rows.reduce((sum,r) => sum + fn(r), 0) / rows.length;
  const macroPathRecall = macro(r => r.pathHits / r.goldPaths);
  const macroLineRecall = macro(r => r.lineHits / r.goldLines);
  const macroRawByteReduction = macro(r => r.rawByteReduction!);
  assert.ok(macroPathRecall >= 0.9 && macroLineRecall >= 0.9 && macroRawByteReduction >= 0.5);
  t.diagnostic(JSON.stringify({macroPathRecall, macroLineRecall, macroRawByteReduction, inferencePerformed: false}));
});

test('gold benchmark: distant exact windows and partial evidence never treated as complete coverage', t => {
  // A generated synthetic lookup table mimics a large committed source, with
  // two distant relevant definitions. A separately labeled oversized blob
  // cannot be read; loss of relevant evidence must reduce recall visibly.
  const table = Array.from({length: 600}, (_, i) =>
    i === 140 ? 'export const calculateTax = (amount) => amount * 0.2;\r\n' :
    i === 450 ? 'export const refundTax = (amount) => calculateTax(amount);\r\n' :
    'export const rate_' + i + ' = ' + (i % 9) + ';\r\n').join('');
  const files = {
    'src/tax/table.ts': table,
    'src/tax/huge.ts': 'calculateTax oversized fixture\n'.repeat(1200),
    'outside/extra.ts': 'calculateTax unrelated out of scope\n',
  };
  const row = measure(t, checkout(t, files), {id: 'partial-window',
    objective: 'calculateTax refundTax',
    requirement: 'Maintain calculateTax and refundTax definitions.',
    focusPaths: ['src/tax/table.ts'],
    gold: [gold('src/tax/table.ts',141,141), gold('src/tax/table.ts',451,451), gold('src/tax/huge.ts',1,1)]}, files, 4096);
  assert.equal(row.coverage, 'bounded-partial');
  assert.equal(row.pathHits, 1);
  assert.equal(row.lineHits, 2);
  assert.equal(row.goldLines, 3);
  assert.ok(row.rawByteReduction! > 0.5);
});
