import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ContextGatewayError } from './delivery/context-gateway';
import {
  CONTEXT_GATEWAY_OUTPUT_LIMITS, ContextGatewayOutputCaptureV1Schema,
  ContextGatewayOutputOriginalSchema, ContextGatewayOutputRequestV1Schema,
  ContextGatewayOutputCompactionResponseV1Schema, contextGatewayOutputCaptureDigest,
  createContextGatewayOutputReader, executeContextGatewayOutputFixture,
  parseContextGatewayOutputRequestFromJson, sealContextGatewayOutputResponse,
  serializeContextGatewayOutputResponse, nativeTapSummary,
  type ContextGatewayOutputCaptureV1, type ContextGatewayOutputItem,
  type ContextGatewayOutputCompactionResponseV1,
} from './delivery/context-gateway-output';
import { canonicalDeliveryJson } from './delivery/snapshots';

const byteLength = (value: string) => Buffer.byteLength(value, 'utf8');

function capture(overrides: Partial<ContextGatewayOutputCaptureV1> = {}): ContextGatewayOutputCaptureV1 {
  return {
    contextRef: 'CTX-TEST',
    outputRef: 'OUT-TEST',
    kind: 'test',
    exitCode: 0,
    signal: null,
    timedOut: false,
    cancelled: false,
    resultUnknown: false,
    stdout: '',
    stderr: '',
    truncated: { stdout: false, stderr: false },
    original: { retained: false },
    ...overrides,
  };
}
function request(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    contextRef: 'CTX-TEST',
    operation: 'output',
    outputRef: 'OUT-TEST',
    kind: 'test',
    budget: { maxResponseBytes: 4096 },
    ...overrides,
  };
}
function readerFor(
  captures: readonly unknown[],
  options: { clock?: { now: () => number }; maxResponseBytes?: number } = {},
) {
  return createContextGatewayOutputReader({
    contextRef: 'CTX-TEST', scopeId: 'SCOPE-TEST', captures,
    clock: { now: () => Date.parse('2026-01-01T00:00:00.000Z') },
    ...options,
  });
}
function fixtureInput(
  captureValue: unknown, requestOverrides: Record<string, unknown> = {}, extra: Record<string, unknown> = {},
) {
  return {
    schemaVersion: 1,
    contextRef: 'CTX-TEST',
    scopeId: 'SCOPE-TEST',
    capture: captureValue,
    request: request(requestOverrides),
    ...extra,
  };
}
function assertSchema(response: unknown): asserts response is ContextGatewayOutputCompactionResponseV1 {
  assert.equal(ContextGatewayOutputCompactionResponseV1Schema.safeParse(response).success, true);
}
function itemOf(response: ContextGatewayOutputCompactionResponseV1): ContextGatewayOutputItem {
  assertSchema(response);
  const item = response.data.items[0];
  assert.ok(item);
  return item;
}
function isContextError(code: string) {
  return (error: unknown) => error instanceof ContextGatewayError && error.code === code;
}

test('contrato v1 cerrado: sin command/cwd, contexto ajeno oculto y fixture acotado', () => {
  const base = capture({ stdout: 'ok\n' });
  const reader = readerFor([base]);
  const response = reader.execute(request());
  assertSchema(response);
  assert.equal(response.status, 'ok');
  assert.equal(response.operation, 'output');
  assert.equal(response.executionAuthorized, false);
  assert.equal(response.networkAuthorized, false);
  assert.equal(response.completeness.complete, true);
  assert.equal(response.completeness.omittedCount, 0);
  assert.equal(response.nextCursor, null);
  const item = itemOf(response);
  assert.equal(item.trust, 'untrusted-data');
  assert.equal(item.verdict.status, 'pass');

  for (const invalidRequest of [
    request({ operation: 'output', command: 'rm -rf /' }),
    request({ cwd: '/private/cwd' }),
    request({ root: '/private/root' }),
    request({ shell: 'private-shell' }),
  ]) {
    assert.equal(ContextGatewayOutputRequestV1Schema.safeParse(invalidRequest).success, false);
  }
  for (const field of ['command', 'cwd', 'root', 'shell', 'exec', 'runner']) {
    const value = `/private/${field}-value`;
    const blocked = reader.execute(request({ [field]: value }));
    assertSchema(blocked);
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.completeness.reason, 'invalid-request');
    assert.deepEqual(blocked.data.items, []);
    const serialized = serializeContextGatewayOutputResponse(blocked);
    assert.ok(!serialized.includes(value));
  }

  const wrongContext = reader.execute(request({ contextRef: 'CTX-OTHER' }));
  assertSchema(wrongContext);
  assert.equal(wrongContext.status, 'unavailable');
  assert.equal(wrongContext.completeness.reason, 'context-unavailable');
  assert.equal(wrongContext.source, null);
  assert.equal(wrongContext.original, null);
  const wrongContextText = serializeContextGatewayOutputResponse(wrongContext);
  for (const privateValue of ['CTX-TEST', 'OUT-TEST', 'ok\n']) {
    assert.ok(!wrongContextText.includes(privateValue));
  }

  const missing = reader.execute(request({ outputRef: 'OUT-MISSING' }));
  assertSchema(missing);
  assert.equal(missing.status, 'unavailable');
  assert.equal(missing.completeness.reason, 'capture-unavailable');
  assert.equal(missing.source?.captureDigest, null);
  assert.equal(missing.original, null);
  assert.ok(!serializeContextGatewayOutputResponse(missing).includes('ok\n'));

  const wrongKind = reader.execute(request({ kind: 'build' }));
  assertSchema(wrongKind);
  assert.equal(wrongKind.status, 'blocked');
  assert.equal(wrongKind.completeness.reason, 'invalid-request');

  assert.throws(() => reader.execute({ ...request(), budget: undefined }), isContextError('invalid-input'));
  assert.throws(() => parseContextGatewayOutputRequestFromJson(Buffer.from('{', 'utf8')),
    isContextError('invalid-input'));
  assert.equal(parseContextGatewayOutputRequestFromJson(
    Buffer.from(JSON.stringify(request()), 'utf8')).operation, 'output');

  const fixture = fixtureInput(base);
  const fixtureResponse = executeContextGatewayOutputFixture(fixture);
  assert.equal(fixtureResponse.status, 'ok');
  assert.equal(fixtureResponse.completeness.complete, true);
});

test('autoridad de salida: exitCode, signal, timeout, cancel, unknown y texto positivo no convierten fallo en éxito', () => {
  const cases: Array<{
    name: string; overrides: Partial<ContextGatewayOutputCaptureV1>; status: 'pass' | 'fail' | 'unknown'; reason?: string;
  }> = [
    { name: 'exit 0 limpio', overrides: { stdout: 'ALL TESTS PASSED 100 passing\n' }, status: 'pass' },
    {
      name: 'exit 1 con texto positivo', overrides: { exitCode: 1, stdout: 'ALL TESTS PASSED\n' },
      status: 'fail', reason: 'exit-code-nonzero',
    },
    { name: 'timeout con exit 0', overrides: { exitCode: 0, timedOut: true }, status: 'fail', reason: 'timed-out' },
    { name: 'señal fatal', overrides: { exitCode: null, signal: 'SIGKILL' }, status: 'fail', reason: 'signal' },
    { name: 'cancelado', overrides: { exitCode: 0, cancelled: true }, status: 'unknown', reason: 'cancelled' },
    { name: 'resultado desconocido', overrides: { exitCode: 0, resultUnknown: true }, status: 'unknown', reason: 'result-unknown' },
    { name: 'sin exit code', overrides: { exitCode: null }, status: 'unknown', reason: 'missing-exit-code' },
    {
      name: 'fallo estructurado con exit 0',
      overrides: { structured: { format: 'json-runner', failures: [{ name: 'assert x', expected: '1', actual: '2' }] } },
      status: 'fail', reason: 'failures-reported',
    },
    {
      name: 'resumen con tests fallidos',
      overrides: { structured: { format: 'junit', summary: { total: 2, passed: 1, failed: 1, skipped: 0 } } },
      status: 'fail', reason: 'tests-failed',
    },
    {
      name: 'gate fallido',
      overrides: { structured: { format: 'gate', gates: [{ name: 'lint', status: 'fail' }] } },
      status: 'fail', reason: 'gate-failed',
    },
    {
      name: 'gate desconocido',
      overrides: { structured: { format: 'gate', gates: [{ name: 'lint', status: 'unknown' }] } },
      status: 'unknown', reason: 'gate-unknown',
    },
  ];
  for (const scenario of cases) {
    const value = capture(scenario.overrides);
    const response = readerFor([value]).execute(request());
    assertSchema(response);
    assert.equal(response.status, 'ok', scenario.name);
    const item = itemOf(response);
    assert.equal(item.verdict.status, scenario.status, scenario.name);
    if (scenario.reason) assert.ok(item.verdict.reasons.includes(scenario.reason), scenario.name);
    if (scenario.status === 'pass') assert.deepEqual(item.verdict.reasons, [], scenario.name);
  }
});

test('ANSI fuera de la vista y dedupe solo de líneas idénticas consecutivas con contador e índices', () => {
  const stdout = '\u001b[32mready\u001b[0m\nassert A\nassert A\nassert A\nassert B\nassert A\n';
  const response = readerFor([capture({ stdout })]).execute(request());
  assertSchema(response);
  assert.equal(response.status, 'ok');
  const item = itemOf(response);
  assert.equal(item.truncation.viewOmittedGroups, 0);
  assert.equal(item.evidence.length, 4);

  const grouped = item.evidence.find(entry => entry.text === 'assert A' && entry.startLine === 2);
  assert.ok(grouped);
  assert.equal(grouped.endLine, 4);
  assert.equal(grouped.count, 3);
  const nonConsecutive = item.evidence.find(entry => entry.text === 'assert A' && entry.startLine === 6);
  assert.ok(nonConsecutive);
  assert.equal(nonConsecutive.count, 1);
  const similar = item.evidence.find(entry => entry.text === 'assert B');
  assert.ok(similar);
  assert.equal(similar.startLine, 5);
  assert.equal(similar.count, 1);
  const ready = item.evidence.find(entry => entry.text === 'ready');
  assert.ok(ready);

  const serialized = serializeContextGatewayOutputResponse(response);
  assert.ok(!serialized.includes('\u001b'));
  assert.equal(response.metrics.sourceBytes, byteLength(stdout));
  assert.equal(item.truncation.stdoutBytes, byteLength(stdout));
});

test('stderr separado, primeros y últimos fragmentos e indicador de vista truncada', () => {
  const stdout = Array.from({ length: 10 }, (_, index) => `out-${index + 1}`).join('\n') + '\n';
  const stderr = Array.from({ length: 6 }, (_, index) => `err-${index + 1}`).join('\n') + '\n';
  const response = readerFor([capture({ stdout, stderr })])
    .execute(request({ budget: { maxResponseBytes: 8192 } }));
  assertSchema(response);
  assert.equal(response.status, 'partial');
  assert.equal(response.completeness.reason, 'view-truncated');
  assert.equal(response.completeness.omittedCount, null);
  assert.equal(response.nextCursor, null);
  const item = itemOf(response);
  assert.equal(item.truncation.viewOmittedGroups, 4);
  assert.equal(item.truncation.viewOmittedLines, 4);

  const stdoutStarts = item.evidence.filter(entry => entry.stream === 'stdout').map(entry => entry.startLine);
  assert.deepEqual(stdoutStarts, [1, 2, 3, 8, 9, 10]);
  const stderrStarts = item.evidence.filter(entry => entry.stream === 'stderr').map(entry => entry.startLine);
  assert.deepEqual(stderrStarts, [1, 2, 3, 4, 5, 6]);
  assert.ok(item.evidence.every(entry => !entry.required));
  assert.ok(item.evidence.some(entry => entry.role === 'first-fragment'));
  assert.ok(item.evidence.some(entry => entry.role === 'last-fragment'));
  assert.equal(item.truncation.stdoutLines, 10);
  assert.equal(item.truncation.stderrLines, 6);
});

test('logs masivos paginan con cursor opaco conservando fallos intermedios sin keyword y referencias de línea', () => {
  const lines = Array.from({ length: 600 }, (_, index) => `log entry ${index + 1}`);
  const failureLines = [100, 150, 200, 250, 300, 350];
  const failures = failureLines.map((line, index) => ({
    name: `assertion ${index + 1}`,
    location: `tests/math.test.ts:${line}`,
    expected: `expected value ${index + 7}`,
    actual: `received value ${index + 9}`,
    message: `intermediate observation ${index + 1}`,
    stream: 'stdout' as const,
    line,
  }));
  const value = capture({
    exitCode: 1,
    stdout: lines.join('\n') + '\n',
    structured: { format: 'json-runner', failures },
  });
  const reader = readerFor([value]);
  const pages: ContextGatewayOutputCompactionResponseV1[] = [];
  let cursor: string | null = null;
  for (let pageCount = 0; pageCount < 20; pageCount++) {
    const response = reader.execute(request({
      budget: { maxResponseBytes: 2048 }, ...(cursor === null ? {} : { cursor }),
    }));
    assertSchema(response);
    pages.push(response);
    if (response.nextCursor === null) break;
    cursor = response.nextCursor;
  }
  assert.ok(pages.length > 1);
  const collectedFailures = pages.flatMap(page => page.data.items[0]?.failures ?? []);
  assert.deepEqual(collectedFailures.map(failure => failure.name), failures.map(failure => failure.name));
  assert.ok(collectedFailures.every(failure => failure.location !== null &&
    failure.expected !== null && failure.actual !== null && failure.message !== null));
  const requiredEvidence = pages.flatMap(page => page.data.items[0]?.evidence ?? [])
    .filter(entry => entry.required);
  assert.deepEqual(requiredEvidence.map(entry => entry.startLine).sort((a, b) => a - b), failureLines);
  assert.ok(requiredEvidence.every(entry => entry.role === 'failure-line'));
  const last = pages[pages.length - 1];
  assert.equal(last.status, 'partial');
  assert.equal(last.completeness.reason, 'view-truncated');
  assert.equal(last.nextCursor, null);
  const firstItem = itemOf(pages[0]);
  assert.equal(firstItem.truncation.viewOmittedGroups, 600 - 12);
  assert.equal(firstItem.truncation.viewOmittedLines, 600 - 12);
  for (const page of pages) {
    const text = serializeContextGatewayOutputResponse(page);
    assert.equal(byteLength(text), page.metrics.responseBytes);
    assert.ok(page.metrics.responseBytes <= 2048);
    assert.ok(!text.includes('log entry 500'));
  }
  assert.ok(!serializeContextGatewayOutputResponse(pages[0]).includes(lines.join('\n')));

  const unknownCursor = reader.execute(request({ budget: { maxResponseBytes: 2048 },
    cursor: `CUR-${'B'.repeat(32)}` }));
  assertSchema(unknownCursor);
  assert.equal(unknownCursor.status, 'blocked');
  assert.equal(unknownCursor.completeness.reason, 'cursor-invalid');

  const otherReader = readerFor([value]);
  const foreignCursor = otherReader.execute(request({
    budget: { maxResponseBytes: 2048 }, cursor: `CUR-${'C'.repeat(32)}`,
  }));
  assert.equal(foreignCursor.status, 'blocked');
  assert.equal(foreignCursor.completeness.reason, 'cursor-invalid');
});

test('si los fallos obligatorios no caben devuelve blocked y referencia original autorizada o unavailable', () => {
  const bigFailure = {
    name: 'F'.repeat(240),
    location: 'tests/long.test.ts:10',
    expected: 'E'.repeat(500),
    actual: 'A'.repeat(500),
    message: 'M'.repeat(500),
  };
  const noOriginal = capture({
    exitCode: 1,
    structured: { format: 'json-runner', failures: [bigFailure] },
  });
  const blocked = readerFor([noOriginal]).execute(request({ budget: { maxResponseBytes: 1024 } }));
  assertSchema(blocked);
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.completeness.reason, 'budget-too-small');
  assert.deepEqual(blocked.data.items, []);
  assert.notEqual(blocked.source, null);
  assert.equal(blocked.source?.captureDigest, contextGatewayOutputCaptureDigest(noOriginal));
  assert.equal(blocked.original?.status, 'original-unavailable');
  const blockedText = serializeContextGatewayOutputResponse(blocked);
  assert.ok(!blockedText.includes('F'.repeat(240)));

  const digest = contextGatewayOutputCaptureDigest(noOriginal);
  const retained = capture({
    exitCode: 1,
    structured: { format: 'json-runner', failures: [bigFailure] },
    original: {
      retained: true, contextRef: 'CTX-TEST', outputRef: 'OUT-TEST',
      scopeId: 'SCOPE-TEST', digest, expiresAt: '2026-01-02T00:00:00.000Z',
    },
  });
  const blockedWithOriginal = readerFor([retained]).execute(request({ budget: { maxResponseBytes: 1024 } }));
  assertSchema(blockedWithOriginal);
  assert.equal(blockedWithOriginal.status, 'blocked');
  assert.equal(blockedWithOriginal.completeness.reason, 'budget-too-small');
  assert.equal(blockedWithOriginal.original?.status, 'available');
  if (blockedWithOriginal.original?.status === 'available') {
    assert.match(blockedWithOriginal.original.originalRef, /^ORIG-[A-Z0-9]+$/);
    assert.equal(blockedWithOriginal.original.digest, digest);
    assert.equal(blockedWithOriginal.original.scopeId, 'SCOPE-TEST');
  }
});

test('secretos, credenciales y controles peligrosos bloquean sin exponer contenido', () => {
  const quotedCredential = ['api', '_key', ' = "', 'synthetic-value-12345', '"\n'].join('');
  const plainCredential = ['pass', 'word', ': syntheticsecret123\n'].join('');
  const privateKeyMarker = ['-----BEGIN', ' PRIVATE KEY-----', '\nsynthetic\n'].join('');
  const ansiSplitCredential = ['pass', '\u001b[31m', 'word', ': syntheticsecret123\n'].join('');
  const structuredCredential = ['api', '_key', ' = "', 'synthetic-warning-value', '"'].join('');
  const samples: Array<{ name: string; captureValue: ContextGatewayOutputCaptureV1; marker: string }> = [
    {
      name: 'asignación entrecomillada',
      captureValue: capture({ stdout: quotedCredential }),
      marker: 'synthetic-value-12345',
    },
    {
      name: 'asignación sin comillas',
      captureValue: capture({ stderr: plainCredential }),
      marker: 'syntheticsecret123',
    },
    {
      name: 'clave privada',
      captureValue: capture({ stdout: privateKeyMarker }),
      marker: 'BEGIN PRIVATE KEY',
    },
    {
      name: 'secreto partido por ANSI',
      captureValue: capture({ stdout: ansiSplitCredential }),
      marker: 'syntheticsecret123',
    },
    {
      name: 'secreto en estructurado',
      captureValue: capture({
        structured: { format: 'json-runner', warnings: [structuredCredential] },
      }),
      marker: 'synthetic-warning-value',
    },
    {
      name: 'control nulo',
      captureValue: capture({ stdout: 'before\u0000after\n' }),
      marker: 'before',
    },
    {
      name: 'bidi',
      captureValue: capture({ stdout: 'left\u202eright\n' }),
      marker: 'left',
    },
  ];
  for (const sample of samples) {
    const response = readerFor([sample.captureValue]).execute(request());
    assertSchema(response);
    assert.equal(response.status, 'blocked', sample.name);
    assert.equal(response.completeness.reason, 'unsafe-content', sample.name);
    const serialized = serializeContextGatewayOutputResponse(response);
    assert.ok(!serialized.includes(sample.marker), sample.name);
    assert.ok(!serialized.includes('synthetic'), sample.name);
    assert.equal(response.source?.captureDigest ?? null, null, sample.name);
    assert.equal(response.original, null, sample.name);
  }
});

test('límites de captura, líneas, estructurado y truncación original', () => {
  const multibyteLarge = capture({ stdout: 'é'.repeat(CONTEXT_GATEWAY_OUTPUT_LIMITS.maxCaptureStreamBytes / 2 + 1) });
  const tooManyBytes = readerFor([multibyteLarge]).execute(request());
  assertSchema(tooManyBytes);
  assert.equal(tooManyBytes.status, 'blocked');
  assert.equal(tooManyBytes.completeness.reason, 'limit-exceeded');

  const tooManyLines = capture({
    stdout: Array.from({ length: CONTEXT_GATEWAY_OUTPUT_LIMITS.maxStreamLines + 1 }, () => 'x').join('\n'),
  });
  const linesBlocked = readerFor([tooManyLines]).execute(request({ budget: { maxResponseBytes: 8192 } }));
  assertSchema(linesBlocked);
  assert.equal(linesBlocked.status, 'blocked');
  assert.equal(linesBlocked.completeness.reason, 'limit-exceeded');

  const tooMuchStructured = capture({
    structured: {
      format: 'json-runner',
      warnings: Array.from({ length: 64 }, () => 'w'.repeat(4096)),
    },
  });
  const structuredBlocked = readerFor([tooMuchStructured]).execute(request({ budget: { maxResponseBytes: 8192 } }));
  assertSchema(structuredBlocked);
  assert.equal(structuredBlocked.status, 'blocked');
  assert.equal(structuredBlocked.completeness.reason, 'limit-exceeded');

  const invalidFixture = executeContextGatewayOutputFixture(fixtureInput({ contextRef: 'CTX-TEST' }));
  assertSchema(invalidFixture);
  assert.equal(invalidFixture.status, 'blocked');
  assert.equal(invalidFixture.completeness.reason, 'invalid-capture');

  const truncatedField = capture({
    stdout: `${'é'.repeat(300)}\n`,
    structured: { format: 'json-runner', warnings: ['w'.repeat(600)], failures: [{ name: 'assert', expected: 'e'.repeat(600) }] },
  });
  const truncated = readerFor([truncatedField]).execute(request({ budget: { maxResponseBytes: 8192 } }));
  assertSchema(truncated);
  const item = itemOf(truncated);
  assert.equal(item.evidence[0]?.text.endsWith(' [truncated]'), true);
  assert.equal(item.evidence[0]?.truncated, true);
  assert.equal(Buffer.from(item.evidence[0]?.text ?? '', 'utf8').toString('utf8'), item.evidence[0]?.text);
  assert.equal(item.warnings[0]?.text.endsWith(' [truncated]'), true);
  assert.equal(item.warnings[0]?.truncated, true);
  assert.equal(item.failures[0]?.expected?.endsWith(' [truncated]'), true);
  assert.equal(item.failures[0]?.truncated, true);

  const sourceTruncated = capture({
    exitCode: 0, stdout: 'ok\n', truncated: { stdout: true, stderr: false },
  });
  const partial = readerFor([sourceTruncated]).execute(request());
  assertSchema(partial);
  assert.equal(partial.status, 'partial');
  assert.equal(partial.completeness.reason, 'source-truncated');
  assert.equal(partial.completeness.omittedCount, null);
  assert.equal(partial.nextCursor, null);
  const partialItem = itemOf(partial);
  assert.equal(partialItem.truncation.sourceTruncated.stdout, true);
  assert.equal(partialItem.truncation.sourceTruncated.stderr, false);
  assert.equal(partialItem.verdict.status, 'unknown');
  assert.ok(partialItem.verdict.reasons.includes('incomplete-evidence'));
});

test('referencia original solo con retención, alcance, digest y TTL válidos; si no, original-unavailable', () => {
  const base = capture({ stdout: 'ok\n' });
  const digest = contextGatewayOutputCaptureDigest(base);
  const retained = (original: ContextGatewayOutputCaptureV1['original']) =>
    capture({ stdout: 'ok\n', original });

  const good = readerFor([retained({
    retained: true, contextRef: 'CTX-TEST', outputRef: 'OUT-TEST',
    scopeId: 'SCOPE-TEST', digest, expiresAt: '2026-01-02T00:00:00.000Z',
  })]).execute(request());
  assertSchema(good);
  assert.equal(good.original?.status, 'available');
  if (good.original?.status === 'available') {
    assert.equal(good.original.digest, digest);
    assert.equal(good.original.scopeId, 'SCOPE-TEST');
    assert.match(good.original.originalRef, /^ORIG-[A-Z0-9]+$/);
  }

  for (const invalidOriginal of [
    { retained: true as const, contextRef: 'CTX-OTHER', outputRef: 'OUT-TEST', scopeId: 'SCOPE-TEST', digest, expiresAt: '2026-01-02T00:00:00.000Z' },
    { retained: true as const, contextRef: 'CTX-TEST', outputRef: 'OUT-OTHER', scopeId: 'SCOPE-TEST', digest, expiresAt: '2026-01-02T00:00:00.000Z' },
    { retained: true as const, contextRef: 'CTX-TEST', outputRef: 'OUT-TEST', scopeId: 'SCOPE-OTHER', digest, expiresAt: '2026-01-02T00:00:00.000Z' },
    { retained: true as const, contextRef: 'CTX-TEST', outputRef: 'OUT-TEST', scopeId: 'SCOPE-TEST', digest: 'a'.repeat(64), expiresAt: '2026-01-02T00:00:00.000Z' },
  ]) {
    const response = readerFor([retained(invalidOriginal)]).execute(request());
    assertSchema(response);
    assert.equal(response.original?.status, 'original-unavailable');
    assert.ok(!('originalRef' in (response.original ?? {})));
    assert.ok(!('digest' in (response.original ?? {})));
    assert.ok(!serializeContextGatewayOutputResponse(response).includes('ORIG-'));
  }

  const originalWithExpiry: ContextGatewayOutputCaptureV1['original'] = {
    retained: true, contextRef: 'CTX-TEST', outputRef: 'OUT-TEST', scopeId: 'SCOPE-TEST',
    digest, expiresAt: '2026-01-01T00:00:00.000Z',
  };
  const beforeExpiry = executeContextGatewayOutputFixture(fixtureInput(
    retained(originalWithExpiry), {}, { now: '2025-12-31T23:59:59.000Z' },
  ));
  assertSchema(beforeExpiry);
  assert.equal(beforeExpiry.original?.status, 'available');
  const expired = executeContextGatewayOutputFixture(fixtureInput(
    retained(originalWithExpiry), {}, { now: '2026-01-01T00:00:00.000Z' },
  ));
  assertSchema(expired);
  assert.equal(expired.original?.status, 'original-unavailable');
  assert.equal(ContextGatewayOutputOriginalSchema.safeParse(expired.original).success, true);

  const withoutRetention = readerFor([capture({ stdout: 'ok\n' })]).execute(request());
  assert.equal(withoutRetention.original?.status, 'original-unavailable');
  assert.ok(!('originalRef' in (withoutRetention.original ?? {})));
});

test('métricas exactas y estimaciones etiquetadas sin claim real de ahorro; sellado y serialización estrictos', () => {
  const structured = { format: 'junit' as const, summary: { total: 4, passed: 4, failed: 0, skipped: 0, warnings: 1 } };
  const value = capture({ stdout: 'all good\n', stderr: 'notice\n', structured });
  const response = readerFor([value]).execute(request());
  assertSchema(response);
  const item = itemOf(response);
  const metrics = response.metrics;
  assert.equal(metrics.sourceBytes, byteLength('all good\n') + byteLength('notice\n'));
  assert.equal(metrics.structuredBytes, byteLength(canonicalDeliveryJson(structured)));
  assert.equal(metrics.compactedBytes, byteLength(canonicalDeliveryJson(response.data)));
  assert.equal(metrics.estimatedInputTokensBefore,
    Math.ceil((metrics.sourceBytes + metrics.structuredBytes) / 4));
  assert.equal(metrics.estimatedInputTokensAfter, Math.ceil(metrics.compactedBytes / 4));
  assert.equal(metrics.estimationMethod, 'heuristic-utf8-bytes-div-4-v1');
  assert.equal(metrics.realSavingsClaimed, false);
  assert.equal(metrics.responseBytes, byteLength(serializeContextGatewayOutputResponse(response)));
  assert.equal(item.runner?.format, 'junit');
  assert.equal(item.runner?.summary?.warnings, 1);
  assert.equal(item.runner?.summary?.durationMs, null);

  const tamperedData = JSON.parse(serializeContextGatewayOutputResponse(response)) as {
    data: { items: Array<Record<string, unknown>> };
  };
  tamperedData.data.items[0]!.summary = 'changed';
  assert.throws(() => serializeContextGatewayOutputResponse(tamperedData), isContextError('invalid-response'));

  const tamperedBytes = JSON.parse(serializeContextGatewayOutputResponse(response)) as {
    metrics: { responseBytes: number };
  };
  tamperedBytes.metrics.responseBytes += 1;
  assert.throws(() => serializeContextGatewayOutputResponse(tamperedBytes), isContextError('over-budget'));

  assert.throws(() => sealContextGatewayOutputResponse({
    schemaVersion: 1, operation: 'output', status: 'ok',
    source: null, completeness: { complete: true, omittedCount: 0, reason: null },
    data: { items: [] }, original: null,
    metrics: { sourceBytes: 0, structuredBytes: 0 },
    executionAuthorized: false, networkAuthorized: false, nextCursor: null,
  }), isContextError('invalid-response'));
  assert.throws(() => sealContextGatewayOutputResponse({
    schemaVersion: 1, operation: 'output', status: 'blocked',
    source: null, completeness: { complete: false, omittedCount: null, reason: 'budget-too-small' },
    data: { items: [] }, original: null,
    metrics: { sourceBytes: 0, structuredBytes: 0 },
    executionAuthorized: false, networkAuthorized: false, nextCursor: null,
  }, CONTEXT_GATEWAY_OUTPUT_LIMITS.minResponseBytes - 1), isContextError('over-budget'));
});

test('vista y campos respetan code points con astral y no rompen sellado ni UTF-8', () => {
  const line = '😀'.repeat(300);
  const value = capture({
    stdout: `${line}\n`,
    structured: { format: 'json-runner', failures: [{ name: 'astral', expected: '🧪'.repeat(600) }] },
  });
  const response = readerFor([value]).execute(request({ budget: { maxResponseBytes: 8192 } }));
  assertSchema(response);
  const item = itemOf(response);
  const evidence = item.evidence.find(entry => entry.text.startsWith('😀'));
  assert.ok(evidence);
  assert.equal(evidence.truncated, true);
  assert.equal(Array.from(evidence.text).length,
    CONTEXT_GATEWAY_OUTPUT_LIMITS.maxLineChars + ' [truncated]'.length);
  assert.equal(Buffer.from(evidence.text, 'utf8').toString('utf8'), evidence.text);
  const expected = item.failures[0]?.expected;
  assert.ok(expected);
  assert.equal(item.failures[0]?.truncated, true);
  assert.equal(Array.from(expected).length,
    CONTEXT_GATEWAY_OUTPUT_LIMITS.maxFieldChars + ' [truncated]'.length);
  assert.equal(Buffer.from(expected, 'utf8').toString('utf8'), expected);

  const noTruncation = readerFor([capture({ stdout: `${'😀'.repeat(200)}\n` })])
    .execute(request({ budget: { maxResponseBytes: 8192 } }));
  assertSchema(noTruncation);
  const noTruncationItem = itemOf(noTruncation);
  const lineEvidence = noTruncationItem.evidence[0];
  assert.ok(lineEvidence);
  assert.equal(lineEvidence.truncated, false);
  assert.equal(Array.from(lineEvidence.text).length, 200);
});

test('cursor expira por TTL, TAP not ok es evidencia obligatoria y fallo, y retención exige expiresAt', () => {
  let now = Date.parse('2026-01-01T00:00:00.000Z');
  const failures = Array.from({ length: 8 }, (_, index) => ({
    name: `assertion ${index + 1}`,
    message: 'x'.repeat(200),
  }));
  const paginated = capture({ exitCode: 1, structured: { format: 'json-runner', failures } });
  const reader = createContextGatewayOutputReader({
    contextRef: 'CTX-TEST', scopeId: 'SCOPE-TEST', captures: [paginated], clock: { now: () => now },
  });
  const first = reader.execute(request({ budget: { maxResponseBytes: 2048 } }));
  assertSchema(first);
  assert.equal(first.status, 'partial');
  assert.equal(first.completeness.reason, 'budget');
  assert.ok(first.nextCursor);
  now += CONTEXT_GATEWAY_OUTPUT_LIMITS.cursorTtlMs + 1;
  const stale = reader.execute(request({
    budget: { maxResponseBytes: 2048 }, cursor: first.nextCursor,
  }));
  assertSchema(stale);
  assert.equal(stale.status, 'blocked');
  assert.equal(stale.completeness.reason, 'cursor-stale');

  const badClock = createContextGatewayOutputReader({
    contextRef: 'CTX-TEST', scopeId: 'SCOPE-TEST', captures: [paginated], clock: { now: () => Number.NaN },
  });
  assert.throws(() => badClock.execute(request()), isContextError('invalid-config'));

  const tapLines = Array.from({ length: 20 }, (_, index) =>
    index === 9 ? 'not ok 10 - something without keywords' : `line ${index + 1}`);
  const tapResponse = readerFor([capture({ exitCode: 0, stdout: `${tapLines.join('\n')}\n` })])
    .execute(request({ budget: { maxResponseBytes: 8192 } }));
  assertSchema(tapResponse);
  const tapItem = itemOf(tapResponse);
  assert.equal(tapItem.verdict.status, 'fail');
  assert.ok(tapItem.verdict.reasons.includes('tap-failure'));
  const tapEvidence = tapItem.evidence.find(entry => entry.text.includes('not ok 10'));
  assert.ok(tapEvidence);
  assert.equal(tapEvidence.required, true);
  assert.equal(tapEvidence.role, 'tap-not-ok');

  const base = capture({ stdout: 'ok\n' });
  const digest = contextGatewayOutputCaptureDigest(base);
  const withoutExpiry = {
    ...base,
    original: { retained: true, contextRef: 'CTX-TEST', outputRef: 'OUT-TEST', scopeId: 'SCOPE-TEST', digest },
  };
  assert.equal(ContextGatewayOutputCaptureV1Schema.safeParse(withoutExpiry).success, false);
  const invalidRetention = executeContextGatewayOutputFixture(fixtureInput(withoutExpiry));
  assertSchema(invalidRetention);
  assert.equal(invalidRetention.status, 'blocked');
  assert.equal(invalidRetention.completeness.reason, 'invalid-capture');
});

test('runner genérico sin structured no produce éxito comprobado si vista o captura están truncadas', () => {
  const lines = Array.from({ length: 20 }, (_, index) =>
    index === 9 ? 'FAILED something in the middle' : `line ${index + 1}`);
  const response = readerFor([capture({ exitCode: 0, stdout: `${lines.join('\n')}\n` })])
    .execute(request({ budget: { maxResponseBytes: 8192 } }));
  assertSchema(response);
  assert.equal(response.status, 'partial');
  assert.equal(response.completeness.reason, 'view-truncated');
  const item = itemOf(response);
  assert.equal(item.verdict.status, 'unknown');
  assert.ok(item.verdict.reasons.includes('incomplete-evidence'));
  assert.ok(item.truncation.viewOmittedGroups > 0);
  assert.ok(item.truncation.viewOmittedLines > 0);
  assert.ok(!serializeContextGatewayOutputResponse(response).includes('FAILED something'));

  const small = readerFor([capture({ exitCode: 0, stdout: 'ok\n' })]).execute(request());
  assertSchema(small);
  assert.equal(itemOf(small).verdict.status, 'pass');

  const nonConclusive = readerFor([capture({
    exitCode: 0, stdout: `${lines.join('\n')}\n`, structured: { format: 'generic' },
  })]).execute(request({ budget: { maxResponseBytes: 8192 } }));
  assertSchema(nonConclusive);
  assert.equal(nonConclusive.status, 'partial');
  assert.equal(nonConclusive.completeness.reason, 'view-truncated');
  const nonConclusiveItem = itemOf(nonConclusive);
  assert.equal(nonConclusiveItem.verdict.status, 'unknown');
  assert.ok(nonConclusiveItem.verdict.reasons.includes('incomplete-evidence'));
  assert.ok(!serializeContextGatewayOutputResponse(nonConclusive).includes('FAILED something'));

  const failuresOnly = readerFor([capture({
    exitCode: 0, stdout: `${lines.join('\n')}\n`,
    structured: { format: 'generic', failures: [] },
  })]).execute(request({ budget: { maxResponseBytes: 8192 } }));
  assertSchema(failuresOnly);
  assert.equal(failuresOnly.status, 'partial');
  assert.equal(itemOf(failuresOnly).verdict.status, 'unknown');
  assert.ok(itemOf(failuresOnly).verdict.reasons.includes('incomplete-evidence'));

  const gatesOnly = readerFor([capture({
    exitCode: 0, stdout: `${lines.join('\n')}\n`,
    structured: { format: 'gate', gates: [] },
  })]).execute(request({ budget: { maxResponseBytes: 8192 } }));
  assertSchema(gatesOnly);
  assert.equal(gatesOnly.status, 'partial');
  assert.equal(itemOf(gatesOnly).verdict.status, 'unknown');
  assert.ok(itemOf(gatesOnly).verdict.reasons.includes('incomplete-evidence'));

  const conclusive = readerFor([capture({
    exitCode: 0, stdout: `${lines.join('\n')}\n`,
    structured: { format: 'generic', summary: { total: 20, passed: 20, failed: 0, skipped: 0 } },
  })]).execute(request({ budget: { maxResponseBytes: 8192 } }));
  assertSchema(conclusive);
  assert.equal(conclusive.status, 'partial');
  assert.equal(itemOf(conclusive).verdict.status, 'pass');
});

test('native flat Node TAP stdout yields a reported complete test count without changing capture digest', () => {
  const dir = mkdtempSync(join(tmpdir(), 'di-node-tap-'));
  try {
    const path = join(dir, 'fixture.test.mjs');
    writeFileSync(path, "import {test} from 'node:test';\nimport assert from 'node:assert/strict';\nfor(let n=1;n<=12;n++)test('fixture '+n,()=>assert.equal(n,n));\n");
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT; // Independent fixture reporter, not a nested run.
    const ran = spawnSync(process.execPath, ['--test', '--test-reporter=tap', path], { env, encoding: 'utf8', timeout: 10000 });
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(ran.stderr, '');
    const value = capture({ stdout: ran.stdout });
    const response = readerFor([value]).execute(request({ budget: { maxResponseBytes: 8192 } }));
    assert.equal(response.status, 'partial');
    assert.equal(response.completeness.reason, 'view-truncated');
    const item = itemOf(response);
    assert.deepEqual(item.runner, { format: 'tap', summary: { total: 12, passed: 12, failed: 0, skipped: 0, warnings: null, durationMs: null } });
    assert.equal(item.verdict.status, 'pass');
    assert.match(item.summary, /summarySource=validated-node-tap/);
    assert.equal(item.trust, 'untrusted-data');
    assert.equal(response.source?.captureDigest, contextGatewayOutputCaptureDigest(value));
    assert.equal(response.metrics.structuredBytes, 0);
    assert.equal(response.executionAuthorized, false);
    assert.equal(response.networkAuthorized, false);
    assert.ok(item.truncation.viewOmittedLines > 0);
    for (const bad of [
      capture({ stdout: ran.stdout.replace('ok 2 - fixture 2', 'ok 1 - fixture 2') }),
      capture({ stdout: ran.stdout.replace('# pass 12', '# pass 11') }),
      capture({ stdout: ran.stdout.replace('1..12', '1..13') }),
      capture({ stdout: ran.stdout.replace('# suites 0', '# suites 1') }),
      capture({ stdout: ran.stdout.replace('# skipped 0', '# skipped 1') }),
      capture({ stdout: ran.stdout.replace("  type: 'test'", "  type: 'suite'") }),
      capture({ stdout: ran.stdout.replace('# Subtest: fixture 2', '    # Subtest: fixture 2') }),
      capture({ stdout: ran.stdout.replace(/# duration_ms [^\n]+\n$/, '') }),
      capture({ stdout: ran.stdout + '# extra\n' }),
      capture({ stdout: ran.stdout, stderr: 'unknown notice\n' }),
      capture({ stdout: ran.stdout, truncated: { stdout: true, stderr: false } }),
      capture({ stdout: ran.stdout, cancelled: true }),
      capture({ stdout: ran.stdout, resultUnknown: true }),
      capture({ stdout: ran.stdout, exitCode: 1 }),
      capture({ stdout: ran.stdout.replace('ok 2 - fixture 2', 'not ok 2 - fixture 2') }),
    ]) {
      const denied = readerFor([bad]).execute(request({ budget: { maxResponseBytes: 8192 } }));
      const candidate = itemOf(denied);
      assert.equal(candidate.runner, null);
      assert.doesNotMatch(candidate.summary, /summarySource=validated-node-tap/);
      assert.notEqual(candidate.verdict.status, 'pass');
    }
    const explicit = readerFor([capture({ stdout: ran.stdout, structured: { format: 'tap' } })]).execute(request({ budget: { maxResponseBytes: 8192 } }));
    assert.equal(itemOf(explicit).runner?.summary, null);
    assert.equal(itemOf(explicit).verdict.status, 'unknown');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('dedupe no fusiona líneas distintas con prefijo común truncado pero sí idénticas completas', () => {
  const prefix = 'a'.repeat(300);
  const distinct = readerFor([capture({ stdout: `${prefix}-one\n${prefix}-two\n` })])
    .execute(request({ budget: { maxResponseBytes: 8192 } }));
  assertSchema(distinct);
  const distinctItem = itemOf(distinct);
  assert.equal(distinctItem.evidence.length, 2);
  assert.ok(distinctItem.evidence.every(entry => entry.count === 1));
  assert.deepEqual(distinctItem.evidence.map(entry => entry.startLine), [1, 2]);
  assert.ok(distinctItem.evidence.every(entry => entry.truncated && entry.text.endsWith(' [truncated]')));

  const identical = readerFor([capture({ stdout: `${prefix}\n${prefix}\n` })])
    .execute(request({ budget: { maxResponseBytes: 8192 } }));
  assertSchema(identical);
  const identicalItem = itemOf(identical);
  assert.equal(identicalItem.evidence.length, 1);
  assert.equal(identicalItem.evidence[0]?.count, 2);
  assert.equal(identicalItem.evidence[0]?.startLine, 1);
  assert.equal(identicalItem.evidence[0]?.endLine, 2);
});

test('mención de delimitador sin valor no bloquea toda la captura por política de fragmento', () => {
  const response = readerFor([capture({ stdout: 'documentation mentions password:\n' })]).execute(request());
  assertSchema(response);
  assert.equal(response.status, 'ok');
});

test('fixture CLI offline: --stdin, --help, sin args de shell/archivo y errores seguros', () => {
  const input = fixtureInput(capture({ stdout: 'ready\n', exitCode: 0 }));
  const cli = join(process.cwd(), 'src', 'context-gateway-output-cli.ts');
  const run = (args: string[], stdin?: string) => spawnSync(
    process.execPath, ['--import', 'tsx', cli, ...args],
    { input: stdin, encoding: 'utf8' },
  );
  const ok = run(['--stdin'], JSON.stringify(input));
  assert.equal(ok.status, 0);
  const parsed = JSON.parse(ok.stdout) as ContextGatewayOutputCompactionResponseV1;
  assert.equal(parsed.status, 'ok');
  assertSchema(parsed);
  assert.equal(ok.stderr, '');

  const help = run([]);
  assert.equal(help.status, 0);
  const helpJson = JSON.parse(help.stdout) as Record<string, unknown>;
  assert.equal(helpJson.mode, 'fixture-preview');
  assert.equal(helpJson.continuationSupported, false);
  assert.equal(helpJson.shellAuthorized, false);
  assert.equal(helpJson.executionAuthorized, false);
  assert.equal(helpJson.networkAuthorized, false);

  const blockedCommand = run(['--stdin'], JSON.stringify(fixtureInput(
    capture({ stdout: 'ok\n' }), { command: '/private/command' },
  )));
  assert.equal(blockedCommand.status, 0);
  const blockedParsed = JSON.parse(blockedCommand.stdout) as ContextGatewayOutputCompactionResponseV1;
  assertSchema(blockedParsed);
  assert.equal(blockedParsed.status, 'blocked');
  assert.equal(blockedParsed.completeness.reason, 'invalid-request');
  assert.ok(!blockedCommand.stdout.includes('/private/command'));

  const badArgs = run(['--file', '/private/file']);
  assert.equal(badArgs.status, 1);
  assert.equal(badArgs.stdout, '');
  const badArgsError = JSON.parse(badArgs.stderr) as Record<string, unknown>;
  assert.equal(badArgsError.status, 'blocked');
  assert.equal(badArgsError.code, 'invalid-input');
  assert.ok(!badArgs.stderr.includes('/private/file'));

  const malformed = run(['--stdin'], '{"schemaVersion":1');
  assert.equal(malformed.status, 1);
  assert.equal(JSON.parse(malformed.stderr).code, 'invalid-input');
});

test('módulo y CLI permanecen offline: sin proceso, red, MCP, Repomix ni shell', () => {
  const denied = /child_process|node:http|node:https|node:net|fetch\s*\(|\beval\s*\(|repomix|modelcontextprotocol|spawnSync|execSync/i;
  for (const file of [
    join(process.cwd(), 'src', 'delivery', 'context-gateway-output.ts'),
    join(process.cwd(), 'src', 'context-gateway-output-cli.ts'),
  ]) {
    const source = readFileSync(file, 'utf8');
    assert.doesNotMatch(source, denied, file);
  }
  const source = readFileSync(join(process.cwd(), 'src', 'delivery', 'context-gateway-output.ts'), 'utf8');
  assert.doesNotMatch(source, /node:fs|readFileSync|writeFileSync|child_process|spawn/i);
  assert.equal(ContextGatewayOutputCaptureV1Schema.safeParse(capture()).success, true);
});

test('native failed TAP preserves the exact bounded cause before optional fragments', () => {
  const dir = mkdtempSync(join(tmpdir(), 'di-failed-tap-'));
  try {
    const path = join(dir, 'fixture.test.mjs');
    writeFileSync(path, "import {test} from 'node:test';\nimport assert from 'node:assert/strict';\n" +
      "for(let n=1;n<=12;n++)test('prefix '+n,()=>assert.equal(n,n));\n" +
      "test('fixture regression',()=>assert.equal('observed','expected','fixture cause is in the middle'));\n" +
      "for(let n=1;n<=12;n++)test('suffix '+n,()=>assert.equal(n,n));\n");
    const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
    const ran = spawnSync(process.execPath, ['--test', '--test-reporter=tap', path], { env, encoding: 'utf8', timeout: 10000 });
    assert.equal(ran.status, 1, ran.stderr); assert.equal(ran.stderr, '');
    assert.match(ran.stdout, /# fail 1/);
    const original = capture({ stdout: ran.stdout, exitCode: 1 });
    const response = readerFor([original]).execute(request({ budget: { maxResponseBytes: 8192 } }));
    const item = itemOf(response); assertSchema(response);
    assert.equal(item.verdict.status, 'fail'); assert.equal(item.runner, null); // no new inferred counts
    assert.equal(item.trust, 'untrusted-data'); assert.equal(response.executionAuthorized, false);
    assert.equal(response.source?.captureDigest, contextGatewayOutputCaptureDigest(original));
    const required = item.evidence.filter(e => e.required);
    for (const fragment of ['not ok 13 - fixture regression', 'fixture cause is in the middle', "expected: 'expected'", "actual: 'observed'"]) {
      const hit = required.find(e => e.text.includes(fragment)); assert.ok(hit, fragment);
      assert.equal(hit.truncated, false);
      assert.equal(hit.text, ran.stdout.split('\n')[hit.startLine - 1]);
    }
    assert.ok(!required.some(e => e.text.includes('stack:')));
    assert.equal(response.status, 'partial'); assert.ok(item.truncation.viewOmittedLines > 0);
    // Missing stanza terminator, nested or truncated captures must not promote
    // arbitrary adjacent lines. The ordinary TAP failure verdict still holds.
    for (const malformed of [
      capture({ stdout: ran.stdout.replace(/(not ok 13[^]*?)( {2}\.\.\.)/, '$1  ...invalid'), exitCode: 1 }),
      capture({ stdout: ran.stdout.replace('# Subtest: fixture regression', '# other diagnostic'), exitCode: 1 }),
      capture({ stdout: ran.stdout, exitCode: 1, truncated: { stdout: true, stderr: false } }),
      capture({ stdout: ran.stdout, exitCode: 1, stderr: 'unknown reporter\n' }),
      capture({ stdout: ran.stdout, exitCode: 0 }),
    ]) {
      const bad = itemOf(readerFor([malformed]).execute(request({ budget: { maxResponseBytes: 8192 } })));
      assert.equal(bad.verdict.status, 'fail');
      assert.ok(!bad.evidence.some(e => e.required && e.text.includes('fixture cause is in the middle')));
    }
    const low = readerFor([original]).execute(request({ budget: { maxResponseBytes: 2048 } }));
    assert.ok(byteLength(serializeContextGatewayOutputResponse(low)) <= 2048);
    assert.notEqual(low.status, 'ok');
    if (low.status === 'partial') assert.equal(low.completeness.reason, 'budget');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('native stdin TAP synopsis checks the complete numbered plan and keeps failed diagnostics', () => {
  const dir = mkdtempSync(join(tmpdir(), 'di-native-tap-'));
  try {
    const path = join(dir, 'fixture.test.mjs'), env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
    const setup = "import {test} from 'node:test';\nimport assert from 'node:assert/strict';\n";
    const run = (withFailure: boolean) => {
      writeFileSync(path, setup + "for(let n=1;n<=12;n++)test('fixture '+n,()=>assert.equal(n,n));\n" +
        (withFailure ? "test('native regression',()=>assert.equal('observed','expected','native exact cause'));\n" : ''));
      const ran = spawnSync(process.execPath, ['--test', '--test-reporter=tap', path], { env, encoding: 'utf8', timeout: 10000 });
      assert.equal(ran.status, withFailure ? 1 : 0, ran.stderr); assert.equal(ran.stderr, ''); return ran.stdout;
    };
    const pass = run(false), failure = run(true);
    const ok = nativeTapSummary(Buffer.from(pass)); assert.equal(ok.status, 'reported-pass');
    assert.deepEqual(ok.summary, { total: 12, passed: 12, failed: 0 });
    const result = nativeTapSummary(Buffer.from(failure)); assert.equal(result.status, 'reported-fail');
    assert.deepEqual(result.summary, { total: 13, passed: 12, failed: 1 });
    assert.equal(result.processExitCode, null); assert.equal(result.taskAcceptance, null);
    assert.equal(result.modelCalls, 0); assert.equal(result.executionAuthorized, false);
    assert.equal(result.failures[0]?.name, 'native regression');
    if (result.status !== 'reported-fail') throw Error('required result');
    assert.ok(result.failures[0].diagnostic.some(([, text]) => text.includes('native exact cause')));
    assert.ok(result.failures[0].diagnostic.some(([, text]) => text.includes("expected: 'expected'")));
    for (const [line, text] of result.failures[0].diagnostic) assert.equal(failure.split('\n')[line - 1], text);
    assert.ok(byteLength(JSON.stringify(result)) < byteLength(failure));
    for (const bad of [
      failure.replace('# fail 1', '# fail 0'), failure.replace('ok 2 - fixture 2', 'ok 1 - fixture 2'),
      failure.replace('1..13', '1..14'), failure.replace('# suites 0', '# suites 1'),
      failure.replace('  failureType:', '  unrecognized:'), failure.replace('# Subtest: native regression', '# other'),
      failure.replace('# cancelled 0', '# cancelled 1'), failure.slice(0, -30),
      failure.replace('native exact cause', 'x'.repeat(300)),
    ]) {
      const no = nativeTapSummary(Buffer.from(bad)); assert.equal(no.status, 'unavailable');
      assert.equal(no.summary, null); assert.deepEqual(no.failures, []);
      assert.doesNotMatch(JSON.stringify(no), /native exact cause/);
    }
    const unsafe = nativeTapSummary(Buffer.from(failure.replace('native exact cause', ['pass', 'word', '=', 'not-for-display'].join(''))));
    assert.equal(unsafe.status, 'unavailable'); assert.doesNotMatch(JSON.stringify(unsafe), /not-for-display/);
    const invalid = nativeTapSummary(Buffer.from([0xff, 0xfe])); assert.equal(invalid.status, 'unavailable');
    const oversized = nativeTapSummary(Buffer.alloc(CONTEXT_GATEWAY_OUTPUT_LIMITS.maxCaptureStreamBytes + 1));
    assert.equal(oversized.status, 'unavailable');
    const cli = join(__dirname, 'context-gateway-output-cli.ts');
    const cmd = spawnSync(process.execPath, ['--import', 'tsx', cli, '--tap-stdin'], { encoding: 'utf8', input: failure, timeout: 10000 });
    assert.equal(cmd.status, 0, cmd.stderr); assert.deepEqual(JSON.parse(cmd.stdout), result);
    const portable = join(__dirname, '../../../packages/di-cli/bin/di.mjs');
    for (const [raw, native] of [[pass, ok], [failure, result]] as const) {
      const projected = spawnSync(process.execPath, [portable, 'tests', 'summarize', '--stdin', '--json'], { encoding: 'utf8', input: raw, timeout: 10000 });
      assert.equal(projected.status, 0, projected.stderr);
      const view = JSON.parse(projected.stdout).result;
      assert.deepEqual(view.summary, native.summary);
      assert.equal(view.status, native.status);
      assert.equal(view.sourceDigest, native.sourceDigest);
      assert.equal(view.sourceTextIncluded, false);
      assert.doesNotMatch(projected.stdout, /native regression|native exact cause|fixture 1/);
      const flat = view.failures.flatMap((f: {line: number; diagnosticRanges: {startLine: number; endLine: number}[]}) =>
        f.diagnosticRanges.flatMap(r => Array.from({length: r.endLine-r.startLine+1}, (_,i) => r.startLine+i)));
      assert.deepEqual(flat, native.failures.flatMap(f => f.diagnostic.map(([n]) => n)));
      assert.deepEqual(view.failures.map((f: {line: number}) => f.line), native.failures.map(f => f.line));
    }
    const unsafeRaw = failure.replace('native exact cause', ['pass', 'word', '=', 'not-for-display'].join(''));
    const metadataOnly = spawnSync(process.execPath, [portable, 'tests', 'summarize', '--stdin', '--json'], { encoding: 'utf8', input: unsafeRaw, timeout: 10000 });
    assert.equal(metadataOnly.status, 0, metadataOnly.stderr); // no text disclosure: not a safety certification
    const metadata = JSON.parse(metadataOnly.stdout).result;
    assert.equal(metadata.contentSafetyVerified, false);
    assert.equal(metadata.sourceTextIncluded, false);
    assert.doesNotMatch(metadataOnly.stdout + metadataOnly.stderr, /not-for-display/);
    const rejected = spawnSync(process.execPath, ['--import', 'tsx', cli, '--tap-stdin'], { encoding: 'utf8', input: 'not TAP', timeout: 10000 });
    assert.equal(rejected.status, 1); assert.equal(JSON.parse(rejected.stdout).status, 'unavailable');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
