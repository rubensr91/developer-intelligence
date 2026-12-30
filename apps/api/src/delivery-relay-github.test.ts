import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createGitHubRelayTransport, relayEnvelopeConfirmation, signRelayAppJwt, fetchGitHubRelayJson, GitHubRelayMailboxMismatchError, GitHubRelayTransientError, type GitHubRelayWire } from './delivery/relay-github';
import { pilotRequestId, PILOT_REQUEST } from './delivery/relay-agent-pilot';
const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048});
const pem=Buffer.from(privateKey.export({format:'pem',type:'pkcs8'}));
const now='2026-01-01T10:00:00.000Z',expires='2026-01-01T11:00:00.000Z';
const clock=()=>new Date(now);
const binding={schemaVersion:1,mailboxId:'MAILBOX-TEST',repositoryId:'101',pullRequestNumber:2,dotPrincipalId:'11',agentPrincipalId:'22',
  sessionId:'SESSION-TEST',taskId:'TASK-TEST',runId:'RUN-TEST',attempt:1};
const cfg={schemaVersion:1,repository:'fixture/private-mailbox',appId:'55',appSlug:'fixture-agent',installationId:'77',binding};
const base={schemaVersion:1,mailboxId:binding.mailboxId,sessionId:binding.sessionId,taskId:binding.taskId,runId:binding.runId,attempt:1,createdAt:now,expiresAt:expires};
const q={...base,kind:'question',messageId:'MSG-Q',sender:'dot',receiver:'agent',text:'¿Está lista la revisión?'};
const a={...base,kind:'response',messageId:'MSG-A',sender:'agent',receiver:'dot',replyTo:'MSG-Q',text:'Lista.'};
function harness(overrides:{publicRepo?:boolean;wrongBot?:boolean;broaderToken?:boolean;morePages?:boolean;commentCount?:number;failPost?:boolean;diagnostics?:boolean;agent?:boolean;pilot?:boolean;wrongRefs?:boolean;notDraft?:boolean;unknownDraft?:boolean;transientPR?:boolean}={}){
  const repo={id:101,private:!overrides.publicRepo,visibility:overrides.publicRepo?'public':'private',full_name:'fixture/private-mailbox'};
  const comments=[{id:1,user:{id:11},created_at:now,updated_at:now,body:JSON.stringify(q)}];
  const calls:string[]=[];let posts=0;
  const wire:GitHubRelayWire=async req=>{
    calls.push(req.method+' '+req.path);
    let response:unknown;
    if(req.path==='/app')response={id:55,slug:'fixture-agent'};
    else if(req.path==='/app/installations/77/access_tokens'){
      assert.deepEqual(req.body,{repository_ids:[101],permissions:{pull_requests:'write'}});
      response={token:['synthetic','installation','credential'].join('-'),expires_at:expires,
        permissions:{pull_requests:'write',metadata:'read',...(overrides.broaderToken?{contents:'write'}:{})}};
    }else if(req.path==='/installation/repositories?per_page=100&page=1')response={total_count:1,repositories:[repo]};
    else if(req.path==='/users/fixture-agent%5Bbot%5D')response={id:overrides.wrongBot?11:22,type:'Bot',login:'fixture-agent[bot]'};
    else if(req.path==='/repos/fixture/private-mailbox')response=repo;
    else if(req.path==='/repos/fixture/private-mailbox/pulls/2'){
      if(overrides.transientPR)throw new GitHubRelayTransientError(60000);
       response={number:2,state:'open',merged:false,comments:overrides.commentCount??comments.length,...(overrides.unknownDraft?{}:{draft:!overrides.notDraft}),base:{repo,ref:overrides.wrongRefs?'fixture/other':'relay/base'},head:{repo,ref:'relay/head'}};
    }
     else if(req.path==='/repos/fixture/private-mailbox/issues/2/comments?per_page=100&page=1')return{body:comments.slice(0,100),hasMore:comments.length>100||!!overrides.morePages};
     else if(req.path==='/repos/fixture/private-mailbox/issues/2/comments?per_page=100&page=2')return{body:comments.slice(100,200),hasMore:comments.length>200};
    else if(req.path==='/repos/fixture/private-mailbox/issues/2/comments'&&req.method==='POST'){
      posts++;if(overrides.failPost)throw Error('fake lost response');
      const body=(req.body as {body:string}).body;
       const item={id:comments.length+1,user:{id:22},created_at:now,updated_at:now,body};
      comments.push(item);response=item;
    }else throw Error('unexpected fixture request');
    return {body:response,hasMore:false};
  };
  return{transport:createGitHubRelayTransport(cfg,pem,{wire,clock,diagnosticsEnabled:overrides.diagnostics||overrides.agent||overrides.pilot,...(overrides.pilot?{agentPilotRefs:{baseRef:'relay/base',headRef:'relay/head'}}:{}),...(overrides.agent?{agentObservationRefs:{baseRef:'relay/base',headRef:'relay/head'}}:{})}),calls,comments,postCount:()=>posts};
}
test('app JWT uses RSA-SHA256 short expiry and exact app issuer',()=>{
  const jwt=signRelayAppJwt('55',pem,clock());
  const [header,payload,signature]=jwt.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(header,'base64url').toString()),{alg:'RS256',typ:'JWT'});
  const data=JSON.parse(Buffer.from(payload,'base64url').toString());
  assert.equal(data.iss,'55');assert.equal(data.exp-data.iat,360);
  assert.ok(verify('RSA-SHA256',Buffer.from(header+'.'+payload),publicKey,Buffer.from(signature,'base64url')));
});
test('synthetic HTTP provider passes scoped token, private mailbox, inbox, send and duplicate reconciliation',async()=>{
  const h=harness(), checked=await h.transport.check();
  assert.equal(checked.mode,'synthetic-http-fixture');assert.equal(checked.privateMailboxVerified,true);
  await h.transport.check();
  assert.equal(h.calls.filter(c=>c==='POST /app/installations/77/access_tokens').length,1);
  const inbox=await h.transport.inbox();
   assert.equal(inbox.messages.length,1);assert.equal(inbox.messages[0].envelope.kind,'question');assert.equal(inbox.mailboxCount,1);assert.equal(inbox.mailboxLimit,200);
  const body=JSON.stringify(a),confirmation=relayEnvelopeConfirmation(body);
  const sent=await h.transport.send(body,confirmation);
  assert.equal(sent.outcome,'posted-awaiting-ack');assert.equal(h.postCount(),1);
  assert.equal((await h.transport.send(body,confirmation)).outcome,'already-recorded');assert.equal(h.postCount(),1);
  await assert.rejects(h.transport.send(JSON.stringify({...a,text:'Conflicting response'}),relayEnvelopeConfirmation(JSON.stringify({...a,text:'Conflicting response'}))));
  assert.equal(h.postCount(),1);
  h.comments.push({id:3,user:{id:11},created_at:now,updated_at:now,body:JSON.stringify({...base,kind:'ack',messageId:'MSG-ACK',sender:'dot',receiver:'agent',replyTo:'MSG-A'})});
  assert.equal((await h.transport.inbox()).messages.at(-1)?.envelope.kind,'ack');
  h.comments.push({id:4,user:{id:22},created_at:now,updated_at:now,body:JSON.stringify(a)});
  await assert.rejects(h.transport.send(body,confirmation));
  assert.equal(h.postCount(),1);
});
test('deny public repo, wrong bot, broad credential, unread mailbox and uncertain POST, no automatic retry',async()=>{
   for(const flags of [{publicRepo:true},{wrongBot:true},{broaderToken:true},{morePages:true},{commentCount:2}]){
    const h=harness(flags);await assert.rejects(h.transport.send(JSON.stringify(a),relayEnvelopeConfirmation(JSON.stringify(a))));
    assert.equal(h.postCount(),0);
  }
  const h=harness({failPost:true});
  await assert.rejects(h.transport.send(JSON.stringify(a),relayEnvelopeConfirmation(JSON.stringify(a))),/outcome unknown/);
  assert.equal(h.postCount(),1);
});
test('local CLI preview has no network and actual operations require explicit execute and private config',()=>{
  const cli=(args:string[],input?:string)=>spawnSync(process.execPath,['--import','tsx','src/relay-local-cli.ts',...args],{cwd:process.cwd(),input,encoding:'utf8'});
  const help=cli([]);assert.equal(help.status,0);assert.equal(JSON.parse(help.stdout).network,false);
  const preview=cli(['preview'],JSON.stringify(a));assert.equal(preview.status,0);assert.equal(JSON.parse(preview.stdout).digest,relayEnvelopeConfirmation(JSON.stringify(a)));
  assert.equal(cli(['check','--config','/not-present']).status,1);
  assert.equal(cli(['hello','--config','/not-present']).status,1);
  assert.equal(cli(['watch','--config','/not-present','--spool','/not-present/relay-inbox.json']).status,1);
  assert.equal(cli(['read-spool','--spool','/not-present/relay-inbox.json']).status,1);
  assert.equal(cli(['send','--config','/not-present','--execute'],JSON.stringify(a)).status,1);
});

test('wire rejects off-origin URLs and redirects, enforces bounded response without using network',async()=>{
  const original=globalThis.fetch;
  let calls=0;
  try{
    globalThis.fetch=async (input,init)=>{
      calls++;assert.equal(new URL(String(input)).origin,'https://api.github.com');
      assert.equal(init?.redirect,'error');
      assert.equal(init?.method,'GET');
      return new Response(JSON.stringify({ok:true}),{status:200});
    };
    await assert.rejects(fetchGitHubRelayJson({path:'//evil.example/fixture',auth:'synthetic-fixture',method:'GET'}));
    assert.equal(calls,0);
    const ok=await fetchGitHubRelayJson({path:'/app',auth:'synthetic-fixture',method:'GET'});
    assert.deepEqual(ok.body,{ok:true});assert.equal(calls,1);
    globalThis.fetch=async()=>new Response('x'.repeat(513*1024),{status:200});
    await assert.rejects(fetchGitHubRelayJson({path:'/app',auth:'synthetic-fixture',method:'GET'}));
  }finally{globalThis.fetch=original;}
});

test('HTTP boundary requires exact comments 200, rejects partial ranges and conservative malformed or ambiguous Link headers',async()=>{
 const original=globalThis.fetch;
 const commentsReq={path:'/repos/fixture/private-mailbox/issues/2/comments?per_page=100&page=1',auth:'synthetic-fixture',method:'GET' as const};
 const appReq={path:'/app',auth:'synthetic-fixture',method:'GET' as const};
 const reply=(body:unknown,init:ResponseInit={})=>Promise.resolve(new Response(JSON.stringify(body),init));
 try{
  globalThis.fetch=async(_input,init)=>reply({ok:true},{status:init?.method==='POST'?201:200});
  const post=await fetchGitHubRelayJson({path:'/app/installations/77/access_tokens',auth:'synthetic-fixture',method:'POST',body:{}});
  assert.deepEqual(post,{body:{ok:true},hasMore:false});
  globalThis.fetch=async()=>reply([],{status:201});
  await assert.rejects(fetchGitHubRelayJson(commentsReq),/invalid/);
  globalThis.fetch=async()=>Promise.resolve(new Response(null,{status:204}));
  await assert.rejects(fetchGitHubRelayJson(commentsReq));
  globalThis.fetch=async()=>reply([],{status:206});
  await assert.rejects(fetchGitHubRelayJson(commentsReq),/invalid/);
  globalThis.fetch=async()=>reply([],{status:200,headers:{'content-range':'items 0-0/2'}});
  await assert.rejects(fetchGitHubRelayJson(commentsReq),/invalid/);
  globalThis.fetch=async()=>reply([],{status:200});
  assert.deepEqual(await fetchGitHubRelayJson(commentsReq),{body:[],hasMore:false});
  for(const link of ['','garbage','<https://api.github.com/x>; rel="next','<https://api.github.com/x>; rel="next",','<https://api.github.com/x>; rel="next"; rel="prev"','<https://api.github.com/x>; foo="next"','<http://api.github.com/x>; rel="next"','<https://evil.example/x>; rel="next"','<https://api.github.com/x>; rel="next", <https://api.github.com/y>; rel="next"','<https://api.github.com/x>; rel="next,prev"']){
   globalThis.fetch=async()=>reply([],{status:200,headers:{link}});
   await assert.rejects(fetchGitHubRelayJson(commentsReq),/invalid/);
  }
   for(const link of ['<https://api.github.com/x>; rel="next"','<https://api.github.com/x?per_page=100&page=3>; rel=next','<https://api.github.com/x?per_page=100&page=1>; rel="prev"']){
    globalThis.fetch=async()=>reply([],{status:200,headers:{link}});
    await assert.rejects(fetchGitHubRelayJson(commentsReq),/invalid/);
   }
   for(const link of ['<https://api.github.com/x?per_page=100&page=2>; rel="next"','<https://api.github.com/x?per_page=100&page=2>; rel=next']){
   globalThis.fetch=async()=>reply([],{status:200,headers:{link}});
    const result=await fetchGitHubRelayJson(commentsReq);assert.equal(result.hasMore,true);
   }
   globalThis.fetch=async()=>reply([],{status:200,headers:{link:'<https://api.github.com/x?per_page=100&page=1>; rel="prev"'}});
   const pageTwo=await fetchGitHubRelayJson({...commentsReq,path:commentsReq.path.replace('&page=1','&page=2')});
   assert.equal(pageTwo.hasMore,false);
  globalThis.fetch=async()=>reply({ok:true},{status:200,headers:{link:'<https://api.github.com/x>; rel="prev"'}});
  assert.equal((await fetchGitHubRelayJson(appReq)).hasMore,false);
  globalThis.fetch=async()=>reply({ok:true},{status:200,headers:{link:'<https://api.github.com/x>; rel="next"'}});
  assert.equal((await fetchGitHubRelayJson(appReq)).hasMore,true);
 }finally{globalThis.fetch=original;}
});

test('transient HTTP errors are classified before pagination headers and preserve Retry-After',async()=>{
 const original=globalThis.fetch;
 const commentsReq={path:'/repos/fixture/private-mailbox/issues/2/comments?per_page=100&page=1',auth:'synthetic-fixture',method:'GET' as const};
 try{
  const cases=[
   {status:429,retry:'7',expected:7000},
   {status:429,retry:'0',expected:0},
   {status:500,retry:null,expected:0},
   {status:503,retry:'9',expected:9000},
  ];
  for(const item of cases){
   const headers:Record<string,string>={'content-range':'items 0-0/1',link:'garbage',...(item.retry===null?{}:{'retry-after':item.retry})};
   globalThis.fetch=async()=>new Response('{}',{status:item.status,headers});
   await assert.rejects(fetchGitHubRelayJson(commentsReq),error=>{
    assert(error instanceof GitHubRelayTransientError);
    assert.equal(error.retryAfterMs,item.expected);
    return true;
   });
  }
  globalThis.fetch=async()=>new Response(null,{status:502,headers:{'retry-after':'3','content-range':'x',link:'<bad'}});
  await assert.rejects(fetchGitHubRelayJson(commentsReq),error=>{
   assert(error instanceof GitHubRelayTransientError);assert.equal(error.retryAfterMs,3000);return true;
  });
  globalThis.fetch=async()=>new Response('{}',{status:403,headers:{link:'garbage','content-range':'x'}});
  await assert.rejects(fetchGitHubRelayJson(commentsReq),error=>{
   assert(error instanceof Error);assert(!(error instanceof GitHubRelayTransientError));assert.match(error.message,/denied/);return true;
  });
 }finally{globalThis.fetch=original;}
});

test('HTTP JSON boundary rejects duplicate contradictory keys and invalid UTF-8 before callers see permissions',async()=>{
 const original=globalThis.fetch;
 const tokenReq={path:'/app/installations/77/access_tokens',auth:'synthetic-fixture',method:'POST' as const,body:{}};
 const token=`{"token":"synthetic-fixture","expires_at":"2026-01-01T11:00:00.000Z","permissions":`;
 try{
  for(const raw of [
   `${token}{"pull_requests":"write","pull_requests":"read"}}`,
   `${token}{"pull_requests":"read","pull_requests":"write"}}`,
   `${token}{"pull_requests":"read"},"permissions":{"pull_requests":"write"}}`,
   `{"token":"synthetic-fixture","expires_at":"2026-01-01T11:00:00.000Z","\\u0070ermissions":{"pull_requests":"read"},"permissions":{"pull_requests":"write"}}`,
   '{"id":55,"slug":"fixture-agent","ignored":{"\\u005f\\u005fproto__":1,"__proto__":2}}',
  ]){
   globalThis.fetch=async()=>new Response(raw,{status:201,headers:{'content-type':'application/json'}});
   await assert.rejects(fetchGitHubRelayJson(tokenReq),/invalid/);
  }
  globalThis.fetch=async()=>new Response(Uint8Array.from([0x7b,0x22,0xc3,0x28,0x22,0x7d]),{status:200});
  await assert.rejects(fetchGitHubRelayJson({path:'/app',auth:'synthetic-fixture',method:'GET'}),/invalid/);
 }finally{globalThis.fetch=original;}
});

test('HTTP JSON boundary preserves the 512 KiB wire limit and ignored JSON fields while rejecting larger bodies',async()=>{
 const original=globalThis.fetch;
 const commentsReq={path:'/repos/fixture/private-mailbox/issues/2/comments?per_page=100&page=1',auth:'synthetic-fixture',method:'GET' as const};
 const appReq={path:'/app',auth:'synthetic-fixture',method:'GET' as const};
 const comments=Array.from({length:70},(_,i)=>({id:i+1,user:{id:11},created_at:now,updated_at:now,body:'a'.repeat(4096),score:1.5,ignored:{decimal:0.5,exponent:1e2}}));
 const raw=JSON.stringify(comments);
 assert(Buffer.byteLength(raw)>256*1024&&Buffer.byteLength(raw)<512*1024);
 try{
  globalThis.fetch=async()=>new Response(raw,{status:200,headers:{'content-type':'application/json'}});
  const parsed=await fetchGitHubRelayJson(commentsReq);
  assert(Array.isArray(parsed.body));
  const rows=parsed.body as Array<{body:string;score:number}>;
  assert.equal(rows.length,70);assert.equal(rows[0].body.length,4096);assert.equal(rows[0].score,1.5);
  const edge='"'+'x'.repeat(512*1024-2)+'"';
  assert.equal(Buffer.byteLength(edge),512*1024);
  globalThis.fetch=async()=>new Response(edge,{status:200});
  assert.equal((await fetchGitHubRelayJson(appReq)).body,'x'.repeat(512*1024-2));
  const over='"'+'x'.repeat(512*1024-1)+'"';
  assert.equal(Buffer.byteLength(over),512*1024+1);
  globalThis.fetch=async()=>new Response(over,{status:200});
  await assert.rejects(fetchGitHubRelayJson(appReq),/invalid/);
 }finally{globalThis.fetch=original;}
});

test('HTTP JSON boundary accepts unique constructor/prototype/__proto__ keys in ignored fields without prototype mutation',async()=>{
 const original=globalThis.fetch;
 try{
  globalThis.fetch=async()=>new Response('{"id":55,"slug":"fixture-agent","ignored":{"constructor":3,"prototype":4,"__proto__":{"polluted":true}}}',{status:200,headers:{'content-type':'application/json'}});
  const parsed=await fetchGitHubRelayJson({path:'/app',auth:'synthetic-fixture',method:'GET'});
  const body=parsed.body as {id:number;slug:string;ignored:Record<string,unknown>};
  assert.equal(body.id,55);assert.equal(body.slug,'fixture-agent');
  assert.equal(Object.hasOwn(body.ignored,'constructor'),true);assert.equal(body.ignored['constructor'],3);
  assert.equal(Object.hasOwn(body.ignored,'prototype'),true);assert.equal(body.ignored['prototype'],4);
  assert.equal(Object.hasOwn(body.ignored,'__proto__'),true);
  assert.deepEqual(body.ignored['__proto__'],{polluted:true});
  assert.equal(Object.getPrototypeOf(body.ignored),Object.prototype);
  assert.equal(Object.hasOwn(Object.prototype,'polluted'),false);
  assert.equal(({} as {polluted?:unknown}).polluted,undefined);
 }finally{globalThis.fetch=original;}
});

test('70 valid 4096-byte comments between 256 and 512 KiB still reach POST on a single page',async()=>{
 const original=globalThis.fetch;
 const pad=(value:unknown)=>{const raw=JSON.stringify(value);return raw+' '.repeat(4096-Buffer.byteLength(raw,'utf8'));};
 const question=pad(q);
 const comments=[
  {id:1,user:{id:11},created_at:now,updated_at:now,body:question,score:1.5},
  ...Array.from({length:69},(_,i)=>({id:i+2,user:{id:11},created_at:now,updated_at:now,
   body:pad({...base,kind:'heartbeat',messageId:`MSG-H${i+1}`,sender:'dot',receiver:'agent'}),score:1.5})),
 ];
 const commentsRaw=JSON.stringify(comments);
 assert(Buffer.byteLength(commentsRaw)>256*1024&&Buffer.byteLength(commentsRaw)<512*1024);
 const repo={id:101,private:true,visibility:'private',full_name:'fixture/private-mailbox'};
 const pr={number:2,state:'open',merged:false,draft:true,base:{repo,ref:'relay/base'},head:{repo,ref:'relay/head'}};
 const json=(value:unknown,status=200)=>new Response(JSON.stringify(value),{status,headers:{'content-type':'application/json'}});
 const calls:string[]=[];let posts=0;
 try{
  globalThis.fetch=async(input,init)=>{
   const url=new URL(String(input)),method=init?.method??'GET';
   calls.push(`${method} ${url.pathname}${url.search}`);
   if(method==='GET'&&url.pathname==='/app')return json({id:55,slug:'fixture-agent'});
   if(method==='POST'&&url.pathname==='/app/installations/77/access_tokens'){
    return json({token:['synthetic','installation','credential'].join('-'),expires_at:expires,permissions:{pull_requests:'write',metadata:'read'}},201);
   }
   if(method==='GET'&&url.pathname==='/installation/repositories')return json({total_count:1,repositories:[repo]});
   if(method==='GET'&&url.pathname==='/users/fixture-agent%5Bbot%5D')return json({id:22,type:'Bot',login:'fixture-agent[bot]'});
   if(method==='GET'&&url.pathname==='/repos/fixture/private-mailbox')return json(repo);
   if(method==='GET'&&url.pathname==='/repos/fixture/private-mailbox/pulls/2')return json(pr);
   if(method==='GET'&&url.pathname==='/repos/fixture/private-mailbox/issues/2/comments'){
    return new Response(commentsRaw,{status:200,headers:{'content-type':'application/json'}});
   }
   if(method==='POST'&&url.pathname==='/repos/fixture/private-mailbox/issues/2/comments'){
    posts++;const payload=JSON.parse(String(init?.body)) as {body:string};
    return json({id:100+posts,user:{id:22},created_at:now,updated_at:now,body:payload.body},201);
   }
   throw new Error('unexpected synthetic HTTP fixture request');
  };
  const body=JSON.stringify(a),confirmation=relayEnvelopeConfirmation(body);
  const sent=await createGitHubRelayTransport(cfg,pem,{clock}).send(body,confirmation);
  assert.equal(sent.outcome,'posted-awaiting-ack');assert.equal(posts,1);
  assert(calls.includes('GET /repos/fixture/private-mailbox/issues/2/comments?per_page=100&page=1'));
  assert.equal(calls.filter(c=>c.startsWith('POST /repos/')).length,1);
 }finally{globalThis.fetch=original;}
});

test('capacity includes every provider comment, including ignored ones, and full mailbox rejects send',async()=>{
  const h=harness();
  for(let i=2;i<=199;i++)h.comments.push({id:i,user:{id:11},created_at:now,updated_at:now,body:'legacy fixture'});
  const inbox=await h.transport.inbox();
  assert.equal(inbox.mailboxCount,199);assert.equal(inbox.mailboxLimit,200);
  assert.equal(inbox.ignored,198);assert.equal(inbox.messages.length,1);
  const body=JSON.stringify(a),confirmation=relayEnvelopeConfirmation(body);
  assert.equal((await h.transport.send(body,confirmation)).outcome,'posted-awaiting-ack');
  assert.equal((await h.transport.send(body,confirmation)).outcome,'already-recorded');
  const extra=JSON.stringify({...base,kind:'heartbeat',sender:'agent',receiver:'dot',messageId:'MSG-EXTRA'});
  await assert.rejects(h.transport.send(extra,relayEnvelopeConfirmation(extra)));
  assert.equal(h.postCount(),1);
  h.comments[100]={...h.comments[99]};
  await assert.rejects(h.transport.inbox());
  h.comments[100]={...h.comments[99],id:101};
  h.comments.push({...h.comments[99],id:201});
  await assert.rejects(h.transport.inbox());
});


test('agent observations require independent opt-in and exact private draft PR; fixed request/result wire roundtrip and duplicate defense',async()=>{
 const req={...base,schemaVersion:3,expiresAt:'2026-01-01T10:10:00.000Z',kind:'agent-observation-request',messageId:'MSG-OBS-Q',sender:'dot',receiver:'agent',request:'di-agent-observations'};
 const result={...base,schemaVersion:3,expiresAt:req.expiresAt,kind:'agent-observation-result',messageId:'MSG-OBS-A',sender:'agent',receiver:'dot',replyTo:req.messageId,report:{schemaVersion:1,mode:'di-agent-observations',observedAt:now,status:'unavailable',sources:{observed:0,unknown:0,stale:0,incomplete:0},items:[],knownTotal:null,omittedKnown:null,readOnly:true,executionAuthorized:false,rawDataIncluded:false}};
 const body=JSON.stringify(result),confirmation=relayEnvelopeConfirmation(body);
 const seed=(h:ReturnType<typeof harness>,principal=11)=>{h.comments.splice(0,1,{id:1,user:{id:principal},created_at:now,updated_at:now,body:JSON.stringify(req)});return h;};
 for(const flags of [{diagnostics:true},{}]){const h=seed(harness(flags));assert.equal((await h.transport.inbox()).messages.length,0);await assert.rejects(h.transport.send(body,confirmation));assert.equal(h.postCount(),0);}
 for(const flags of [{agent:true,wrongRefs:true},{agent:true,notDraft:true},{agent:true,publicRepo:true},{agent:true,morePages:true}]){const h=seed(harness(flags));await assert.rejects(h.transport.inbox());await assert.rejects(h.transport.send(body,confirmation));assert.equal(h.postCount(),0);}
 const foreign=seed(harness({agent:true}),23);assert.equal((await foreign.transport.inbox()).messages.length,0);await assert.rejects(foreign.transport.send(body,confirmation));assert.equal(foreign.postCount(),0);
 const h=seed(harness({agent:true}));const observed=await h.transport.inbox();assert.deepEqual(observed.messages.map(m=>m.envelope),[req]);assert.equal(observed.executionAuthorized,false);
 const sent=await h.transport.send(body,confirmation);assert.equal(sent.executionAuthorized,false);assert.equal(h.postCount(),1);
 assert.equal((await h.transport.inbox()).messages.length,0);assert.equal((await h.transport.send(body,confirmation)).outcome,'already-recorded');assert.equal(h.postCount(),1);
 const duplicate=seed(harness({agent:true}));duplicate.comments.push({...duplicate.comments[0],id:2});await assert.rejects(duplicate.transport.inbox());await assert.rejects(duplicate.transport.send(body,confirmation));assert.equal(duplicate.postCount(),0);
});

test('definitive V3 mailbox mismatch is typed apart from unknown or temporary provider failure',async()=>{
 for(const flags of [{wrongRefs:true},{notDraft:true},{publicRepo:true},{wrongBot:true}]){
  const h=harness({agent:true,...flags});await assert.rejects(h.transport.inbox(),GitHubRelayMailboxMismatchError);
  assert.equal(h.postCount(),0);
 }
 const unknown=harness({agent:true,unknownDraft:true});
 await assert.rejects(unknown.transport.inbox(),error=>error instanceof Error&&!(error instanceof GitHubRelayMailboxMismatchError));
 const transient=harness({agent:true,transientPR:true});
 await assert.rejects(transient.transport.inbox(),GitHubRelayTransientError);
 assert.equal(transient.postCount(),0);
 const old=harness({diagnostics:true,notDraft:true,wrongRefs:true});assert.equal((await old.transport.inbox()).privateMailboxVerified,true);
});

 test('V4 requires an independent grant channel with strict mailbox and no ambiguous request or replay',async()=>{
 const grantId='e99354c1-a74f-4479-a0af-bd167cdbf23b',req={...base,schemaVersion:4,grantId,messageId:pilotRequestId(grantId),expiresAt:'2026-01-01T10:10:00.000Z',kind:'agent-pilot-request',sender:'dot',receiver:'agent',request:PILOT_REQUEST};
 const result={...base,schemaVersion:4,grantId,expiresAt:req.expiresAt,kind:'agent-pilot-result',messageId:'MSG-PILOT-RESULT-TEST',sender:'agent',receiver:'dot',replyTo:req.messageId,report:{schemaVersion:1,mode:PILOT_REQUEST,observedAt:now,status:'queued',sessionRef:'PILOT-'+'a'.repeat(32),sessionCreated:true,taskQueued:true,modelStartRequested:false,executionAuthorized:false,developmentResult:null,rawDataIncluded:false}};
 const body=JSON.stringify(result),confirmation=relayEnvelopeConfirmation(body);
 const seed=(h:ReturnType<typeof harness>,principal=11)=>{h.comments.splice(0,1,{id:1,user:{id:principal},created_at:now,updated_at:now,body:JSON.stringify(req)});return h;};
 for(const flags of [{diagnostics:true},{agent:true},{}]){const h=seed(harness(flags));assert.equal((await h.transport.inbox()).messages.length,0);await assert.rejects(h.transport.send(body,confirmation));assert.equal(h.postCount(),0);}
 for(const flags of [{pilot:true,wrongRefs:true},{pilot:true,notDraft:true},{pilot:true,publicRepo:true},{pilot:true,morePages:true}]){const h=seed(harness(flags));await assert.rejects(h.transport.inbox());await assert.rejects(h.transport.send(body,confirmation));assert.equal(h.postCount(),0);}
 const foreign=seed(harness({pilot:true}),23);assert.equal((await foreign.transport.inbox()).messages.length,0);await assert.rejects(foreign.transport.send(body,confirmation));
 const h=seed(harness({pilot:true}));assert.deepEqual((await h.transport.inbox()).messages.map(x=>x.envelope),[req]);assert.equal((await h.transport.send(body,confirmation)).outcome,'posted-awaiting-ack');assert.equal((await h.transport.inbox()).messages.length,0);
 const dup=seed(harness({pilot:true}));dup.comments.push({...dup.comments[0],id:2});await assert.rejects(dup.transport.inbox());assert.equal(dup.postCount(),0);
 });
