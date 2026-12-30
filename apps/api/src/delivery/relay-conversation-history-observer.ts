import { z } from 'zod';
import { setTimeout as sleep } from 'node:timers/promises';
import { fetchGitHubRelayJson, GitHubRelayTransientError, parseGitHubRelayConfig, readGitHubRelayComments, signRelayAppJwt, type GitHubRelayWire } from './relay-github';
import { parseRelayEnvelope, receiveRelayFixture, startRelayFixture } from './relay';
import { projectRelayConversationHistory } from './relay-conversation-history';
import { withRelayConversationHistoryWriter, writeRelayConversationHistory, type RelayConversationHistorySnapshot } from './relay-conversation-history-store';

const invalid=():never=>{throw new Error('Relay history: unverified private mailbox or response');};
const id=z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const branch=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/).refine(v=>!v.includes('..')&&!v.includes('//')&&!v.endsWith('/')&&!v.endsWith('.')&&!v.split('/').some(s=>s.endsWith('.lock')||s.startsWith('.')));
const refsSchema=z.strictObject({baseRef:branch,headRef:branch}).refine(v=>v.baseRef!==v.headRef);
const repoSchema=z.object({id,private:z.boolean(),visibility:z.string().optional(),full_name:z.string()});
const prSchema=z.object({number:id,state:z.string(),merged:z.boolean(),draft:z.boolean(),comments:z.number().int().nonnegative().optional(),base:z.object({ref:z.string(),repo:repoSchema}),head:z.object({ref:z.string(),repo:repoSchema})});
const commentSchema=z.object({id,user:z.object({id,login:z.string(),type:z.string()}),created_at:z.string(),updated_at:z.string(),body:z.string().max(4096)});
const date=(v:string)=>{const t=Date.parse(v);if(!Number.isFinite(t))return invalid();return new Date(t).toISOString();};
const safeAuth=(v:unknown)=>typeof v==='string'&&v.length>0&&v.length<=16384&&/^[A-Za-z0-9_.-]+$/.test(v)?v:invalid();

// No write method. POST exists only for GitHub App authentication, with a
// downscoped installation credential restricted to pull_requests:read.
export function createRelayConversationObserver(input:unknown,refsInput:unknown,pem:Uint8Array,options:{wire?:GitHubRelayWire;clock?:()=>Date}={}){
 const c=parseGitHubRelayConfig(input),b=c.binding,refs=refsSchema.parse(refsInput),wire=options.wire??fetchGitHubRelayJson,clock=options.clock??(()=>new Date());
 const root='/repos/'+c.repository.split('/').map(encodeURIComponent).join('/'),prPath=root+'/pulls/'+b.pullRequestNumber,commentsPath=root+'/issues/'+b.pullRequestNumber+'/comments';
 const kind=options.wire?'synthetic-http-fixture' as const:'github-provider-observation' as const;
 let cached:{credential:string;expiresAt:number}|null=null;
 const ask=async(path:string,auth:string,signal:AbortSignal,body?:unknown)=>{
  if(signal.aborted)return invalid();
  const response=await wire({path,auth,method:body===undefined?'GET':'POST',...(body===undefined?{}:{body})});
  if(signal.aborted||response.hasMore)return invalid();return response.body;
 };
 const expectedRepo=(v:unknown,rootCheck=false)=>{
  const r=repoSchema.parse(v);if(String(r.id)!==b.repositoryId||!r.private||r.full_name.toLowerCase()!==c.repository.toLowerCase()||
    (rootCheck?r.visibility!=='private':r.visibility!==undefined&&r.visibility!=='private'))return invalid();
 };
  async function checkMailbox(credential:string,signal:AbortSignal,commentCount?:number){
  expectedRepo(await ask(root,credential,signal),true);
  const pr=prSchema.parse(await ask(prPath,credential,signal));
  if(pr.number!==b.pullRequestNumber||pr.state!=='open'||pr.merged||!pr.draft||pr.base.ref!==refs.baseRef||pr.head.ref!==refs.headRef)return invalid();
   expectedRepo(pr.base.repo);expectedRepo(pr.head.repo);
   if(commentCount!==undefined&&(commentCount>100||pr.comments!==undefined)&&pr.comments!==commentCount)return invalid();
 }
 async function connect(signal:AbortSignal){
  if(cached&&cached.expiresAt>+clock()+120_000){await checkMailbox(cached.credential,signal);return cached.credential;}
  cached=null;
  const jwt=signRelayAppJwt(c.appId,pem,clock()),app=z.object({id,slug:z.string()}).parse(await ask('/app',jwt,signal));
  if(String(app.id)!==c.appId||app.slug!==c.appSlug)return invalid();
  const issued=z.object({expires_at:z.string(),permissions:z.record(z.string(),z.string())}).passthrough().parse(
   await ask('/app/installations/'+c.installationId+'/access_tokens',jwt,signal,{repository_ids:[Number(b.repositoryId)],permissions:{pull_requests:'read'}}));
  const expiration=Date.parse(issued.expires_at);
  if(!Number.isFinite(expiration)||expiration<=+clock()+60_000||expiration>+clock()+65*60_000||issued.permissions.pull_requests!=='read'||
   Object.entries(issued.permissions).some(([k,v])=>k!=='pull_requests'&&(k==='metadata'?v!=='read'&&v!=='none':v!=='none')))return invalid();
  const credential=safeAuth(issued['token']),repositories=z.object({total_count:id,repositories:z.array(repoSchema).max(100)}).parse(await ask('/installation/repositories?per_page=100&page=1',credential,signal));
  if(repositories.total_count!==1||repositories.repositories.length!==1)return invalid();expectedRepo(repositories.repositories[0]);
  const bot=z.object({id,login:z.string(),type:z.string()}).parse(await ask('/users/'+encodeURIComponent(c.appSlug+'[bot]'),credential,signal));
  if(String(bot.id)!==b.agentPrincipalId||bot.login!==c.appSlug+'[bot]'||bot.type!=='Bot')return invalid();
  await checkMailbox(credential,signal);cached={credential,expiresAt:expiration};return credential;
 }
 const matchesBinding=(m:ReturnType<typeof parseRelayEnvelope>)=>m.mailboxId===b.mailboxId&&m.sessionId===b.sessionId&&m.taskId===b.taskId&&m.runId===b.runId&&m.attempt===b.attempt;
 async function read(signal:AbortSignal=new AbortController().signal):Promise<RelayConversationHistorySnapshot>{
  try{
    const credential=await connect(signal);
    const raw=await readGitHubRelayComments(commentsPath,async path=>{
     if(signal.aborted)return invalid();
     const response=await wire({path,auth:credential,method:'GET'});
     if(signal.aborted)return invalid();
     return response;
    });
    await checkMailbox(credential,signal,raw.length);const checkedAt=clock().toISOString();
   let ledger=startRelayFixture(b),ignored=0;
   const candidateIds=new Set<string>();
   const candidates=raw.flatMap(item=>{
    try{
     const comment=commentSchema.parse(item),m=parseRelayEnvelope(comment.body);
     if(!matchesBinding(m))return invalid();
     const agent=m.sender==='agent';
     if(String(comment.user.id)!==(agent?b.agentPrincipalId:b.dotPrincipalId)||comment.user.type!==(agent?'Bot':'User')||agent&&comment.user.login!==c.appSlug+'[bot]')return invalid();
     return [{comment,m,createdAt:date(comment.created_at),updatedAt:date(comment.updated_at)}];
    }catch{ignored++;return [];}
   });
   // Conflicting records by a bound principal are not a trustworthy transcript,
   // even if one of them is edited or invalid.
   for(const c of candidates){if(candidateIds.has(c.m.messageId))return invalid();candidateIds.add(c.m.messageId);}
   candidates.sort((a,b)=>a.createdAt.localeCompare(b.createdAt)||a.comment.id-b.comment.id);
   for(const row of candidates){
    try{
     if(row.createdAt>checkedAt||row.m.createdAt>checkedAt||row.createdAt!==row.updatedAt)return invalid();
     const assessedAt=row.createdAt>row.m.createdAt?row.createdAt:row.m.createdAt;
     ledger=receiveRelayFixture(ledger,{source:'synthetic-fixture',repositoryId:b.repositoryId,visibility:'private',pullRequestNumber:b.pullRequestNumber,pullRequestState:'open',
       commentId:String(row.comment.id),principalId:String(row.comment.user.id),createdAt:row.createdAt,updatedAt:row.updatedAt,body:row.comment.body},assessedAt).state;
    }catch{ignored++;}
   }
   const history=projectRelayConversationHistory(ledger,checkedAt,ignored);
   return {schemaVersion:1,kind:'relay-conversation-history-snapshot',state:'observed',checkedAt,reportedSource:kind,history,readOnly:true,executionAuthorized:false};
  }catch(e){cached=null;if(e instanceof GitHubRelayTransientError)throw e;return invalid();}
 }
 return {read};
}

type Observed=Extract<RelayConversationHistorySnapshot,{state:'observed'}>;
const empty=(state:'unavailable'|'stopped',checkedAt:string):RelayConversationHistorySnapshot=>({schemaVersion:1,kind:'relay-conversation-history-snapshot',state,checkedAt,reportedSource:null,history:null,readOnly:true,executionAuthorized:false});
/** Explicit local opt-in. Bounded read-only polling, no relaying/LLM/actions.
 * A clean stop may preserve last verified history; scope or provider failure
 * clears the snapshot before retry/exit. */
export async function collectRelayConversationHistory(dir:string,root:string,observer:{read:(signal:AbortSignal)=>Promise<RelayConversationHistorySnapshot>},signal:AbortSignal,
 options:{watch?:boolean;clock?:()=>Date;delay?:(signal:AbortSignal,ms:number)=>Promise<void>}={}){
 const clock=options.clock??(()=>new Date()),delay=options.delay??((sig,ms)=>sleep(ms,undefined,{signal:sig}));
 return withRelayConversationHistoryWriter(dir,root,async()=>{
  let last:Observed|null=null,retries=0,polls=0;
  writeRelayConversationHistory(dir,root,empty('unavailable',clock().toISOString()));
  while(!signal.aborted&&polls<120){
   let interval=60_000;polls++;
   try{
    const snapshot=await observer.read(signal);if(signal.aborted)break;if(snapshot.state!=='observed')return invalid();
    writeRelayConversationHistory(dir,root,snapshot);last=snapshot;retries=0;
    if(!options.watch)return {state:'observed',polls,readOnly:true,executionAuthorized:false} as const;
   }catch(e){
    last=null;writeRelayConversationHistory(dir,root,empty('unavailable',clock().toISOString()));
    if(signal.aborted)break;
    if(!options.watch||!(e instanceof GitHubRelayTransientError)||retries>=3)throw new Error('Relay history: observer stopped',{cause:e});
    interval=Math.max(60_000*2**retries,e.retryAfterMs);retries++;
    if(!Number.isFinite(interval)||interval>900_000)throw new Error('Relay history: observer stopped',{cause:e});
   }
   if(!signal.aborted&&polls<120)try{await delay(signal,interval);}catch{if(!signal.aborted){writeRelayConversationHistory(dir,root,empty('unavailable',clock().toISOString()));throw new Error('Relay history: observer stopped');}}
  }
  writeRelayConversationHistory(dir,root,last?{...last,state:'stopped'}:empty('stopped',clock().toISOString()));
  return {state:'stopped',polls,readOnly:true,executionAuthorized:false} as const;
 });
}
