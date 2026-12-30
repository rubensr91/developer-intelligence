import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { installApiMocks } from './support/api-mocks';
import { parseDogfoodReport } from '../src/dogfood-report';

const side = (value: string) => ({ n: 1, denominator: 1, min: value, max: value,
  median: { numerator: value, denominator: '1' } });
const report = {
  schemaVersion: 1, independentAcceptanceVerified: false, causalInference: false,
  recommendation: { action: 'maintain', basis: 'caller-declared-unverified', executionAuthorized: false },
  comparison: { schemaVersion: 1, status: 'compared', suppliedPairs: 1, comparablePairs: 1,
    trust: 'caller-declared-unverified', causalInference: false, executionAuthorized: false,
    selection: { streamId: 'native', candidateStrategy: 'context-selective' } },
  distributions: [
    { id: 'list-price', unit: 'microUSD', baseline: side('40'), candidate: side('20') },
    { id: 'attempt-wall', unit: 'ms', baseline: side('2000'), candidate: side('1000') },
  ],
};

test('projection rejects inconsistent or unsafe report metadata', () => {
  expect(parseDogfoodReport(report)).not.toBeNull();
  expect(parseDogfoodReport({ ...report, independentAcceptanceVerified: true })).toBeNull();
  expect(parseDogfoodReport({ ...report, distributions: [report.distributions[0], report.distributions[0]] })).toBeNull();
  expect(parseDogfoodReport({ ...report, comparison: { ...report.comparison, comparablePairs: 0 } })).toBeNull();
  expect(parseDogfoodReport({ ...report, distributions: [{ ...report.distributions[0], unit: 'tokens' }] })).toBeNull();
  expect(parseDogfoodReport({ ...report, distributions: [{ ...report.distributions[0], baseline: { ...side('40'), n: 0 } }] })).toBeNull();
  const partial = { ...report, comparison: { ...report.comparison, status: 'observed-only' },
    recommendation: { ...report.recommendation, action: 'insufficient-evidence' }, distributions: [] };
  expect(parseDogfoodReport(partial)?.rows).toEqual([]);
});

test('local report shows unverified outcome and clears without sending or storing file', async ({ page }, info) => {
  const mocks = await installApiMocks(page);
  const writes: string[] = [];
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('request', request => { if (request.method() !== 'GET') writes.push(request.url()); });
  await page.goto('/#agentes');
  const panel = page.getByRole('region', { name: 'Informe dogfood' });
  await expect(panel.getByText('Ningún informe seleccionado')).toBeVisible();
  await panel.getByLabel('Seleccionar informe JSON').setInputFiles({
    name: 'synthetic.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(report)),
  });
  await expect(panel.getByText('Declaración no verificada', { exact: false })).toBeVisible();
  await expect(panel.getByText('Mantener', { exact: true })).toBeVisible();
  await expect(panel.getByText('40 / 1', { exact: false })).toBeVisible();
  await expect(panel.getByText('Stream: native', { exact: false })).toBeVisible();
  for (const theme of ['dark', 'light']) {
    if (theme === 'light') await page.getByRole('button', { name: 'Tema claro' }).click();
    const audit = await new AxeBuilder({ page }).include('app-agent-dogfood-report').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
    expect(audit.violations).toEqual([]);
    await panel.screenshot({ path: info.outputPath(`report-${theme}.png`), animations: 'disabled' });
  }
  await panel.getByRole('button', { name: 'Borrar informe' }).focus();
  await page.keyboard.press('Enter');
  await expect(panel.getByText('Ningún informe seleccionado')).toBeVisible();
  expect(writes).toEqual([]);
  expect(mocks.unexpectedApiRequests).toEqual([]);
  expect(errors).toEqual([]);
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain('synthetic.json');
});

test('invalid input clears prior report and panel remains usable on mobile and both themes', async ({ page }) => {
  await installApiMocks(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#agentes');
  const panel = page.getByRole('region', { name: 'Informe dogfood' });
  const input = panel.getByLabel('Seleccionar informe JSON');
  await input.focus();
  await expect(input).toBeFocused();
  await input.setInputFiles({ name: 'valid.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(report)) });
  await expect(panel.getByText('Mantener', { exact: true })).toBeVisible();
  await input.setInputFiles({ name: 'invalid.json', mimeType: 'application/json', buffer: Buffer.from('{"secret":"not a report"}') });
  await expect(panel.getByRole('alert')).toContainText('Informe inválido');
  await expect(panel.getByText('Mantener', { exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  for (const theme of ['dark', 'light']) {
    if (theme === 'light') await page.getByRole('button', { name: 'Tema claro' }).click();
    const audit = await new AxeBuilder({ page }).include('app-agent-dogfood-report').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
    expect(audit.violations).toEqual([]);
  }
});
