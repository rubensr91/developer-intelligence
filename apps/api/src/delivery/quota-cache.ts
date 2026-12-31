import { createHash } from 'node:crypto';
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
    if(present(path+'-journal'))checkedPath(path+'-journal',false,MAX_DB*2);
    const st=checkedPath(path,false);if(before&&(st.dev!==before.dev||st.ino!==before.ino))throw err();return st;};
  if(present(path+'-wal')||present(path+'-shm'))throw err();if(present(path+'-journal'))checkedPath(path+'-journal',false,MAX_DB*2);
  let db:DatabaseSync|undefined;
  try{
    const old=process.umask(0o077);try{db=new DatabaseSync(path,{readOnly:!write});}finally{process.umask(old);}
    const opened=verify();db.exec('PRAGMA busy_timeout=1000; PRAGMA trusted_schema=OFF');
    const schema=()=>{const v=Number(db!.prepare('PRAGMA user_version').get()?.user_version),objects=db!.prepare("SELECT name,type FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'").all();return {v,objects};};
    const acceptable=({v,objects}:ReturnType<typeof schema>)=>v===0&&objects.length===0||v===1&&objects.length===1&&objects[0].name==='quota_pool'&&objects[0].type==='table';
    if(Number(db.prepare('PRAGMA page_size').get()?.page_size)!==4096||!acceptable(schema()))throw err();
    if(write){db.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA max_page_count=512; BEGIN IMMEDIATE;');
      try{const {v,objects}=schema();
        if(v===0&&objects.length===0){db.exec('CREATE TABLE quota_pool (pool_key TEXT PRIMARY KEY NOT NULL, observed_at TEXT NOT NULL, digest TEXT NOT NULL, value TEXT NOT NULL CHECK(length(value)<=16384)) STRICT; PRAGMA user_version=1;');}
        else if(v!==1||objects.length!==1||objects[0].name!=='quota_pool'||objects[0].type!=='table')throw err();
        db.exec('COMMIT');
      }catch(e){db.exec('ROLLBACK');throw e;}
    }else{db.exec('PRAGMA query_only=ON');const {v,objects}=schema();if(v!==1||objects.length!==1||objects[0].name!=='quota_pool'||objects[0].type!=='table')throw err();}
    if(Number(db.prepare('PRAGMA page_size').get()?.page_size)!==4096)throw err();
    const check=()=>{const st=verify();if(st.dev!==opened.dev||st.ino!==opened.ino)throw err();};check();return {db,check};
  }catch{try{db?.close();}catch{/* no raw error */}throw err();}
}
const maxDate=(a:string|null,b:string|null)=>a===null?b:b===null?a:a>b?a:b;
/** Transaction replaces latest per declared pool, including failed source.
 * Delayed arrivals never overwrite newer observations; same-time divergence
 * becomes conflict, not a silently chosen green value. No unbounded archive. */
export function recordQuotaCache(dir:string,binding:Binding,reader:unknown,now=Date.now()){
  let store:ReturnType<typeof setup>=null;
  try{const incoming=project(binding,reader,now);store=setup(dir,true);if(!store)throw err();const {db,check}=store,k=key(incoming);
    check();db.exec('BEGIN IMMEDIATE');
    try{
      const previous=db.prepare('SELECT pool_key, observed_at, digest, value FROM quota_pool WHERE pool_key=?').get(k);
      let chosen=incoming,outcome='inserted';
      if(previous){const prior=readRow(previous.value,previous.digest,previous.pool_key);if(previous.observed_at!==prior.observedAt)throw err();
        if(incoming.observedAt<prior.observedAt){chosen=prior;outcome='ignored-older';}
        else if(incoming.observedAt===prior.observedAt){
          if(canonicalDeliveryJson(incoming)===canonicalDeliveryJson(prior)){chosen=prior;outcome='unchanged';}
          else{chosen={...empty(binding,prior.observedAt),state:'conflict',sourceStatus:'unknown',retryAt:maxDate(prior.retryAt,incoming.retryAt),nextPollAt:maxDate(prior.nextPollAt,incoming.nextPollAt),operatorRequired:prior.operatorRequired||incoming.operatorRequired};outcome='conflict';}
        }else outcome='replaced';
      }else if(Number(db.prepare('SELECT count(*) AS n FROM quota_pool').get()?.n)>=MAX_ENTRIES)throw err();
      if(outcome!=='ignored-older'&&outcome!=='unchanged'){const data=canonicalDeliveryJson(parseRow(chosen));db.prepare('INSERT INTO quota_pool(pool_key,observed_at,digest,value) VALUES(?,?,?,?) ON CONFLICT(pool_key) DO UPDATE SET observed_at=excluded.observed_at,digest=excluded.digest,value=excluded.value').run(k,chosen.observedAt,digest(data),data);}
      check();db.exec('COMMIT');check();return {state:'recorded',outcome,capacityVerified:false,executionAuthorized:false};
    }catch(e){try{db.exec('ROLLBACK');}catch{/* uncertain write => not reported as success */}throw e;}
  }catch{return {state:'unavailable',capacityVerified:false,executionAuthorized:false};}
  finally{try{store?.db.close();}catch{/* no raw error */}}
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
  try{if(!Number.isSafeInteger(now))throw err();store=setup(dir,false);if(!store)return {...base,state:'not-configured',pools:[]};const {db,check}=store;check();const entries=db.prepare('SELECT pool_key, observed_at, digest, value FROM quota_pool ORDER BY pool_key LIMIT 33').all();if(entries.length>MAX_ENTRIES)throw err();const pools=entries.map(e=>{const r=readRow(e.value,e.digest,e.pool_key);if(e.observed_at!==r.observedAt)throw err();return view(r,now);});check();return {...base,state:'ok',pools};}
  catch{return {...base,state:'unavailable',pools:[]};}finally{try{store?.db.close();}catch{/* no raw error */}}
}
