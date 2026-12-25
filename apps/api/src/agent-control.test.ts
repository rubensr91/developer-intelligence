import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app';
import { AgentControl, ControlFixture } from './delivery/agent-control';

const at='2026-12-25T10:00:00.000Z';
function fixture(writable=true){
  let now=new Date(at);const clock=()=>now,adapter=new ControlFixture(clock);
  const control=new AgentControl(adapter,writable,clock);
  return {adapter,control,advance:(ms:number)=>now=new Date(now.getTime()+ms),row:()=>control.snapshot().session!};
}
const action=(r:NonNullable<ReturnType<AgentControl['snapshot']>['session']>,kind:'pause'|'resume'|'cancel')=>({...r.binding,action:kind,confirmation:kind,requestId:randomUUID()});
test('pause/resume are requested, ACK distinct from observation, no new attempt or reservation',()=>{
  const f=fixture(),initial=f.row(),a=action(initial,'pause');
  assert.equal(initial.ledger.reservationRetained,true);assert.equal(initial.ledger.attempts,1);
  for(const bad of [{...a,runId:'RUN-OTHER'},{...a,planDigest:'a'.repeat(64)},{...a,revision:0},{...a,ledgerGeneration:2},{...a,confirmation:'cancel'}])assert.throws(()=>f.control.request(bad));
  const ack=f.control.request(a);assert.equal(ack.status,'acknowledged');assert.equal(f.row().observedState,'active');assert.equal(f.row().pendingAction,'pause');
  assert.deepEqual(f.control.request(a),ack);assert.throws(()=>f.control.request({...a,action:'cancel',confirmation:'cancel'}));
  assert.throws(()=>f.control.request(action(f.row(),'resume')));assert.throws(()=>f.control.request({...a,requestId:randomUUID()}));
  f.advance(1000);assert.equal(f.row().observedState,'paused');assert.deepEqual(f.row().available,['resume','cancel']);
  f.control.request(action(f.row(),'resume'));assert.equal(f.row().observedState,'paused');
  f.advance(1000);assert.equal(f.row().observedState,'active');assert.equal(f.row().ledger.generation,initial.ledger.generation);
  assert.equal(f.row().ledger.attempts,1);assert.equal(f.row().ledger.retainedWallMs,initial.ledger.retainedWallMs);
});
test('cancel ACK alone retains ledger; only mock root AND descendants confirmation settles',()=>{
  const f=fixture();f.adapter.setMockStopProof(true,false);
  const a=action(f.row(),'cancel');assert.equal(f.control.request(a).status,'acknowledged');
  assert.equal(f.row().ledger.phase,'cancel_requested');assert.equal(f.row().observedState,'active');
  assert.equal(f.row().ledger.reservationRetained,true);f.advance(1000);
  assert.equal(f.row().pendingAction,'cancel');assert.equal(f.row().ledger.reservationRetained,true);
  f.adapter.setMockStopProof(true,true);f.advance(100);
  assert.equal(f.row().observedState,'stopped');assert.equal(f.row().ledger.phase,'cancelled');assert.equal(f.row().ledger.reservationRetained,false);
  assert.equal(f.row().ledger.attempts,1);assert.deepEqual(f.row().available,[]);
});
test('lost ACK, disconnect, partial termination timeout and disabled control retain unknown; no fallback or retry',()=>{
  const f=fixture();f.adapter.loseNextAck();const a=action(f.row(),'cancel');
  const ack=f.control.request(a);assert.equal(ack.status,'unknown');assert.deepEqual(f.control.request(a),ack);
  assert.equal(f.row().observedState,'unknown');assert.equal(f.row().ledger.reservationRetained,true);assert.throws(()=>f.control.request(action(f.row(),'cancel')));
  const lost=fixture();lost.control.request(action(lost.row(),'pause'));lost.adapter.setConnected(false);
  assert.equal(lost.row().observedState,'unknown');assert.equal(lost.row().ledger.reservationRetained,true);
  const partial=fixture();partial.adapter.setMockStopProof(true,false);partial.control.request(action(partial.row(),'cancel'));partial.advance(5001);
  assert.equal(partial.row().observedState,'unknown');assert.equal(partial.row().ledger.reservationRetained,true);
  partial.adapter.setMockStopProof(true,true);assert.equal(partial.row().observedState,'unknown');
  const readonly=fixture(false);assert.deepEqual(readonly.row().available,[]);assert.throws(()=>readonly.control.request(action(readonly.row(),'pause')));
  const stale=fixture();stale.advance(300001);assert.equal(stale.row().observedState,'unknown');assert.equal(stale.row().ledger.reservationRetained,true);
});
test('HTTP typed controls opt-in only, exact local authenticated POST and no user-supplied actor',async()=>{
  const exampleCredential=createHash('sha256').update('synthetic control fixture only').digest('hex');
  const authorization='Basic '+Buffer.from('operator:'+exampleCredential).toString('base64');
  for(const enabled of [false,true]){
    const app=await NestFactory.create(AppModule.register({pool:null,env:{RADAR_SOURCES:'none',DI_AUTH_MODE:'single-user',DI_AUTH_PASSWORD:exampleCredential,...(enabled?{DI_AGENT_CONTROL_FIXTURE:'1'}:{})}}),{logger:false,bodyParser:false});
    try{
      await app.listen(0,'127.0.0.1');const base=await app.getUrl();
      const f=await (await fetch(base+'/api/agents/control',{headers:{authorization}})).json();
      const value=enabled?action(f.session,'pause'):{};
      const headers={authorization,origin:base,'sec-fetch-site':'same-origin','content-type':'application/json','x-di-operator-action':'1'};
      const post=(h:Record<string,string>,payload:unknown=value)=>fetch(base+'/api/agents/control/request',{method:'POST',headers:h,body:JSON.stringify(payload)});
      assert.equal((await post({...headers,origin:'https://example.invalid'})).status,403);
      assert.equal((await post({...headers,'x-di-operator-action':'0'})).status,403);
      if(enabled)assert.equal((await post(headers,{...value,actorId:'ACTOR-3'})).status,409);
      const result=await post(headers);assert.equal(result.status,enabled?200:403);
      if(enabled)assert.equal((await result.json()).status,'acknowledged');
    }finally{await app.close();}
  }
});
