import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { z } from 'zod';
import { canonicalDeliveryJson, decodeDeliveryJson, deliveryDigest } from './snapshots';
import type { AgentRegistry } from './agent-registry';

const id=(prefix:string)=>z.string().regex(new RegExp('^'+prefix+'-[A-Z0-9][A-Z0-9_-]{0,62}$'));
const seq=z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const utc=z.string().refine(v=>Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v);
const safeText=(v:string)=>[...v].every(c=>{const n=c.codePointAt(0)!;return n>=32&&!(n>=127&&n<=159)&&!(n>=0x202a&&n<=0x202e)&&!(n>=0x2066&&n<=0x2069);});
const plain=(max:number)=>z.string().min(1).max(max).refine(v=>v.trim()===v&&safeText(v));
const option=z.strictObject({id:id('OPTION'),label:plain(80)});
export const AgentQuestionSchema=z.strictObject({id:id('QUESTION'),revision:seq,kind:z.enum(['ordinary','permission']),
  prompt:plain(280),options:z.array(option).max(6),allowText:z.boolean(),createdAt:utc,expiresAt:utc,
  state:z.enum(['pending','answered','denied','unknown'])}).superRefine((q,ctx)=>{
  const bad=()=>ctx.addIssue({code:'custom',message:'Invalid question'});
  if(q.expiresAt<=q.createdAt||Date.parse(q.expiresAt)-Date.parse(q.createdAt)>3_600_000||
    new Set(q.options.map(o=>o.id)).size!==q.options.length||(!q.allowText&&!q.options.length))bad();
  if(q.kind==='permission'&&(q.allowText||q.options.length!==1||q.options[0]?.id!=='OPTION-DENY'))bad();
});
export type AgentQuestion=z.infer<typeof AgentQuestionSchema>;
const binding=z.strictObject({instanceId:id('INSTANCE'),sessionId:id('SESSION'),taskId:id('TASK'),runId:id('RUN'),attempt:seq,sessionRevision:seq});
const answer=binding.extend({requestId:z.uuid(),questionId:id('QUESTION'),revision:seq,choiceId:id('OPTION').nullable(),text:plain(500).nullable(),
  confirmation:z.enum(['answer-question','deny-permission'])}).refine(a=>(a.choiceId===null)!==(a.text===null));
type Answer=z.infer<typeof answer>;
type Binding=z.infer<typeof binding>;
type Receipt={requestId:string;questionId:string;revision:number;state:'acknowledged'|'unknown';checkedAt:string;simulated:true};
type FixtureRow={binding:Binding;question:AgentQuestion;connected:boolean;receipt:Receipt|null};
const invalid=():never=>{throw new Error('Question action rejected');};
const same=(a:unknown,b:unknown)=>canonicalDeliveryJson(a)===canonicalDeliveryJson(b);
const opaque=(p:string)=>p+'-'+randomUUID().replace(/-/g,'').toUpperCase();
const expiry=(now:Date)=>new Date(now.getTime()+600_000).toISOString();

export class QuestionFixture {
  readonly instanceId=opaque('INSTANCE');
  private connected=true;
  private loseAck=false;
  private followUp=false;
  private readonly rows:FixtureRow[];
  constructor(private readonly clock:()=>Date=()=>new Date()){
    const make=(kind:'ordinary'|'permission'):FixtureRow=>{
      const t=clock();
      return {binding:{instanceId:this.instanceId,sessionId:opaque('SESSION'),taskId:'TASK-DEMO',runId:opaque('RUN'),attempt:1,sessionRevision:1},
        question:{id:opaque('QUESTION'),revision:1,kind,prompt:kind==='ordinary'?'Simulación: ¿qué caso de prueba debería revisar primero?':'Simulación: solicitud de ampliación de permisos. No se puede aprobar desde esta bandeja.',
          options:kind==='ordinary'?[{id:'OPTION-API',label:'Contrato API'},{id:'OPTION-UI',label:'Interfaz'}]:[{id:'OPTION-DENY',label:'Denegar solicitud'}],
          allowText:kind==='ordinary',createdAt:t.toISOString(),expiresAt:expiry(t),state:'pending'},connected:true,receipt:null};
    };
    this.rows=[make('ordinary'),make('permission')];
  }
  snapshot(){return this.rows.map(r=>({...structuredClone(r),connected:this.connected&&r.connected}));}
  // Test-only fault controls; never exposed as API routes.
  setConnected(value:boolean){this.connected=value;}
  loseNextAck(){this.loseAck=true;}
  deliver(a:Answer):Receipt {
    const row=this.rows.find(r=>r.question.id===a.questionId);
    if(!row||!this.connected||!row.connected||row.question.state!=='pending'||row.question.revision!==a.revision||
      row.binding.sessionRevision!==a.sessionRevision||row.binding.instanceId!==a.instanceId||row.binding.sessionId!==a.sessionId||row.binding.taskId!==a.taskId||row.binding.runId!==a.runId||row.binding.attempt!==a.attempt||this.clock().toISOString()>=row.question.expiresAt)return invalid();
    const receipt:Receipt={requestId:a.requestId,questionId:a.questionId,revision:a.revision,state:this.loseAck?'unknown':'acknowledged',checkedAt:this.clock().toISOString(),simulated:true};
    this.loseAck=false;
    row.receipt=receipt;
    row.question={...row.question,state:receipt.state==='unknown'?'unknown':row.question.kind==='permission'?'denied':'answered'};
    if(receipt.state==='acknowledged'&&row.question.kind==='ordinary'&&!this.followUp){
      this.followUp=true;
      const t=this.clock();
      this.rows.push({binding:{...row.binding,sessionRevision:row.binding.sessionRevision+1},question:{id:opaque('QUESTION'),revision:1,kind:'ordinary',
        prompt:'Simulación: ¿quieres revisar otro caso de prueba?',options:[{id:'OPTION-YES',label:'Sí'},{id:'OPTION-NO',label:'No'}],
        allowText:false,createdAt:t.toISOString(),expiresAt:expiry(t),state:'pending'},connected:true,receipt:null});
    }
    return receipt;
  }
}
export class AgentInteraction {
  private readonly requests=new Map<string,{digest:string;receipt:Receipt}>();
  constructor(private readonly registry:AgentRegistry,private readonly fixture:QuestionFixture|null,private readonly writable:boolean,private readonly clock:()=>Date=()=>new Date()){}
  snapshot(){
    const now=this.clock().toISOString();
    const external=this.registry.snapshot().sessions.flatMap(s=>s.binding?(s.questions??[]).map(q=>({
      binding:{instanceId:s.instanceId,sessionId:s.sessionId,taskId:s.binding!.taskId,runId:s.binding!.runId,attempt:s.binding!.attempt,sessionRevision:s.revision},
      question:q,source:s.adapter,mode:s.mode,canRespond:false,receipt:null,displayState:q.state==='pending'?
        now>=q.expiresAt?'expired':s.effectiveState==='stale'||s.effectiveState==='unknown'?'unknown':'pending':q.state
    })):[]);
    const demo=(this.fixture?.snapshot()??[]).map(r=>{
      const displayState=r.question.state==='pending'?now>=r.question.expiresAt?'expired':!r.connected?'unknown':'pending':r.question.state;
      return {...r,source:'local-question-fixture',mode:'fixture' as const,canRespond:this.writable&&displayState==='pending',displayState};
    });
    return {schemaVersion:1,checkedAt:now,mode:this.fixture?'fixture':external.length?'read-only':'not-configured',questions:[...external,...demo],
      executionAuthorized:false};
  }
  respond(value:unknown){
    if(!this.fixture||!this.writable)return invalid();
    const a=answer.parse(value),digest=deliveryDigest('evidence',{questionAnswer:a});
    const old=this.requests.get(a.requestId);
    if(old){if(old.digest!==digest)return invalid();return old.receipt;}
    if(this.requests.size>=64)return invalid();
    const row=this.fixture.snapshot().find(r=>r.question.id===a.questionId);
    const b={instanceId:a.instanceId,sessionId:a.sessionId,taskId:a.taskId,runId:a.runId,attempt:a.attempt,sessionRevision:a.sessionRevision};
    if(!row||!row.connected||!same(row.binding,b)||row.question.revision!==a.revision||row.question.state!=='pending'||this.clock().toISOString()>=row.question.expiresAt)return invalid();
    const q=row.question;
    if(q.kind==='permission'){
      if(a.confirmation!=='deny-permission'||a.choiceId!=='OPTION-DENY'||a.text!==null)return invalid();
    }else if(a.confirmation!=='answer-question'||(a.choiceId===null?!q.allowText:!q.options.some(o=>o.id===a.choiceId)))return invalid();
    // Synchronous fixture adapter; exact request ID is retained with receipt.
    // No answer contents, automatic retries, external dispatch or real permission grants.
    const receipt=this.fixture.deliver(a);
    this.requests.set(a.requestId,{digest,receipt});
    return receipt;
  }
}
export async function readAgentAction(req:IncomingMessage):Promise<unknown>{
  const chunks:Buffer[]=[];let size=0;
  // The guard requires a bounded non-chunked Content-Length and authentication.
  // Read only the fixed route's body; other controllers remain body-parser-free.
  const timer=setTimeout(()=>req.destroy(),5000);
  try{
    for await(const chunk of req){const bytes=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);size+=bytes.length;if(size>4096)return invalid();chunks.push(bytes);}
    if(size!==Number(req.headers['content-length'])||size===0)return invalid();
    return decodeDeliveryJson(Buffer.concat(chunks));
  }finally{clearTimeout(timer);}
}
