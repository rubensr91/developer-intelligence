import { createHash, createPrivateKey, randomUUID, sign } from 'node:crypto';
import { z } from 'zod';
import { deliveryDigest } from './snapshots';
import { parseRelayBinding, parseRelayEnvelope, receiveRelayFixture, startRelayFixture, replayRelayCapacityHistory, RELAY_CAPACITY_HISTORY_LIMIT } from './relay';
import { RELAY_MAILBOX_LIMIT } from './relay-limits';
import { parseDiagnosticReport, expectedServicesSchema } from './relay-diagnostics';

// The only production origin. No arbitrary URLs, redirects, shell, or retry
// on a possibly-sent POST. Tests inject a fake wire, not real credentials.
const origin = 'https://api.github.com';
export const GITHUB_RELAY_MAILBOX_LIMIT = RELAY_MAILBOX_LIMIT;
const commentsPageSize = 100;
const maxResponse = 512 * 1024;
const timeoutMs = 10_000;
const providerId = z.string().regex(/^[1-9][0-9]{0,20}$/).refine(s => Number.isSafeInteger(Number(s)));
const configSchema = z.strictObject({
  schemaVersion: z.literal(1), repository: z.string().regex(/^[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/),
  appId: providerId, appSlug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,78}$/),
  installationId: providerId, binding: z.unknown(),
}).refine(c => c.repository.split('/').every(x=>x!=='.'&&x!=='..'));
const invalid = (): never => { throw new Error('GitHub relay: invalid or unverified configuration/response'); };
export function parseGitHubRelayConfig(input:unknown) {
  const c=configSchema.parse(input);
  const binding=parseRelayBinding(c.binding);
  providerId.parse(binding.repositoryId);
  providerId.parse(binding.agentPrincipalId);
  providerId.parse(binding.dotPrincipalId);
  return {...c,binding};
}
export type GitHubRelayConfig = ReturnType<typeof parseGitHubRelayConfig>;

type WireRequest={path:string;auth:string;method:'GET'|'POST';body?:unknown};
type WireResponse={body:unknown;hasMore:boolean};
export type GitHubRelayWire=(request:WireRequest)=>Promise<WireResponse>;
const numericId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const repoSchema=z.object({id:numericId,private:z.boolean(),visibility:z.string().optional(),full_name:z.string()});
const prSchema=z.object({number:numericId,state:z.string(),merged:z.boolean(),draft:z.boolean().optional(),comments:z.number().int().nonnegative().optional(),
  base:z.object({repo:repoSchema,ref:z.string().optional()}),head:z.object({repo:repoSchema,ref:z.string().optional()})});
const branch=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/).refine(v=>!v.includes('..')&&!v.includes('//')&&!v.endsWith('/')&&!v.endsWith('.')&&!v.split('/').some(s=>s.endsWith('.lock')||s.startsWith('.')));
export const relayAgentObservationRefsSchema=z.strictObject({baseRef:branch,headRef:branch}).refine(v=>v.baseRef!==v.headRef);
const commentSchema=z.object({id:numericId,user:z.object({id:numericId}),created_at:z.string(),updated_at:z.string(),body:z.string().max(4096)});
function date(value:string):string {
  const n=Date.parse(value); if(!Number.isFinite(n))return invalid();return new Date(n).toISOString();
}
function safeAuth(value:string):string{
  if(typeof value!=='string'||value.length<1||value.length>16384||!/^[A-Za-z0-9_.-]+$/.test(value))return invalid();
  return value;
}
// A parsed contradictory identity is not a timeout or unknown/malformed
// provider response. Managed V3 callers can durably revoke on this evidence.
export class GitHubRelayMailboxMismatchError extends Error {
  constructor(){super('GitHub relay: verified mailbox identity mismatch');}
}
export class GitHubRelayTransientError extends Error {
  constructor(readonly retryAfterMs=0){super('GitHub relay: temporary provider unavailability');}
}
function retryAfterMs(value:string|null):number {
  if(!value)return 0;
  if(/^\d{1,8}$/.test(value))return Number(value)*1000;
  const t=Date.parse(value);return Number.isFinite(t)?Math.max(0,t-Date.now()):0;
}
// Conservative RFC 8288-style Link parser: malformed or ambiguous links are
// rejected instead of being treated as "no next page".
function parseLink(header:string|null, page?:number):{present:boolean;hasNext:boolean}{
  if(header===null)return{present:false,hasNext:false};
  if(header.length>16384||/[\r\n]/.test(header))return invalid();
  const text=header.trim();if(!text)return invalid();
  const entries:string[]=[];let current='',inUri=false,inQuote=false;
  for(let i=0;i<text.length;i++){
    const ch=text[i];
    if(inQuote){
      if(ch==='\\'){if(++i>=text.length)return invalid();current+=ch+text[i];continue;}
      current+=ch;if(ch==='"')inQuote=false;continue;
    }
    if(inUri){
      current+=ch;if(ch==='>')inUri=false;else if(ch==='<')return invalid();continue;
    }
    if(ch==='<'){current+=ch;inUri=true;continue;}
    if(ch==='>')return invalid();
    if(ch==='"'){inQuote=true;current+=ch;continue;}
    if(ch===','){if(!current.trim())return invalid();entries.push(current.trim());current='';continue;}
    current+=ch;
  }
  if(inUri||inQuote||!current.trim())return invalid();entries.push(current.trim());
  let hasNext=false;const seen=new Set<string>();
  for(const entry of entries){
    const close=entry.indexOf('>');if(entry[0]!=='<'||close<2||close===entry.length-1)return invalid();
    const uri=entry.slice(1,close);if(/[\s<>"]/.test(uri))return invalid();
    let linkUrl:URL;try{linkUrl=new URL(uri);}catch{return invalid();}
    if(linkUrl.origin!==origin||linkUrl.username||linkUrl.password||linkUrl.hash)return invalid();
    const rest=entry.slice(close+1).trimStart();if(!rest.startsWith(';'))return invalid();
    const params:string[]=[];let param='',quoted=false;
    for(let i=1;i<rest.length;i++){
      const ch=rest[i];
      if(quoted){
        if(ch==='\\'){if(++i>=rest.length)return invalid();param+=ch+rest[i];continue;}
        param+=ch;if(ch==='"')quoted=false;continue;
      }
      if(ch==='"'){quoted=true;param+=ch;continue;}
      if(ch===';'){if(!param.trim())return invalid();params.push(param.trim());param='';continue;}
      param+=ch;
    }
    if(quoted||!param.trim())return invalid();params.push(param.trim());
    let rel:string[]|null=null;
    for(const p of params){
      const m=/^([A-Za-z0-9!#$%&'*+.^_`|~-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([A-Za-z0-9!#$%&'*+.^_`|~-]+))$/.exec(p);
      if(!m)return invalid();
      const key=m[1].toLowerCase(),value=m[2]!==undefined?m[2].replace(/\\(.)/g,'$1'):m[3];
      if(key==='rel'){
        if(rel!==null)return invalid();
        const tokens=value.trim().split(/\s+/);
        if(!tokens.length||tokens.some(t=>!t||!/^[A-Za-z][A-Za-z0-9-]*$/.test(t)))return invalid();
        rel=tokens.map(t=>t.toLowerCase());
      }
    }
    if(rel===null)return invalid();
    for(const token of rel){
      if(seen.has(token))return invalid();
      seen.add(token);
      if(page!==undefined&&token==='prev'&&(page===1||linkUrl.searchParams.get('page')!==String(page-1)))return invalid();
      if(token==='next'){
        if(page!==undefined&&(linkUrl.searchParams.getAll('page').length!==1||
          linkUrl.searchParams.get('page')!==String(page+1)||linkUrl.searchParams.getAll('per_page').length!==1||
          linkUrl.searchParams.get('per_page')!==String(commentsPageSize)))return invalid();
        hasNext=true;
      }
    }
  }
  return{present:true,hasNext};
}
const commentsPath=/^\/repos\/[^/?#]+\/[^/?#]+\/issues\/[1-9][0-9]{0,20}\/comments(?:\?|$)/;
function parseRelayTransportJson(bytes:Uint8Array):unknown{
  if(bytes.byteLength===0||bytes.byteLength>maxResponse)return invalid();
  let text:string;
  try{text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);}
  catch{return invalid();}
  let value:unknown;
  try{value=JSON.parse(text) as unknown;}catch{return invalid();}
  const tokens=text.match(/"(?:[^"\\]|\\.)*"|[{}[\]:,]|true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)??[];
  const stack:Array<Set<string>|null>=[];
  for(let i=0;i<tokens.length;i++){
    const token=tokens[i];
    if(token==='{')stack.push(new Set());
    else if(token==='[')stack.push(null);
    else if(token==='}'||token===']')stack.pop();
    else if(token.startsWith('"')&&tokens[i+1]===':'){
      const keys=stack.at(-1),key=JSON.parse(token) as string;
      if(!keys||keys.has(key))return invalid();
      keys.add(key);
    }
  }
  if(stack.length!==0)return invalid();
  return value;
}
export async function fetchGitHubRelayJson(input:WireRequest):Promise<WireResponse>{
  if(!input.path.startsWith('/')||input.path.includes('\\')||input.path.startsWith('//'))return invalid();
  const url=new URL(input.path,origin);if(url.origin!==origin||url.username||url.password||url.hash)return invalid();
  let response:Response;try{response=await fetch(url,{method:input.method,redirect:'error',signal:AbortSignal.timeout(timeoutMs),headers:{
    Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2026-03-10',
    Authorization:'Bearer '+safeAuth(input.auth),'User-Agent':'Developer-Intelligence-Relay',
    ...(input.method==='POST'?{'Content-Type':'application/json'}:{}),
  },...(input.method==='POST'?{body:JSON.stringify(input.body)}:{})});}
  catch(e){if(e instanceof Error&&e.name==='TimeoutError')throw new GitHubRelayTransientError();throw e;}
  if(!response.ok||!response.body){
    await response.body?.cancel();
    if(response.status===429||response.status>=500)throw new GitHubRelayTransientError(retryAfterMs(response.headers.get('retry-after')));
    throw new Error('GitHub relay: request denied or unavailable');
  }
  if(response.status===206||response.headers.has('content-range')){
    await response.body?.cancel();return invalid();
  }
  const isComments=input.method==='GET'&&commentsPath.test(input.path);
  const page=isComments?Number(url.searchParams.get('page')??'1'):undefined;
  let link:{present:boolean;hasNext:boolean};
  try{
    link=parseLink(response.headers.get('link'),page);
    if(page===1&&link.present&&!link.hasNext)return invalid();
  }
  catch(e){await response.body?.cancel();throw e;}
  if(isComments&&response.status!==200){await response.body?.cancel();return invalid();}
  const reader=response.body.getReader(), chunks:Uint8Array[]=[];let total=0;
  try{
    while(true){const x=await reader.read();if(x.done)break;total+=x.value.length;
      if(total>maxResponse){await reader.cancel();return invalid();}chunks.push(x.value);}
  }finally{reader.releaseLock();}
  const body=parseRelayTransportJson(Buffer.concat(chunks));
  return {body,hasMore:link.hasNext};
}

export async function readGitHubRelayComments(path:string, readPage:(path:string)=>Promise<WireResponse>):Promise<unknown[]> {
  const comments:unknown[]=[];
  let previousId=0;
  for(let page=1;page<=GITHUB_RELAY_MAILBOX_LIMIT/commentsPageSize;page++){
    const response=await readPage(`${path}?per_page=${commentsPageSize}&page=${page}`);
    const rows=z.array(z.unknown()).max(commentsPageSize).parse(response.body);
    if(page===1&&!response.hasMore)return rows;
    if((response.hasMore&&rows.length!==commentsPageSize)||(page>1&&rows.length===0))return invalid();
    for(const row of rows){
      const {id}=z.object({id:numericId}).parse(row);
      if(id<=previousId)return invalid();
      previousId=id;
      comments.push(row);
    }
    if(!response.hasMore)return comments;
  }
  return invalid();
}
// Explicit candidate scan. The caller supplies an already-bounded decoded
// page fixture and a declared count. No credential, default wire, POST, or
// authenticated provider/stable-snapshot claim is provided by this function.
export async function readGitHubRelayCapacityHistory(configInput:unknown,expectedCount:unknown,nowInput:string,
  readPage:(path:string)=>Promise<WireResponse>){
  const c=parseGitHubRelayConfig(configInput),b=c.binding;
  const count=z.number().int().min(0).max(RELAY_CAPACITY_HISTORY_LIMIT).parse(expectedCount);
  // Validate time even before requesting page 1.
  if(!Number.isFinite(Date.parse(nowInput))||new Date(Date.parse(nowInput)).toISOString()!==nowInput)return invalid();
  const path='/repos/'+c.repository.split('/').map(encodeURIComponent).join('/')+'/issues/'+b.pullRequestNumber+'/comments';
  const observed:unknown[]=[];
  let previousId=0;
  const pageCount=Math.max(1,Math.ceil(count/commentsPageSize));
  for(let page=1;page<=pageCount;page++){
    const response=await readPage(path+'?per_page='+commentsPageSize+'&page='+page);
    const rows=z.array(z.unknown()).max(commentsPageSize).parse(response.body);
    const remaining=count-observed.length;
    if(rows.length!==Math.min(commentsPageSize,remaining)||response.hasMore!==(remaining>commentsPageSize))return invalid();
    for(const row of rows){
      const {id}=z.object({id:numericId}).parse(row);
      if(id<=previousId)return invalid();
      previousId=id;
      try{
        const x=commentSchema.parse(row);
        if(Buffer.byteLength(x.body,'utf8')>4096)return invalid();
        observed.push({source:'synthetic-fixture',repositoryId:b.repositoryId,visibility:'private',
          pullRequestNumber:b.pullRequestNumber,pullRequestState:'open',commentId:String(x.id),principalId:String(x.user.id),
          createdAt:date(x.created_at),updatedAt:date(x.updated_at),body:x.body});
      }catch{observed.push(null);}
    }
  }
  return replayRelayCapacityHistory(b,observed,nowInput);
}
export function signRelayAppJwt(appId:string,pem:Uint8Array,now:Date):string{
  providerId.parse(appId);if(!Number.isFinite(now.getTime())||pem.length>32768)return invalid();
  const key=createPrivateKey(Buffer.from(pem));
  if(key.asymmetricKeyType!=='rsa'||(key.asymmetricKeyDetails?.modulusLength??0)<2048)return invalid();
  const encode=(x:unknown)=>Buffer.from(JSON.stringify(x)).toString('base64url');
  const t=Math.floor(now.getTime()/1000);
  const unsigned=encode({alg:'RS256',typ:'JWT'})+'.'+encode({iat:t-60,exp:t+300,iss:appId});
  return unsigned+'.'+sign('RSA-SHA256',Buffer.from(unsigned),key).toString('base64url');
}
export function relayEnvelopeConfirmation(body:string):string {
  return deliveryDigest('evidence',{relay:parseRelayEnvelope(body)});
}

type RelayRefs=z.infer<typeof relayAgentObservationRefsSchema>;
// Only internal callers select the permission. Legacy send/inbox still use
// their original write-scoped connection; candidate observation uses read.
function relayConnection(c:GitHubRelayConfig,pem:Uint8Array,wire:GitHubRelayWire,clock:()=>Date,
  guard:(()=>void)|undefined,strictRefs:RelayRefs|null,permission:'read'|'write',capacity=false){
  const b=c.binding;
  const paths=c.repository.split('/').map(encodeURIComponent).join('/');
  const root='/repos/'+paths,prPath=root+'/pulls/'+b.pullRequestNumber,commentsPath=root+'/issues/'+b.pullRequestNumber+'/comments';
  const strictClock=permission==='read'||capacity;
  let readExpiry:number|null=null,lastReadTime:number|null=null;
  const assertCurrent=()=>{
    guard?.();
    if(strictClock){
      const now=clock().getTime();
      if(!Number.isFinite(now)||(lastReadTime!==null&&now<lastReadTime)||(readExpiry!==null&&now>=readExpiry))return invalid();
      lastReadTime=now;
    }
  };
  const ask=async (path:string,auth:string,method:'GET'|'POST'='GET',body?:unknown)=>{
    assertCurrent();
    // In the read profile, only the one scoped installation-token exchange
    // can use POST. Neither caller nor provider can select a write endpoint.
    if(permission==='read'&&method==='POST'&&path!=='/app/installations/'+c.installationId+'/access_tokens')return invalid();
    const r=await wire({path,auth,method,body});
    if(strictClock)assertCurrent();
    if(r.hasMore)return invalid();return r.body;
  };
  const mismatch=():never=>{if(strictRefs)throw new GitHubRelayMailboxMismatchError();return invalid();};
  const expectedRepo=(r:unknown, requireVisibility=false)=>{
    const v=repoSchema.parse(r);
    if(String(v.id)!==b.repositoryId||!v.private||v.visibility!==undefined&&v.visibility!=='private'||v.full_name.toLowerCase()!==c.repository.toLowerCase())return mismatch();
    if(requireVisibility&&v.visibility===undefined)return invalid();
  };
  async function checkMailbox(credential:string, commentCount?:number){
    expectedRepo(await ask(root,credential),true);
    const pr=prSchema.parse(await ask(prPath,credential));
    if(pr.number!==b.pullRequestNumber||pr.state!=='open'||pr.merged)return mismatch();
    if(strictRefs){
      if(pr.draft===false||pr.base.ref!==undefined&&pr.base.ref!==strictRefs.baseRef||pr.head.ref!==undefined&&pr.head.ref!==strictRefs.headRef)return mismatch();
      if(pr.draft===undefined||pr.base.ref===undefined||pr.head.ref===undefined)return invalid();
    }
    expectedRepo(pr.base.repo);expectedRepo(pr.head.repo);
    if(commentCount!==undefined&&(strictClock||commentCount>commentsPageSize||pr.comments!==undefined)&&pr.comments!==commentCount)return invalid();
    if(strictClock&&(pr.comments===undefined||pr.comments>RELAY_CAPACITY_HISTORY_LIMIT))return invalid();
    return pr.comments;
  }
  let cached:{credential:string;expiresAt:number}|null=null;
  async function connect(){
    if(permission==='write'&&!capacity&&cached&&cached.expiresAt>clock().getTime()+120_000){
      try{await checkMailbox(cached.credential);return cached.credential;}catch(e){cached=null;throw e;}
    }
    cached=null;
    const jwt=signRelayAppJwt(c.appId,pem,clock());
    const app=z.object({id:numericId,slug:z.string()}).parse(await ask('/app',jwt));
    if(String(app.id)!==c.appId||app.slug!==c.appSlug)return mismatch();
    // Scope the installation credential to only the declared repository and
    // PR comment permission. Deny unexpected broader write permissions.
    const issued=z.object({expires_at:z.string(),permissions:z.record(z.string(),z.string())}).passthrough()
      .parse(await ask('/app/installations/'+c.installationId+'/access_tokens',jwt,'POST',
        {repository_ids:[Number(b.repositoryId)],permissions:{pull_requests:permission}}));
    const end=Date.parse(issued.expires_at);
    if(!Number.isFinite(end)||end<=clock().getTime()+60_000||end>clock().getTime()+65*60_000||issued.permissions.pull_requests!==permission||
      Object.entries(issued.permissions).some(([k,v])=>k!=='pull_requests'&&(k==='metadata'?v!=='read'&&v!=='none':v!=='none')))return invalid();
    if(strictClock)readExpiry=end;
    const credential=safeAuth(z.string().parse(issued['token']));
    const repositories=z.object({total_count:numericId,repositories:z.array(repoSchema).max(100)})
      .parse(await ask('/installation/repositories?per_page=100&page=1',credential));
    if(repositories.total_count!==1||repositories.repositories.length!==1)return mismatch();
    expectedRepo(repositories.repositories[0]);
    const bot=z.object({id:numericId,type:z.string(),login:z.string()}).parse(await ask('/users/'+encodeURIComponent(c.appSlug+'[bot]'),credential));
    if(bot.type!=='Bot'||String(bot.id)!==b.agentPrincipalId||bot.login!==c.appSlug+'[bot]')return mismatch();
    await checkMailbox(credential);
    cached={credential,expiresAt:end};
    return credential;
  }
  return {connect,checkMailbox,ask,assertCurrent,commentsPath};
}

// A separate explicit operation, not a mode on the ordinary send transport.
// Reference selection and a current operator guard are required. The only
// POST is the ephemeral read-only installation-token exchange.
export async function observeGitHubRelayCapacityHistory(input:unknown,pem:Uint8Array,options:{
  refs:RelayRefs;assertCurrent:()=>void;wire?:GitHubRelayWire;clock?:()=>Date;
}){
  if(!options||typeof options.assertCurrent!=='function')return invalid();
  const c=parseGitHubRelayConfig(input),refs=relayAgentObservationRefsSchema.parse(options.refs);
  const wire=options.wire??fetchGitHubRelayJson,clock=options.clock??(()=>new Date());
  const fixture=options.wire!==undefined;
  const connection=relayConnection(c,pem,wire,clock,options.assertCurrent,refs,'read');
  const credential=await connection.connect();
  const {count,checkedAt,completedAt,second,pageCount}=await scanCapacityHistory(c,connection,credential,wire,clock);
  return Object.freeze({mode:fixture?'synthetic-capacity-observation' as const:'github-capacity-observation-candidate' as const,
    readOnly:true,executionAuthorized:false,providerIdentityVerified:!fixture,realProviderContacted:!fixture,
    consistentObservations:true,stableSnapshotVerified:false,checkedAt,completedAt,
    physicalCount:count,ignored:second.ignored,pageCount,scans:2,
    // Preserve the untrusted candidate ledger, never a trusted send state.
    state:second.state});
}

// Same bounded two-pass observation for the isolated diagnostic fixture.
async function scanCapacityHistory(c:GitHubRelayConfig,connection:ReturnType<typeof relayConnection>,
  credential:string,wire:GitHubRelayWire,clock:()=>Date){
  const count=await connection.checkMailbox(credential);
  if(count===undefined)return invalid();
  const checkedAt=clock().toISOString();
  const pageDigests:string[]=[];
  let calls=0;
  const rawIds=new Set<string>(),boundReplies=new Set<string>();
  const actorSchema=commentSchema.extend({user:z.object({id:numericId,type:z.string(),login:z.string()})});
  const scan=(repeat:boolean)=>{
    const seen=new Set<string>();
    return readGitHubRelayCapacityHistory(c,count,checkedAt,async path=>{
      connection.assertCurrent();
      const response=await wire({path,auth:credential,method:'GET'});
      connection.assertCurrent();
      if(typeof response.hasMore!=='boolean')return invalid();
      // Hash entire bounded decoded page, including ignored rows; a changed
      // property order can conservatively fail. No raw bytes in the evidence.
      const encoded=JSON.stringify(response.body);
      if(typeof encoded!=='string'||Buffer.byteLength(encoded,'utf8')>maxResponse)return invalid();
      const digest=createHash('sha256').update(response.hasMore?'more:':'end:').update(encoded).digest('hex');
      if(repeat){if(pageDigests[calls]!==digest)return invalid();}
      else pageDigests.push(digest);
      calls++;
      // Use the very bytes compared, not a mutable object retained by a caller.
      const rows=z.array(z.unknown()).max(commentsPageSize).parse(JSON.parse(encoded));
      const vetted=rows.map(row=>{
        // Preserve physical position and count even for irrelevant records.
        // Require the legacy observer's actor metadata on every bound row.
        const id=z.object({id:numericId}).parse(row).id;
        // Conservatively remember parseable raw IDs, even if later ignored.
        try{rawIds.add(parseRelayEnvelope(commentSchema.parse(row).body).messageId);}catch{/* unrelated or invalid */}
        let m:ReturnType<typeof parseRelayEnvelope>;
        try{
          const x=actorSchema.parse(row);
          m=parseRelayEnvelope(x.body);
          const b=c.binding,agent=m.sender==='agent';
          if(m.mailboxId!==b.mailboxId||m.sessionId!==b.sessionId||m.taskId!==b.taskId||
            m.runId!==b.runId||m.attempt!==b.attempt||String(x.user.id)!==(agent?b.agentPrincipalId:b.dotPrincipalId)||
            x.user.type!==(agent?'Bot':'User')||agent&&x.user.login!==c.appSlug+'[bot]')return {id};
          date(x.created_at);date(x.updated_at);
        }catch{return {id};}
        // Detect duplicate bound IDs across pages before TTL/edit filtering.
        if(seen.has(m.messageId))return invalid();
        seen.add(m.messageId);
        if(m.kind==='diagnostic-result')boundReplies.add(m.replyTo);
        return row;
      });
      return {body:vetted,hasMore:response.hasMore};
    });
  };
  const first=await scan(false);
  await connection.checkMailbox(credential,count);
  calls=0;
  const second=await scan(true);
  if(calls!==pageDigests.length||first.physicalCount!==count||second.physicalCount!==count||first.ignored!==second.ignored)return invalid();
  await connection.checkMailbox(credential,count);
  const completedAt=clock().toISOString();
  connection.assertCurrent();
  if(completedAt<checkedAt)return invalid();
  return {count,checkedAt,completedAt,second,pageCount:pageDigests.length,rawIds,boundReplies};
}

type DiagnosticReservation={bindingDigest:string;physicalCount:number;at:string;request:{id:string;digest:string}|null;
  report:ReturnType<typeof parseDiagnosticReport>;expected:z.infer<typeof expectedServicesSchema>};

/** Isolated candidate protocol harness only. An explicit injected fixture
 * wire is mandatory (no default real GitHub fetch, CLI, or runtime grant).
 * The reservation callback must durably commit and return an exact reread
 * verifier; the production composition is not authorized by this harness. */
export async function sendCapacityDiagnosticFixture(input:unknown,pem:Uint8Array,options:{
  refs:RelayRefs;assertCurrent:()=>void;wire:GitHubRelayWire;clock:()=>Date;
  requestId:string|null;report:unknown;expectedServices:unknown;
  reserve:(reservation:DiagnosticReservation)=>()=>void;
}){
  if(!options||typeof options.wire!=='function'||options.wire===fetchGitHubRelayJson||
    typeof options.assertCurrent!=='function'||typeof options.clock!=='function'||typeof options.reserve!=='function')return invalid();
  const c=parseGitHubRelayConfig(input),b=c.binding,refs=relayAgentObservationRefsSchema.parse(options.refs);
  const report=parseDiagnosticReport(options.report),expected=expectedServicesSchema.parse(options.expectedServices);
  const requestId=options.requestId;
  if(requestId!==null&&(typeof requestId!=='string'||!/^MSG-[A-Z0-9_-]{1,59}$/.test(requestId)))return invalid();
  const clock=options.clock,wire=options.wire;
  const connection=relayConnection(c,pem,wire,clock,options.assertCurrent,refs,'write',true);
  const credential=await connection.connect();
  const observed=await scanCapacityHistory(c,connection,credential,wire,clock);
  const record=requestId===null?null:observed.second.state.records.find(r=>r.envelope.messageId===requestId);
  const m=record?.envelope;
  if(requestId!==null&&(!record||m?.kind!=='diagnostic-request'||observed.boundReplies.has(requestId)))return invalid();
  await connection.checkMailbox(credential,observed.count);
  const at=clock(),now=at.toISOString(),request=m?.kind==='diagnostic-request'?m:null;
  if(observed.count>=RELAY_CAPACITY_HISTORY_LIMIT||Date.parse(report.observedAt)>+at||
    +at-Date.parse(report.observedAt)>120000||(request&&(report.observedAt<request.createdAt||Date.parse(request.expiresAt)<=+at+15000)))return invalid();
  if(!request&&(!expected.length||observed.second.state.records.some(r=>r.envelope.kind==='diagnostic-request'&&
    Date.parse(r.envelope.expiresAt)>+at&&!observed.boundReplies.has(r.envelope.messageId))))return invalid();
  const expiresAt=new Date(Math.min(+at+600000,request?Date.parse(request.expiresAt):Infinity)).toISOString();
  const messageId='MSG-DIAG-'+randomUUID().toUpperCase();
  if(observed.rawIds.has(messageId))return invalid();
  const body=JSON.stringify({schemaVersion:2,mailboxId:b.mailboxId,sessionId:b.sessionId,taskId:b.taskId,runId:b.runId,attempt:b.attempt,
    sender:'agent',receiver:'dot',messageId,createdAt:now,expiresAt,
    kind:request?'diagnostic-result':'diagnostic-status',...(request?{replyTo:request.messageId}:{}),report,expectedServices:expected});
  parseRelayEnvelope(body);
  connection.assertCurrent();
  const verify=options.reserve({bindingDigest:createHash('sha256').update(JSON.stringify(b)).digest('hex'),
    physicalCount:observed.count,at:now,request:request&&record?{id:request.messageId,digest:record.digest}:null,report,expected});
  if(typeof verify!=='function')return invalid();
  connection.assertCurrent();verify();
  await connection.checkMailbox(credential,observed.count);
  connection.assertCurrent();verify();
  const postedAt=clock().toISOString();
  if(Date.parse(expiresAt)<=Date.parse(postedAt)+10000||Date.parse(postedAt)-Date.parse(now)>15000)return invalid();
  // Exactly one irreversible fixture POST after the durable verification.
  // Never retry on any uncertain outcome, including a failed final readback.
  try{
    const response=await connection.ask(connection.commentsPath,credential,'POST',{body});
    const result=commentSchema.extend({user:z.object({id:numericId,type:z.string(),login:z.string()})}).parse(response);
    if(String(result.user.id)!==b.agentPrincipalId||result.user.type!=='Bot'||result.user.login!==c.appSlug+'[bot]'||
      result.body!==body||date(result.created_at)!==date(result.updated_at)||Math.abs(Date.parse(result.created_at)-Date.parse(now))>120000||
      Date.parse(result.created_at)>=Date.parse(expiresAt)||Date.parse(result.created_at)>clock().getTime())return invalid();
    await connection.checkMailbox(credential,observed.count+1);
    verify();
    return {mode:'synthetic-capacity-diagnostic-send' as const,outcome:'posted-awaiting-ack' as const,
      physicalCount:observed.count+1,request:request!==null,fixtureOnly:true as const,realProviderContacted:false as const,
      executionAuthorized:false as const,relayPostAuthorized:false as const,automaticReplay:false as const};
  }catch{throw new Error('Candidate fixture POST outcome unknown; do not retry');}
}

export function createGitHubRelayTransport(input:unknown, pem:Uint8Array,
  options:{wire?:GitHubRelayWire;clock?:()=>Date;assertCurrent?:()=>void;diagnosticsEnabled?:boolean;agentObservationRefs?:z.infer<typeof relayAgentObservationRefsSchema>;agentPilotRefs?:z.infer<typeof relayAgentObservationRefsSchema>}={}){
  const c=parseGitHubRelayConfig(input),b=c.binding,wire=options.wire??fetchGitHubRelayJson,clock=options.clock??(()=>new Date());
  const agentRefs=options.agentObservationRefs===undefined?null:relayAgentObservationRefsSchema.parse(options.agentObservationRefs);
  const pilotRefs=options.agentPilotRefs===undefined?null:relayAgentObservationRefsSchema.parse(options.agentPilotRefs);
  if((agentRefs||pilotRefs)&&!options.diagnosticsEnabled)return invalid();
  if(agentRefs&&pilotRefs&&(agentRefs.baseRef!==pilotRefs.baseRef||agentRefs.headRef!==pilotRefs.headRef))return invalid();
  const strictRefs=agentRefs??pilotRefs;
  const allowedVersion=(version:number)=>options.diagnosticsEnabled?version===2||version===3&&agentRefs!==null||version===4&&pilotRefs!==null:version===1;
  const {connect,checkMailbox,ask,commentsPath}=relayConnection(c,pem,wire,clock,()=>options.assertCurrent?.(),strictRefs,'write');
  function observation(raw:unknown) {
    const x=commentSchema.parse(raw);return {source:'synthetic-fixture' as const,repositoryId:b.repositoryId,visibility:'private' as const,
      pullRequestNumber:b.pullRequestNumber,pullRequestState:'open' as const,commentId:String(x.id),principalId:String(x.user.id),
      createdAt:date(x.created_at),updatedAt:date(x.updated_at),body:x.body};
  }
  // Reuse the offline message validator solely for its deterministic rules.
  // Provider evidence is separately obtained above. Neither gives authority
  // to perform the requested action, invoke a model or manipulate a process.
  async function history(credential:string){
    const comments=await readGitHubRelayComments(commentsPath,path=>{
      options.assertCurrent?.();
      return wire({path,auth:credential,method:'GET'});
    });
    let ledger=startRelayFixture(b);let ignored=0;const now=clock().toISOString();
    const observed=comments.flatMap(raw=>{try{return [observation(raw)];}catch{ignored++;return [];}});
    observed.sort((x,y)=>x.createdAt.localeCompare(y.createdAt)||(BigInt(x.commentId)<BigInt(y.commentId)?-1:BigInt(x.commentId)>BigInt(y.commentId)?1:0));
    // Opt-in agent observation refuses an ambiguous message identity from either
    // bound principal, rather than picking the first replayed record. Other
    // principals cannot grant authority or cause this ambiguity.
    if(strictRefs){
      const seen=new Map<string,number>();
      for(const o of observed){
        let m:ReturnType<typeof parseRelayEnvelope>;
        try{m=parseRelayEnvelope(o.body);}catch{continue;}
        if(o.principalId!==(m.sender==='dot'?b.dotPrincipalId:b.agentPrincipalId)||
          m.mailboxId!==b.mailboxId||m.sessionId!==b.sessionId||m.taskId!==b.taskId||m.runId!==b.runId||m.attempt!==b.attempt)continue;
        const previous=seen.get(m.messageId);
        if(previous!==undefined&&(previous>=3||m.schemaVersion>=3))return invalid();
        seen.set(m.messageId,m.schemaVersion);
      }
    }
    for(const o of observed){
      try{
        if(o.createdAt>now) return invalid();
        // Historical replay uses the authenticated creation time. No expired
        // message is delivered or accepted as a fresh response at send time.
        const m=parseRelayEnvelope(o.body);
        // GitHub timestamps have second precision; envelope timestamps use
        // milliseconds. Use the later timestamp only if not in the future;
        // the contract still bounds provider/envelope skew.
        if(m.createdAt>now)return invalid();
        const assessedAt=o.createdAt>m.createdAt?o.createdAt:m.createdAt;
        ledger=receiveRelayFixture(ledger,o,assessedAt).state;
      }catch{ignored++;}
    }
    return {ledger,observed,ignored,now,rawCount:comments.length};
  }
  const mode=options.wire?'synthetic-http-fixture':'github-provider-observation';
  return {
    async check(){await connect();return {mode,privateMailboxVerified:true,localPrincipalId:b.agentPrincipalId,
      repositoryId:b.repositoryId,pullRequestNumber:b.pullRequestNumber,executionAuthorized:false};},
    async inbox(){
      const credential=await connect(), h=await history(credential);
      await checkMailbox(credential,h.rawCount);
      return {mode,privateMailboxVerified:true,ignored:h.ignored,mailboxLimit:GITHUB_RELAY_MAILBOX_LIMIT,mailboxCount:h.rawCount,executionAuthorized:false,
        // Poll is read-only. Caller must consume IDs idempotently; no agent
        // prompt injection and no claim that a message was executed.
        messages:h.ledger.records.filter(x=>x.envelope.receiver==='agent'&&x.envelope.expiresAt>h.now&&allowedVersion(x.envelope.schemaVersion)&&
          (x.envelope.kind!=='agent-observation-request'||!h.ledger.records.some(r=>r.envelope.kind==='agent-observation-result'&&r.envelope.replyTo===x.envelope.messageId))&&
          (x.envelope.kind!=='agent-pilot-request'||!h.ledger.records.some(r=>r.envelope.kind==='agent-pilot-result'&&r.envelope.replyTo===x.envelope.messageId)))
          .map(x=>({messageId:x.envelope.messageId,commentId:x.commentId,digest:x.digest,envelope:x.envelope}))};
    },
    async send(body:string,confirm:string){
      const m=parseRelayEnvelope(body);
      if(m.sender!=='agent'||!allowedVersion(m.schemaVersion)||relayEnvelopeConfirmation(body)!==confirm)return invalid();
      const credential=await connect(),h=await history(credential);
      const old=h.ledger.records.find(r=>r.envelope.messageId===m.messageId);
      // A rejected existing comment bearing the same ID may be an
      // uncertain prior POST. Conflicting/duplicate IDs fail closed.
      const matches=h.observed.filter(o=>{try{return parseRelayEnvelope(o.body).messageId===m.messageId;}catch{return false;}});
      if(matches.length>1)return invalid();
      if(old){if(old.digest!==confirm||matches.length!==1)return invalid();return {mode,outcome:'already-recorded',messageId:m.messageId,commentId:old.commentId,executionAuthorized:false};}
      if(matches.length)return invalid();
      if(h.rawCount>=GITHUB_RELAY_MAILBOX_LIMIT||m.expiresAt<=h.now||m.createdAt>h.now)return invalid();
      receiveRelayFixture(h.ledger,{source:'synthetic-fixture',visibility:'private',repositoryId:b.repositoryId,
        pullRequestNumber:b.pullRequestNumber,pullRequestState:'open',commentId:'999999999999999999999',
        principalId:b.agentPrincipalId,createdAt:h.now,updatedAt:h.now,body},h.now);
      await checkMailbox(credential,h.rawCount);
      let posted:unknown;
      try{posted=await ask(commentsPath,credential,'POST',{body});}catch{throw new Error('GitHub relay: POST outcome unknown; reconcile inbox before retry');}
      const o=observation(posted);
      if(o.principalId!==b.agentPrincipalId||o.body!==body||o.createdAt!==o.updatedAt)throw new Error('GitHub relay: posted comment identity/body mismatch; stop');
      await checkMailbox(credential);
      return {mode,outcome:'posted-awaiting-ack',messageId:m.messageId,commentId:o.commentId,executionAuthorized:false};
    },
  };
}
