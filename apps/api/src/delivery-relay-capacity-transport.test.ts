import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, mkdirSync, chmodSync, readdirSync, readFileSync, writeFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectCapacityHistoryGeneration, observeCapacityHistoryGeneration, runCapacityDiagnosticFixture, commitCapacityLive, commitCapacityMigrationAnchor, type CapacityLivePinAdapter } from './delivery/diagnostic-capacity-store';
import { observeGitHubRelayCapacityHistory, fetchGitHubRelayJson, type GitHubRelayWire } from './delivery/relay-github';
import { receiveRelayFixture, parseRelayBinding, parseRelayEnvelope } from './delivery/relay';
import { relayEnvelopeConfirmation } from './delivery/relay-github';
import { CAPACITY_JOURNAL_CANDIDATE as limit, encodeCapacityJournal, decodeCapacityJournal, type CapacityJournal } from './delivery/diagnostic-capacity-journal';
import { capacityMigrationSelection } from './delivery/diagnostic-capacity-seal';
import { capacityMonotonicSelectionDigest } from './delivery/diagnostic-capacity-pin';
import { PinNodeStore, type PinCasRequest } from './delivery/pin-node';

const {privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});
const pem=Buffer.from(privateKey.export({format:'pem',type:'pkcs8'}));
const binding={schemaVersion:1,mailboxId:'MAILBOX-TEST',sessionId:'SESSION-TEST',taskId:'TASK-TEST',runId:'RUN-TEST',attempt:1,
  repositoryId:'101',pullRequestNumber:2,dotPrincipalId:'11',agentPrincipalId:'22'};
const config={schemaVersion:1,repository:'fixture/mailbox',appId:'55',appSlug:'fixture-agent',installationId:'77',binding};
const refs={baseRef:'relay/base',headRef:'relay/head'};
const stamp='2026-01-01T10:00:00.000Z', expires='2026-01-01T11:00:00.000Z';
const common={schemaVersion:1,mailboxId:binding.mailboxId,sessionId:binding.sessionId,taskId:binding.taskId,runId:binding.runId,attempt:1,createdAt:stamp,expiresAt:expires};
const commentsPath='/repos/fixture/mailbox/issues/2/comments';
const token=['synthetic','read','credential'].join('-');
const repo={id:101,private:true,visibility:'private',full_name:'fixture/mailbox'};
function row(i:number){
  const n=i>>1,question=i%2===0;
  const m=question?{...common,kind:'question',sender:'dot',receiver:'agent',messageId:'MSG-Q-'+n,text:'Fixture question'}:
    {...common,kind:'response',sender:'agent',receiver:'dot',messageId:'MSG-A-'+n,replyTo:'MSG-Q-'+n,text:'Fixture answer'};
  return {id:i+1,user:{id:question?11:22,type:question?'User':'Bot',login:question?'fixture-user':'fixture-agent[bot]'},created_at:stamp,updated_at:stamp,body:JSON.stringify(m)};
}
type Request=Parameters<GitHubRelayWire>[0];
type Response=Awaited<ReturnType<GitHubRelayWire>>;
type Settings={count?:number;write?:boolean;beforePost?:()=>void;mutate?:(req:Request,response:Response,stats:{pages:number;prReads:number})=>Response;
  at?: (req:Request,stats:{pages:number;prReads:number})=>void};
function harness(settings:Settings={}){
  const rows=Array.from({length:settings.count??1000},(_,i)=>row(i));
  const stats={pages:0,prReads:0},calls:{path:string;method:string}[]=[];
  let now=Date.parse(stamp),revoked=false;
  const wire:GitHubRelayWire=async req=>{
    calls.push({path:req.path,method:req.method});
    let body:unknown,hasMore=false;
    if(req.path==='/app'){assert.equal(req.method,'GET');body={id:55,slug:'fixture-agent'};}
    else if(req.path==='/app/installations/77/access_tokens'){
      assert.equal(req.method,'POST');const permission=settings.write?'write':'read';assert.deepEqual(req.body,{repository_ids:[101],permissions:{pull_requests:permission}});
      body={token,expires_at:expires,permissions:{pull_requests:permission,metadata:'read'}};
    }else{
      assert.equal(req.auth,token);
      if(req.path===commentsPath&&req.method==='POST'&&settings.write){
        settings.beforePost?.();
        const text=(req.body as {body:string}).body;
        assert.ok(['diagnostic-result','diagnostic-status'].includes(parseRelayEnvelope(text).kind));
        const posted={id:rows.length+1,user:{id:22,type:'Bot',login:'fixture-agent[bot]'},created_at:new Date(now).toISOString(),
          updated_at:new Date(now).toISOString(),body:text};
        rows.push(posted);body=posted;
      }else if(req.method!=='GET')throw Error('unexpected fixture write');
      else if(req.path==='/installation/repositories?per_page=100&page=1')body={total_count:1,repositories:[repo]};
      else if(req.path==='/users/fixture-agent%5Bbot%5D')body={id:22,type:'Bot',login:'fixture-agent[bot]'};
      else if(req.path==='/repos/fixture/mailbox')body=repo;
      else if(req.path==='/repos/fixture/mailbox/pulls/2'){
        stats.prReads++;body={number:2,state:'open',merged:false,draft:true,comments:rows.length,base:{repo,ref:refs.baseRef},head:{repo,ref:refs.headRef}};
      }else if(req.path.startsWith(commentsPath+'?per_page=100&page=')){
        stats.pages++;const p=Number(req.path.split('page=').at(-1));
        assert.ok(p>=1&&p<=10);body=structuredClone(rows.slice((p-1)*100,p*100));hasMore=p*100<rows.length;
      }else throw Error('unexpected fixture path');
    }
    settings.at?.(req,stats);
    const response={body,hasMore};
    return settings.mutate?.(req,response,stats)??response;
  };
  const options={refs,wire,clock:()=>new Date(now),assertCurrent:()=>{if(revoked)throw Error('fixture selection revoked');}};
  return {calls,stats,rows,options,advance:(ms:number)=>{now+=ms;},revoke:()=>{revoked=true;},
    read:()=>observeGitHubRelayCapacityHistory(config,pem,options)};
}
test('candidate authenticates read scope, compares two complete 1000-comment observations and cannot send',async()=>{
  const h=harness(),r=await h.read();
  assert.equal(r.mode,'synthetic-capacity-observation');assert.equal(r.providerIdentityVerified,false);
  assert.equal(r.realProviderContacted,false);assert.equal(r.executionAuthorized,false);assert.equal(r.stableSnapshotVerified,false);
  assert.equal(r.consistentObservations,true);assert.equal(r.physicalCount,1000);assert.equal(r.pageCount,10);assert.equal(r.scans,2);
  assert.equal(r.ignored,0);assert.equal(r.state.records.length,1000);assert.equal(h.stats.pages,20);assert.equal(h.stats.prReads,4);
  assert.deepEqual(h.calls.filter(c=>c.method==='POST'),[{path:'/app/installations/77/access_tokens',method:'POST'}]);
  assert.ok(!JSON.stringify(r).includes(token));assert.ok(!('send' in r));
  assert.throws(()=>receiveRelayFixture(r.state,{},stamp));
  const empty=harness({count:0}),e=await empty.read();assert.equal(e.physicalCount,0);assert.equal(empty.stats.pages,2);
});
test('auth fails closed before pages on broader token, wrong installation inventory, bot, repository or private draft refs',async()=>{
  const cases:[string,(body:Record<string,unknown>)=>unknown][]=[
    ['/app',b=>({...b,id:56})],
    ['/app/installations/77/access_tokens',b=>({...b,permissions:{pull_requests:'write'}})],
    ['/app/installations/77/access_tokens',b=>({...b,permissions:{pull_requests:'read',contents:'read'}})],
    ['/app/installations/77/access_tokens',b=>({...b,permissions:{pull_requests:'read',metadata:'write'}})],
    ['/app/installations/77/access_tokens',b=>({...b,permissions:{metadata:'read'}})],
    ['/installation/repositories?per_page=100&page=1',b=>({...b,total_count:2})],
    ['/users/fixture-agent%5Bbot%5D',b=>({...b,id:23})],
    ['/repos/fixture/mailbox',b=>({...b,private:false})],
    ['/repos/fixture/mailbox/pulls/2',b=>({...b,draft:false})],
    ['/repos/fixture/mailbox/pulls/2',b=>({...b,head:{repo,ref:'relay/foreign'}})],
    ['/repos/fixture/mailbox/pulls/2',b=>({...b,comments:undefined})],
    ['/repos/fixture/mailbox/pulls/2',b=>({...b,comments:1001})],
  ];
  for(const [path,change] of cases){
    const h=harness({count:1,mutate:(req,r)=>req.path===path?{...r,body:change(r.body as Record<string,unknown>)}:r});
    await assert.rejects(h.read());assert.equal(h.stats.pages,0,path);
  }
  const h=harness({count:1});
  await assert.rejects(observeGitHubRelayCapacityHistory(config,pem,{...h.options,refs:{baseRef:'relay/base',headRef:'relay/base'}}));
  await assert.rejects(observeGitHubRelayCapacityHistory(config,pem,{...h.options,assertCurrent:undefined as never}));
  assert.equal(h.calls.length,0);
});
test('changed count, identity and same-count content including ignored rows stop, not retrying scans',async()=>{
  for(const stage of [3,4]){
    for(const field of ['count','identity']){
      const h=harness({count:101,mutate:(req,r,s)=>req.path.endsWith('/pulls/2')&&s.prReads===stage?
        {...r,body:{...r.body as object,...(field==='count'?{comments:102}:{base:{repo,ref:'relay/foreign'}})}}:r});
      await assert.rejects(h.read());assert.equal(h.stats.pages,stage===3?2:4);
    }
  }
  for(const ignored of [false,true]){
    const h=harness({count:101,mutate:(req,r,s)=>{
      if(!req.path.startsWith(commentsPath+'?')||s.pages%2!==0)return r;
      const body=r.body as ReturnType<typeof row>[];
      if(ignored||s.pages===4)body[0]={...body[0],...(ignored?{user:{id:333,type:'User',login:'foreign'}}:{}),body:s.pages===2?'ignored fixture A':'changed fixture B'};
      return {...r,body};
    }});
    await assert.rejects(h.read());assert.equal(h.stats.pages,4);
  }
});
test('guard revocation and token expiry during provider call stop immediately with no renewal or further page',async()=>{
  for(const outcome of ['revoked','expired','clock-regressed']){
    const h=harness({count:201,at:(req,s)=>{
      if(req.path.startsWith(commentsPath+'?')&&s.pages===2){if(outcome==='revoked')h.revoke();else h.advance(outcome==='expired'?60*60_000:-1);}
    }});
    await assert.rejects(h.read());assert.equal(h.stats.pages,2);assert.equal(h.calls.filter(c=>c.method==='POST').length,1);
  }
  const h=harness({count:1});h.revoke();await assert.rejects(h.read());assert.equal(h.calls.length,0);
});
test('malformed, incomplete or oversized decoded pages cannot produce matching evidence',async()=>{
  for(const change of [
    (r:Response)=>({...r,hasMore:false}),
    (r:Response)=>({...r,body:(r.body as unknown[]).slice(1)}),
    (r:Response)=>({...r,body:[{id:1,body:'x'.repeat(513*1024)},...(r.body as unknown[]).slice(1)]}),
  ]){
    const h=harness({count:101,mutate:(req,r)=>req.path.startsWith(commentsPath+'?')?change(r):r});
    await assert.rejects(h.read());assert.equal(h.stats.pages,1);
  }
});
test('candidate composition retains the HTTP parser bounds, denies partial responses and malformed continuation',async()=>{
  // Authentication still uses the injected fixture. Only comment requests
  // traverse the actual parser using a local Response; no actual fetch.
  for(const variant of ['partial','bad-link','oversize']){
    const h=harness({count:101}),original=globalThis.fetch;
    try{
      globalThis.fetch=async (input,init)=>{
        assert.equal(String(input),'https://api.github.com'+commentsPath+'?per_page=100&page=1');
        assert.equal(init?.method,'GET');
        return new globalThis.Response(variant==='oversize'?'x'.repeat(513*1024):JSON.stringify(h.rows.slice(0,100)),{
          status:variant==='partial'?206:200,
          headers:variant==='bad-link'?{link:'<https://api.github.com'+commentsPath+'?per_page=100&page=3>; rel="next"'}:{},
        });
      };
      const wire:GitHubRelayWire=req=>req.path.startsWith(commentsPath+'?')?fetchGitHubRelayJson(req):h.options.wire(req);
      await assert.rejects(observeGitHubRelayCapacityHistory(config,pem,{...h.options,wire}));
      assert.equal(h.stats.pages,0);
    }finally{globalThis.fetch=original;}
  }
});

test('authenticated candidate ignores foreign actor metadata and rejects duplicate bound IDs across pages before TTL',async()=>{
  const h=harness({count:2});h.rows[1].user.type='User';
  const r=await h.read();assert.equal(r.ignored,1);assert.equal(r.state.records.length,1);
  const unknown=harness({count:2});unknown.rows[1].user.login='other[bot]';
  assert.equal((await unknown.read()).ignored,1);
  const dup=harness({count:101});dup.rows[100].body=dup.rows[0].body;
  dup.rows[100].updated_at='2026-01-01T10:01:00.000Z';
  await assert.rejects(dup.read());assert.equal(dup.stats.pages,2);
});
function generation(){
  const temp=mkdtempSync(join(tmpdir(),'di-history-generation-')),root=join(temp,'project'),dir=join(temp,'candidate');
  mkdirSync(root,{mode:0o700});mkdirSync(dir,{mode:0o700});chmodSync(dir,0o700);
  const legacy=join(root,'history.json');writeFileSync(legacy,'legacy fixture');
  return {temp,dir,root,legacy,clean:()=>rmSync(temp,{recursive:true,force:true})};
}
test('one shot reads 1000 fixture comments and persists a bounded private redacted generation',async()=>{
  const g=generation(),h=harness();
  const omitted=['password','fixture-example'].join('=');
  for(const [i,row] of h.rows.entries()){
    const m=JSON.parse(row.body);
    row.body=JSON.stringify({...m,text:i===0?omitted:'界'.repeat(500)});
  }
  try{
    const result=await observeCapacityHistoryGeneration(g.dir,g.root,config,pem,h.options);
    assert.equal(result.physicalCount,1000);assert.equal(result.history.entries.length,1000);
    assert.equal(result.selection.chunkCount,16);assert.equal(result.executionAuthorized,false);
    assert.equal(result.history.providerIdentityVerified,false);assert.equal(result.mode,'synthetic-capacity-observation');
    assert.deepEqual(result.history.entries[0].payload,{kind:'question',text:null,textOmitted:true});
    const names=readdirSync(g.dir);assert.equal(names.length,17);
    for(const name of names)assert.equal(statSync(join(g.dir,name)).mode&0o777,0o600);
    assert.deepEqual(inspectCapacityHistoryGeneration(g.dir,g.root,result.selection),result.history);
    assert.equal(readFileSync(g.legacy,'utf8'),'legacy fixture');
    const all=names.map(n=>readFileSync(join(g.dir,n),'utf8')).join('');
    assert.ok(!all.includes(token)&&!all.includes(omitted)&&!all.includes('repositoryId')&&!all.includes('principalId'));
    assert.ok(Buffer.byteLength(all)>1024*1024);console.log('candidate persisted history bytes:',Buffer.byteLength(all));
    assert.throws(()=>inspectCapacityHistoryGeneration(g.dir,g.root,{...result.selection,manifestSha256:'0'.repeat(64)}));
    assert.throws(()=>inspectCapacityHistoryGeneration(g.dir,g.root,{...result.selection,chunkCount:15}));
    const before=h.calls.length;await assert.rejects(observeCapacityHistoryGeneration(g.dir,g.root,config,pem,h.options));
    assert.equal(h.calls.length,before);
    const chunk=join(g.dir,'history-00.json');
    const original=readFileSync(chunk);writeFileSync(chunk,Buffer.concat([original,Buffer.from(' ')]));
    assert.throws(()=>inspectCapacityHistoryGeneration(g.dir,g.root,result.selection));
    writeFileSync(chunk,original);assert.equal(inspectCapacityHistoryGeneration(g.dir,g.root,result.selection).entries.length,1000);
    writeFileSync(join(g.dir,'unexpected'),'fixture');
    assert.throws(()=>inspectCapacityHistoryGeneration(g.dir,g.root,result.selection));
  }finally{g.clean();}
});
test('revocation, partial generations and concurrency preserve prior evidence and never retry',async()=>{
  const g=generation();
  try{
    const revoked=harness({count:101,at:(req,s)=>{if(req.path.startsWith(commentsPath+'?')&&s.pages===2)revoked.revoke();}});
    await assert.rejects(observeCapacityHistoryGeneration(g.dir,g.root,config,pem,revoked.options));
    assert.deepEqual(readdirSync(g.dir),[]);
    const mid=harness({count:101}),guard=mid.options.assertCurrent;
    await assert.rejects(observeCapacityHistoryGeneration(g.dir,g.root,config,pem,{...mid.options,assertCurrent:()=>{
      guard();if(readdirSync(g.dir).includes('history-00.json'))throw Error('fixture guard revoked after first publication');
    }}));
    assert.deepEqual(readdirSync(g.dir).sort(),['history-00.json','writer.lock']);
    assert.throws(()=>inspectCapacityHistoryGeneration(g.dir,g.root,{manifestSha256:'0'.repeat(64),chunkCount:1}));
    const before=mid.calls.length;
    await assert.rejects(observeCapacityHistoryGeneration(g.dir,g.root,config,pem,mid.options));
    assert.equal(mid.calls.length,before);
    assert.equal(readFileSync(g.legacy,'utf8'),'legacy fixture');
  }finally{g.clean();}
  const race=generation(),one=harness({count:2}),two=harness({count:2});
  try{
    const results=await Promise.allSettled([observeCapacityHistoryGeneration(race.dir,race.root,config,pem,one.options),
      observeCapacityHistoryGeneration(race.dir,race.root,config,pem,two.options)]);
    assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
    assert.equal(readdirSync(race.dir).length,2);
    const result=results.find(r=>r.status==='fulfilled')!;
    if(result.status==='fulfilled')assert.equal(inspectCapacityHistoryGeneration(race.dir,race.root,result.value.selection).entries.length,2);
  }finally{race.clean();}
});

const hash=(v:string)=>createHash('sha256').update(v).digest('hex');
const report={schemaVersion:1,mode:'di-local-diagnostics',observedAt:stamp,node:'24.24.0',nodeCompatible:true,
 checkout:{sha:'a'.repeat(40),trackedChanges:'clean'},dependencies:{managerExpected:'10.28.0',managerInstalled:null,lock:'missing',
 files:{pdfjs:'missing',angular:'outside-scope',angularCli:'unknown',nest:'missing',tsx:'missing'}},
 configurationPresence:{privateConfigSelected:false,authModeConfigured:false,databaseConfigured:false},loopback:{api:'not-listening',web:'not-listening',proxy:'not-listening'},
 logs:{api:{status:'not-recorded'},web:{status:'not-recorded'}},executionAuthorized:false,externalNetworkUsed:false,rawLogsIncluded:false};
const requestBody=JSON.stringify({...common,schemaVersion:2,sender:'dot',receiver:'agent',messageId:'MSG-DIAG-BOUND',
 kind:'diagnostic-request',request:'di-health',expiresAt:'2026-01-01T10:15:00.000Z'});
function diagnosticRequest(h:ReturnType<typeof harness>,index=0){
  h.rows[index]={...h.rows[index],user:{id:11,type:'User',login:'fixture-user'},body:requestBody};
}
function senderFixture(t:TestContext,selectedBinding:unknown=binding){
  const g=generation(),remote=join(g.temp,'pin');mkdirSync(remote,{mode:0o700});
  const db=new PinNodeStore(remote);t.after(()=>{db.close();g.clean();});
  const selection={schemaVersion:1,profile:limit.profile,installationDigest:hash('installation'),firstBindingDigest:hash(JSON.stringify(parseRelayBinding(selectedBinding)))};
  const initial:CapacityJournal={schemaVersion:3,mode:'offline-capacity-journal',profile:limit.profile,bindingDigest:selection.firstBindingDigest,
    lastFingerprint:null,lastPostAt:null,posts:0,requests:[],ancestors:[]};
  const e=db.enroll({installationId:'fixture-sender',role:'writer',selectionDigest:capacityMonotonicSelectionDigest(selection)});
  const adapter:CapacityLivePinAdapter={installationId:e.installationId,readPin:()=>db.readPin(e.credential,e.installationId),
    casPin:r=>db.casPin(e.credential,e.installationId,r)};
  const live=()=>decodeCapacityJournal(readFileSync(join(g.dir,'live.json')));
  const pin=()=>adapter.readPin().pin;
  commitCapacityLive(g.dir,g.root,selection,adapter,'anchor',encodeCapacityJournal(initial));
  const run=(h:ReturnType<typeof harness>,id:string|null='MSG-DIAG-BOUND',a=adapter,value:unknown=report)=>
    runCapacityDiagnosticFixture(g.dir,g.root,selection,a,false,config,pem,{...h.options,requestId:id,report:value,expectedServices:['api','web']});
  return {...g,selection,adapter,live,pin,run};
}
const posts=(h:ReturnType<typeof harness>)=>h.calls.filter(c=>c.method==='POST'&&c.path===commentsPath).length;
test('candidate fixture commits exact request and pin before a single POST from a 981-comment mailbox',async t=>{
  const f=senderFixture(t);
  const h=harness({count:981,write:true,beforePost:()=>{
    assert.equal(f.pin().sequence,2);
    assert.deepEqual(f.live().requests,[{id:'MSG-DIAG-BOUND',digest:relayEnvelopeConfirmation(requestBody)}]);
    assert.equal(f.live().posts,1);assert.deepEqual(readdirSync(f.dir),['live.json']);
  }});diagnosticRequest(h,980);
  const result=await f.run(h);assert.equal(result.physicalCount,982);assert.equal(result.fixtureOnly,true);assert.equal(result.relayPostAuthorized,false);
  assert.equal(posts(h),1);assert.equal(f.pin().sequence,2);
  assert.equal(readFileSync(f.legacy,'utf8'),'legacy fixture');
  await assert.rejects(f.run(h));assert.equal(posts(h),1);assert.equal(f.pin().sequence,2);
});
test('capacity reserves the last 20 for responses; status cooldown and identical fingerprint apply before CAS',async t=>{
  const f=senderFixture(t),near=harness({count:980,write:true});
  await assert.rejects(f.run(near,null));assert.equal(posts(near),0);assert.equal(f.pin().sequence,1);
  const h=harness({count:979,write:true});
  await f.run(h,null);assert.equal(posts(h),1);assert.equal(f.live().requests.length,0);
  // Same fresh status in a smaller mailbox is still a cooldown/dedupe refusal.
  const second=harness({count:0,write:true});second.advance(60000);
  await assert.rejects(f.run(second,null,f.adapter,{...report,observedAt:second.options.clock().toISOString()}));assert.equal(posts(second),0);
  second.advance(300001);
  await assert.rejects(f.run(second,null,f.adapter,{...report,observedAt:second.options.clock().toISOString()}));assert.equal(posts(second),0);
  assert.equal(f.pin().sequence,2);
});
test('uncertain fixture POST and lost CAS response preserve reservation without replay',async t=>{
  for(const outcome of ['post','cas','guard'] as const)await t.test(outcome,async t=>{
    const f=senderFixture(t);
    const h=harness({count:1,write:true,beforePost:()=>{throw Error('fixture outcome unknown');}});diagnosticRequest(h);
    let calls=0;
    const a={...f.adapter,casPin:(r:PinCasRequest)=>{
      calls++;const result=f.adapter.casPin(r);
      if(outcome==='cas')throw Error('fixture CAS response lost');
      if(outcome==='guard')h.revoke();
      return result;
    }};
    await assert.rejects(f.run(h,'MSG-DIAG-BOUND',a));assert.equal(calls,1);assert.equal(f.pin().sequence,2);
    assert.equal(posts(h),outcome==='post'?1:0);
    if(outcome==='post')assert.equal(f.live().requests[0].id,'MSG-DIAG-BOUND');
    else assert.ok(readdirSync(f.dir).includes('writer.lock'));
    const retry=harness({count:1,write:true});diagnosticRequest(retry);retry.advance(61000);
    await assert.rejects(f.run(retry,'MSG-DIAG-BOUND',f.adapter,{...report,observedAt:retry.options.clock().toISOString()}));
    assert.equal(posts(retry),0);assert.equal(f.pin().sequence,2);
  });
});
test('candidate rejects edited bound reply, wrong binding, unknown request and concurrent reservations without duplicate POST',async t=>{
  const f=senderFixture(t),edited=harness({count:2,write:true});diagnosticRequest(edited);
  edited.rows[1].body=JSON.stringify({...JSON.parse(requestBody),kind:'diagnostic-result',sender:'agent',receiver:'dot',
    messageId:'MSG-EDITED-REPLY',replyTo:'MSG-DIAG-BOUND',request:undefined,report,expectedServices:['api','web']});
  edited.rows[1].updated_at='2026-01-01T10:00:01.000Z';
  await assert.rejects(f.run(edited));assert.equal(posts(edited),0);
  const missing=harness({count:1,write:true});await assert.rejects(f.run(missing));assert.equal(posts(missing),0);
  const wrong=senderFixture(t,{...binding,attempt:2}),h0=harness({count:1,write:true});diagnosticRequest(h0);
  await assert.rejects(wrong.run(h0));assert.equal(wrong.pin().sequence,1);assert.equal(posts(h0),0);
  const a=harness({count:1,write:true}),b=harness({count:1,write:true});diagnosticRequest(a);diagnosticRequest(b);
  const result=await Promise.allSettled([f.run(a),f.run(b)]);
  assert.equal(result.filter(r=>r.status==='fulfilled').length,1);assert.equal(posts(a)+posts(b),1);assert.equal(f.pin().sequence,2);
});

test('candidate fixture migrated V1 journal retains original bytes and denies previous reservations',async t=>{
  const g=generation(),remote=join(g.temp,'pin');mkdirSync(remote,{mode:0o700});
  const db=new PinNodeStore(remote);t.after(()=>{db.close();g.clean();});
  const digest=hash(JSON.stringify(parseRelayBinding(binding)));
  const old={schemaVersion:1,bindingDigest:digest,posts:100,requests:[{id:'MSG-DIAG-BOUND',digest:relayEnvelopeConfirmation(requestBody)}],
    lastPostAt:'2026-01-01T09:00:00.000Z',lastFingerprint:hash('prior')};
  const live=Buffer.from(JSON.stringify(old)),source={schemaVersion:1,mode:'offline-capacity-migration-source',lineage:'initial-v1',
    installationDigest:hash('installation'),rootBindingDigest:digest,currentBindingDigest:digest,historyHead:null,recordCount:0,liveSha256:hash(live.toString())};
  const migration={records:[],binding,live,source},selection=capacityMigrationSelection(migration);
  const e=db.enroll({installationId:'fixture-migrated',role:'writer',selectionDigest:capacityMonotonicSelectionDigest(selection,migration)});
  const a:CapacityLivePinAdapter={installationId:e.installationId,readPin:()=>db.readPin(e.credential,e.installationId),
    casPin:r=>db.casPin(e.credential,e.installationId,r)};
  commitCapacityMigrationAnchor(g.dir,g.root,selection,a,migration);
  const oldReq=harness({count:1,write:true});diagnosticRequest(oldReq);
  const run=(h:ReturnType<typeof harness>,id:string)=>runCapacityDiagnosticFixture(g.dir,g.root,selection,a,true,config,pem,
    {...h.options,requestId:id,report,expectedServices:['api','web']});
  await assert.rejects(run(oldReq,'MSG-DIAG-BOUND'));assert.equal(posts(oldReq),0);assert.equal(a.readPin().pin.sequence,1);
  const newReq=harness({count:1,write:true});diagnosticRequest(newReq);newReq.rows[0].body=requestBody.replace('MSG-DIAG-BOUND','MSG-DIAG-NEW');
  await run(newReq,'MSG-DIAG-NEW');
  const j=decodeCapacityJournal(readFileSync(join(g.dir,'live.json')));
  assert.equal(j.posts,101);assert.equal(j.requests.length,2);assert.deepEqual(j.requests[0],old.requests[0]);
  assert.equal(a.readPin().pin.sequence,2);assert.equal(posts(newReq),1);assert.deepEqual(readFileSync(join(g.dir,'legacy-live.json')),live);
});
test('capacity fixture refuses full mailbox and blocks changed count after reservation before any POST',async t=>{
  const f=senderFixture(t),full=harness({count:1000,write:true});diagnosticRequest(full,998);
  await assert.rejects(f.run(full));assert.equal(posts(full),0);assert.equal(f.pin().sequence,1);
  const changed=harness({count:1,write:true,mutate:(req,r,s)=>req.path.endsWith('/pulls/2')&&s.prReads===6?
    {...r,body:{...r.body as object,comments:2}}:r});diagnosticRequest(changed);
  await assert.rejects(f.run(changed));assert.equal(posts(changed),0);assert.equal(f.pin().sequence,2);
  assert.equal(f.live().requests[0].id,'MSG-DIAG-BOUND');
});
