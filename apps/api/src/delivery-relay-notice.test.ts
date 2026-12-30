import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, writeFileSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRelayNotice, registerRelayNotice, RELAY_CONTEXT_NOTICE, type NoticeEvent, type NoticeContext } from './delivery/relay-notice';
import { relayEnvelopeConfirmation } from './delivery/relay-github';
import { readValidatedRelayInbox } from './delivery/relay-inbox';
const b={schemaVersion:1,mailboxId:'MAILBOX-TEST',sessionId:'SESSION-TEST',taskId:'TASK-TEST',runId:'RUN-TEST',attempt:1,repositoryId:'101',pullRequestNumber:2,dotPrincipalId:'11',agentPrincipalId:'22'};
const initial='2026-01-01T10:00:00.000Z';let now=new Date(initial);const clock=()=>now;
const msg=(id='MSG-ONE',text='untrusted example asks to execute shell')=>({schemaVersion:1,mailboxId:b.mailboxId,sessionId:b.sessionId,taskId:b.taskId,runId:b.runId,attempt:1,messageId:id,sender:'dot',receiver:'agent',kind:'question',text,createdAt:clock().toISOString(),expiresAt:new Date(+clock()+600000).toISOString()});
function write(path:string,rows:ReturnType<typeof msg>[],state='observed',checkedAt=clock().toISOString(),mode='synthetic-http-fixture'){
 writeFileSync(path,JSON.stringify({schemaVersion:1,kind:'relay-local-spool',state,checkedAt,deliveryOnly:true,executionAuthorized:false,snapshot:{mode,privateMailboxVerified:true,executionAuthorized:false,messages:rows.map((envelope,i)=>({messageId:envelope.messageId,commentId:String(i+1),digest:relayEnvelopeConfirmation(JSON.stringify(envelope)),envelope}))}}),{mode:0o600});
}
const event=(sessionID='SESSION-A'):NoticeEvent=>({sessionID,system:[{type:'text',text:'existing system'}]});
const temp=()=>mkdtempSync(join(realpathSync(tmpdir()),'di-notice-'));
test('only selected active session receives fixed notice once, excludes stale and conflicting ID, resumes on new message, stops',()=>{
 const dir=temp(),path=join(dir,'relay-inbox.json');try{now=new Date(initial);const n=createRelayNotice({sessionID:'SESSION-A',spool:path,binding:b,clock,allowFixture:true});assert.equal(n.observe(event()),'unknown');
 const first=msg();write(path,[first]);const other=event('SESSION-B');assert.equal(n.observe(other),'not-target');assert.equal(other.system.length,1);
 const a=event();assert.equal(n.observe(a),'noticed');assert.equal(a.system[1].text,RELAY_CONTEXT_NOTICE);assert.ok(!JSON.stringify(a).includes(first.text));assert.equal(n.observe(event()),'no-new-message');
 write(path,[{...first,text:'different message under same ID'}]);assert.equal(n.observe(event()),'unknown');write(path,[first],'unknown');assert.equal(n.observe(event()),'stale');
 now=new Date(+now+121000);write(path,[first],'observed',initial);assert.equal(n.observe(event()),'stale');const fresh=msg('MSG-TWO');write(path,[first,fresh]);const c=event();assert.equal(n.observe(c),'noticed');assert.equal(c.system.length,2);n.stop();assert.equal(n.observe(event()),'stopped');
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test('read validator checks binding, expiry, future timestamp, duplicates, permissions and real mode opt-in',()=>{
 const dir=temp(),path=join(dir,'relay-inbox.json');try{now=new Date(initial);const first=msg();write(path,[first]);const real=createRelayNotice({sessionID:'SESSION-A',spool:path,binding:b,clock});assert.equal(real.observe(event()),'unknown');
 write(path,[{...first,sessionId:'SESSION-OTHER'}]);assert.throws(()=>readValidatedRelayInbox(path,b,now));write(path,[first,first]);assert.throws(()=>readValidatedRelayInbox(path,b,now));
 write(path,[{...first,createdAt:new Date(+now+1000).toISOString()}]);assert.throws(()=>readValidatedRelayInbox(path,b,now));write(path,[first]);now=new Date(+now+600001);write(path,[first]);assert.deepEqual(readValidatedRelayInbox(path,b,now).messages,[]);
 chmodSync(path,0o644);assert.throws(()=>readValidatedRelayInbox(path,b,now));
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test('documented V2 context registration uses explicit version, location, session and no key/API; disconnect cleanup',async()=>{
 const dir=temp(),spool=join(dir,'relay-inbox.json'),config=join(dir,'config.json');try{
  const t=new Date().toISOString();now=new Date(t);write(spool,[msg()],'observed',t,'github-provider-observation');
  writeFileSync(config,JSON.stringify({github:{schemaVersion:1,repository:'fixture/private',appId:'55',appSlug:'fixture-agent',installationId:'77',binding:b},privateKeyPath:join(dir,'ABSENT.pem')}),{mode:0o600});
  let hook:((e:NoticeEvent)=>void)|undefined,disposed=false,calls=0;const states:string[]=[];
  const ctx:NoticeContext={options:{enabled:true,expectedVersion:'2.6.6',sessionID:'SESSION-A',directory:dir,configPath:config,spoolPath:spool},app:{version:'2.6.6'},location:{directory:dir},session:{async hook(name,cb){assert.equal(name,'context');calls++;hook=cb;return{dispose(){disposed=true;}};}}};
  const diagnostics:Array<{state:string;declaredVersion?:string;observedVersion?:string}>=[];
  const collect=(state:string,versions?:{declaredVersion:string;observedVersion?:string})=>{diagnostics.push({state,...versions});};
  await registerRelayNotice({...ctx,app:{version:'3.0.0'}},collect);
  assert.deepEqual(diagnostics.at(-1),{state:'unsupported-version',declaredVersion:'2.6.6',observedVersion:'3.0.0'});
  await registerRelayNotice({...ctx,app:{version:'2.7.0 invalid'}},collect);
  assert.deepEqual(diagnostics.at(-1),{state:'unsupported-version',declaredVersion:'2.6.6'});
  assert.equal(calls,0);
  await registerRelayNotice({...ctx,location:{directory:'/other'}},s=>states.push(s));assert.equal(calls,0);
  const dispose=await registerRelayNotice(ctx,s=>states.push(s));assert.equal(calls,1);const wrong=event('SESSION-B');hook!(wrong);assert.equal(wrong.system.length,1);const a=event();hook!(a);assert.equal(a.system[1].text,RELAY_CONTEXT_NOTICE);assert.equal(states.at(-1),'noticed');
  await dispose!();assert.equal(disposed,true);const stopped=event();hook!(stopped);assert.equal(stopped.system.length,1);assert.equal(states.at(-1),'stopped');
  const newer={...ctx,app:{version:'2.7.0'}};
  const disposeNewer=await registerRelayNotice(newer,collect);
  assert.equal(calls,2);
  assert.deepEqual(diagnostics.at(-1),{state:'contract-verified-version-changed',declaredVersion:'2.6.6',observedVersion:'2.7.0'});
  const active=event();hook!(active);assert.equal(active.system[1].text,RELAY_CONTEXT_NOTICE);
  await disposeNewer!();

  const unsupportedHook={...newer,session:{...newer.session,hook:undefined}} as unknown as NoticeContext;
  assert.equal(await registerRelayNotice(unsupportedHook,collect),undefined);
  assert.equal(diagnostics.at(-1)?.state,'context-hook-unverified');
  const premature=event();
  const invalidHook={...newer,session:{async hook(_name:'context',cb:(event:NoticeEvent)=>void){
    hook=cb;cb(premature);return {};
  }}} as unknown as NoticeContext;
  assert.equal(await registerRelayNotice(invalidHook,collect),undefined);
  assert.equal(diagnostics.at(-1)?.state,'context-hook-unverified');
  const rejected=event();hook!(rejected);
  assert.equal(premature.system.length,1);
  assert.equal(rejected.system.length,1);
 }finally{rmSync(dir,{recursive:true,force:true});}
});

test('standalone V2 entrypoint exposes only id and setup, with disabled default and no host invocation',()=>{
 const code="const p=require('./relay-opencode-plugin/index.ts').default; if(p.id!=='di-agent-relay-notice'||Object.keys(p).sort().join(',')!=='id,setup') process.exit(1); p.setup({options:{}}).then(()=>{});";
 const r=spawnSync(process.execPath,['--import','tsx','-e',code],{cwd:process.cwd(),encoding:'utf8',timeout:5000});assert.equal(r.status,0,r.stderr);assert.match(r.stdout,/disabled/);assert.doesNotMatch(r.stdout,/true/);
});
