import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync,writeFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app';
import { AgentInteraction, AgentQuestionSchema, QuestionFixture } from './delivery/agent-interaction';
import { AgentRegistry } from './delivery/agent-registry';

const at='2026-12-25T10:00:00.000Z';
function fixture(writable=true){
  let now=new Date(at);const clock=()=>now,adapter=new QuestionFixture(clock);
  const inbox=new AgentInteraction(new AgentRegistry(undefined,clock),adapter,writable,clock);
  return {adapter,inbox,advance:(ms:number)=>now=new Date(now.getTime()+ms)};
}
const action=(r:ReturnType<AgentInteraction['snapshot']>['questions'][number],choiceId:string|null='OPTION-API',text:string|null=null)=>({
  ...r.binding,requestId:randomUUID(),questionId:r.question.id,revision:r.question.revision,choiceId,text,
  confirmation:r.question.kind==='permission'?'deny-permission':'answer-question'
});
test('explicit fixture response binds identity, records ACK idempotently and next question, rejects changed or duplicate',()=>{
  const {inbox}=fixture();const r=inbox.snapshot().questions.find(q=>q.question.kind==='ordinary')!;const a=action(r);
  for(const bad of [{...a,runId:'RUN-OTHER'},{...a,sessionRevision:2},{...a,revision:2},{...a,choiceId:'OPTION-OTHER'},{...a,text:'wrong'}])assert.throws(()=>inbox.respond(bad));
  const ack=inbox.respond(a);assert.equal(ack.state,'acknowledged');assert.equal(ack.simulated,true);
  assert.deepEqual(inbox.respond(a),ack);assert.throws(()=>inbox.respond({...a,choiceId:'OPTION-UI'}));assert.throws(()=>inbox.respond({...a,requestId:randomUUID()}));
  const next=inbox.snapshot();assert.equal(next.questions.length,3);assert.equal(next.questions.find(q=>q.question.id===r.question.id)?.displayState,'answered');
  const pending=next.questions.find(q=>q.question.kind==='ordinary'&&q.displayState==='pending')!;
  assert.equal(pending.binding.sessionRevision,2);assert.equal(pending.binding.sessionId,r.binding.sessionId);
});
test('permission only denies explicitly; disconnected, expired, unknown ACK and read-only never auto-retry',()=>{
  const f=fixture();const q=f.inbox.snapshot().questions.find(r=>r.question.kind==='permission')!;
  assert.throws(()=>f.inbox.respond(action(q,'OPTION-ALLOW')));
  assert.throws(()=>f.inbox.respond({...action(q,'OPTION-DENY'),confirmation:'answer-question'}));
  assert.equal(f.inbox.respond(action(q,'OPTION-DENY')).state,'acknowledged');
  const row=f.inbox.snapshot().questions.find(r=>r.question.kind==='ordinary')!;
  f.adapter.setConnected(false);assert.equal(f.inbox.snapshot().questions.find(r=>r.question.id===row.question.id)?.displayState,'unknown');assert.throws(()=>f.inbox.respond(action(row)));
  f.adapter.setConnected(true);f.adapter.loseNextAck();const a=action(row,null,'fixture answer');
  assert.equal(f.inbox.respond(a).state,'unknown');assert.deepEqual(f.inbox.respond(a),f.inbox.respond(a));assert.throws(()=>f.inbox.respond({...a,requestId:randomUUID()}));
  assert.doesNotMatch(JSON.stringify(f.inbox.snapshot()),/fixture answer/);
  const expired=fixture();expired.advance(601000);const old=expired.inbox.snapshot().questions[0];assert.equal(old.displayState,'expired');assert.throws(()=>expired.inbox.respond(action(old)));
  const readOnly=fixture(false);const r=readOnly.inbox.snapshot().questions[0];assert.equal(r.canRespond,false);assert.throws(()=>readOnly.inbox.respond(action(r)));
});
test('external question is explicitly bound and remains read-only; unsafe fields and permission approval rejected',()=>{
  const root=mkdtempSync(join(tmpdir(),'di-questions-'));try{
    const s={instanceId:'INSTANCE-EXT',adapter:'external',version:'1',mode:'external'};
    const question={id:'QUESTION-EXT',revision:1,kind:'ordinary',prompt:'Fixture question',options:[{id:'OPTION-YES',label:'Yes'}],allowText:false,createdAt:at,expiresAt:'2026-12-25T10:10:00.000Z',state:'pending'};
    assert.equal(AgentQuestionSchema.safeParse({...question,rawPrompt:'fixture private text'}).success,false);
    assert.equal(AgentQuestionSchema.safeParse({...question,kind:'permission'}).success,false);
    writeFileSync(join(root,'registry.json'),JSON.stringify({schemaVersion:1,sources:[s]}),{mode:0o600});
    const session={sessionId:'SESSION-EXT',agentId:'AGENT-EXT',binding:{projectId:'PROJECT-DEMO',taskId:'TASK-DEMO',runId:'RUN-DEMO',attempt:1,roleId:'ROLE-QA'},
      model:null,startedAt:at,heartbeatAt:at,lastActivityAt:at,state:'waiting-for-human',revision:1,declaredCapabilities:['observe','questions'],probedCapabilities:['observe'],usage:null,
      questions:[question],events:[{revision:1,at,state:'waiting-for-human',kind:'registered',referenceId:null}]};
    writeFileSync(join(root,'INSTANCE-EXT.json'),JSON.stringify({schemaVersion:1,instanceId:s.instanceId,adapter:s.adapter,version:s.version,sequence:1,observedAt:at,kind:'snapshot',sessions:[session]}),{mode:0o600});
    const clock=()=>new Date(at),inbox=new AgentInteraction(new AgentRegistry(root,clock),null,true,clock);
    const r=inbox.snapshot().questions[0];assert.equal(r.binding.runId,'RUN-DEMO');assert.equal(r.canRespond,false);assert.equal(r.source,'external');assert.throws(()=>inbox.respond(action(r,'OPTION-YES')));
  }finally{rmSync(root,{recursive:true,force:true});}
});
test('HTTP fixture POST is exact local authenticated same-origin only; no auth or default route stays read-only',async()=>{
  const exampleCredential=createHash('sha256').update('synthetic fixture credential only').digest('hex');
  const authorization='Basic '+Buffer.from('operator:'+exampleCredential).toString('base64');
  for(const enabled of [false,true]){
    const app=await NestFactory.create(AppModule.register({pool:null,env:{RADAR_SOURCES:'none',DI_AUTH_MODE:'single-user',DI_AUTH_PASSWORD:exampleCredential,...(enabled?{DI_AGENT_INTERACTION_FIXTURE:'1'}:{})}}),{logger:false,bodyParser:false});
    try{
      await app.listen(0,'127.0.0.1');const base=await app.getUrl();
      const feed=await (await fetch(base+'/api/agents/questions',{headers:{authorization}})).json();
      const row=feed.questions[0],value=enabled?action(row):{};
      const headers={authorization,origin:base,'sec-fetch-site':'same-origin','content-type':'application/json','x-di-operator-action':'1'};
      const post=(h:Record<string,string>,payload:unknown=value,path='/api/agents/questions/respond')=>fetch(base+path,{method:'POST',headers:h,body:JSON.stringify(payload)});
      assert.equal((await post({...headers,origin:'https://example.invalid'})).status,403);
      assert.equal((await post({...headers,'x-di-operator-action':'0'})).status,403);
      assert.equal((await post({...headers,'x-forwarded-host':'localhost'})).status,403);
      assert.equal((await post(headers,value,'/api/agents/questions/respond?x=1')).status,403);
      assert.equal((await post({...headers,authorization:''})).status,enabled?401:403);
      const result=await post(headers);assert.equal(result.status,enabled?200:403);
      if(enabled){assert.equal((await result.json()).state,'acknowledged');assert.equal((await post(headers,value)).status,200);}
    }finally{await app.close();}
  }
});
