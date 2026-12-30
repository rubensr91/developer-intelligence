import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { decodeDeliveryJson } from './snapshots';
import { RELAY_SNAPSHOT_BYTES } from './relay-limits';
import { relayConversationHistorySchema } from './relay-conversation-history';

const fileName='di-relay-conversation-history.json', maxBytes=RELAY_SNAPSHOT_BYTES, staleMs=180_000;
const invalid=():never=>{throw new Error('Invalid private relay conversation history');};
const utc=z.string().refine(v=>Number.isFinite(Date.parse(v))&&new Date(Date.parse(v)).toISOString()===v);
const base={schemaVersion:z.literal(1),kind:z.literal('relay-conversation-history-snapshot'),checkedAt:utc,readOnly:z.literal(true),executionAuthorized:z.literal(false)};
const snapshotSchema=z.discriminatedUnion('state',[
 z.strictObject({...base,state:z.literal('observed'),reportedSource:z.enum(['github-provider-observation','synthetic-http-fixture']),history:relayConversationHistorySchema}),
 z.strictObject({...base,state:z.literal('unavailable'),reportedSource:z.null(),history:z.null()}),
 z.strictObject({...base,state:z.literal('stopped'),reportedSource:z.enum(['github-provider-observation','synthetic-http-fixture']).nullable(),history:relayConversationHistorySchema.nullable()}),
]).refine(s=>(s.history===null)===(s.reportedSource===null)&&(s.history===null||s.history.checkedAt===s.checkedAt));
export type RelayConversationHistorySnapshot=z.infer<typeof snapshotSchema>;
export type RelayConversationHistoryRead={schemaVersion:1;status:'not-configured'|'not-recorded'|'unavailable'|'stopped'|'fresh'|'stale';snapshot:RelayConversationHistorySnapshot|null;readOnly:true;executionAuthorized:false};
const within=(a:string,b:string)=>{const r=relative(a,b);return r===''||(!isAbsolute(r)&&r!=='..'&&!r.startsWith('..'+sep));};
function privateDir(dir:string,projectRoot:string){
 const root=realpathSync(projectRoot);
 if(process.getuid===undefined||!isAbsolute(dir)||resolve(dir)!==dir||realpathSync(dir)!==dir||within(root,dir)||within(dir,root))return invalid();
 const st=lstatSync(dir);
 if(!st.isDirectory()||st.uid!==process.getuid()||(st.mode&0o077)!==0)return invalid();
 return dir;
}
function privateFile(path:string){
 try{const st=lstatSync(path);if(!st.isFile()||st.uid!==process.getuid?.()||(st.mode&0o077)!==0||st.nlink!==1||st.size<=0||st.size>maxBytes)return invalid();return true;}
 catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return false;throw e;}
}
// Only a caller that independently verified the selected source may create a
// provider-observation snapshot. The local reader treats reportedSource as a
// local observer assertion, not its own authenticated provider check.
// No credential, provider raw response, raw log or executable argument exists
// in the snapshot schema.
export function writeRelayConversationHistory(dir:string,projectRoot:string,input:unknown){
 privateDir(dir,projectRoot);const target=join(dir,fileName);privateFile(target);
 const snapshot=snapshotSchema.parse(input),bytes=Buffer.from(JSON.stringify(snapshot),'utf8');
 if(bytes.length>maxBytes)return invalid();
 const temp=join(dir,'.di-conversation-'+randomUUID()+'.tmp');let fd:number|undefined;
 try{fd=openSync(temp,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);writeFileSync(fd,bytes);fsyncSync(fd);closeSync(fd);fd=undefined;
  privateDir(dir,projectRoot);privateFile(target);renameSync(temp,target);
  const parent=openSync(dir,constants.O_RDONLY|constants.O_DIRECTORY);try{fsyncSync(parent);}finally{closeSync(parent);}
 }finally{if(fd!==undefined)closeSync(fd);rmSync(temp,{force:true});}
 return {written:true,readOnly:true,executionAuthorized:false} as const;
}
export async function withRelayConversationHistoryWriter<T>(dir:string,projectRoot:string,fn:()=>Promise<T>):Promise<T>{
 privateDir(dir,projectRoot);const lock=join(dir,fileName+'.lock');
 const fd=openSync(lock,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
 try{fsyncSync(fd);}finally{closeSync(fd);}
 try{return await fn();}finally{unlinkSync(lock);}
}
function readSnapshot(path:string){
 const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{const st=fstatSync(fd);
  if(!st.isFile()||st.uid!==process.getuid?.()||(st.mode&0o077)!==0||st.nlink!==1||st.size<=0||st.size>maxBytes)return invalid();
  const bytes=Buffer.alloc(st.size);if(readSync(fd,bytes,0,bytes.length,null)!==bytes.length||fstatSync(fd).size!==st.size)return invalid();
  return snapshotSchema.parse(decodeDeliveryJson(bytes,maxBytes));
 }finally{closeSync(fd);}
}
/** Fixed filename, private local-only read. An older valid snapshot is useful as
 * history, but never asserted live. A clean stop may retain last verified history;
 * invalid or explicitly unavailable snapshots contain no earlier history. This does not start a watcher or observe GitHub. */
export function readRelayConversationHistory(dir:string|null|undefined,projectRoot:string,now=new Date()):RelayConversationHistoryRead{
 const result=(status:RelayConversationHistoryRead['status'],snapshot:RelayConversationHistorySnapshot|null=null):RelayConversationHistoryRead=>({schemaVersion:1,status,snapshot,readOnly:true,executionAuthorized:false});
 if(dir===undefined||dir===null)return result('not-configured');
 try{
  privateDir(dir,projectRoot);const path=join(dir,fileName);if(!privateFile(path))return result('not-recorded');
  const snapshot=readSnapshot(path),age=+now-Date.parse(snapshot.checkedAt);
  if(!Number.isFinite(age)||age<0)return result('unavailable');
  if(snapshot.state!=='observed')return result(snapshot.state,snapshot);
  return result(age>staleMs?'stale':'fresh',snapshot);
 }catch{return result('unavailable');}
}
