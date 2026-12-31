import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync, chmodSync, symlinkSync, rmSync, realpathSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { collectDoctor, compatibleNode, dependencyEvidence, classifyLine, logProjector, writeDiagnosticRecord, readDiagnosticRecord } from './di-doctor.mjs';
const setup=()=>realpathSync(mkdtempSync(join(tmpdir(),'di-doctor-test-')));
const write=(root,file,content)=>{const p=join(root,file);mkdirSync(dirname(p),{recursive:true});writeFileSync(p,content);};
const now=new Date('2026-01-01T10:00:00.000Z');
const record=(logs,service='web')=>({schemaVersion:1,service,attempt:'00000000-0000-4000-8000-000000000001',checkoutSha:'0'.repeat(40),startedAt:now.toISOString(),observedAt:now.toISOString(),stage:'exited',exitCode:1,signal:null,logs});
test('Node compatibility and missing/outdated lockfile and dependency evidence without running installed code',()=>{
 const root=setup();try{
  assert.equal(compatibleNode('22.22.2'),false);assert.equal(compatibleNode('22.22.3'),true);assert.equal(compatibleNode('24.14.9'),false);assert.equal(compatibleNode('24.15.0'),true);assert.equal(compatibleNode('26.0.0'),true);assert.equal(compatibleNode('25.1.0'),false);
  write(root,'package.json',JSON.stringify({packageManager:'pnpm@10.28.0'}));write(root,'pnpm-lock.yaml','fixture-lock');
  let r=dependencyEvidence(root);assert.equal(r.lock,'missing');assert.equal(r.files.pdfjs,'missing');assert.equal(r.managerExpected,'10.28.0');
  write(root,'node_modules/.pnpm/lock.yaml','older');write(root,'node_modules/.modules.yaml','packageManager: pnpm@10.28.0\nprivateStore: redacted-fixture\n');
  r=dependencyEvidence(root);assert.equal(r.lock,'different');assert.equal(r.managerInstalled,'10.28.0');assert.ok(!JSON.stringify(r).includes('redacted-fixture'));
  write(root,'node_modules/.pnpm/lock.yaml','fixture-lock');write(root,'apps/web/node_modules/pdfjs-dist/package.json','not executable, presence only');r=dependencyEvidence(root);assert.equal(r.lock,'match');assert.equal(r.files.pdfjs,'present');
 }finally{rmSync(root,{recursive:true,force:true});}
});
test('doctor distinguishes fixed health outcomes, does not disclose paths or raw values',async()=>{
 const root=setup(),seen=[];try{const outcomes={api:'healthy',web:'unexpected-service-or-http-error',proxy:'not-listening'};const r=await collectDoctor(root,{node:'24.24.0',probe:async k=>{seen.push(k);return outcomes[k];},now,git:()=>({sha:null,trackedChanges:'unknown'})});assert.deepEqual(seen,['api','web','proxy']);assert.deepEqual(r.loopback,outcomes);assert.equal(r.rawLogsIncluded,false);assert.equal(r.executionAuthorized,false);assert.equal(r.externalNetworkUsed,false);assert.equal(r.logs.api.status,'not-configured');assert.ok(!JSON.stringify(r).includes(root));}finally{rmSync(root,{recursive:true,force:true});}
});
test('output classification has fixed codes and bounded state; partial lines, overrun and raw privacy',()=>{
 assert.equal(classifyLine('Error: listen EPERM /tmp/tsx-1000/152.pipe'),'ipc-permission');assert.equal(classifyLine('Error: EADDRINUSE'),'port-in-use');assert.equal(classifyLine('API failed to start; verify server configuration and port.'),'api-startup-error');assert.equal(classifyLine('Application bundle generation failed'),'compilation-error');
 const l=logProjector();l.push('stderr',Buffer.from('TS2307 Cannot find module \'pdf'));l.push('stderr',Buffer.from('js-dist\' and private example-value\n'));l.push('stdout',Buffer.from('arbitrary private text\n'));l.push('stdout',Buffer.from('x'.repeat(5000)));l.finish();let r=l.snapshot();assert.equal(r.counts['missing-pdfjs'],1);assert.equal(r.counts.other,2);assert.equal(r.truncated,true);assert.ok(!JSON.stringify(r).includes('private example-value'));
 const big=logProjector();for(let i=0;i<101;i++)big.push('stdout',Buffer.from('x\n'.repeat(100)));r=big.snapshot();assert.equal(r.total,10000);assert.equal(r.truncated,true);
});
test('private file evidence owner-only, strict projection, bound to service and historical state',()=>{
 const root=setup(),dir=setup();try{const l=logProjector();l.push('stderr',Buffer.from('Could not resolve pdfjs-dist\n'));const r=record(l.snapshot());assert.equal(readDiagnosticRecord(dir,root,'web',now).status,'not-recorded');writeDiagnosticRecord(dir,root,r);assert.deepEqual(readDiagnosticRecord(dir,root,'web',now),{status:'observed',record:r});assert.equal(readDiagnosticRecord(dir,root,'web',new Date(+now+120001)).status,'historical');assert.ok(!readFileSync(join(dir,'di-web-diagnostics.json'),'utf8').includes('Could not resolve'));
  assert.throws(()=>writeDiagnosticRecord(dir,root,{...r,raw:'unsafe'}));assert.throws(()=>writeDiagnosticRecord(root,root,r));chmodSync(join(dir,'di-web-diagnostics.json'),0o644);assert.equal(readDiagnosticRecord(dir,root,'web',now).status,'unavailable');assert.throws(()=>writeDiagnosticRecord(dir,root,r));
  rmSync(join(dir,'di-web-diagnostics.json'));write(root,'fixture.json','{}');symlinkSync(join(root,'fixture.json'),join(dir,'di-web-diagnostics.json'));assert.equal(readDiagnosticRecord(dir,root,'web',now).status,'unavailable');assert.throws(()=>writeDiagnosticRecord(dir,root,r));
 }finally{rmSync(root,{recursive:true,force:true});rmSync(dir,{recursive:true,force:true});}
});
test('separate doctor state remains writable and readable while journal dir is 0500',async()=>{
 const root=setup(),journal=setup(),doctor=setup();
 try{
  const l=logProjector();l.push('stdout',Buffer.from('Application bundle generation complete\n'));l.finish();
  const r=record(l.snapshot(),'web');
  writeDiagnosticRecord(doctor,root,r);
  assert.equal(existsSync(join(journal,'di-web-diagnostics.json')),false);
  writeFileSync(join(doctor,'di-web-diagnostics.json.lock'),'',{mode:0o600});
  chmodSync(journal,0o500);
  try{
   assert.deepEqual(readDiagnosticRecord(doctor,root,'web',now),{status:'observed',record:r});
   const report=await collectDoctor(root,{stateDir:doctor,node:'24.24.0',probe:async()=> 'not-listening',now,git:()=>({sha:null,trackedChanges:'unknown'})});
   assert.equal(report.logs.web.status,'observed');
   writeDiagnosticRecord(doctor,root,{...r,attempt:'00000000-0000-4000-8000-000000000002'});
   assert.equal(readDiagnosticRecord(doctor,root,'web',now).status,'observed');
   assert.equal(existsSync(join(journal,'di-web-diagnostics.json.lock')),false);
  }finally{chmodSync(journal,0o700);}
 }finally{for(const dir of [root,journal,doctor])rmSync(dir,{recursive:true,force:true});}
});
test('without explicit execute CLI previews; unknown flags and unsafe run scope fail closed',()=>{
 const script=new URL('./di-doctor.mjs',import.meta.url);const run=args=>spawnSync(process.execPath,[script.pathname,...args],{encoding:'utf8',timeout:3000});
 const h=run([]);assert.equal(h.status,0);assert.equal(JSON.parse(h.stdout).mode,'preview');assert.notEqual(run(['check']).status,0);assert.notEqual(run(['run','--service','arbitrary','--state-dir','/tmp','--execute']).status,0);assert.notEqual(run(['run','--service','api','--state-dir','/tmp','--execute']).status,0);
});

test('probe-time snapshot refresh is observed against one final clock; genuine old and future remain historical',async()=>{
 const root=setup(),dir=setup();try{
  const l=logProjector();l.push('stdout',Buffer.from('Application bundle generation complete\n'));l.finish();
  const api={...record(l.snapshot(),'api'),stage:'running',exitCode:null};
  const web={...record(l.snapshot(),'web'),stage:'running',exitCode:null};
  writeDiagnosticRecord(dir,root,api);writeDiagnosticRecord(dir,root,web);
  let tick=+now,clockReads=0;
  const opts={stateDir:dir,node:'24.24.0',git:()=>({sha:null,trackedChanges:'unknown'}),clock:()=>{clockReads++;return new Date(tick);}};
  const report=await collectDoctor(root,{...opts,probe:async key=>{
   if(key==='api'){tick+=5;writeDiagnosticRecord(dir,root,{...api,observedAt:new Date(tick).toISOString()});}
   if(key==='web'){tick+=6;writeDiagnosticRecord(dir,root,{...web,observedAt:new Date(tick).toISOString()});}
   if(key==='proxy')tick+=1;
   return 'healthy';
  }});
  assert.equal(clockReads,1);assert.equal(report.observedAt,new Date(+now+12).toISOString());assert.equal(report.logs.api.status,'observed');assert.equal(report.logs.web.status,'observed');
  // Fixed fixture time remains fixed; neither a genuine future sample nor
  // a stale sample is upgraded to observed. The exact boundary is inclusive.
  const fixed=await collectDoctor(root,{...opts,now,probe:async()=> 'healthy'});assert.equal(clockReads,1);assert.equal(fixed.logs.api.status,'historical');assert.equal(fixed.logs.web.status,'historical');
  const freshBoundary=await collectDoctor(root,{...opts,now:new Date(+now+120005),probe:async()=> 'healthy'});assert.equal(freshBoundary.logs.api.status,'observed');
  const old=await collectDoctor(root,{...opts,now:new Date(+now+120012),probe:async()=> 'healthy'});assert.equal(old.logs.api.status,'historical');assert.equal(old.logs.web.status,'historical');
  await assert.rejects(collectDoctor(root,{...opts,clock:()=>new Date(NaN),probe:async()=> 'healthy'}));
 }finally{rmSync(root,{recursive:true,force:true});rmSync(dir,{recursive:true,force:true});}
});
