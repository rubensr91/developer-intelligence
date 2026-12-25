import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { catalogFixture } from './catalog-fixtures';
import { assertManualRole } from './catalog';
import { startLedger, applyLedgerTransition, type ExecutionLedgerV1, type LedgerOperationV1 } from './ledger';
import { canonicalDeliveryJson, deliveryDigest, policySnapshot, sealPlan } from './snapshots';

const action=z.enum(['pause','resume','cancel']);
type Action=z.infer<typeof action>;
const id=(prefix:string)=>z.string().regex(new RegExp('^'+prefix+'-[A-Z0-9][A-Z0-9_-]{0,62}$'));
const seq=z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const binding=z.strictObject({instanceId:id('INSTANCE'),sessionId:id('SESSION'),taskId:id('TASK'),runId:id('RUN'),attempt:seq,
  revision:seq,planDigest:z.string().regex(/^[a-f0-9]{64}$/),ledgerGeneration:seq});
const request=binding.extend({requestId:z.uuid(),action,confirmation:action}).refine(r=>r.action===r.confirmation);
type Receipt={requestId:string;action:Action;status:'acknowledged'|'unknown';checkedAt:string;simulated:true};
type State='active'|'paused'|'stopped'|'unknown';
const invalid=():never=>{throw new Error('Agent control action rejected');};
const same=(a:unknown,b:unknown)=>canonicalDeliveryJson(a)===canonicalDeliveryJson(b);
const opaque=(p:string)=>p+'-'+randomUUID().replace(/-/g,'').toUpperCase();
const maximum={requests:0,tokens:0,costMicroUsd:0,wallMs:300_000};
const noOp={kind:'none'} as const;
const operator={channel:'local-operator',actorId:'ACTOR-3'} as const;
const supervisor={channel:'local-supervisor',actorId:'ACTOR-4'} as const;

// Completely inert simulated controller. No child_process, OS signal,
// process discovery, remote client, command string or model. The real ledger
// is exercised only against an explicitly synthetic plan/attempt.
export class ControlFixture{
  private readonly fixture=catalogFixture('backend');
  private readonly bundle;
  private ledger:ExecutionLedgerV1;
  private readonly started:Date;
  private connected=true;
  private dropAck=false;
  private stopProof:{root:boolean;descendants:boolean}={root:true,descendants:true};
  private observed:State='active';
  private revision=1;
  private pending:{action:Action;requestId:string;due:number;deadline:number}|null=null;
  private lastReceipt:Receipt|null=null;
  private readonly receipts=new Map<string,{digest:string;value:Receipt}>();
  readonly instanceId=opaque('INSTANCE');
  readonly sessionId=opaque('SESSION');
  readonly runId=opaque('RUN');
  private readonly audit:Array<{requestId:string;action:Action;status:'acknowledged'|'unknown';at:string}>=[];
  constructor(private readonly clock:()=>Date=()=>new Date()){
    this.started=clock();
    const f=this.fixture,budget={...f.policy.budget,maxTaskWallMs:600_000,maxAttemptWallMs:600_000,
      expiresAt:new Date(this.started.getTime()+600_000).toISOString()};
    const policy={...f.policy,budget};
    this.bundle=sealPlan(f.spec,policy,{...f.preimage,budget,policy:{...f.preimage.policy,digest:policySnapshot(policy).digest}});
    this.ledger=startLedger(this.bundle);
    this.transition({kind:'approve-plan',...operator,approvalId:'APPROVAL-FIXTURE',approvalDigest:deliveryDigest('evidence',{simulation:'local-control-fixture'})});
    this.transition({kind:'reserve-attempt',...operator,runId:this.runId,attempt:1,reservationRef:'REF-FIXTURE-RESERVE',
      dispatchAuthorizationRef:'REF-FIXTURE-DISPATCH',implementerActorId:'ACTOR-0'},
      {kind:'reserve',reservationRef:'REF-FIXTURE-RESERVE',expectedGeneration:0,maximum});
    this.transition({kind:'dispatch-manual',...operator,runId:this.runId,reservationRef:'REF-FIXTURE-RESERVE'},
      {kind:'dispatch',reservationRef:'REF-FIXTURE-RESERVE',generation:1});
  }
  private transition(fields:Record<string,unknown>,op:LedgerOperationV1=noOp){
    const s=this.ledger.execution,b=s.binding;
    const event={schemaVersion:1,id:opaque('EVENT'),taskId:b.taskId,projectId:b.projectId,specDigest:b.specDigest,planDigest:b.planDigest,
      policyDigest:b.policyDigest,sequence:s.stateVersion+1,expectedStateVersion:s.stateVersion,previousEventDigest:s.lastEventDigest,
      at:new Date(Math.max(this.clock().getTime(),s.lastAt?Date.parse(s.lastAt):0)).toISOString(),...fields};
    this.ledger=applyLedgerTransition(this.ledger,event,op,this.bundle);
  }
  private identity():z.infer<typeof binding>{return {instanceId:this.instanceId,sessionId:this.sessionId,taskId:this.bundle.plan.taskId,runId:this.runId,
    attempt:1,revision:this.revision,planDigest:this.bundle.plan.planDigest,ledgerGeneration:this.ledger.generation};}
  // Test-only fault injection, never exposed through the HTTP API.
  setConnected(value:boolean){this.connected=value;}
  loseNextAck(){this.dropAck=true;}
  setMockStopProof(root:boolean,descendants:boolean){this.stopProof={root,descendants};}
  private unknown(){
    if(this.observed==='unknown'||this.observed==='stopped')return;
    if(this.ledger.activeReservationRef){
      assertManualRole(this.bundle,this.fixture.catalog,this.fixture.roster,{actorId:supervisor.actorId,roleId:'ROLE-SUPERVISOR',action:'record-stop'});
      this.transition({kind:'mark-unknown',...supervisor,runId:this.runId,reason:'uncertain'},
        {kind:'observe-unknown',reservationRef:this.ledger.activeReservationRef,generation:this.ledger.generation,
          observed:{requests:null,tokens:null,costMicroUsd:null,wallMs:null}});
    }
    this.observed='unknown';this.pending=null;this.revision++;
  }
  private observe(){
    if(this.observed==='unknown'||this.observed==='stopped')return;
    const now=this.clock().getTime();
    const lease=this.ledger.reservations.find(r=>r.ref===this.ledger.activeReservationRef);
    if(!this.connected||!lease||now<Date.parse(this.ledger.execution.lastAt??this.started.toISOString())||now>=Date.parse(lease.expiresAt)||now>=Date.parse(this.bundle.plan.budget.expiresAt)){this.unknown();return;}
    const p=this.pending;if(!p)return;
    if(now>=p.deadline){this.unknown();return;}
    if(now<p.due)return;
    if(p.action==='cancel'){
      // Synthetic root AND descendants proof. An ACK alone is not enough.
      if(!this.stopProof.root||!this.stopProof.descendants)return;
      assertManualRole(this.bundle,this.fixture.catalog,this.fixture.roster,{actorId:supervisor.actorId,roleId:'ROLE-SUPERVISOR',action:'record-stop'});
      const ref=this.ledger.activeReservationRef;if(!ref)return invalid();
      this.transition({kind:'confirm-stop',...supervisor,runId:this.runId,terminationRef:'REF-FIXTURE-ROOT-AND-DESCENDANTS',settlementRef:'REF-FIXTURE-SETTLE'},
        {kind:'settle',reservationRef:ref,generation:this.ledger.generation,settlementRef:'REF-FIXTURE-SETTLE',
          actual:{requests:0,tokens:0,costMicroUsd:0,wallMs:Math.max(0,now-Date.parse(lease.reservedAt))}});
      this.observed='stopped';
    }else{
      // Pausing/resuming only changes the mock observation. It neither
      // reserves a new attempt nor bypasses the existing ledger/plan.
      if(this.ledger.execution.phase!=='dispatched_manually'||!this.ledger.activeReservationRef||!this.ledger.execution.planApproval)return this.unknown();
      this.observed=p.action==='pause'?'paused':'active';
    }
    this.pending=null;this.revision++;
  }
  private available():Action[]{
    if(this.pending||!this.connected||this.ledger.execution.phase!=='dispatched_manually'||!this.ledger.activeReservationRef||
      !this.ledger.execution.planApproval||this.ledger.overrun)return [];
    return this.observed==='active'?['pause','cancel']:this.observed==='paused'?['resume','cancel']:[];
  }
  snapshot(writable:boolean){
    this.observe();
    return {binding:this.identity(),mode:'fixture' as const,source:'local-control-fixture',capabilities:['pause','resume','cancel'] as Action[],capabilityProof:'synthetic-only',
      available:writable?this.available():[],observedState:this.observed,pendingAction:this.pending?.action??null,receipt:this.lastReceipt,
      ledger:{phase:this.ledger.execution.phase,reservationRetained:this.ledger.activeReservationRef!==null,retainedWallMs:this.ledger.retained.wallMs,
        attempts:this.ledger.execution.attempts.length,generation:this.ledger.generation,executionAuthorized:false},
      audit:structuredClone(this.audit),checkedAt:this.clock().toISOString(),executionAuthorized:false};
  }
  act(value:unknown){
    const r=request.parse(value),digest=deliveryDigest('evidence',{fixtureControl:r});
    const old=this.receipts.get(r.requestId);
    if(old){if(old.digest!==digest)return invalid();return old.value;}
    if(this.receipts.size>=32)return invalid();
    this.observe();
    const b={instanceId:r.instanceId,sessionId:r.sessionId,taskId:r.taskId,runId:r.runId,attempt:r.attempt,revision:r.revision,planDigest:r.planDigest,ledgerGeneration:r.ledgerGeneration};
    if(!same(b,this.identity())||!this.available().includes(r.action))return invalid();
    assertManualRole(this.bundle,this.fixture.catalog,this.fixture.roster,{actorId:operator.actorId,roleId:'ROLE-OPERATOR',action:'record-local-decision'});
    if(r.action==='cancel')this.transition({kind:'request-cancel',...operator,reason:'operator-stop'});
    const t=this.clock(),receipt:Receipt={requestId:r.requestId,action:r.action,status:this.dropAck?'unknown':'acknowledged',checkedAt:t.toISOString(),simulated:true};
    this.dropAck=false;this.lastReceipt=receipt;this.audit.push({requestId:r.requestId,action:r.action,status:receipt.status,at:receipt.checkedAt});
    this.receipts.set(r.requestId,{digest,value:receipt});this.revision++;
    if(receipt.status==='unknown'){this.unknown();return receipt;}
    this.pending={action:r.action,requestId:r.requestId,due:t.getTime()+1000,deadline:t.getTime()+5000};
    return receipt;
  }
}
export class AgentControl{
  constructor(private readonly fixture:ControlFixture|null,private readonly writable:boolean,private readonly clock:()=>Date=()=>new Date()){}
  snapshot(){return {schemaVersion:1,mode:this.fixture?'fixture':'not-configured',session:this.fixture?.snapshot(this.writable)??null,
    checkedAt:this.clock().toISOString(),executionAuthorized:false};}
  request(value:unknown){if(!this.fixture||!this.writable)return invalid();return this.fixture.act(value);}
}
