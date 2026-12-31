import { createHash,randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { ensurePrivateStateDir } from './pin-node';
import { canonicalDeliveryJson,decodeDeliveryJson } from './snapshots';

// A replace-only advisory cache. Never a source of authenticated account
// identity, spend permission or scheduler execution authority.
const FILE='quota-cache.sqlite3';
const MAX_ENTRIES=32,MAX_ROW=16_384,MAX_DB=2*1024*1024,FRESH_MS=120_000;
const provider=z.enum(['opencode-go','openai-codex']);
const account=z.string().regex(/^ACCOUNT-[A-Z0-9][A-Z0-9_-]{0,62}$/);
const pool=z.string().regex(/^POOL-[A-Z0-9][A-Z0-9_-]{0,62}$/);
const iso=z.string().refine(v=>Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v);
const level=z.enum(['normal','warning','checkpoint','exhausted','unknown']);
const state=z.enum(['fresh-complete','fresh-partial','unavailable','stale','conflict']);
const advice=z.enum(['observe','watch','checkpoint-before-new-work','wait-for-confirmed-reset','refresh-required','authentication-required','access-unavailable','wait-before-recheck','provider-blocked','insufficient-evidence']);
const sourceStatus=z.enum(['ok','unauthorized','forbidden','throttled','unavailable','unknown']);
const window=z.strictObject({bucketDigest:z.string().regex(/^[a-f0-9]{64}$/),kind:z.enum(['rolling','weekly','monthly','primary','secondary']),usedPercent:z.number().int().min(0).max(100),durationMins:z.number().int().min(1).max(525600).nullable(),resetsAt:iso.nullable(),serverLimited:z.boolean().nullable(),reportedLevel:level});
const row=z.strictObject({provider,accountId:account,poolId:pool,observedAt:iso,sourceStatus,state,windows:z.array(window).max(32),reportedLevel:level,advice,retryAt:iso.nullable(),ordinaryUsageAllowed:z.boolean().nullable(),providerBlocked:z.boolean().nullable(),nextPollAt:iso.nullable(),operatorRequired:z.boolean()});
type Row=z.infer<typeof row>;
type Binding=Pick<Row,'provider'|'accountId'|'poolId'>;
const bindingSchema=z.strictObject({provider,accountId:account,poolId:pool});
const digest=(s:string)=>createHash('sha256').update(s).digest('hex');
const key=(r:Binding)=>digest(JSON.stringify([r.provider,r.accountId,r.poolId]));
const err=()=>new Error('Quota cache unavailable');
const isObject=(v:unknown):v is Record<string,unknown>=>typeof v==='object'&&v!==null&&!Array.isArray(v);
function parseRow(value:unknown):Row {
  const r=row.parse(value);
  if(new Set(r.windows.map(w=>`${w.bucketDigest}:${w.kind}`)).size!==r.windows.length)throw err();
  if(r.state==='conflict'&&(r.windows.length!==0||r.reportedLevel!=='unknown'||r.sourceStatus!=='unknown'))throw err();
  if(r.sourceStatus!=='ok'&&(r.reportedLevel!=='unknown'||r.windows.length!==0||r.state==='fresh-complete'||r.state==='fresh-partial'||r.providerBlocked!==null||r.ordinaryUsageAllowed!==null))throw err();
  if(r.state==='fresh-complete'&&r.windows.length===0)throw err();
  if(r.state==='fresh-complete'||r.state==='fresh-partial'){
    const ranks={unknown:-1,normal:0,warning:1,checkpoint:2,exhausted:3};
    for(const w of r.windows){const expected=w.serverLimited===true||w.usedPercent===100?'exhausted':w.usedPercent>=90?'checkpoint':w.usedPercent>=70?'warning':'normal';if(w.reportedLevel!==expected||ranks[r.reportedLevel]<ranks[expected])throw err();}
  }
  return r;
}
function empty(b:Binding,observedAt:string):Row{return {...b,observedAt,sourceStatus:'unavailable',state:'unavailable',windows:[],reportedLevel:'unknown',advice:'refresh-required',retryAt:null,ordinaryUsageAllowed:null,providerBlocked:null,nextPollAt:null,operatorRequired:false};}
/** Whitelist the projection produced by either local manual reader. Even a
 * well-formed on-disk entry is reported, not cryptographic source evidence. */
function project(b:Binding,reader:unknown,now:number):Row {
  const identity=bindingSchema.parse(b);
  if(!isObject(reader)||reader.executionAuthorized!==false||reader.modelCalls!==0||reader.poolIdentityVerified!==false||reader.automaticSwitch!==false||typeof reader.operatorRequired!=='boolean'||
    reader.mode!==(b.provider==='opencode-go'?'local-go-quota-observer':'local-codex-quota-read')||!isObject(reader.quota))throw err();
  const q=reader.quota;
  if(q.mode!=='read-only-provider-quota-preview'||q.trust!=='caller-declared-unverified'||q.executionAuthorized!==false||q.quotaVerified!==false||!Array.isArray(q.pools)||q.pools.length>1)throw err();
  const time=iso.parse(q.checkedAt);let r=empty(identity,time);
  if(q.pools.length===1){const p=q.pools[0];if(!isObject(p)||p.provider!==b.provider||p.accountId!==b.accountId||p.poolId!==b.poolId||p.capacityVerified!==false||p.executionAuthorized!==false)throw err();
    r=parseRow({...identity,observedAt:p.observedAt,sourceStatus:p.sourceStatus,state:p.state,windows:p.windows,reportedLevel:p.reportedLevel,advice:p.advice,retryAt:p.retryAt,ordinaryUsageAllowed:p.ordinaryUsageAllowed,providerBlocked:p.providerBlocked,nextPollAt:reader.nextPollAt??null,operatorRequired:reader.operatorRequired===true});
  }else r.operatorRequired=reader.operatorRequired===true;
  if(!Number.isSafeInteger(now)||Date.parse(r.observedAt)>now||Date.parse(time)>now||Date.parse(r.observedAt)>Date.parse(time))throw err();
  if(Buffer.byteLength(canonicalDeliveryJson(r))>MAX_ROW)throw err();return r;
}
function readRow(s:unknown,hash:unknown,poolKey:unknown):Row {
  if(typeof s!=='string'||typeof hash!=='string'||typeof poolKey!=='string'||Buffer.byteLength(s)>MAX_ROW||digest(s)!==hash)throw err();
  const r=parseRow(decodeDeliveryJson(Buffer.from(s),MAX_ROW));if(canonicalDeliveryJson(r)!==s||key(r)!==poolKey)throw err();return r;
}
function checkedPath(path:string,isDirectory:boolean,maxBytes=MAX_DB){
  if(!process.getuid||!isAbsolute(path)||resolve(path)!==path||realpathSync(path)!==path)throw err();
  const st=lstatSync(path);if(st.isSymbolicLink()||st.uid!==process.getuid()||(st.mode&0o7777)!==(isDirectory?0o700:0o600)||
    (isDirectory?!st.isDirectory():!st.isFile()||st.nlink!==1||st.size>maxBytes))throw err();return st;
}
function present(path:string){try{lstatSync(path);return true;}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return false;throw err();}}
function verifyOptionalJournal(path:string){
  for(let attempt=0;attempt<3;attempt++){
    try{checkedPath(path,false,MAX_DB*2);return;}
    catch(e){
      if((e as NodeJS.ErrnoException).code!=='ENOENT')throw err();
      // SQLite is allowed to create/unlink its optional DELETE journal.
      // An absent pathname is safe, but a dangling symlink or unsafe file
      // is not absence. Recheck a newly created regular file at most twice.
      let st:ReturnType<typeof lstatSync>;
      try{st=lstatSync(path);}catch(f){if((f as NodeJS.ErrnoException).code==='ENOENT')return;throw err();}
      if(!st.isFile()||st.isSymbolicLink()||st.uid!==process.getuid?.()||(st.mode&0o7777)!==0o600||st.nlink!==1||st.size>MAX_DB*2)throw err();
    }
  }
  throw err();
}
function setup(dir:string,write:boolean){
  if(!process.getuid||!isAbsolute(dir)||resolve(dir)!==dir||dir===resolve(dir,'..'))throw err();
  if(!write&&!present(dir))return null;
  ensurePrivateStateDir(dir);const root=checkedPath(dir,true),path=join(dir,FILE);
  if(!write&&!present(path))return null;
  const before=present(path)?checkedPath(path,false):null;
  // DELETE-mode journal may be a valid recovery file; never follow links, use
  // unexpected WAL/SHM files or delete another writer's journal.
  const verify=()=>{const r=checkedPath(dir,true);if(r.dev!==root.dev||r.ino!==root.ino)throw err();
    if(present(path+'-wal')||present(path+'-shm'))throw err();
    verifyOptionalJournal(path+'-journal');
    const st=checkedPath(path,false);if(before&&(st.dev!==before.dev||st.ino!==before.ino))throw err();return st;};
  if(present(path+'-wal')||present(path+'-shm'))throw err();verifyOptionalJournal(path+'-journal');
  let db:DatabaseSync|undefined;
  try{
    const old=process.umask(0o077);try{db=new DatabaseSync(path,{readOnly:!write});}finally{process.umask(old);}
    const opened=verify();db.exec('PRAGMA busy_timeout=1000; PRAGMA trusted_schema=OFF');
    const schema=()=>{const v=Number(db!.prepare('PRAGMA user_version').get()?.user_version),objects=db!.prepare("SELECT name,type FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'").all();return {v,objects};};
    const acceptable=({v,objects}:ReturnType<typeof schema>)=>v===0&&objects.length===0||
      (v===1||v===2)&&objects.length===v&&objects.every(o=>o.type==='table')&&objects.some(o=>o.name==='quota_pool')&&(v===1||objects.some(o=>o.name==='quota_poll'));
    const check=()=>{const st=verify();if(st.dev!==opened.dev||st.ino!==opened.ino)throw err();};
    // Schema version and objects must be read in one SQLite snapshot. A
    // concurrent first writer can commit migration between independent
    // PRAGMA/schema reads, so validate under the transaction that uses it.
    // The store is DELETE-mode only; never change another connection's
    // journal mode while it is creating or migrating a cache.
    let version:number;
    if(write){
      db.exec('PRAGMA synchronous=FULL; BEGIN IMMEDIATE;');
      try{
        check();const {v,objects}=schema();
        if(Number(db.prepare('PRAGMA page_size').get()?.page_size)!==4096||
          db.prepare('PRAGMA journal_mode').get()?.journal_mode!=='delete'||!acceptable({v,objects}))throw err();
        db.exec('PRAGMA max_page_count=512;');
        if(v===0)db.exec('CREATE TABLE quota_pool (pool_key TEXT PRIMARY KEY NOT NULL, observed_at TEXT NOT NULL, digest TEXT NOT NULL, value TEXT NOT NULL CHECK(length(value)<=16384)) STRICT;');
        if(v<2)db.exec("CREATE TABLE quota_poll (pool_key TEXT PRIMARY KEY NOT NULL, owner TEXT, lease_until INTEGER, next_allowed INTEGER NOT NULL, updated INTEGER NOT NULL, operator_block TEXT CHECK(operator_block IN ('auth','operator')), CHECK((owner IS NULL)=(lease_until IS NULL))) STRICT; PRAGMA user_version=2;");
        check();db.exec('COMMIT');version=2;
      }catch(e){try{db.exec('ROLLBACK');}catch{/* uncertain write */}throw e;}
    }else{
      db.exec('PRAGMA query_only=ON; BEGIN;');
      try{
        const {v,objects}=schema();
        if(Number(db.prepare('PRAGMA page_size').get()?.page_size)!==4096||
          db.prepare('PRAGMA journal_mode').get()?.journal_mode!=='delete'||v===0||!acceptable({v,objects}))throw err();
        version=v;check();db.exec('COMMIT');
      }catch(e){try{db.exec('ROLLBACK');}catch{/* read unavailable */}throw e;}
    }
    check();return {db,check,version};
  }catch{try{db?.close();}catch{/* no raw error */}throw err();}
}
const maxDate=(a:string|null,b:string|null)=>a===null?b:b===null?a:a>b?a:b;
function latestRow(db:DatabaseSync,k:string):Row|null {
  const previous=db.prepare('SELECT pool_key, observed_at, digest, value FROM quota_pool WHERE pool_key=?').get(k);
  if(!previous)return null;
  const prior=readRow(previous.value,previous.digest,previous.pool_key);if(previous.observed_at!==prior.observedAt)throw err();return prior;
}
function upsertRow(db:DatabaseSync,incoming:Row){
  const k=key(incoming),prior=latestRow(db,k);let chosen=incoming,outcome='inserted';
  if(prior){
    if(incoming.observedAt<prior.observedAt){chosen=prior;outcome='ignored-older';}
    else if(incoming.observedAt===prior.observedAt){
      if(canonicalDeliveryJson(incoming)===canonicalDeliveryJson(prior)){chosen=prior;outcome='unchanged';}
      else{chosen={...empty({provider:prior.provider,accountId:prior.accountId,poolId:prior.poolId},prior.observedAt),state:'conflict',sourceStatus:'unknown',retryAt:maxDate(prior.retryAt,incoming.retryAt),nextPollAt:maxDate(prior.nextPollAt,incoming.nextPollAt),operatorRequired:prior.operatorRequired||incoming.operatorRequired};outcome='conflict';}
    }else outcome='replaced';
  }else if(Number(db.prepare('SELECT count(*) AS n FROM quota_pool').get()?.n)>=MAX_ENTRIES)throw err();
  if(outcome!=='ignored-older'&&outcome!=='unchanged'){const data=canonicalDeliveryJson(parseRow(chosen));db.prepare('INSERT INTO quota_pool(pool_key,observed_at,digest,value) VALUES(?,?,?,?) ON CONFLICT(pool_key) DO UPDATE SET observed_at=excluded.observed_at,digest=excluded.digest,value=excluded.value').run(k,chosen.observedAt,digest(data),data);}
  return {chosen,outcome};
}
function transaction<T>(dir:string,fn:(db:DatabaseSync)=>T):T {
  const store=setup(dir,true);if(!store)throw err();const {db,check}=store;
  try{check();db.exec('BEGIN IMMEDIATE');try{const r=fn(db);check();db.exec('COMMIT');check();return r;}catch(e){try{db.exec('ROLLBACK');}catch{/* uncertain write */}throw e;}}
  finally{try{db.close();}catch{/* no raw error */}}
}
/** Transaction replaces latest per declared pool, including failed source. */
export function recordQuotaCache(dir:string,binding:Binding,reader:unknown,now=Date.now()){
  try{const incoming=project(binding,reader,now);const {outcome}=transaction(dir,db=>upsertRow(db,incoming));return {state:'recorded',outcome,capacityVerified:false,executionAuthorized:false};}
  catch{return {state:'unavailable',capacityVerified:false,executionAuthorized:false};}
}

const MIN_POLL_MS=60_000,LEASE_MS=15_000;
const pollRow=z.strictObject({owner:z.string().uuid().nullable(),lease_until:z.number().int().min(0).nullable(),next_allowed:z.number().int().min(0),updated:z.number().int().min(0),operator_block:z.enum(['auth','operator']).nullable()}).refine(r=>(r.owner===null)===(r.lease_until===null)&&r.next_allowed>=r.updated+MIN_POLL_MS&&(r.owner===null||r.lease_until===r.updated+LEASE_MS&&r.operator_block===null));
type PollRow=z.infer<typeof pollRow>;
const leaseSchema=z.strictObject({poolKey:z.string().regex(/^[a-f0-9]{64}$/),owner:z.string().uuid(),startedAt:z.number().int().min(0),expiresAt:z.number().int().min(0)});
export type GoPollLease=z.infer<typeof leaseSchema>;
const timeValid=(now:number)=>Number.isSafeInteger(now)&&now>=0&&now<8_640_000_000_000_000-86_400_000;
const when=(t:string|null)=>t===null?0:Date.parse(t);
const blocker=(r:Row|null):PollRow['operator_block']=>!r?.operatorRequired?null:r.sourceStatus==='unauthorized'||r.sourceStatus==='forbidden'||r.sourceStatus==='unavailable'?'auth':'operator';
const combineBlock=(a:PollRow['operator_block'],b:PollRow['operator_block']):PollRow['operator_block']=>a==='operator'||b==='operator'?'operator':a==='auth'||b==='auth'?'auth':null;
function priorPoll(db:DatabaseSync,k:string):PollRow|null{
  const p=db.prepare('SELECT owner,lease_until,next_allowed,updated,operator_block FROM quota_poll WHERE pool_key=?').get(k);
  return p?pollRow.parse(p):null;
}
const pollBase={capacityVerified:false,executionAuthorized:false,modelCalls:0} as const;
const denied=(state:'busy'|'deferred'|'operator-required'|'clock-regression'|'unavailable',nextAllowedAt:number|null=null,block:PollRow['operator_block']=null)=>({...pollBase,state,nextPollAt:nextAllowedAt===null?null:new Date(nextAllowedAt).toISOString(),operatorBlock:block});
/** Durable lease coordinates the documented GET only, NOT inference. A crash
 * retains the minimum interval even if the request outcome was uncertain.
 * Account/pool aliases are local declarations, not global account locks. */
function reserveQuotaPoll(dir:string,binding:Binding,now=Date.now(),resumeAuth=false){
  try{
    const b=bindingSchema.parse(binding);if(!timeValid(now))throw err();const k=key(b);
    return transaction(dir,db=>{
      const p=priorPoll(db,k),r=latestRow(db,k);
      if(p&&p.updated>now||r&&Date.parse(r.observedAt)>now)return denied('clock-regression');
      const next=Math.max(p?.next_allowed??0,r?when(r.nextPollAt):0,r?when(r.retryAt):0);
      if(p?.lease_until!==null&&p?.lease_until!==undefined&&p.lease_until>now)return denied('busy',next);
      const block=combineBlock(p?.operator_block??null,blocker(r));
      if(block==='operator'||block==='auth'&&!resumeAuth)return denied('operator-required',next||null,block);
      if(next>now)return denied('deferred',next,block);
      if(!p&&Number(db.prepare('SELECT count(*) AS n FROM quota_poll').get()?.n)>=MAX_ENTRIES||!r&&Number(db.prepare('SELECT count(*) AS n FROM quota_pool').get()?.n)>=MAX_ENTRIES)return denied('unavailable');
      const owner=randomUUID(),expiresAt=now+LEASE_MS,nextAllowed=now+MIN_POLL_MS;
      db.prepare('INSERT INTO quota_poll(pool_key,owner,lease_until,next_allowed,updated,operator_block) VALUES(?,?,?,?,?,NULL) ON CONFLICT(pool_key) DO UPDATE SET owner=excluded.owner,lease_until=excluded.lease_until,next_allowed=excluded.next_allowed,updated=excluded.updated,operator_block=NULL').run(k,owner,expiresAt,nextAllowed,now);
      return {...pollBase,state:'claimed' as const,lease:{poolKey:k,owner,startedAt:now,expiresAt},nextPollAt:new Date(nextAllowed).toISOString()};
    });
  }catch{return denied('unavailable');}
}
/** Recheck immediately before the bounded GET. Never follow another owner's
 * lease; a paused/expired process must not renew itself. */
function quotaPollCurrent(dir:string,binding:Binding,lease:GoPollLease,now=Date.now()):boolean{
  let store:ReturnType<typeof setup>=null;
  try{const b=bindingSchema.parse(binding),l=leaseSchema.parse(lease);if(key(b)!==l.poolKey||!timeValid(now)||now<l.startedAt||now>=l.expiresAt)return false;
    store=setup(dir,false);if(!store||store.version!==2)return false;store.check();const p=priorPoll(store.db,l.poolKey);store.check();return p!==null&&p.owner===l.owner&&p.lease_until===l.expiresAt&&p.updated===l.startedAt;
  }catch{return false;}finally{try{store?.db.close();}catch{/* no raw error */}}
}
/** Commit the result and the cooldown together; late/foreign completion is
 * ignored, retaining the reservation's cooldown. No raw provider data saved. */
function finishQuotaPoll(dir:string,binding:Binding,lease:GoPollLease,reader:unknown,now=Date.now()){
  try{const b=bindingSchema.parse(binding),l=leaseSchema.parse(lease);if(key(b)!==l.poolKey||!timeValid(now)||now<l.startedAt||now>=l.expiresAt)throw err();const incoming=project(b,reader,now);
    return transaction(dir,db=>{const p=priorPoll(db,l.poolKey);if(!p||p.owner!==l.owner||p.lease_until!==l.expiresAt||p.updated!==l.startedAt)throw err();
      if(Date.parse(incoming.observedAt)<l.startedAt)throw err();
      const current=latestRow(db,l.poolKey);const next=Math.max(p.next_allowed,now+MIN_POLL_MS,when(incoming.nextPollAt),when(incoming.retryAt),current?when(current.nextPollAt):0,current?when(current.retryAt):0);
      const block=combineBlock(blocker(incoming),current&&current.observedAt>=incoming.observedAt?blocker(current):null);
      const {outcome}=upsertRow(db,{...incoming,nextPollAt:block===null?new Date(next).toISOString():incoming.nextPollAt});
      db.prepare('UPDATE quota_poll SET owner=NULL,lease_until=NULL,next_allowed=?,updated=?,operator_block=? WHERE pool_key=?').run(next,now,block,l.poolKey);
      return {state:'recorded' as const,outcome,nextPollAt:block===null?new Date(next).toISOString():null,operatorRequired:block!==null,...pollBase};
    });
  }catch{return {state:'unavailable' as const,operatorRequired:true,...pollBase};}
}
// Keep each public reservation bound to its provider. The same durable
// cadence is applied to an account/rateLimits/read, never account mutations.
export function reserveGoQuotaPoll(dir:string,binding:Binding,now=Date.now(),resumeAuth=false){
  return binding.provider==='opencode-go'?reserveQuotaPoll(dir,binding,now,resumeAuth):denied('unavailable');
}
export function goQuotaPollCurrent(dir:string,binding:Binding,lease:GoPollLease,now=Date.now()){
  return binding.provider==='opencode-go'&&quotaPollCurrent(dir,binding,lease,now);
}
export function finishGoQuotaPoll(dir:string,binding:Binding,lease:GoPollLease,reader:unknown,now=Date.now()){
  return binding.provider==='opencode-go'?finishQuotaPoll(dir,binding,lease,reader,now):{state:'unavailable' as const,operatorRequired:true,...pollBase};
}
export function reserveCodexQuotaPoll(dir:string,binding:Binding,now=Date.now(),resumeAuth=false){
  return binding.provider==='openai-codex'?reserveQuotaPoll(dir,binding,now,resumeAuth):denied('unavailable');
}
export function codexQuotaPollCurrent(dir:string,binding:Binding,lease:GoPollLease,now=Date.now()){
  return binding.provider==='openai-codex'&&quotaPollCurrent(dir,binding,lease,now);
}
export function finishCodexQuotaPoll(dir:string,binding:Binding,lease:GoPollLease,reader:unknown,now=Date.now()){
  return binding.provider==='openai-codex'?finishQuotaPoll(dir,binding,lease,reader,now):{state:'unavailable' as const,operatorRequired:true,...pollBase};
}
/** A provider notification or loss of the dedicated transport is not a
 * quota snapshot. Invalidate only the exact previously recorded observation;
 * never overwrite a later reader's data, shorten cooldown or erase a block. */
export function invalidateCodexQuotaCache(dir:string,binding:Binding,observedAt:string,now=Date.now()){
  try{
    const b=bindingSchema.parse(binding);if(b.provider!=='openai-codex'||!timeValid(now)||!iso.safeParse(observedAt).success||Date.parse(observedAt)>now)throw err();
    return transaction(dir,db=>{
      const r=latestRow(db,key(b));if(!r||r.observedAt!==observedAt)return {state:'superseded' as const};
      // A stale invalidation uses a new timestamp since its semantic is loss
      // of evidence, not a new account observation. Same-ms conflict is safe.
      const {outcome}=upsertRow(db,{...empty(b,new Date(now).toISOString()),retryAt:r.retryAt,nextPollAt:r.nextPollAt,operatorRequired:r.operatorRequired});
      return {state:'invalidated' as const,outcome};
    });
  }catch{return {state:'unavailable' as const};}
}
function view(r:Row,now:number){
  const stale=now<Date.parse(r.observedAt)||now-Date.parse(r.observedAt)>FRESH_MS||r.windows.some(w=>w.resetsAt!==null&&Date.parse(w.resetsAt)<=now);
  const effectiveState=r.state==='conflict'?'conflict':stale?'stale':r.state;
  const fresh=effectiveState==='fresh-complete'||effectiveState==='fresh-partial';
  const effectiveAdvice=r.operatorRequired?'operator-required':r.nextPollAt!==null&&Date.parse(r.nextPollAt)>now&&!fresh?'wait-before-recheck':effectiveState==='stale'||effectiveState==='conflict'?'refresh-required':r.advice;
  return {...r,state:effectiveState,advice:effectiveAdvice,windows:r.windows.map(w=>({...w,reportedLevel:fresh?w.reportedLevel:'unknown'})),reportedLevel:fresh?r.reportedLevel:'unknown',ordinaryUsageAllowed:fresh?r.ordinaryUsageAllowed:null,providerBlocked:fresh?r.providerBlocked:null,remainingTokens:null,costUsd:null,capacityVerified:false,executionAuthorized:false};
}
export function readQuotaCache(dir:string,now=Date.now()){
  const base={schemaVersion:1,mode:'read-only-local-quota-cache',trust:'local-reported-unverified',checkedAt:new Date(now).toISOString(),freshnessMs:FRESH_MS,modelCalls:0,networkUsed:false,capacityVerified:false,executionAuthorized:false};let store:ReturnType<typeof setup>=null;
  try{if(!Number.isSafeInteger(now))throw err();store=setup(dir,false);if(!store)return {...base,state:'not-configured',pools:[]};const {db,check}=store;check();db.exec('BEGIN');
    try{const entries=db.prepare('SELECT pool_key, observed_at, digest, value FROM quota_pool ORDER BY pool_key LIMIT 33').all();if(entries.length>MAX_ENTRIES)throw err();
      const polls=new Map<string,PollRow>();
      const version=Number(db.prepare('PRAGMA user_version').get()?.user_version);
      if(version!==store.version&&!(store.version===1&&version===2))throw err();
      if(version===2){const rows=db.prepare('SELECT pool_key,owner,lease_until,next_allowed,updated,operator_block FROM quota_poll LIMIT 33').all();if(rows.length>MAX_ENTRIES)throw err();for(const {pool_key,...value} of rows){if(typeof pool_key!=='string'||!/^[a-f0-9]{64}$/.test(pool_key)||polls.has(pool_key))throw err();polls.set(pool_key,pollRow.parse(value));}}
      const pools=entries.map(e=>{const r=readRow(e.value,e.digest,e.pool_key);if(e.observed_at!==r.observedAt)throw err();const poll=polls.get(e.pool_key as string);const shown=poll?{...r,nextPollAt:maxDate(r.nextPollAt,new Date(poll.next_allowed).toISOString()),operatorRequired:r.operatorRequired||poll.operator_block!==null}:r;return {...view(shown,now),poll:poll?{state:poll.updated>now?'unknown':poll.operator_block!==null?'operator-required':poll.lease_until!==null&&poll.lease_until>now?'in-flight':poll.next_allowed>now?'cooldown':'ready',nextPollAt:new Date(poll.next_allowed).toISOString()}:null};});
      check();db.exec('COMMIT');check();return {...base,state:'ok',pools,pollsWithoutObservation:[...polls.keys()].filter(k=>!entries.some(e=>e.pool_key===k)).length};
    }catch(e){try{db.exec('ROLLBACK');}catch{/* no raw error */}throw e;}}
  catch{return {...base,state:'unavailable',pools:[]};}finally{try{store?.db.close();}catch{/* no raw error */}}
}
