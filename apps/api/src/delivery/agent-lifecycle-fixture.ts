import { z } from 'zod';
import { canonicalDeliveryJson, decodeDeliveryJson } from './snapshots';
import { AgentLifecycleProjection, LifecycleConfigurationSchema, LifecycleEventSchema, LifecycleReconciliationSchema,
  lifecycleEventCapability,type LifecycleCapability,type LifecycleConfiguration } from './agent-lifecycle';

// Normalized synthetic NDJSON fixture only. This is intentionally NOT an
// OpenCode/Codex/ACP wire parser, SDK, network client or engine capability probe.
export const LIFECYCLE_FIXTURE_MAX_FRAME_BYTES=4096;
export const LIFECYCLE_FIXTURE_MAX_CHUNK_BYTES=64*1024;
export const LIFECYCLE_FIXTURE_MAX_FRAMES_PER_CHUNK=16;
const supportedConfiguration=LifecycleConfigurationSchema.refine(v=>v.stream.mode==='fixture'&&v.stream.adapter==='fixture'&&v.stream.adapterVersion==='1');
const frameSchema=z.discriminatedUnion('kind',[
  z.strictObject({schemaVersion:z.literal(1),kind:z.literal('hello'),configuration:supportedConfiguration}),
  z.strictObject({schemaVersion:z.literal(1),kind:z.literal('event'),record:LifecycleEventSchema}),
  z.strictObject({schemaVersion:z.literal(1),kind:z.literal('snapshot'),record:LifecycleReconciliationSchema})
]);
const same=(a:unknown,b:unknown)=>canonicalDeliveryJson(a)===canonicalDeliveryJson(b);
const obj=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
type Outcome='hello-accepted'|'applied'|'duplicate'|'reconciled'|'reconciliation-required';
type Fault='invalid-frame'|'unsupported-version'|'identity-mismatch'|'hello-required'|'unexpected-hello'|'overflow'|'incomplete-frame';
type Framing='awaiting-hello'|'ready'|'closed'|'fault';

export class LifecycleMetadataFixture {
  private readonly config:LifecycleConfiguration;
  private readonly projection:AgentLifecycleProjection;
  private readonly proof=new Set<LifecycleCapability>();
  private pending=Buffer.alloc(0);
  private framing:Framing='awaiting-hello';
  private framingFault:Fault|null=null;
  constructor(input:unknown){
    const parsed=supportedConfiguration.safeParse(input);
    if(!parsed.success)throw new Error('Unsupported lifecycle metadata fixture');
    this.config=parsed.data;this.projection=new AgentLifecycleProjection(this.config);
  }
  private clearPending(){this.pending.fill(0);this.pending=Buffer.alloc(0);}
  private fail(reason:Fault,outcomes:Outcome[]=[]){
    this.clearPending();this.framing='fault';this.framingFault=reason;
    this.projection.markLoss(reason==='overflow'||reason==='incomplete-frame'?reason:'invalid-frame');
    return {status:'fault' as const,fault:reason,outcomes};
  }
  private frame(bytes:Uint8Array):Outcome|Fault {
    let raw:unknown;
    try{raw=decodeDeliveryJson(bytes);}catch{return 'invalid-frame';}
    if(!obj(raw))return 'invalid-frame';
    if(raw.schemaVersion!==1)return 'unsupported-version';
    // Recognize a rejected version without returning any untrusted string.
    if(raw.kind==='hello'&&obj(raw.configuration)&&obj(raw.configuration.stream)&&raw.configuration.stream.adapterVersion!=='1')return 'unsupported-version';
    if((raw.kind==='event'||raw.kind==='snapshot')&&obj(raw.record)&&raw.record.schemaVersion!==1)return 'unsupported-version';
    const parsed=frameSchema.safeParse(raw);
    if(!parsed.success)return 'invalid-frame';
    const frame=parsed.data;
    if(frame.kind==='hello'){
      if(this.framing!=='awaiting-hello')return 'unexpected-hello';
      if(!same(frame.configuration,this.config))return 'identity-mismatch';
      this.framing='ready';return 'hello-accepted';
    }
    if(this.framing!=='ready')return 'hello-required';
    if(frame.record.stream.adapterVersion!==this.config.stream.adapterVersion)return 'unsupported-version';
    if(!same(frame.record.stream,this.config.stream))return 'identity-mismatch';
    if(frame.kind==='event'){
      const outcome=this.projection.ingest(frame.record);
      if(outcome==='applied')this.proof.add(lifecycleEventCapability(frame.record.event));
      return outcome;
    }
    const outcome=this.projection.reconcile(frame.record);
    if(outcome==='reconciled'){
      this.proof.add('lifecycle');
      if(frame.record.cumulative)this.proof.add('usage');
    }
    return outcome;
  }
  push(chunk:unknown){
    if(this.framing==='closed'||this.framing==='fault')return {status:'not-connected' as const,outcomes:[] as Outcome[]};
    if(!(chunk instanceof Uint8Array))return this.fail('invalid-frame');
    if(chunk.byteLength>LIFECYCLE_FIXTURE_MAX_CHUNK_BYTES)return this.fail('overflow');
    // Copy bounded bytes before parsing. No raw bytes are returned, logged or
    // retained beyond the single bounded unfinished line. Check all chunk
    // lengths/counts before applying any complete frame in this chunk.
    const data=Buffer.concat([this.pending,Buffer.from(chunk)]);
    this.clearPending();
    const lines:Array<{from:number;to:number}>=[];
    let from=0;
    try{
      for(let pos=0;pos<data.length;pos++){
        if(data[pos]!==10)continue;
        if(pos-from>LIFECYCLE_FIXTURE_MAX_FRAME_BYTES||lines.length>=LIFECYCLE_FIXTURE_MAX_FRAMES_PER_CHUNK)return this.fail('overflow');
        lines.push({from,to:pos});from=pos+1;
      }
      if(data.length-from>LIFECYCLE_FIXTURE_MAX_FRAME_BYTES)return this.fail('overflow');
      const outcomes:Outcome[]=[];
      for(const line of lines){
        const result=this.frame(data.subarray(line.from,line.to));
        if(result==='hello-accepted'||result==='applied'||result==='duplicate'||result==='reconciled'||result==='reconciliation-required')outcomes.push(result);
        else return this.fail(result,outcomes);
      }
      this.pending=Buffer.from(data.subarray(from));
      return {status:'accepted' as const,outcomes};
    }finally{data.fill(0);}
  }
  disconnect(){
    if(this.framing==='closed'||this.framing==='fault')return;
    if(this.pending.length){this.fail('incomplete-frame');return;}
    this.clearPending();this.framing='closed';this.projection.markLoss('disconnect');
  }
  reconnect():boolean {
    if(this.framing!=='closed'&&this.framing!=='fault')return false;
    this.clearPending();this.framing='awaiting-hello';this.framingFault=null;
    // The historical projection remains unknown until an explicit fresh
    // snapshot reconciles it. A new hello by itself proves no lifecycle state.
    return true;
  }
  snapshot(){
    return structuredClone({schemaVersion:1,mode:'fixture' as const,contract:'normalized-lifecycle-fixture-v1' as const,
      framing:this.framing,framingFault:this.framingFault,pendingBytes:this.pending.length,
      declaredCapabilities:this.config.capabilities,proofScope:'fixture-history-only' as const,fixtureProvenCapabilities:this.config.capabilities.filter(c=>this.proof.has(c)),
      engineVerified:false,executionAuthorized:false,readOnly:true,projection:this.projection.snapshot()});
  }
}
