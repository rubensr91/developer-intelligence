import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, opendirSync,
  readSync, realpathSync, unlinkSync, writeFileSync, type BigIntStats } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { appendDiagnosticRotationRecord, checkDiagnosticRotationTransactionRequest, inspectDiagnosticRotationTransaction } from './diagnostic-rotation-transaction';
import { canonicalDeliveryJson, decodeDeliveryJson } from './snapshots';

const MAX_RECORDS=32;
const MAX_RECORD_BYTES=65536;
const MAX_STORE_BYTES=256*1024;
const GENESIS='genesis.json',LOCK='writer.lock';
const digest=z.string().regex(/^[a-f0-9]{64}$/);
const uuid=z.string().regex(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
const uint=z.string().regex(/^(0|[1-9][0-9]{0,20})$/);
const directoryIdentity=z.strictObject({device:uint,inode:uint,uid:uint});
const genesisSchema=z.strictObject({schemaVersion:z.literal(1),mode:z.literal('offline-diagnostic-rotation-evidence'),
  storeId:uuid,directory:directoryIdentity});
const pinSchema=z.strictObject({schemaVersion:z.literal(1),storeId:uuid,genesisSha256:digest,
  sequence:z.number().int().min(0).max(MAX_RECORDS),head:digest.nullable()})
  .refine(p=>(p.sequence===0)===(p.head===null));
export type DiagnosticRotationStorePinV1=z.infer<typeof pinSchema>;
const invalid=():never=>{throw new Error('Diagnostic rotation evidence store blocked; do not reset or replay');};
const bytesDigest=(v:Uint8Array)=>createHash('sha256').update(v).digest('hex');
const copy=(v:unknown)=>decodeDeliveryJson(Buffer.from(canonicalDeliveryJson(v),'utf8'));
const same=(a:unknown,b:unknown)=>canonicalDeliveryJson(a)===canonicalDeliveryJson(b);
const fileName=(n:number)=>'record-'+String(n).padStart(4,'0')+'.json';
function canonical(path:string){
  if(typeof path!=='string'||path.length===0||path.length>4096||[...path].some(c=>c.codePointAt(0)!<32||c.codePointAt(0)===127)||
    !isAbsolute(path)||resolve(path)!==path||realpathSync(path)!==path)return invalid();
}
const inside=(root:string,path:string)=>{const r=relative(root,path);return r===''||(!r.startsWith('../')&&r!=='..'&&!isAbsolute(r));};
const identity=(s:BigIntStats)=>({device:String(s.dev),inode:String(s.ino),uid:String(s.uid)});
const sameFile=(a:BigIntStats,b:BigIntStats)=>a.dev===b.dev&&a.ino===b.ino&&a.uid===b.uid&&a.mode===b.mode&&a.nlink===b.nlink&&
  a.size===b.size&&a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs;
function privateDirectory(s:BigIntStats){
  return s.isDirectory()&&process.getuid!==undefined&&s.uid===BigInt(process.getuid())&&(s.mode&0o7777n)===0o700n;
}
function privateFile(s:BigIntStats,max:number){
  return s.isFile()&&process.getuid!==undefined&&s.uid===BigInt(process.getuid())&&(s.mode&0o7777n)===0o600n&&s.nlink===1n&&
    s.size>0n&&s.size<=BigInt(max);
}

class Store {
  readonly fd:number;
  readonly id:z.infer<typeof directoryIdentity>;
  constructor(readonly dir:string,root:string){
    canonical(dir);canonical(root);
    if(!lstatSync(root).isDirectory()||inside(root,dir)||inside(dir,root))invalid();
    const before=lstatSync(dir,{bigint:true});
    if(!privateDirectory(before))invalid();
    this.id=identity(before);
    this.fd=openSync(dir,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
    try{
      const s=fstatSync(this.fd,{bigint:true});
      if(!privateDirectory(s)||!same(identity(before),identity(s)))invalid();
      this.check();
    }catch{closeSync(this.fd);invalid();}
  }
  check(){
    canonical(this.dir);
    const current=lstatSync(this.dir,{bigint:true}),opened=fstatSync(this.fd,{bigint:true});
    if(!privateDirectory(current)||!privateDirectory(opened)||!same(this.id,identity(current))||!same(this.id,identity(opened)))return invalid();
  }
  close(){closeSync(this.fd);}
  sync(){this.check();fsyncSync(this.fd);this.check();}
  names(){
    this.check();const d=opendirSync(this.dir),names:string[]=[];
    try{for(let item=d.readSync();item!==null;item=d.readSync()){
      names.push(item.name);if(names.length>MAX_RECORDS+2)return invalid();
    }}finally{d.closeSync();}
    this.check();return names.sort();
  }
  requireNames(expected:string[]){
    if(!same(this.names(),[...expected].sort()))return invalid();
  }
  read(name:string,max:number):Buffer{
    this.check();const path=join(this.dir,name),before=lstatSync(path,{bigint:true});
    if(!privateFile(before,max))return invalid();
    const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try{
      const s=fstatSync(fd,{bigint:true});
      if(!privateFile(s,max)||!sameFile(before,s))return invalid();
      const b=Buffer.alloc(Number(s.size));let read=0;
      while(read<b.length){const n=readSync(fd,b,read,b.length-read,null);if(n===0)return invalid();read+=n;}
      if(!sameFile(s,fstatSync(fd,{bigint:true}))||!sameFile(s,lstatSync(path,{bigint:true})))return invalid();
      this.check();return b;
    }finally{closeSync(fd);}
  }
  /**
   * Immutable publication: exclusive temp creation, fsync, atomic no-clobber
   * link, directory fsync, unlink only our own temp then fsync again.
   * Any failure is intentionally left for explicit reconciliation; no retry.
   */
  publish(name:string,content:string,max:number){
    const b=Buffer.from(content,'utf8');
    if(b.length===0||b.length>max)return invalid();
    this.check();const temp=join(this.dir,'.pending-'+randomUUID()+'.json'),target=join(this.dir,name);
    const fd=openSync(temp,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
    try{
      writeFileSync(fd,b);fsyncSync(fd);
      const s=fstatSync(fd,{bigint:true});
      if(!privateFile(s,max)||s.size!==BigInt(b.length)||!sameFile(s,lstatSync(temp,{bigint:true})))return invalid();
      this.check();linkSync(temp,target); // EEXIST fails closed, no overwrite.
      const linked=fstatSync(fd,{bigint:true});
      if(linked.nlink!==2n||!sameFile(linked,lstatSync(target,{bigint:true}))||!sameFile(linked,lstatSync(temp,{bigint:true})))return invalid();
      this.sync();unlinkSync(temp);this.sync();
      if(!privateFile(fstatSync(fd,{bigint:true}),max)||!this.read(name,max).equals(b))return invalid();
    }finally{closeSync(fd);}
  }
  writer<T>(fn:(publishing:()=>void)=>T):T{
    this.check();const path=join(this.dir,LOCK);
    const fd=openSync(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
    let lock:BigIntStats|undefined,dirty=false,success=false;
    try{
      writeFileSync(fd,randomUUID()+'\n');fsyncSync(fd);const s=fstatSync(fd,{bigint:true});
      if(!privateFile(s,128)||!sameFile(s,lstatSync(path,{bigint:true})))return invalid();
      lock=s;this.sync();
      const result=fn(()=>{dirty=true;});
      success=true;return result;
    }finally{
      try{
        // Never unlink an unknown lock. After any possible publication, a
        // failed writer leaves its own lock and pending data intact.
        if(lock&&(success||!dirty)){
          this.check();if(!sameFile(lock,lstatSync(path,{bigint:true})))invalid();
          unlinkSync(path);this.sync();
        }
      }finally{closeSync(fd);}
    }
  }
}

function readCanonical(raw:Buffer){
  const v=decodeDeliveryJson(raw);
  if(!Buffer.from(canonicalDeliveryJson(v)+'\n','utf8').equals(raw))return invalid();
  return v;
}
function readPinned(store:Store,pinInput:unknown,locked:boolean){
  const pin=pinSchema.parse(copy(pinInput));
  const expected=[GENESIS,...Array.from({length:pin.sequence},(_,i)=>fileName(i+1)),...(locked?[LOCK]:[])];
  store.requireNames(expected);
  const rawGenesis=store.read(GENESIS,4096),genesis=genesisSchema.parse(readCanonical(rawGenesis));
  if(pin.storeId!==genesis.storeId||pin.genesisSha256!==bytesDigest(rawGenesis)||!same(genesis.directory,store.id))return invalid();
  let total=rawGenesis.length;const records:unknown[]=[],rawRecords:Buffer[]=[];
  for(let i=1;i<=pin.sequence;i++){
    const raw=store.read(fileName(i),MAX_RECORD_BYTES);
    total+=raw.length;if(total>MAX_STORE_BYTES)return invalid();
    records.push(readCanonical(raw));rawRecords.push(raw);
  }
  const recovery=inspectDiagnosticRotationTransaction(records,pin.head);
  store.requireNames(expected);
  return {pin,records,recovery,total,rawGenesis,rawRecords};
}
function open<T>(dir:string,root:string,fn:(store:Store)=>T):T{
  try{const store=new Store(dir,root);try{return fn(store);}finally{store.close();}}catch{return invalid();}
}
const pinResult=(pin:DiagnosticRotationStorePinV1,recovery:ReturnType<typeof inspectDiagnosticRotationTransaction>)=>
  Object.freeze({pin:Object.freeze(pin),recovery,storage:'offline-evidence-only' as const,executionAuthorized:false as const});

/** Explicit genesis only in a selected existing empty private directory.
 * Persist returned pin independently; no API to discover/recreate a lost pin. */
export function initializeDiagnosticRotationStore(dir:string,root:string){
  return open(dir,root,store=>{
    store.requireNames([]);
    return store.writer(publishing=>{
      store.requireNames([LOCK]);
      const genesis={schemaVersion:1,mode:'offline-diagnostic-rotation-evidence',storeId:randomUUID(),directory:store.id};
      const raw=canonicalDeliveryJson(genesis)+'\n';
      publishing();store.publish(GENESIS,raw,4096);
      const pin:DiagnosticRotationStorePinV1={schemaVersion:1,storeId:genesis.storeId,
        genesisSha256:bytesDigest(Buffer.from(raw)),sequence:0,head:null};
      return pinResult(pin,readPinned(store,pin,true).recovery);
    });
  });
}
/** Read-only pinned inspection. Unknown files, locks, truncated or additional
 * records, bad permissions or mismatched pin reject; nothing is repaired. */
export function inspectDiagnosticRotationStore(dir:string,root:string,pin:unknown){
  return open(dir,root,store=>{
    const checked=readPinned(store,pin,false);return pinResult(checked.pin,checked.recovery);
  });
}
/** Internal migration capture only: preserve the exact canonical record bytes,
 * not a reconstructed list. Double-read the externally selected inventory and
 * the genesis, refusing locks, unrecognized names, mutations or stale pins.
 * No external authentication or freshness/retirement authority is inferred. */
export function capturePinnedDiagnosticRotationRecords(dir:string,root:string,pin:unknown){
  return open(dir,root,store=>{
    const first=readPinned(store,pin,false),last=readPinned(store,first.pin,false);
    if(!first.rawGenesis.equals(last.rawGenesis)||first.rawRecords.length!==last.rawRecords.length||
       first.rawRecords.some((raw,i)=>!raw.equals(last.rawRecords[i])))return invalid();
    return {pin:Object.freeze(last.pin),records:last.rawRecords.map(raw=>Buffer.from(raw))};
  });
}
/** One operator-declared B.2 event; retain previous bytes, publish exactly one
 * record under a lock, and return a NEW pin only after fsync. No authority
 * to act on the evidence; callers must retain the pin externally. */
export function appendDiagnosticRotationStore(dir:string,root:string,pinInput:unknown,eventInput:unknown){
  return open(dir,root,store=>{
    const initial=readPinned(store,pinInput,false);
    return store.writer(publishing=>{
      const current=readPinned(store,initial.pin,true);
      const next=appendDiagnosticRotationRecord(current.records,current.pin.head,eventInput);
      const pin={...current.pin,sequence:current.pin.sequence+1,head:next.recordDigest};
      const serialized=next.recordJson+'\n',size=Buffer.byteLength(serialized,'utf8');
      if(pin.sequence>MAX_RECORDS||size>MAX_RECORD_BYTES||current.total+size>MAX_STORE_BYTES)invalid();
      publishing();store.publish(fileName(pin.sequence),serialized,MAX_RECORD_BYTES);
      const checked=readPinned(store,pin,true);
      return pinResult(checked.pin,checked.recovery);
    });
  });
}
/** Offline replay screening against the exact externally pinned history. */
export function checkDiagnosticRotationStoreRequest(dir:string,root:string,pin:unknown,body:string){
  return open(dir,root,store=>{
    const checked=readPinned(store,pin,false);
    return checkDiagnosticRotationTransactionRequest(checked.records,checked.pin.head,body);
  });
}
