import { ChangeDetectionStrategy, Component, DestroyRef, Injector, afterNextRender, computed, inject, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { timeout, type Subscription } from 'rxjs';
import { AgentControlPanel } from './agent-control-panel.component';
import { AgentAttention } from './agent-attention.component';
import { AgentQuestionInbox } from './agent-question-inbox.component';
import { AgentQuotaOverview } from './agent-quota-overview.component';
import { AgentContextObservation } from './agent-context-observation.component';
import { AgentCacheEfficiency } from './agent-cache-efficiency.component';
import { validSessionCache,type SessionCacheBreakdown } from './session-cache';
import { AgentSessionBudget } from './agent-session-budget.component';
import { SessionBudgetPreferences } from './session-budget-preferences';
import { TaskBudgetState } from './task-budget-state';
import { isLegacyOpenCodeSubtotal,sessionUsageState } from './session-budget';
import { AgentTaskUsage } from './agent-task-usage.component';
import { AgentDogfoodReport } from './agent-dogfood-report.component';
import { RelayHistory } from './relay-history.component';
import { panelStyles } from './panel-ui';
import { OBSERVED_TITLE_MAX_LENGTH, sanitizeObservedTitle } from './agent-title';

export const agentStates = {active:'Activo',idle:'Inactivo', 'waiting-for-human':'Requiere atención',paused:'Pausado',
  'stop-requested':'Parada solicitada',stopped:'Terminado',failed:'Fallido',unknown:'Desconocido',stale:'Desconectado'} as const;
type State = keyof typeof agentStates;
type Metric<T>={knownSubtotal:T|null;knownObservations:number;missingObservations:number};
type Stream={id:string;tokens:Metric<number>;estimatedCostUsd:Metric<string>;listPriceUsd:Metric<string>;balanceChargeUsd:Metric<string>;allowanceConsumptionUsd:Metric<string>;cacheBreakdown?:SessionCacheBreakdown};
type Binding={projectId:string;taskId:string;runId:string;attempt:number;roleId:string};
type Event={revision:number;at:string;state:State;kind:'registered'|'heartbeat'|'state-changed'|'milestone'|'evidence';referenceId:string|null};
export type AgentRow={instanceId:string;sessionId:string;agentId:string;adapter:string;adapterVersion:string;mode:'external'|'fixture';binding:Binding|null;model:string|null;
  observedRole?:string;observedTitle?:string;mcpUsageObserved?:boolean;parentSessionId?:string;
  observedWorkspace?:{folder:string;name?:string;version?:string};
  startedAt:string;heartbeatAt:string;lastActivityAt:string;executionStartedAt?:string;executionRef?:string;
  effectiveState:State;revision?:number;usage:Stream[]|null;events:Event[];readOnly:true};
type Source={instanceId:string;adapter:string;version:string;mode:'external'|'fixture';status:'observed'|'unknown'|'stale';observedAt:string|null;coverage?:{selected:number;unavailable:number};parentCoverage?:{candidates:number;observed:number;unavailable:number;omitted:number}};
export type AgentFeed={schemaVersion:1;checkedAt:string;status:'ok'|'partial'|'unavailable'|'not-configured';sources:Source[];sessions:AgentRow[];readOnly:true;interruptible?:string[];attention?:unknown;contextGatewayObservation?:unknown;nativeTapObservation?:unknown;linkedEvaluation?:unknown;quotaObservation?:unknown};
const obj=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const text=(v:unknown):v is string=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,129}$/.test(v);
const roleName=(v:unknown):v is string=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(v);
const titleName=(v:unknown):v is string=>typeof v==='string'&&v.length<=OBSERVED_TITLE_MAX_LENGTH*4&&sanitizeObservedTitle(v)===v;
const date=(v:unknown):v is string=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
const count=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0;
const state=(v:unknown):v is State=>typeof v==='string'&&Object.hasOwn(agentStates,v);
const mode=(v:unknown)=>v==='external'||v==='fixture';
const finiteMoney=(v:unknown)=>typeof v==='string'&&v.length<=64&&Number.isFinite(Number(v))&&Number(v)>=0&&String(Number(v))===v;
const metric=(v:unknown,check:(x:unknown)=>boolean)=>obj(v)&&count(v.knownObservations)&&count(v.missingObservations)&&
  (v.knownSubtotal===null?v.knownObservations===0:check(v.knownSubtotal)&&v.knownObservations>0);
const stream=(v:unknown)=>obj(v)&&text(v.id)&&metric(v.tokens,count)&&['estimatedCostUsd','listPriceUsd','balanceChargeUsd','allowanceConsumptionUsd'].every(k=>metric(v[k],finiteMoney))&&
  (v.cacheBreakdown===undefined||validSessionCache(v.cacheBreakdown)&&obj(v.tokens)&&count(v.tokens.knownObservations)&&count(v.tokens.missingObservations)&&
   v.cacheBreakdown.aggregate.observations===v.tokens.knownObservations+v.tokens.missingObservations);
const event=(v:unknown)=>obj(v)&&count(v.revision)&&date(v.at)&&state(v.state)&&['registered','heartbeat','state-changed','milestone','evidence'].includes(String(v.kind))&&(v.referenceId===null||text(v.referenceId));
const binding=(v:unknown)=>obj(v)&&['projectId','taskId','runId','roleId'].every(k=>text(v[k]))&&count(v.attempt)&&v.attempt>0;
const workspace=(v:unknown)=>obj(v)&&Object.keys(v).every(key=>['folder','name','version'].includes(key))&&
  typeof v.folder==='string'&&/^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,95}$/u.test(v.folder)&&
  (v.name===undefined||typeof v.name==='string'&&v.name.length<=128&&/^(?:@[a-z\d][a-z\d._-]*\/)?[a-z\d][a-z\d._-]*$/i.test(v.name))&&
  (v.version===undefined||typeof v.version==='string'&&v.version.length<=80&&/^\d+\.\d+\.\d+(?:-[a-z\d.-]+)?(?:\+[a-z\d.-]+)?$/i.test(v.version));
const row=(v:unknown)=>obj(v)&&['instanceId','sessionId','agentId','adapter','adapterVersion'].every(k=>text(v[k]))&&mode(v.mode)&&
  (v.binding===null||binding(v.binding))&&(v.model===null||text(v.model))&&
  (v.observedRole===undefined||roleName(v.observedRole))&&
  (v.observedTitle===undefined||titleName(v.observedTitle))&&
  (v.observedWorkspace===undefined||workspace(v.observedWorkspace))&&
  (v.mcpUsageObserved===undefined||typeof v.mcpUsageObserved==='boolean')&&
  (v.parentSessionId===undefined||text(v.parentSessionId)&&v.parentSessionId!==v.sessionId)&&date(v.startedAt)&&date(v.heartbeatAt)&&date(v.lastActivityAt)&&
  (v.executionStartedAt===undefined?v.executionRef===undefined:date(v.executionStartedAt)&&text(v.executionRef))&&
  state(v.effectiveState)&&v.readOnly===true&&(v.usage===null||Array.isArray(v.usage)&&v.usage.length<=16&&v.usage.every(stream)&&v.usage.every(u=>!u.cacheBreakdown||v.binding!==null&&u.cacheBreakdown.asOf<=String(v.heartbeatAt)))&&
  Array.isArray(v.events)&&v.events.length<=32&&v.events.every(event)&&
  (v.revision===undefined||count(v.revision)&&v.revision>0&&v.events.at(-1)?.revision===v.revision);
const parentCoverage=(v:unknown)=>obj(v)&&['candidates','observed','unavailable','omitted'].every(k=>count(v[k])&&v[k]<=64)&&
  Number(v.observed)+Number(v.unavailable)+Number(v.omitted)===Number(v.candidates);
const source=(v:unknown)=>obj(v)&&text(v.instanceId)&&text(v.adapter)&&text(v.version)&&mode(v.mode)&&
  ['observed','unknown','stale'].includes(String(v.status))&&(v.observedAt===null||date(v.observedAt))&&
  (v.coverage===undefined||obj(v.coverage)&&count(v.coverage.selected)&&v.coverage.selected>=1&&v.coverage.selected<=64&&
   count(v.coverage.unavailable)&&v.coverage.unavailable>=1&&v.coverage.unavailable<=v.coverage.selected)&&
  (v.parentCoverage===undefined||parentCoverage(v.parentCoverage));
function validFeed(v:unknown):v is AgentFeed{
  if(!obj(v)||v.schemaVersion!==1||v.readOnly!==true||!date(v.checkedAt)||!['ok','partial','unavailable','not-configured'].includes(String(v.status))||
    !Array.isArray(v.sources)||v.sources.length>16||!v.sources.every(source)||!Array.isArray(v.sessions)||v.sessions.length>1024||!v.sessions.every(row)||
    v.interruptible!==undefined&&(!Array.isArray(v.interruptible)||v.interruptible.length>8||!v.interruptible.every(id=>typeof id==='string'&&id.length<=160)))return false;
  const f=v as AgentFeed;
  const sources=new Map(f.sources.map(s=>[s.instanceId,s]));
  if(sources.size!==f.sources.length||new Set(f.sessions.map(s=>s.instanceId+':'+s.sessionId)).size!==f.sessions.length)return false;
  return f.sessions.every(s=>{const src=sources.get(s.instanceId);return src?.mode===s.mode&&src.adapter===s.adapter&&src.version===s.adapterVersion;});
}
const eventNames={registered:'Registro',heartbeat:'Heartbeat','state-changed':'Cambio de estado',milestone:'Hito',evidence:'Evidencia'};
export function eventsTruncated(events:readonly Event[]) {return events.length>0&&events[0]!.revision>1;}
const groups=[
  {title:'Requieren atención',states:['waiting-for-human','stop-requested']},
  {title:'En curso',states:['active'],alwaysVisible:true},
  {title:'Pausados',states:['paused']},
  {title:'Inactivos',states:['idle']},
  {title:'Terminados',states:['stopped','failed']},
  {title:'Sin conexión fiable',states:['stale','unknown']}
];
const key=(r:AgentRow)=>r.instanceId+':'+r.sessionId;
type InterruptTarget={key:string;agentId:string;taskId:string|null;ref:string;revision:number};
type InterruptReceipt=InterruptTarget&{state:'pending'|'confirmed'|'unconfirmed'|'rejected';message:string};

@Component({
  selector:'app-agent-console',providers:[SessionBudgetPreferences,TaskBudgetState],imports:[AgentQuestionInbox,AgentControlPanel,RelayHistory,AgentTaskUsage,AgentDogfoodReport,AgentSessionBudget,AgentAttention,AgentCacheEfficiency,AgentContextObservation,AgentQuotaOverview],changeDetection:ChangeDetectionStrategy.OnPush,
  templateUrl:'./agent-console.component.html',
  styleUrl:'./agent-console.component.css',
  styles:[panelStyles]
})
export class AgentConsole {
  private readonly http=inject(HttpClient);
  private readonly destroy=inject(DestroyRef);
  private readonly injector=inject(Injector);
  private readonly tokenFormat=new Intl.NumberFormat('es-ES');
  private timer:ReturnType<typeof setTimeout>|undefined;
  private request:Subscription|undefined;
  private interruptRequest:Subscription|undefined;
  private detailTrigger:HTMLButtonElement|undefined;
  private interruptFallback:HTMLButtonElement|undefined;
  private failures=0;
  private closed=false;
  readonly feed=signal<AgentFeed|null>(null);
  readonly loading=signal(false);
  readonly failed=signal(false);
  readonly query=signal('');
  readonly filter=signal('');
  readonly selected=signal<string|null>(null);
  readonly choice=signal<InterruptTarget|null>(null);
  readonly receipt=signal<InterruptReceipt|null>(null);
  readonly interrupting=signal(false);
  readonly labels=agentStates;
  readonly stateOptions=Object.keys(agentStates) as State[];
  readonly rowKey=key;
  readonly eventsTruncated=eventsTruncated;
  readonly filtered=computed(()=>{const q=this.query().trim().toLowerCase(), f=this.filter();return (this.feed()?.sessions??[]).filter(r=>
    (!f||r.effectiveState===f)&&(!q||[r.agentId,r.sessionId,r.binding?.taskId,r.binding?.projectId,r.binding?.roleId,r.observedRole,r.model].some(v=>v?.toLowerCase().includes(q))));});
  readonly sessionGroups=computed(()=>groups.map(group=>({...group,rows:this.filtered().filter(row=>group.states.includes(row.effectiveState))}))
    .filter(group=>group.rows.length>0 || group.alwaysVisible && (this.filter()===''||this.filter()==='active') && this.filtered().length>0));
  readonly relations=computed(()=>{
    const sessions=this.feed()?.sessions??[];
    const byKey=new Map<string,AgentRow>(sessions.map(row=>[key(row),row])), children=new Map<string,AgentRow[]>();
    for(const row of sessions){
      if(!row.parentSessionId)continue;
      const parentKey=row.instanceId+':'+row.parentSessionId, list=children.get(parentKey);
      if(list)list.push(row);else children.set(parentKey,[row]);
    }
    return {byKey,children};
  });
  readonly detail=computed(()=>this.filtered().find(r=>key(r)===this.selected())??null);
  readonly confirmable=computed(()=>{
    const target=this.choice();
    if(!target)return null;
    const row=this.feed()?.sessions.find(row=>key(row)===target.key&&row.executionRef===target.ref&&row.revision===target.revision);
    return row&&this.canInterrupt(row)?row:null;
  });
  readonly statusText=computed(()=>this.failed()?'No se pudo actualizar; conexión desconocida':!this.feed()?'Consultando registro…':
    ({ok:'Registro conectado',partial:'Algunas fuentes no disponibles',unavailable:'Fuentes no disponibles','not-configured':'Registro sin configurar'}[this.feed()!.status]));
  constructor(){
    this.destroy.onDestroy(()=>{this.closed=true;clearTimeout(this.timer);this.request?.unsubscribe();this.interruptRequest?.unsubscribe();});
    this.refresh();
  }
  refresh(){
    if(this.closed||this.loading())return;
    clearTimeout(this.timer);this.loading.set(true);
    this.request=this.http.get<unknown>('/api/agents').pipe(timeout(10_000)).subscribe({
      next:value=>{
        if(!validFeed(value)){this.failure();return;}
        this.feed.set(value);this.failed.set(false);this.failures=0;this.schedule();
      },error:()=>this.failure()
    });
  }
  private failure(){
    this.failed.set(true);this.failures++;
    this.feed.update(f=>f?{...f,status:'unavailable',sources:f.sources.map(s=>({...s,status:'unknown'})),sessions:f.sessions.map(s=>({...s,
      effectiveState:['failed','stopped'].includes(s.effectiveState)?s.effectiveState:'unknown',
      ...(s.mcpUsageObserved===undefined?{}:{mcpUsageObserved:false})}))}:null);
    this.schedule();
  }
  private schedule(){this.loading.set(false);if(!this.closed)this.timer=setTimeout(()=>this.refresh(),Math.min(60_000,15_000*2**this.failures));}
  clearFilters(input:HTMLInputElement){
    this.query.set('');
    this.filter.set('');
    input.focus();
  }
  toggleDetail(row:AgentRow, trigger:HTMLButtonElement, inspector:HTMLElement){
    if(this.selected()===key(row)){
      this.closeDetail();
      return;
    }
    this.detailTrigger=trigger;
    this.selected.set(key(row));
    afterNextRender(()=>inspector.focus(),{injector:this.injector});
  }
  closeDetail(){
    this.selected.set(null);
    this.detailTrigger?.focus();
    this.detailTrigger=undefined;
  }
  roleLabel(row:AgentRow){return row.binding?.roleId??row.observedRole??'Rol no observado';}
  titleLabel(row:AgentRow){return sanitizeObservedTitle(row.observedTitle)??'Título no observado';}
  projectLabel(row:AgentRow){return row.observedWorkspace?.name??row.observedWorkspace?.folder??'Proyecto no observado';}
  parentOf(row:AgentRow){return row.parentSessionId?this.relations().byKey.get(row.instanceId+':'+row.parentSessionId)??null:null;}
  childrenOf(row:AgentRow){return this.relations().children.get(key(row))??[];}
  relationshipSummary(row:AgentRow){
    const parts:string[]=[], parent=this.parentOf(row);
    if(row.parentSessionId)parts.push(parent?'Sesión padre: '+parent.agentId:'Sesión padre no observada');
    const count=this.childrenOf(row).length;
    if(count)parts.push(count===1?'1 sesión hija observada':count+' sesiones hijas observadas');
    return parts.join(' · ');
  }
  sourceLabel(s:Source['status']){return s==='observed'?'Observada':s==='stale'?'Caducada':'Desconocida';}
  time(v:string){return new Date(v).toLocaleString('es-ES');}
  eventLabel(k:Event['kind']){return eventNames[k];}
  formatMetric(m:Metric<string|number>){return m.knownSubtotal===null?'Desconocido':String(m.knownSubtotal)+' · '+m.knownObservations+' observadas, '+m.missingObservations+' sin datos';}
  usageLabel(row:AgentRow){
    const state=sessionUsageState(row,this.feed());
    return state==='fixture'?'Datos de simulación, no consumo real.':state==='unknown'||state==='stale'?'Datos históricos: no son consumo actual.':'Subtotales por stream; cobertura no certificada.';
  }
  tokenMetricLabel(stream:Stream){return isLegacyOpenCodeSubtotal(stream)?'Subtotal input + salida visible (no total)':'Tokens';}
  tokenSummary(row:AgentRow) {
    const usageState=sessionUsageState(row,this.feed());
    if(usageState==='unknown'||usageState==='stale')return 'Tokens actuales sin datos';
    if(!row.usage?.length)return 'Tokens sin datos';
    if(row.usage.length>1)return 'Tokens por fuente en detalle';
    const {knownSubtotal,missingObservations}=row.usage[0].tokens;
    if(knownSubtotal===null)return 'Tokens sin datos';
    if(isLegacyOpenCodeSubtotal(row.usage[0]))return this.tokenFormat.format(knownSubtotal)+' tokens · subtotal input + salida visible (no total)';
    return `${this.tokenFormat.format(knownSubtotal)} tokens${missingObservations?' · parcial':''}`;
  }
  elapsed(from:string,to:string){return Math.max(0,Math.floor((Date.parse(to)-Date.parse(from))/1000));}
  durationLabel(from:string,to:string) {
    const seconds=this.elapsed(from,to), minutes=Math.floor(seconds/60), hours=Math.floor(minutes/60);
    if(hours)return `${hours} h ${minutes%60} min`;
    if(minutes)return `${minutes} min ${seconds%60} s`;
    return `${seconds} s`;
  }
  activityEvents(row:AgentRow) {return row.events.filter(event=>event.kind!=='heartbeat').reverse();}
  activityAt(row:AgentRow) {
    return row.executionStartedAt && row.executionStartedAt>row.lastActivityAt ? row.executionStartedAt : row.lastActivityAt;
  }
  possiblyStalled(row:AgentRow) {
    return row.adapter==='opencode' && row.effectiveState==='active' && !!row.executionStartedAt &&
      this.elapsed(this.activityAt(row),row.heartbeatAt)>=90;
  }
  stateLabel(row:AgentRow) {
    if (this.possiblyStalled(row)) return 'Activo sin actividad reciente';
    return this.labels[row.effectiveState];
  }
  mcpUsageLabel(row:AgentRow) {
    if (row.mcpUsageObserved === undefined) return null;
    return row.mcpUsageObserved ? 'Uso de DI observado' : 'No verificado';
  }
  needsAttention(row:AgentRow) {
    return ['waiting-for-human','stop-requested','failed','stale','unknown'].includes(row.effectiveState)||this.possiblyStalled(row);
  }
  canInterrupt(row:AgentRow) {
    const receipt=this.receipt();
    return !this.failed() && row.effectiveState==='active' && !!row.executionRef && row.revision!==undefined && !!this.feed()?.interruptible?.includes(key(row)) &&
      !(receipt?.key===key(row)&&receipt.ref===row.executionRef);
  }
  askForInterrupt(row:AgentRow, dialog:HTMLDialogElement, fallback:HTMLButtonElement) {
    if(!this.canInterrupt(row)||this.interrupting()||dialog.open||!row.executionRef||row.revision===undefined)return;
    this.interruptFallback=fallback;
    this.choice.set({key:key(row),agentId:row.agentId,taskId:row.binding?.taskId??null,ref:row.executionRef,revision:row.revision});
    dialog.showModal();
  }
  resetConfirmation() {
    const fallback=this.interruptFallback;
    this.choice.set(null);
    this.interruptFallback=undefined;
    if(fallback?.isConnected&&fallback.ownerDocument.activeElement===fallback.ownerDocument.body)fallback.focus();
  }
  interruptStatus(row:AgentRow) {
    const receipt=this.receipt();
    if(receipt?.key!==key(row)||receipt.ref!==row.executionRef)return 'Solo observación';
    return {pending:'Interrupción solicitada',confirmed:'Interrupción confirmada',unconfirmed:'Sin confirmar',rejected:'No interrumpido'}[receipt.state];
  }
  confirmInterrupt(dialog:HTMLDialogElement) {
    const target=this.choice(), row=this.confirmable();
    if(!target||!row||!dialog.open||this.interrupting())return;
    this.interrupting.set(true);
    this.receipt.set({...target,state:'pending',message:'Solicitando interrupción…'});
    dialog.close();
    this.interruptFallback?.focus();
    const body = {instanceId:row.instanceId, sessionId:row.sessionId, executionRef:target.ref,revision:target.revision, confirmed:true};
    this.interruptRequest = this.http.post<{status:string}>('/api/agents/opencode/interrupt',body,{headers:{'X-DI-Operator-Action':'1'}})
      .pipe(timeout(10_000)).subscribe({
        next:result=>{
          if(result?.status==='interrupted')this.interruptFinished(target,'confirmed','OpenCode confirmó la interrupción y ya no reporta esa ejecución activa. No confirma el fin del proceso.');
          else if(result?.status==='not-interrupted')this.interruptFinished(target,'rejected','OpenCode no interrumpió la sesión.');
          else this.interruptFinished(target,'unconfirmed','Interrupción sin confirmar. Comprueba el estado antes de actuar.');
        },
        error:()=>this.interruptFinished(target,'unconfirmed','No se pudo confirmar la interrupción. Comprueba el estado antes de actuar.')
      });
  }
  private interruptFinished(target:InterruptTarget,state:InterruptReceipt['state'],message:string) {
    this.interrupting.set(false);
    this.receipt.set({...target,state,message});
    this.request?.unsubscribe();
    this.loading.set(false);
    this.refresh();
  }
}
