import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { ShadowIssueReservationStore } from './delivery/private-store';
import type { IssuePlannerInputV1 } from './delivery/issue-planner';
import { createShadowReservationJournal, prepareShadowReservation, readShadowReservations } from './delivery/issue-reservations';

const now=Date.parse('2026-01-01T10:00:00.000Z');
const at=(t=now)=>new Date(t).toISOString();
const scope=(path:string)=>({paths:[path],resources:[],exclusive:false});
const project='REPO-SHADOW-DI';
function fixture(t=now):IssuePlannerInputV1 {
  return {schemaVersion:1,repository:project,base:{algorithm:'sha1',hash:'a'.repeat(40)},
    observedAt:at(t),coverage:'complete',paused:false,maxParallel:2,
    issues:[1,2,3].map(number=>({number,kind:'task',status:'backlog',priority:number===1?'P0':'P1',
      createdAt:at(now-number*1000),acceptance:'not-accepted',assignee:'operator',ownership:'unclaimed',
      branch:'none',dependencies:[],profileId:'PROFILE-FE',scope:scope(number===3?'apps/web/a/details':number===1?'apps/web/a':'apps/api/b')})),
    claims:[],agents:['AGENT-A','AGENT-B'].map(agentId=>({agentId,profileIds:['PROFILE-FE'],
      observedAt:at(t),readiness:'verified-available',permission:'eligible',budget:'available'}))};
}
function root() {
  const parent=mkdtempSync(join(tmpdir(),'di-shadow-reservation-'));
  const directory=join(parent,'journal'),checkout=join(parent,'checkout');
  mkdirSync(directory,{mode:0o700});mkdirSync(checkout,{mode:0o700});
  const store=new ShadowIssueReservationStore(directory,checkout);
  return {parent,directory,checkout,store,cleanup:()=>rmSync(parent,{recursive:true,force:true})};
}
const reserve=(head:string,requestId='REF-ONE',n=1,agentId='AGENT-A',inventory=fixture())=>({
  mode:'shadow',kind:'reserve',expectedHead:head,requestId,issueNumber:n,agentId,inventory,durationMs:1000
});
const reconcile=(head:string,generation:number,requestId='REF-STOP')=>({
  mode:'shadow',kind:'reconcile',expectedHead:head,requestId,issueNumber:1,agentId:'AGENT-A',
  claimGeneration:generation,stopEvidenceRef:'REF-SHADOW-STOP',outcome:'shadow-stopped'
});
test('explicit initialization, restart, exact idempotent retry, CAS fencing and independent slot',()=>{
  const r=root();try{
    assert.throws(()=>r.store.read(now));
    const init=r.store.initialize(project,now);
    assert.throws(()=>r.store.initialize(project,now));
    const input=reserve(init.head);
    const first=r.store.mutate(input,now);
    assert.equal(first.outcome,'recorded');assert.equal(first.generation,1);
    assert.equal(first.claims[0].generation,1);
    assert.equal(first.dispatchAuthorized,false);assert.equal(first.executionAuthorized,false);
    assert.equal(first.externalOwnershipVerified,false);assert.equal(first.spendReserved,false);
    const reopened=new ShadowIssueReservationStore(r.directory,r.checkout);
    assert.deepEqual(reopened.read(now).claims,first.claims);
    assert.throws(()=>reopened.mutate(reserve(init.head,'REF-STALE',2,'AGENT-B'),now));
    assert.throws(()=>reopened.mutate({...input,durationMs:5000},now));
    const retry=reopened.mutate(input,now);assert.equal(retry.outcome,'replayed');assert.equal(retry.generation,1);
    const second=reopened.mutate(reserve(first.head,'REF-TWO',2,'AGENT-B'),now);
    assert.deepEqual(second.claims.map(c=>[c.issueNumber,c.agentId]),[[1,'AGENT-A'],[2,'AGENT-B']]);
    assert.equal(reopened.mutate(input,now).operationGeneration,1);
    assert.equal(reopened.read(now).generation,2);
    assert.equal(readdirSync(r.directory).length,3);
  }finally{r.cleanup();}
});
test('expiry is not release; changed scope, capacity, external claims and unknown evidence block; reconcile matches generation',()=>{
  const r=root();try{
    const init=r.store.initialize(project,now);
    const first=r.store.mutate(reserve(init.head),now);
    const expired=r.store.read(now+1000);assert.equal(expired.claims[0].state,'expired-unreconciled');
    const changed=fixture(now+1000);
    changed.issues[0].scope=scope('apps/web/new');
    assert.throws(()=>r.store.mutate(reserve(expired.head,'REF-SAME',1,'AGENT-A',changed),now+1000));
    assert.throws(()=>r.store.mutate(reserve(expired.head,'REF-CONFLICT',3,'AGENT-B',changed),now+1000));
    const unknown=fixture(now+1000);unknown.coverage='partial';
    assert.throws(()=>r.store.mutate(reserve(expired.head,'REF-PARTIAL',2,'AGENT-B',unknown),now+1000));
    const duplicate=fixture(now+1000);duplicate.claims=expired.claims;
    assert.throws(()=>r.store.mutate(reserve(expired.head,'REF-DUPLICATE',2,'AGENT-B',duplicate),now+1000));
    assert.throws(()=>r.store.mutate(reconcile(first.head,2),now+1000));
    assert.throws(()=>r.store.mutate({...reconcile(first.head,1),stopEvidenceRef:null},now+1000));
    const stop=reconcile(first.head,1);
    const released=r.store.mutate(stop,now+1000);assert.equal(released.claims.length,0);
    assert.equal(released.generation,2);
    const next=r.store.mutate(reserve(released.head,'REF-NEW',1,'AGENT-A',fixture(now+1000)),now+1000);
    assert.equal(next.claims[0].generation,3);
    assert.throws(()=>r.store.mutate(reconcile(next.head,1,'REF-OLD-STOP'),now+1000));
    const replay=r.store.mutate(stop,now+1000);assert.equal(replay.claims[0].generation,3);
    assert.equal(replay.outcome,'replayed');assert.equal(replay.executionAuthorized,false);
    assert.throws(()=>r.store.read(now-1));
  }finally{r.cleanup();}
});
test('refuses unsafe roots and corrupted/gapped/foreign journal; never deletes evidence',()=>{
  const r=root();try{
    assert.throws(()=>new ShadowIssueReservationStore(r.directory,r.parent));
    const alias=join(r.parent,'alias');symlinkSync(r.directory,alias);
    assert.throws(()=>new ShadowIssueReservationStore(alias,r.checkout));
    const init=r.store.initialize(project,now);
    r.store.mutate(reserve(init.head),now);
    const path=join(r.directory,'shadow-reservation.0001.json');
    const original=readFileSync(path);
    chmodSync(path,0o644);assert.throws(()=>r.store.read(now));chmodSync(path,0o600);
    const fake=JSON.parse(original.toString('utf8'));fake.claim.agentId='AGENT-FORGED';
    writeFileSync(path,JSON.stringify(fake));
    assert.throws(()=>r.store.read(now));writeFileSync(path,original);
    const extra=join(r.directory,'.tmp-unknown');
    writeFileSync(extra,'unresolved',{mode:0o600});assert.throws(()=>r.store.read(now));
    assert.equal(readFileSync(extra,'utf8'),'unresolved');rmSync(extra);
    const initial=join(r.directory,'shadow-reservation.0000.json');renameSync(initial,initial+'.lost');
    assert.throws(()=>r.store.read(now));renameSync(initial+'.lost',initial);
    renameSync(r.directory,r.directory+'-old');mkdirSync(r.directory,{mode:0o700});
    assert.throws(()=>r.store.read(now));
  }finally{r.cleanup();}
});
test('two processes race for one journal head, at most one winner; restart retains claim',async()=>{
  const r=root();try{
    const init=r.store.initialize(project,now);
    const worker=(id:string)=>new Promise<number|null>((resolve,reject)=>{
      const child=spawn(process.execPath,['--import','tsx','-e',
        "const {ShadowIssueReservationStore}=require('./src/delivery/private-store.ts');const input=JSON.parse(require('node:fs').readFileSync(0,'utf8'));try{const result=new ShadowIssueReservationStore(input.directory,input.checkout).mutate(input.operation,input.now);process.exitCode=result.outcome==='recorded'?0:2;}catch{process.exitCode=1;}"],
      {cwd:join(__dirname,'..'),stdio:['pipe','ignore','pipe']});
      const timer=setTimeout(()=>{child.kill();reject(new Error('race timeout'));},15000);
      child.on('error',e=>{clearTimeout(timer);reject(e);});
      child.on('close',code=>{clearTimeout(timer);resolve(code);});
      child.stdin.end(JSON.stringify({directory:r.directory,checkout:r.checkout,operation:reserve(init.head,id),now}));
    });
    const results=await Promise.all([worker('REF-RACE-A'),worker('REF-RACE-B')]);
    assert.deepEqual(results.sort(),[0,1]);
    const read=new ShadowIssueReservationStore(r.directory,r.checkout).read(now+2000);
    assert.equal(read.generation,1);assert.equal(read.claims.length,1);assert.equal(read.claims[0].state,'expired-unreconciled');
    assert.equal(read.executionAuthorized,false);
  }finally{r.cleanup();}
});

test('pure journal transitions retain expired scopes and reject stale/forged generations and conflicting replay',()=>{
  const initial=createShadowReservationJournal(project,now);
  const a=reserve(initial.digest);
  const first=prepareShadowReservation([initial],a,now);
  assert.ok(first.entry);
  assert.equal(first.result.claims[0].generation,1);
  const entries=[initial,first.entry];
  const expired=readShadowReservations(entries,now+1000);
  assert.equal(expired.claims[0].state,'expired-unreconciled');
  assert.throws(()=>prepareShadowReservation(entries,reserve(initial.digest,'REF-STALE',2,'AGENT-B'),now));
  assert.throws(()=>prepareShadowReservation(entries,reserve(expired.head,'REF-CONFLICT',3,'AGENT-B',fixture(now+1000)),now+1000));
  assert.throws(()=>prepareShadowReservation(entries,{...a,durationMs:2000},now));
  const replay=prepareShadowReservation(entries,a,now);
  assert.equal(replay.entry,null);assert.equal(replay.result.outcome,'replayed');
  assert.throws(()=>prepareShadowReservation(entries,reconcile(expired.head,2),now+1000));
  const finish=prepareShadowReservation(entries,reconcile(expired.head,1),now+1000);
  assert.ok(finish.entry);assert.equal(finish.result.claims.length,0);
  const next=prepareShadowReservation([...entries,finish.entry],reserve(finish.result.head,'REF-NEW',1,'AGENT-A',fixture(now+1000)),now+1000);
  assert.equal(next.result.claims[0].generation,3);assert.equal(next.result.executionAuthorized,false);
  assert.throws(()=>readShadowReservations([first.entry],now));
  assert.throws(()=>readShadowReservations([initial,{...first.entry,digest:'0'.repeat(64)}],now));
  assert.throws(()=>readShadowReservations([initial,first.entry,first.entry],now));
});
