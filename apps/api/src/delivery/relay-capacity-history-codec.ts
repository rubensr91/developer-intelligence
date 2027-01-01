import { createHash } from 'node:crypto';
import { z } from 'zod';
import { canonicalDeliveryJson, decodeDeliveryJson } from './snapshots';
import { RELAY_CAPACITY_HISTORY_LIMIT } from './relay';
import { capacityConversationHistorySchema, relayConversationEntrySchema, type CapacityConversationHistory } from './relay-conversation-history';

// Separate candidate encoding. No increase to the V1 history store, generic
// JSON parser, transport, or operational permissions.
export const CAPACITY_HISTORY_CODEC = Object.freeze({
 schemaVersion:2,chunkSize:64,maxChunks:Math.ceil(RELAY_CAPACITY_HISTORY_LIMIT/64),
 maxChunkBytes:256*1024,maxManifestBytes:8192,maxTotalBytes:4*1024*1024,
} as const);
const l=CAPACITY_HISTORY_CODEC;
const invalid=():never=>{throw new Error('Invalid candidate conversation history');};
const hash=z.string().regex(/^[a-f0-9]{64}$/);
const utc=z.string().refine(v=>Number.isFinite(Date.parse(v))&&new Date(Date.parse(v)).toISOString()===v);
const count=z.number().int().min(0).max(RELAY_CAPACITY_HISTORY_LIMIT);
const descriptor=z.strictObject({index:z.number().int().min(0).max(l.maxChunks-1),count:z.number().int().min(1).max(l.chunkSize),
 bytes:z.number().int().min(1).max(l.maxChunkBytes),sha256:hash});
const manifestSchema=z.strictObject({schemaVersion:z.literal(2),mode:z.literal('candidate-conversation-history-chunks'),checkedAt:utc,
 historyLimit:z.literal(RELAY_CAPACITY_HISTORY_LIMIT),ignored:count,entryCount:count,chunks:z.array(descriptor).max(l.maxChunks),
 readOnly:z.literal(true),providerIdentityVerified:z.literal(false),stableSnapshotVerified:z.literal(false),executionAuthorized:z.literal(false)}).refine(m=>
 m.entryCount+m.ignored<=m.historyLimit&&m.chunks.length===Math.ceil(m.entryCount/l.chunkSize)&&
 m.chunks.every((c,i)=>c.index===i&&c.count===Math.min(l.chunkSize,m.entryCount-i*l.chunkSize)));
const chunkSchema=z.strictObject({schemaVersion:z.literal(2),index:z.number().int().min(0).max(l.maxChunks-1),
 entries:z.array(relayConversationEntrySchema).min(1).max(l.chunkSize)});
const digest=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
const canonical=(value:unknown)=>Buffer.from(canonicalDeliveryJson(value),'utf8');

export interface CapacityConversationHistoryBytes {
 readonly manifest:Uint8Array;
 readonly manifestSha256:string;
 readonly chunks:readonly Uint8Array[];
}

/** Encode only a bounded, privacy-filtered projection. Hashes detect inconsistent
 * bytes relative to the expected descriptor, not authenticated provider data. */
export function encodeCapacityConversationHistory(input:unknown):CapacityConversationHistoryBytes {
 if(!input||typeof input!=='object')return invalid();
 const entries=Object.getOwnPropertyDescriptor(input,'entries');
 if(!entries||!('value' in entries)||!Array.isArray(entries.value)||entries.value.length>RELAY_CAPACITY_HISTORY_LIMIT)return invalid();
 const p=capacityConversationHistorySchema.parse(input);
 const chunks:Buffer[]=[];
 const descriptors:z.infer<typeof descriptor>[]=[];
 for(let offset=0;offset<p.entries.length;offset+=l.chunkSize){
  const rows=p.entries.slice(offset,offset+l.chunkSize),index=chunks.length;
  const bytes=canonical({schemaVersion:2,index,entries:rows});
  if(bytes.byteLength>l.maxChunkBytes)return invalid();
  chunks.push(bytes);descriptors.push({index,count:rows.length,bytes:bytes.byteLength,sha256:digest(bytes)});
 }
 const m=manifestSchema.parse({schemaVersion:2,mode:'candidate-conversation-history-chunks',checkedAt:p.checkedAt,
  historyLimit:p.historyLimit,ignored:p.ignored,entryCount:p.entries.length,chunks:descriptors,readOnly:true,
  providerIdentityVerified:false,stableSnapshotVerified:false,executionAuthorized:false});
 const manifest=canonical(m);
 if(manifest.byteLength>l.maxManifestBytes||chunks.reduce((n,c)=>n+c.byteLength,manifest.byteLength)>l.maxTotalBytes)return invalid();
 return {manifest,manifestSha256:digest(manifest),chunks};
}

/** The expected digest must come from the caller's selected immutable
 * generation. This does not establish that the generation is authentic,
 * current or authorized. Validate links across all chunks, not in isolation. */
export function decodeCapacityConversationHistory(manifest:Uint8Array,chunks:readonly Uint8Array[],expectedManifestSha256:string):CapacityConversationHistory {
 if(!(manifest instanceof Uint8Array)||manifest.byteLength>l.maxManifestBytes||!hash.safeParse(expectedManifestSha256).success||
  !Array.isArray(chunks)||chunks.length>l.maxChunks)return invalid();
 const manifestBytes=Buffer.from(manifest);
 if(digest(manifestBytes)!==expectedManifestSha256)return invalid();
 const m=manifestSchema.parse(decodeDeliveryJson(manifestBytes,l.maxManifestBytes));
 if(!canonical(m).equals(manifestBytes)||chunks.length!==m.chunks.length)return invalid();
 let total=manifest.byteLength;
 const entries:CapacityConversationHistory['entries']=[];
 for(const [i,d] of m.chunks.entries()){
  const raw=chunks[i];
  if(!(raw instanceof Uint8Array)||raw.byteLength!==d.bytes||raw.byteLength>l.maxChunkBytes||
   (total+=raw.byteLength)>l.maxTotalBytes)return invalid();
  const bytes=Buffer.from(raw);
  if(digest(bytes)!==d.sha256)return invalid();
  const c=chunkSchema.parse(decodeDeliveryJson(bytes,l.maxChunkBytes));
  if(c.index!==i||c.entries.length!==d.count||!canonical(c).equals(bytes))return invalid();
  entries.push(...c.entries);
 }
 if(entries.length!==m.entryCount)return invalid();
 return capacityConversationHistorySchema.parse({schemaVersion:2,source:'candidate-history-projection',checkedAt:m.checkedAt,
  ignored:m.ignored,historyLimit:m.historyLimit,entries,readOnly:true,providerIdentityVerified:false,stableSnapshotVerified:false,executionAuthorized:false});
}
