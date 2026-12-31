import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app';
import { canonicalDeliveryJson } from './delivery/snapshots';
import { createContextGatewayOutputReader, serializeContextGatewayOutputResponse } from './delivery/context-gateway-output';
import { gatewayObservationView, openGatewayObservationWriter, projectGatewayObservation } from './delivery/context-gateway-observation';

const filename = 'gateway-observation.json';
const contextRef = 'CTX-PRIVATE-FIXTURE';
const outputRef = 'OUT-PRIVATE-FIXTURE';
const reader = createContextGatewayOutputReader({ contextRef, scopeId: 'SCOPE-PRIVATE-FIXTURE', captures: [{
  contextRef, outputRef, kind: 'test', exitCode: 1, signal: null, timedOut: false, cancelled: false, resultUnknown: false,
  stdout: 'not ok 1 - private fixture text\n', stderr: '', truncated: { stdout: false, stderr: false }, original: { retained: false },
}] });
const request = { schemaVersion: 1, contextRef, outputRef, operation: 'output', kind: 'test', budget: { maxResponseBytes: 4096 } };
function fixture(t: TestContext) {
  const parent = mkdtempSync(join(tmpdir(), 'di-gw-observation-'));
  const dir = join(parent, 'observations'); mkdirSync(dir, { mode: 0o700 });
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  return { parent, dir, file: join(dir, filename) };
}
test('closed last-response projection keeps only safe metrics; estimates are never observed tokens', t => {
  const { dir, file } = fixture(t);
  const a = openGatewayObservationWriter(dir, [])!;
  const b = openGatewayObservationWriter(dir, [])!;
  assert.ok(a && b);
  assert.equal(gatewayObservationView(dir, true).status, 'missing');
  const response = reader.execute(request);
  assert.equal(response.status, 'ok');
  const text = serializeContextGatewayOutputResponse(response);
  a.record(response);
  const view = gatewayObservationView(dir, true);
  assert.equal(view.status, 'observed');
  assert.equal(view.observation?.responseBytes, Buffer.byteLength(text));
  assert.equal(view.observation?.selectedCount, response.data.items.length);
  assert.equal(view.observation?.sourceBytes, response.metrics.sourceBytes);
  assert.equal(view.observation?.estimatedTokens?.before, response.metrics.estimatedInputTokensBefore);
  assert.equal(view.observation?.observedTokens, null);
  assert.equal(view.observation?.schemaVersion, 2);
  if (view.observation?.schemaVersion !== 2) throw Error('v2 observation expected');
  assert.deepEqual(view.observation.outputPayload,{structuredBytes:response.metrics.structuredBytes,compactedBytes:response.metrics.compactedBytes});
  assert.equal(view.observation.computeCache,'not-applicable');
  const raw = readFileSync(file, 'utf8');
  assert.doesNotMatch(raw, /PRIVATE-FIXTURE|private fixture text|digest|cursor|path|session/i);
  assert.deepEqual(readdirSync(dir), [filename]);
  const foreign = reader.execute({ ...request, contextRef: 'CTX-OTHER' });
  assert.equal(foreign.status, 'unavailable');
  b.record(foreign);
  const last = gatewayObservationView(dir, true);
  assert.equal(last.observation?.status, 'unavailable');
  assert.equal(last.observation?.estimatedTokens, null);
  assert.equal(last.observation?.sourceBytes, null);
  assert.equal(last.observation?.selectedCount, 0);
  assert.deepEqual(readdirSync(dir), [filename]);
  assert.equal(gatewayObservationView(dir, true, Date.parse(last.observation!.observedAt) + 120001).status, 'stale');
  assert.equal(gatewayObservationView(dir, true, Date.parse(last.observation!.observedAt) - 1).observation, null);
});
test('v1 metadata remains readable and can advance to a verified v2 projection', t => {
  const { dir, file } = fixture(t);
  const v2 = projectGatewayObservation(reader.execute(request), new Date().toISOString());
  const { outputPayload, computeCache, ...fields } = v2;
  assert.ok(outputPayload); assert.equal(computeCache,'not-applicable');
  const v1 = { ...fields, schemaVersion: 1 };
  writeFileSync(file, canonicalDeliveryJson(v1), { mode: 0o600 });
  assert.deepEqual(gatewayObservationView(dir,true).observation,v1);
  openGatewayObservationWriter(dir,[])!.record(reader.execute(request));
  const upgraded = gatewayObservationView(dir,true).observation;
  assert.equal(upgraded?.schemaVersion,2);
  for(const invalid of [{...v2,computeCache:'hit'},{...v2,outputPayload:{...outputPayload,compactedBytes:v2.responseBytes+1}}, {...v2,estimatedTokens:{...v2.estimatedTokens,before:99999}}, {...v2,outputPayload:null}]) {
    writeFileSync(file,canonicalDeliveryJson(invalid),{mode:0o600});
    assert.equal(gatewayObservationView(dir,true).status,'unavailable');
    openGatewayObservationWriter(dir,[])?.record(reader.execute(request));
    assert.equal(readFileSync(file,'utf8'),canonicalDeliveryJson(invalid));
  }
});
test('opt-in absent, remote disabled, unsafe paths and root replacement fail closed', t => {
  const { dir, parent, file } = fixture(t);
  assert.equal(openGatewayObservationWriter(undefined, []), null);
  assert.equal(gatewayObservationView(undefined, true).status, 'not-configured');
  assert.equal(gatewayObservationView(dir, false).status, 'remote-disabled');
  assert.equal(openGatewayObservationWriter(dir, [parent]), null);
  assert.equal(openGatewayObservationWriter(process.cwd(), []), null);
  const alias = join(parent, 'alias'); symlinkSync(dir, alias);
  assert.equal(openGatewayObservationWriter(alias, []), null);
  assert.equal(gatewayObservationView(alias, true).status, 'unavailable');
  chmodSync(dir, 0o755);
  assert.equal(openGatewayObservationWriter(dir, []), null);
  chmodSync(dir, 0o700);
  const writer = openGatewayObservationWriter(dir, [])!;
  renameSync(dir, join(parent, 'old')); mkdirSync(dir, { mode: 0o700 });
  writer.record(reader.execute(request));
  assert.equal(gatewayObservationView(dir, true).status, 'missing');
  assert.throws(() => readFileSync(file));
  rmSync(dir, { recursive: true }); renameSync(join(parent, 'old'), dir);
  writer.record(reader.execute(request)); // revocation is latched.
  assert.equal(gatewayObservationView(dir, true).status, 'missing');
});
test('malformed, oversize, non-private, symlink and noncanonical evidence is rejected without overwrite', t => {
  const { dir, file, parent } = fixture(t);
  const original = projectGatewayObservation(reader.execute(request), new Date().toISOString());
  for (const raw of [JSON.stringify({ ...original, private: 'unexpected' }), 'x'.repeat(1025), '{', JSON.stringify(original)]) {
    writeFileSync(file, raw, { mode: 0o600 });
    assert.equal(gatewayObservationView(dir, true).status, 'unavailable');
    openGatewayObservationWriter(dir, [])?.record(reader.execute(request));
    assert.equal(readFileSync(file, 'utf8'), raw);
  }
  writeFileSync(file, canonicalDeliveryJson(original), { mode: 0o600 }); chmodSync(file, 0o644);
  assert.equal(gatewayObservationView(dir, true).status, 'unavailable');
  rmSync(file);
  const target = join(parent, 'unrelated'); writeFileSync(target, 'untouched', { mode: 0o600 });
  symlinkSync(target, file);
  assert.equal(gatewayObservationView(dir, true).status, 'unavailable');
  openGatewayObservationWriter(dir, [])?.record(reader.execute(request));
  assert.equal(readFileSync(target, 'utf8'), 'untouched');
});
test('AppModule exposes the last metadata only through existing guarded local agent endpoint', async t => {
  const { dir } = fixture(t);
  openGatewayObservationWriter(dir, [])!.record(reader.execute(request));
  const env = { RADAR_SOURCES:'none', JOBS_LEVER_SOURCES:'none', JOBS_PUBLIC_SOURCES:'none', AI_PROVIDER:'none', DATABASE_URL:'',
    DI_MCP_GATEWAY_OBSERVATION_DIR: dir };
  const app = await NestFactory.create(AppModule.register({ pool: null, env }), { logger: false, bodyParser: false });
  try {
    await app.listen(0, '127.0.0.1');
    const url = await app.getUrl() + '/api/agents';
    const response = await fetch(url);
    assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store');
    const body = await response.json();
    assert.equal(body.contextGatewayObservation.status, 'observed');
    assert.equal(body.contextGatewayObservation.observation.observedTokens, null);
    assert.doesNotMatch(JSON.stringify(body.contextGatewayObservation), /PRIVATE-FIXTURE|private fixture text/);
    assert.equal((await fetch(url, { headers: { Origin: 'https://outside.invalid' } })).status, 403);
  } finally { await app.close(); }
  const cred = createHash('sha256').update('synthetic gateway observation fixture').digest('hex');
  const remote = await NestFactory.create(AppModule.register({ pool: null, env: { ...env, DI_AUTH_MODE:'single-user',
    DI_AUTH_PASSWORD:cred, DI_HTTPS_ORIGIN:'https://di.example.invalid' } }), { logger: false, bodyParser: false });
  try {
    await remote.listen(0, '127.0.0.1');
    const response = await fetch(await remote.getUrl() + '/api/agents', { headers: { Authorization: 'Basic ' + Buffer.from('operator:' + cred).toString('base64') } });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.contextGatewayObservation.status, 'remote-disabled');
    assert.equal(body.contextGatewayObservation.observation, null);
  } finally { await remote.close(); }
});
