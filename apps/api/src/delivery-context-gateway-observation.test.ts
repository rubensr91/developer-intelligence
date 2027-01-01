import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app';
import { canonicalDeliveryJson } from './delivery/snapshots';
import { createContextGatewayOutputReader, nativeTapSummary, serializeContextGatewayOutputResponse } from './delivery/context-gateway-output';
import { gatewayObservationView, openGatewayObservationWriter, projectGatewayObservation, nativeTapObservationView, projectNativeTapObservation } from './delivery/context-gateway-observation';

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
  const { dir, parent } = fixture(t);
  const nativeDir=join(parent,'native'); mkdirSync(nativeDir,{mode:0o700});
  const cliEnv={...process.env,DI_NATIVE_TAP_OBSERVATION_DIR:nativeDir,DI_MCP_GATEWAY_OBSERVATION_DIR:dir};
  const cli=spawnSync(process.execPath,['--import','tsx',join(__dirname,'context-gateway-output-cli.ts'),'--tap-stdin','--observe'],{env:cliEnv,encoding:'utf8',input:'not TAP',timeout:10000});
  assert.equal(cli.status,1); assert.equal(JSON.parse(cli.stderr).nativeObservation,'recorded');
  openGatewayObservationWriter(dir, [])!.record(reader.execute(request));
  const env = { RADAR_SOURCES:'none', JOBS_LEVER_SOURCES:'none', JOBS_PUBLIC_SOURCES:'none', AI_PROVIDER:'none', DATABASE_URL:'',
    DI_MCP_GATEWAY_OBSERVATION_DIR: dir, DI_NATIVE_TAP_OBSERVATION_DIR:nativeDir };
  const app = await NestFactory.create(AppModule.register({ pool: null, env }), { logger: false, bodyParser: false });
  try {
    await app.listen(0, '127.0.0.1');
    const url = await app.getUrl() + '/api/agents';
    const response = await fetch(url);
    assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store');
    const body = await response.json();
    assert.equal(body.contextGatewayObservation.status, 'observed');
    assert.equal(body.contextGatewayObservation.observation.observedTokens, null);
    assert.equal(body.nativeTapObservation.status,'observed');
    assert.equal(body.linkedEvaluation.status,'missing');
    const linked={schemaVersion:1,observedAt:new Date().toISOString(),source:'linked-gateway-evaluation',trust:'caller-declared-unverified',
      mode:'gateway-used',status:'not-comparable',pairs:1,qualityRegression:null,baseline:null,candidate:null,
      observedTokens:null,actualCost:null,independentAcceptanceVerified:false,executionAuthorized:false};
    writeFileSync(join(nativeDir,'linked-evaluation-observation.json'),canonicalDeliveryJson(linked),{mode:0o600});
    const next=await fetch(url).then(r=>r.json());
    assert.equal(next.linkedEvaluation.status,'observed');
    assert.deepEqual(next.linkedEvaluation.observation,linked);
    assert.equal(next.nativeTapObservation.status,'observed');
    assert.equal(body.nativeTapObservation.observation.status,'unavailable');
    assert.equal(body.nativeTapObservation.observation.reason,'unsupported-tap');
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
    assert.equal(body.nativeTapObservation.status,'remote-disabled');
    assert.equal(body.linkedEvaluation.status,'remote-disabled');
    assert.equal(body.nativeTapObservation.observation,null);
  } finally { await remote.close(); }
});

test('native TAP CLI observation is explicit, metadata only, separate from Gateway, and fresh', t => {
  const { dir, parent }=fixture(t);
  const nativeDir=join(parent,'native'); mkdirSync(nativeDir,{mode:0o700});
  const nativeFile=join(nativeDir,'native-tap-observation.json');
  const source=join(parent,'fixture.test.mjs'), env={...process.env}; delete env.NODE_TEST_CONTEXT;
  const setup="import {test} from 'node:test';\nimport assert from 'node:assert/strict';\n";
  const run=(failed:boolean) => {
    writeFileSync(source,setup+"for(let n=1;n<=12;n++)test('private fixture '+n,()=>assert.equal(n,n));\n"+
      (failed?"test('private failed fixture',()=>assert.equal('observed','expected','private exact cause'));\n":""));
    const r=spawnSync(process.execPath,['--test','--test-reporter=tap',source],{env,encoding:'utf8',timeout:10000});
    assert.equal(r.status,failed?1:0,r.stderr); assert.equal(r.stderr,''); return r.stdout;
  };
  const failed=run(true),pass=run(false);
  const invoke=(input:string, observe:boolean, observationDir=nativeDir, gatewayDir=dir) =>
    spawnSync(process.execPath,['--import','tsx',join(__dirname,'context-gateway-output-cli.ts'),'--tap-stdin',...(observe?['--observe']:[])],
      {input,encoding:'utf8',timeout:10000,env:{...env,DI_NATIVE_TAP_OBSERVATION_DIR:observationDir,DI_MCP_GATEWAY_OBSERVATION_DIR:gatewayDir}});
  openGatewayObservationWriter(dir,[])!.record(reader.execute(request));
  const baseline=invoke(failed,false); assert.equal(baseline.status,0,baseline.stderr);
  assert.equal(baseline.stderr,''); assert.deepEqual(readdirSync(nativeDir),[]);
  assert.equal(nativeTapObservationView(nativeDir,true,[dir]).status,'missing');
  const marked=invoke(failed,true); assert.equal(marked.status,0,marked.stderr);
  assert.equal(marked.stdout,baseline.stdout); assert.equal(JSON.parse(marked.stderr).nativeObservation,'recorded');
  const view=nativeTapObservationView(nativeDir,true,[dir]);
  assert.equal(view.status,'observed'); assert.equal(view.observation?.status,'reported-fail');
  assert.deepEqual(view.observation?.summary,{total:13,passed:12,failed:1});
  assert.equal(view.observation?.sourceBytes,Buffer.byteLength(failed));
  assert.equal(view.observation?.responseBytes,Buffer.byteLength(marked.stdout));
  assert.equal(view.observation?.observedTokens,null); assert.equal(view.observation?.processExitCode,null);
  assert.equal(view.observation?.taskAcceptance,null); assert.equal(view.observation?.actualCost,null);
  assert.doesNotMatch(readFileSync(nativeFile,'utf8'),/private fixture|private failed fixture|private exact cause|digest|path|session/i);
  assert.deepEqual(readdirSync(dir),[filename]); assert.deepEqual(readdirSync(nativeDir),['native-tap-observation.json']);
  assert.equal(nativeTapObservationView(nativeDir,true,[dir],Date.parse(view.observation!.observedAt)+120001).status,'stale');
  assert.equal(nativeTapObservationView(nativeDir,true,[dir],Date.parse(view.observation!.observedAt)-1).status,'stale');
  assert.equal(nativeTapObservationView(nativeDir,false,[]).status,'remote-disabled');
  assert.equal(nativeTapObservationView(undefined,true,[]).status,'not-configured');
  assert.equal(nativeTapObservationView(dir,true,[dir]).status,'unavailable');
  const raw=readFileSync(nativeFile,'utf8');
  assert.equal(JSON.parse(invoke(pass,true,dir).stderr).nativeObservation,'unavailable');
  assert.equal(readFileSync(nativeFile,'utf8'),raw); assert.deepEqual(readdirSync(dir),[filename]);
  const alias=join(parent,'alias'); symlinkSync(nativeDir,alias);
  assert.equal(JSON.parse(invoke(pass,true,alias).stderr).nativeObservation,'unavailable');
  chmodSync(nativeDir,0o755);
  assert.equal(JSON.parse(invoke(pass,true).stderr).nativeObservation,'unavailable');
  chmodSync(nativeDir,0o700);
  writeFileSync(nativeFile,canonicalDeliveryJson({...view.observation,sourceDigest:'untrusted extra'}),{mode:0o600});
  assert.equal(nativeTapObservationView(nativeDir,true,[dir]).status,'unavailable');
  assert.equal(JSON.parse(invoke(pass,true).stderr).nativeObservation,'unavailable');
  assert.match(readFileSync(nativeFile,'utf8'),/untrusted extra/);
  writeFileSync(nativeFile,raw,{mode:0o600});
  assert.equal(JSON.parse(invoke(pass,true).stderr).nativeObservation,'recorded');
  assert.equal(nativeTapObservationView(nativeDir,true,[dir]).observation?.status,'reported-pass');
  assert.equal(gatewayObservationView(dir,true).status,'observed');
});

test('native TAP projection and denied observation preserve actual output without private metadata', t=>{
  const {parent,dir}=fixture(t);
  const source=join(parent,'actual.test.mjs');
  writeFileSync(source,"import {test} from 'node:test';\ntest('private named regression',()=>{});\n");
  const env={...process.env}; delete env.NODE_TEST_CONTEXT;
  const ran=spawnSync(process.execPath,['--test','--test-reporter=tap',source],{env,encoding:'utf8',timeout:10000});
  assert.equal(ran.status,0,ran.stderr);
  const result=nativeTapSummary(Buffer.from(ran.stdout));
  const projected=projectNativeTapObservation(result,new Date().toISOString());
  assert.equal(projected.status,'reported-pass');
  assert.deepEqual(projected.summary,{total:1,passed:1,failed:0});
  assert.equal(projected.sourceBytes,Buffer.byteLength(ran.stdout));
  assert.equal(projected.responseBytes,Buffer.byteLength(JSON.stringify(result)+'\n'));
  assert.doesNotMatch(JSON.stringify(projected),/private named regression|digest|path|session/i);
  const same=spawnSync(process.execPath,['--import','tsx',join(__dirname,'context-gateway-output-cli.ts'),'--tap-stdin','--observe'],
    {env:{...env,DI_NATIVE_TAP_OBSERVATION_DIR:dir,DI_MCP_GATEWAY_OBSERVATION_DIR:dir},encoding:'utf8',input:ran.stdout,timeout:10000});
  assert.equal(same.status,0,same.stderr);
  assert.deepEqual(JSON.parse(same.stdout),result);
  assert.equal(JSON.parse(same.stderr).nativeObservation,'unavailable');
  assert.deepEqual(readdirSync(dir),[]);
});
