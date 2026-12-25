import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { spawnSync } from 'node:child_process';
import { localAgentCheck } from './local-agent-check.mjs';

test('inventory detects executable metadata without invoking it or leaking paths', () => {
  const dir = mkdtempSync(join(tmpdir(), 'di-local-check-'));
  try {
    const marker = join(dir, 'ran');
    const executable = join(dir, 'opencode');
    writeFileSync(executable, '#!/bin/sh\ntouch "' + marker + '"\n', { mode: 0o700 });
    chmodSync(executable, 0o700);
    // Not executable: must not count.
    writeFileSync(join(dir, 'bwrap'), 'fixture', { mode: 0o600 });
    const output = localAgentCheck({ path: ['.', dir].join(delimiter), platform:'linux',
      arch:'x64', node:'26.15.1', readLinuxNumber: () => 1, linuxFileExists: () => true });
    assert.equal(output.executablesOnAbsolutePath.opencode, true);
    assert.equal(output.executablesOnAbsolutePath.bwrap, false);
    assert.equal(output.engineInvoked, false);
    assert.equal(output.sandboxVerified, false);
    assert.equal(output.cancellationVerified, false);
    assert.equal(output.decision, 'no-go-until-explicit-isolated-probe');
    assert.equal(existsSync(marker), false);
    assert.ok(!JSON.stringify(output).includes(dir));
    assert.equal(output.engineVersion, null);
  } finally { rmSync(dir, { recursive:true, force:true }); }
});

test('unsupported platforms are unknown, not falsely verified', () => {
  const output = localAgentCheck({ path:'/not-used', platform:'darwin', readLinuxNumber: () => { throw Error('unexpected'); } });
  assert.equal(output.linuxHints, null);
  assert.equal(output.executablesOnAbsolutePath, null);
  assert.equal(output.decision, 'no-go-until-explicit-isolated-probe');
});

test('CLI emits only bounded JSON, and rejects arbitrary arguments', () => {
  const cmd = new URL('./local-agent-check.mjs', import.meta.url);
  const ok = spawnSync(process.execPath, [cmd.pathname], { encoding:'utf8', env: { PATH:'/nonexistent' } });
  assert.equal(ok.status, 0);
  assert.equal(JSON.parse(ok.stdout).mode, 'inventory-only');
  assert.equal(JSON.parse(ok.stdout).engineInvoked, false);
  const bad = spawnSync(process.execPath, [cmd.pathname, '--execute'], { encoding:'utf8', env: { PATH:'/nonexistent' } });
  assert.equal(bad.status, 2);
  assert.equal(bad.stdout, '');
});

import { parseProbeArgs, parseProbeResponse, inspectInitialize, initializeRequest, newSessionRequest, closeSessionRequest, sandboxArgs } from './local-acp-probe.mjs';

const exampleHash='a'.repeat(64),exampleVersion='2.6.6';
test('ACP local probe rejects arbitrary arguments and requires explicit hash/version and binary',()=>{
  assert.equal(parseProbeArgs([]),null);
  for(const args of [['--execute'],['--binary','/fixture/engine'],['--execute','--binary','relative','--sha256',exampleHash,'--version',exampleVersion],['--execute','--binary','/fixture/engine','--sha256',exampleHash,'--version',exampleVersion,'--prompt','fixture']])assert.throws(()=>parseProbeArgs(args));
  const options=parseProbeArgs(['--execute','--binary','/fixture/engine','--sha256',exampleHash,'--version',exampleVersion,'--session-lifecycle']);
  assert.equal(options.sessionLifecycle,true);
  const preview=spawnSync(process.execPath,[new URL('./local-acp-probe.mjs',import.meta.url).pathname],{encoding:'utf8',env:{PATH:'/nonexistent'}});
  assert.equal(preview.status,0);assert.equal(JSON.parse(preview.stdout).engineInvoked,false);
});
test('real-shaped ACP initialization keeps auth advertised separate from authorization and capabilities declared',()=>{
  const result={protocolVersion:1,agentInfo:{name:'OpenCode',version:exampleVersion},
    agentCapabilities:{_meta:{fixture:true},loadSession:true,mcpCapabilities:{http:true},promptCapabilities:{image:true},sessionCapabilities:{close:{}}},authMethods:[{id:'fixture-login'}]};
  const parsed=parseProbeResponse(Buffer.from(JSON.stringify({jsonrpc:'2.0',id:1,result})),1);
  const observed=inspectInitialize(parsed,exampleVersion);
  assert.equal(observed.authMethodCount,1);assert.equal(observed.sessionCloseDeclared,true);
  assert.deepEqual(observed.capabilityNames,['_meta','loadSession','mcpCapabilities','promptCapabilities','sessionCapabilities']);
  assert.throws(()=>inspectInitialize({...result,protocolVersion:2},exampleVersion));
  assert.throws(()=>inspectInitialize({...result,agentInfo:{name:'different',version:exampleVersion}},exampleVersion));
  assert.throws(()=>parseProbeResponse(Buffer.from('{"jsonrpc":"2.0","id":1,"id":2,"result":{}}'),1),/duplicate/);
  assert.throws(()=>parseProbeResponse(Buffer.from(JSON.stringify({jsonrpc:'2.0',id:2,result})),1));
  assert.throws(()=>parseProbeResponse(Buffer.alloc(65537,65),1));
});
test('ACP wire methods and sandbox arguments are closed, no user HOME, auth, network share or prompt',()=>{
  assert.equal(initializeRequest().method,'initialize');assert.deepEqual(initializeRequest().params.clientCapabilities,{});
  assert.deepEqual(newSessionRequest(),{jsonrpc:'2.0',id:2,method:'session/new',params:{cwd:'/work/project',mcpServers:[]}});
  assert.deepEqual(closeSessionRequest('ses_fixture'),{jsonrpc:'2.0',id:3,method:'session/close',params:{sessionId:'ses_fixture'}});
  assert.throws(()=>closeSessionRequest('/etc/passwd'));
  const args=sandboxArgs('/tmp/fixture-binary','/tmp/fixture-work');
  assert.ok(args.includes('--clearenv'));assert.ok(args.includes('--unshare-net'));assert.ok(args.includes('--die-with-parent'));
  assert.ok(!args.includes('--share-net'));assert.ok(!args.includes('/home'));assert.ok(!args.includes('/etc'));
  assert.deepEqual(args.slice(-2),['/opt/opencode','acp']);
});

test('invalid ELF cannot launch even with explicit execute and supplied hash',()=>{
  const dir=mkdtempSync(join(tmpdir(),'di-acp-invalid-'));
  try{
    const path=join(dir,'fixture');writeFileSync(path,Buffer.alloc(64,65),{mode:0o700});
    const result=spawnSync(process.execPath,[new URL('./local-acp-probe.mjs',import.meta.url).pathname,'--execute','--binary',path,'--sha256',exampleHash,'--version',exampleVersion],{encoding:'utf8'});
    assert.equal(result.status,1);const report=JSON.parse(result.stdout);
    assert.equal(report.reason,'unsupported-elf');assert.equal(report.engineInvoked,false);assert.equal(report.engineLaunchAttempted,false);
    assert.equal(report.executionAuthorized,false);assert.equal(report.inferenceAuthorized,false);
    assert.ok(!result.stdout.includes(dir));
  }finally{rmSync(dir,{recursive:true,force:true});}
});
