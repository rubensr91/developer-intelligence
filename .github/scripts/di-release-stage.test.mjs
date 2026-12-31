import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync, readFileSync, statSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { openStageJournal, openSupervisorJournal, rotationCandidate, rotateStageJournal, verifyReleaseDirectory, withStageLock, withSupervisorLock } from './di-release-state.mjs';
import { prepareRelease, requireStageStorage, requirePinnedPnpmVersion, stageCommandPlan, stageFailureReport, stageFixture, validateProject, validateReleaseTree, verifyPreparedRelease, verifyRuntimeExecutable, verifyStagePnpm } from './di-release-stage.mjs';
const config={schemaVersion:1,repository:'fixture/di',repositoryId:'101',origin:'https://github.com/fixture/di.git',branch:'develop',workflowId:'200'},a='a'.repeat(40),b='b'.repeat(40),now='2026-01-01T10:00:00.000Z';
const temp=()=>mkdtempSync(join(realpathSync(tmpdir()),'di-stage-'));
const record=(sha=a)=>({sha,previous:null,runId:'300',updatedAt:now,state:'preparing',reason:'reserved',tree:null,lockDigest:null});
const write=(root,file,value)=>{const p=join(root,file);mkdirSync(dirname(p),{recursive:true});writeFileSync(p,typeof value==='string'?value:JSON.stringify(value));};
function fixtureProject(root){write(root,'package.json',{name:'developer-intelligence',packageManager:'pnpm@10.28.0',scripts:{build:'pnpm -r build'},dependencies:{fixture:'^1.2.3'}});write(root,'apps/api/package.json',{name:'@di/api',scripts:{build:'tsc'}});write(root,'apps/web/package.json',{name:'@di/web',scripts:{build:'ng build'}});write(root,'pnpm-workspace.yaml','packages:\n  - apps/*\n');write(root,'pnpm-lock.yaml',"lockfileVersion: '9.0'\npackages:\n  example@1.2.3:\n    resolution: {integrity: sha512-example}\n");}
test('closed Git tree and package policy, no hooks, symlinks, submodules, alternate dependencies',()=>{
 const good=`100644 blob ${a}\tpackage.json\0`;assert.equal(validateReleaseTree(good),1);for(const row of [`120000 blob ${a}\tlink\0`,`160000 commit ${a}\tsub\0`,`100644 blob ${a}\tapps/web/.npmrc\0`,`100644 blob ${a}\t.gitmodules\0`,`100644 blob ${a}\t../escape\0`,`100644 blob ${a}\t.gitattributes\0`])assert.throws(()=>validateReleaseTree(row));
 const d=temp();try{fixtureProject(d);assert.match(validateProject(d),/^[a-f0-9]{64}$/);write(d,'pnpm-lock.yaml',"lockfileVersion: '9.0'\nresolution: {tarball: https://example.invalid/a.tgz}\n");assert.throws(()=>validateProject(d));fixtureProject(d);write(d,'apps/api/package.json',{name:'@di/api',scripts:{build:'tsc'},dependencies:{fixture:'file:/outside'}});assert.throws(()=>validateProject(d));}finally{rmSync(d,{recursive:true,force:true});}
});
test('journal private, exact identity, bounded reserve, no retry after failure or unknown, no concurrent lock',async()=>{
 const d=temp(),root=temp();try{const j=openStageJournal(d,root,config);j.reserve(record());assert.throws(()=>j.reserve(record(b)));j.finish(a,{...record(),state:'failed',reason:'install'});assert.throws(()=>j.reserve(record()));const j2=openStageJournal(d,root,config);assert.equal(j2.read().records[0].state,'failed');j2.reserve(record(b));j2.finish(b,{...record(b),state:'unknown',reason:'unknown'});assert.throws(()=>j2.reserve(record('c'.repeat(40))));assert.throws(()=>openStageJournal(d,root,{...config,repositoryId:'102'}));
 await withStageLock(d,root,async()=>assert.rejects(withStageLock(d,root,async()=>{})));chmodSync(join(d,'di-release-stage.json'),0o644);assert.throws(()=>openStageJournal(d,root,config));assert.throws(()=>verifyReleaseDirectory(root,root));
 }finally{rmSync(d,{recursive:true,force:true});rmSync(root,{recursive:true,force:true});}
});
test('ready evidence journal tied to candidate and one attempt only, prepared path cannot be forged from symlink',async()=>{
 const d=temp(),root=temp();try{const j=openStageJournal(d,root,config);j.reserve(record());j.finish(a,{...record(),state:'ready',reason:'ready',tree:b,lockDigest:'a'.repeat(64)});assert.equal(openStageJournal(d,root,config).read().records[0].tree,b);assert.throws(()=>j.finish(a,{...record(),state:'failed',reason:'build'}));symlinkSync(root,join(d,'alias'));assert.throws(()=>verifyReleaseDirectory(join(d,'alias'),root));
 await assert.rejects(verifyPreparedRelease({configPath:join(d,'absent'),stateDir:d,sha:a}));
 }finally{rmSync(d,{recursive:true,force:true});rmSync(root,{recursive:true,force:true});}
});
test('fixed command plan uses exact HTTPS origin, frozen lock, scripts off, private store/home; fixture failure stops sequence',async()=>{
 const p=stageCommandPlan({sha:a,origin:config.origin,branch:'develop'},{release:'/private/release',repo:'/private/release/repo',home:'/private/release/home',store:'/private/release/store'},'/trusted/pnpm');
 assert.ok(p.clone.args.includes(config.origin));assert.ok(p.clone.args.includes('--no-checkout'));assert.ok(p.install.args.includes('--ignore-scripts'));assert.ok(p.install.args.includes('--ignore-pnpmfile'));assert.ok(p.install.args.includes('--frozen-lockfile'));assert.equal(p.environment.HOME,'/private/release/home');assert.equal(p.environment.TMPDIR,p.environment.HOME);assert.equal(p.environment.GIT_ALLOW_PROTOCOL,'https');assert.equal(p.environment.COREPACK_ENABLE_NETWORK,'0');assert.ok(!Object.hasOwn(p.environment,'OPENAI_API_KEY'));assert.equal(p.buildApi.args.at(-1),'node_modules/typescript/bin/tsc');assert.equal(p.buildWeb.args.at(-1),'build');
 assert.throws(()=>stageCommandPlan({sha:a,origin:'file:///etc',branch:'develop'},{},'/trusted/pnpm'));
 const result=await stageFixture(p,async label=>label!=='install');assert.equal(result.state,'blocked');assert.equal(result.seen.at(-1),'install');assert.equal(result.executionAuthorized,false);assert.equal((await stageFixture(p,async()=>true)).state,'staged-declared');
 await assert.rejects(prepareRelease({configPath:'/missing',stateDir:'/missing',pnpmPath:'/missing',execute:false,allowNetworkInstall:true}));
});
test('no default activation, no incomplete local command',()=>{const p=new URL('./di-release-stage.mjs',import.meta.url).pathname;const call=a=>spawnSync(process.execPath,[p,...a],{encoding:'utf8'});assert.equal(JSON.parse(call([]).stdout).network,false);assert.notEqual(call(['--config','/not-present','--execute']).status,0);});

test('four-release bounded journal and previous release binding',()=>{
 const d=temp(),root=temp();try{const j=openStageJournal(d,root,config);for(const [i,c] of ['a','b','c','d'].entries()){const sha=c.repeat(40),previous=i===0?null:['a','b','c'][i-1].repeat(40);const r={...record(sha),previous};j.reserve(r);j.finish(sha,{...r,state:'ready',reason:'ready',tree:sha,lockDigest:'a'.repeat(64)});}assert.throws(()=>j.reserve(record('e'.repeat(40))));assert.equal(j.read().records.length,4);}finally{rmSync(d,{recursive:true,force:true});rmSync(root,{recursive:true,force:true});}
});

test('real executable metadata yields only closed runtime detail, mode 775 blocks before network/reservation',async()=>{
 const root=temp(),control=temp(),state=temp(),file=join(root,'private-executable'),alias=join(root,'private-alias');
 try{
  writeFileSync(file,'placeholder',{mode:0o755});
  const failure=(p,kind,detail)=>assert.throws(()=>verifyRuntimeExecutable(p,kind),e=>{assert.deepEqual(stageFailureReport(e),{state:'blocked',reason:'runtime',detail,activationAuthorized:false});assert.doesNotMatch(JSON.stringify(stageFailureReport(e)),/private-executable|private-alias/);return true;});
  assert.equal(verifyRuntimeExecutable(file,'pnpm'),file);
  chmodSync(file,0o775);failure(file,'pnpm','pnpm-writable-by-group-or-others');
  writeFileSync(join(control,'release.json'),JSON.stringify(config),{mode:0o600});
  await assert.rejects(prepareRelease({configPath:join(control,'release.json'),stateDir:state,pnpmPath:file,execute:true,allowNetworkInstall:true}),e=>stageFailureReport(e).detail==='pnpm-writable-by-group-or-others');
  assert.equal(openStageJournal(state,new URL('../..',import.meta.url).pathname,config).read().records.length,0);
  chmodSync(file,0o755);assert.equal(verifyRuntimeExecutable(file,'pnpm'),file);
  chmodSync(file,0o644);failure(file,'pnpm','pnpm-not-executable');
  symlinkSync(file,alias);failure(alias,'pnpm','pnpm-not-canonical');
  failure(root,'git','git-not-regular');failure(join(root,'missing'),'git','git-unavailable');failure('relative','pnpm','pnpm-not-canonical');
 }finally{for(const d of [root,control,state])rmSync(d,{recursive:true,force:true});}
});
test('pinned version mismatch and unknown exception never expose subprocess text',()=>{
 assert.equal(requirePinnedPnpmVersion('10.28.0\n'),'10.28.0');
 assert.throws(()=>requirePinnedPnpmVersion('arbitrary private output'),e=>{assert.deepEqual(stageFailureReport(e),{state:'blocked',reason:'runtime',detail:'pnpm-version-mismatch',activationAuthorized:false});return true;});
 assert.deepEqual(stageFailureReport(new Error('private message')), {state:'blocked',reason:'unknown',activationAuthorized:false});
 assert.deepEqual(stageFailureReport({reason:'runtime',detail:'private message'}),{state:'blocked',reason:'unknown',activationAuthorized:false});
});

test('stage checks pnpm with a fresh HOME before reserving or attesting a candidate', async t=>{
 const fixture=temp(),state=temp();
 t.after(()=>{rmSync(fixture,{recursive:true,force:true});rmSync(state,{recursive:true,force:true});});
 const configPath=join(fixture,'release.json'),shim=join(fixture,'shim'),standalone=join(fixture,'standalone');
 writeFileSync(configPath,JSON.stringify(config),{mode:0o600});
 writeFileSync(shim,'#!/bin/sh\n[ "$1" = --version ] && [ "$HOME" = "$OPERATOR_HOME" ] && printf "10.28.0\\n"\n',{mode:0o700});
 const ordinary=spawnSync(shim,['--version'],{env:{HOME:fixture,OPERATOR_HOME:fixture},encoding:'utf8'});
 assert.equal(ordinary.stdout.trim(),'10.28.0');
 await assert.rejects(prepareRelease({configPath,stateDir:state,pnpmPath:shim,execute:true,allowNetworkInstall:true}),
  error=>stageFailureReport(error).detail==='pnpm-version-unavailable');
 assert.equal(openStageJournal(state,new URL('../..',import.meta.url).pathname,config).read().records.length,0);
 writeFileSync(standalone,`#!/bin/sh
[ "$1" = --version ] && [ -d "$HOME" ] && [ ! -e "$HOME/.cache" ] &&
[ "$COREPACK_ENABLE_NETWORK" = 0 ] && [ -z "$COREPACK_HOME" ] && [ "$TMPDIR" = "$HOME" ] && touch "$TMPDIR/probe" && printf '10.28.0\\n'
`,{mode:0o700});
 writeFileSync(join(state,'sentinel'),'keep',{mode:0o600});
 const originalTmp=process.env.TMPDIR;
 try{
  process.env.TMPDIR=join(fixture,'missing-global-temp');
  assert.equal(await verifyStagePnpm(standalone,fixture,undefined,state),standalone);
 }finally{if(originalTmp===undefined)delete process.env.TMPDIR;else process.env.TMPDIR=originalTmp;}
 assert.equal(readFileSync(join(state,'sentinel'),'utf8'),'keep');
 assert.ok(!readdirSync(state).some(name=>name.startsWith('di-pnpm-check-')));
 const unsafe=join(fixture,'alias');symlinkSync(state,unsafe);
 await assert.rejects(verifyStagePnpm(standalone,fixture,undefined,unsafe),e=>stageFailureReport(e).detail==='temp-identity-unverified');

});

test('fifth release migrates v1 atomically, preserves active and rollback, files and replay evidence',async()=>{
 const d=temp(),root=temp(),shas=['a','b','c','d','e','f'].map(c=>c.repeat(40));try{
  const j=openStageJournal(d,root,config);
  for(const [i,sha] of shas.slice(0,4).entries()){
   const r={...record(sha),previous:i?shas[i-1]:null};
   j.reserve(r);j.finish(sha,{...r,state:'ready',reason:'ready',tree:sha,lockDigest:'a'.repeat(64)});
   mkdirSync(join(d,'release-'+sha),{mode:0o700});writeFileSync(join(d,'release-'+sha,'sentinel'),'keep',{mode:0o600});
  }
  const supervisor=openSupervisorJournal(d,root,config);
  supervisor.set('starting','starting',{candidate:shas[2]});supervisor.set('running','verified',{active:shas[2],candidate:null});
  supervisor.set('stopping','switch',{candidate:shas[3]});supervisor.set('starting','starting',{candidate:shas[3],active:shas[2]});
  supervisor.set('running','verified',{active:shas[3],previous:shas[2],candidate:null});
  const curr=supervisor.read(),before=j.read();assert.equal(before.schemaVersion,1);
  assert.throws(()=>j.reserve({...record(shas[4]),previous:shas[3]}));
  assert.equal(rotationCandidate(before,curr,shas[4]),shas[0]);
  await assert.rejects(rotateStageJournal(d,root,config,curr,shas[4]));
  await withSupervisorLock(d,root,async lease=>{
   await withStageLock(d,root,async()=>assert.rejects(rotateStageJournal(d,root,config,curr,shas[4],lease)));
   await assert.rejects(rotateStageJournal(d,root,config,{...curr,active:shas[2]},shas[4],lease));
   assert.equal(await rotateStageJournal(d,root,config,curr,shas[4],lease),1);
  });
  const next=openStageJournal(d,root,config),rotated=next.read();
  assert.equal(rotated.schemaVersion,2);assert.deepEqual(rotated.archive,[before.records[0]]);assert.deepEqual(rotated.records,before.records.slice(1));
  assert.deepEqual(openSupervisorJournal(d,root,config).read(),curr);
  assert.throws(()=>next.reserve(record(shas[0])));assert.equal(rotationCandidate(rotated,curr,shas[0]),null);
  const fifth={...record(shas[4]),previous:shas[3]};next.reserve(fifth);
  next.finish(shas[4],{...fifth,state:'ready',reason:'ready',tree:shas[4],lockDigest:'b'.repeat(64)});
  assert.equal(openStageJournal(d,root,config).read().records.length,4);
  for(const sha of shas.slice(0,4)){assert.equal(readFileSync(join(d,'release-'+sha,'sentinel'),'utf8'),'keep');}
  assert.equal(statSync(join(d,'di-release-stage.json')).mode&0o777,0o600);
  // A corrupted archive cannot silently remove replay protection.
  const path=join(d,'di-release-stage.json'),corrupt=next.read();corrupt.archive.push(corrupt.records[0]);writeFileSync(path,JSON.stringify(corrupt));assert.throws(()=>openStageJournal(d,root,config));
 }finally{rmSync(d,{recursive:true,force:true});rmSync(root,{recursive:true,force:true});}
});

test('rotation remains blocked with unknown/preparing, unproven active/previous, failed-only and full archive',()=>{
 const shas=['a','b','c','d','e'].map(c=>c.repeat(40)),ready=(sha,previous=null)=>({...record(sha),previous,state:'ready',reason:'ready',tree:sha,lockDigest:'b'.repeat(64)}),
  records=shas.slice(0,4).map((sha,i)=>ready(sha,i?shas[i-1]:null)),
  stage={records},curr={phase:'running',active:shas[3],previous:shas[2],candidate:null,failed:[]};
 assert.equal(rotationCandidate(stage,curr,shas[4]),shas[0]);
 assert.equal(rotationCandidate(stage,{...curr,phase:'stopped'},shas[4]),null);
 assert.equal(rotationCandidate(stage,{...curr,candidate:shas[4]},shas[4]),null);
 assert.equal(rotationCandidate(stage,{...curr,previous:shas[4]},shas[4]),null);
 assert.equal(rotationCandidate(stage,{...curr,failed:[shas[0],shas[1]]},shas[4]),null);
 for(const state of ['preparing','unknown'])assert.equal(rotationCandidate({records:[{...records[0],state},...records.slice(1)]},curr,shas[4]),null);
 const archive=Array.from({length:1024},(_,i)=>ready((i+16).toString(16).padStart(40,'0')));
 assert.equal(rotationCandidate({records,archive:archive.slice(0,32)},curr,shas[4]),shas[0]);
 assert.equal(rotationCandidate({records,archive},curr,shas[4]),null);
});

test('full journal gives explicit capacity error before network work or reservation',async()=>{
 const d=temp(),control=temp(),root=new URL('../..',import.meta.url).pathname,file=join(control,'pnpm'),cfg=join(control,'release.json');
 try{
  writeFileSync(file,'placeholder',{mode:0o755});writeFileSync(cfg,JSON.stringify(config),{mode:0o600});
  const journal=openStageJournal(d,root,config);
  for(const c of ['a','b','c','d']){const r=record(c.repeat(40));journal.reserve(r);journal.finish(r.sha,{...r,state:'ready',reason:'ready',tree:r.sha,lockDigest:'a'.repeat(64)});}
  const before=journal.read();
  await assert.rejects(prepareRelease({configPath:cfg,stateDir:d,pnpmPath:file,execute:true,allowNetworkInstall:true}),e=>stageFailureReport(e).reason==='journal-capacity');
  assert.deepEqual(openStageJournal(d,root,config).read(),before);
 }finally{rmSync(d,{recursive:true,force:true});rmSync(control,{recursive:true,force:true});}
});

// Reproduce PC1's full legacy archive without touching a real release.
test('legacy 32-entry archive extends atomically; 1024 entries retain tombstones and byte bounds',async()=>{
 const d=temp(),root=temp(),shas=['a','b','c','d','e'].map(c=>c.repeat(40));
 try{
  const j=openStageJournal(d,root,config),ready=(sha,previous=null)=>({...record(sha),previous,state:'ready',reason:'ready',tree:sha,lockDigest:'b'.repeat(64)});
  for(const [i,sha] of shas.slice(0,4).entries()){const r={...record(sha),previous:i?shas[i-1]:null};j.reserve(r);j.finish(sha,ready(sha,r.previous));}
  const supervisor=openSupervisorJournal(d,root,config);supervisor.set('starting','starting',{candidate:shas[2]});supervisor.set('running','verified',{active:shas[2],candidate:null});
  supervisor.set('stopping','switch',{candidate:shas[3]});supervisor.set('starting','starting',{candidate:shas[3],active:shas[2]});supervisor.set('running','verified',{active:shas[3],previous:shas[2],candidate:null});
  const curr=supervisor.read(),body=j.read(),path=join(d,'di-release-stage.json');
  const archive=Array.from({length:1024},(_,i)=>ready((i+16).toString(16).padStart(40,'0')));
  const legacy={...body,schemaVersion:2,archive:archive.slice(0,32)};writeFileSync(path,JSON.stringify(legacy));
  assert.deepEqual(openStageJournal(d,root,config).read(),legacy);
  await withSupervisorLock(d,root,async lease=>assert.equal(await rotateStageJournal(d,root,config,curr,shas[4],lease),33));
  const rotated=openStageJournal(d,root,config);assert.deepEqual(rotated.read().archive,[...legacy.archive,body.records[0]]);
  assert.deepEqual(rotated.read().records,body.records.slice(1));assert.deepEqual(openSupervisorJournal(d,root,config).read(),curr);
  for(const old of rotated.read().archive)assert.throws(()=>rotated.reserve(record(old.sha)));
  const next={...record(shas[4]),previous:shas[3]};rotated.reserve(next);rotated.finish(next.sha,ready(next.sha,next.previous));
  assert.equal(openStageJournal(d,root,config).read().records.length,4);
  const full={...body,schemaVersion:2,archive};
  const almost={...full,archive:archive.slice(0,-1)};writeFileSync(path,JSON.stringify(almost));
  await withSupervisorLock(d,root,async lease=>assert.equal(await rotateStageJournal(d,root,config,curr,shas[4],lease),1024));
  assert.deepEqual(openStageJournal(d,root,config).read().archive,[...almost.archive,body.records[0]]);
  writeFileSync(path,JSON.stringify(full));
  assert.deepEqual(openStageJournal(d,root,config).read(),full);assert.ok(statSync(path).size>16384);
  assert.equal(rotationCandidate(full,curr,shas[4]),null);
  assert.equal(rotationCandidate({...full,archive:archive.slice(0,-1)},curr,archive[0].sha),null);
  writeFileSync(path,JSON.stringify({...full,archive:[...archive,ready('f'.repeat(40))]}));assert.throws(()=>openStageJournal(d,root,config));
  writeFileSync(path,JSON.stringify({...full,archive:[...archive.slice(0,-1),body.records[0]]}));assert.throws(()=>openStageJournal(d,root,config));
  writeFileSync(path,JSON.stringify(full)+' '.repeat(512*1024));assert.throws(()=>openStageJournal(d,root,config));
  const supervisorPath=join(d,'di-release-supervisor.json');writeFileSync(supervisorPath,JSON.stringify(curr)+' '.repeat(16384));assert.throws(()=>openSupervisorJournal(d,root,config));
 }finally{rmSync(d,{recursive:true,force:true});rmSync(root,{recursive:true,force:true});}
});

test('private stage checks known inode exhaustion independently of bytes and redacts disk failure details',()=>{
 const good={bavail:1048576n,bsize:4096n,files:100n,ffree:1n};
 assert.doesNotThrow(()=>requireStageStorage(good));
 assert.doesNotThrow(()=>requireStageStorage({...good,files:0n,ffree:0n}));
 for(const [sample,detail] of [[{...good,ffree:0n},'inodes-exhausted'],[{...good,bavail:1n},'bytes-unavailable'],[{...good,files:-1n},'temp-identity-unverified']]){
  assert.throws(()=>requireStageStorage(sample),e=>{assert.deepEqual(stageFailureReport(e),{state:'blocked',reason:'disk-limit',detail,activationAuthorized:false});return true;});
 }
});
