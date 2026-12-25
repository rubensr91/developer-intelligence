import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { timeout, type Subscription } from 'rxjs';
import { AgentControlPanel } from './agent-control-panel.component';
import { AgentQuestionInbox } from './agent-question-inbox.component';
import { panelStyles } from './panel-ui';

export const agentStates = {active:'Activo',idle:'En espera', 'waiting-for-human':'Requiere atención',paused:'Pausado',
  'stop-requested':'Parada solicitada',stopped:'Terminado',failed:'Fallido',unknown:'Desconocido',stale:'Desconectado'} as const;
type State = keyof typeof agentStates;
type Metric<T>={knownSubtotal:T|null;knownObservations:number;missingObservations:number};
type Stream={id:string;tokens:Metric<number>;estimatedCostUsd:Metric<string>;listPriceUsd:Metric<string>;balanceChargeUsd:Metric<string>;allowanceConsumptionUsd:Metric<string>};
type Binding={projectId:string;taskId:string;runId:string;attempt:number;roleId:string};
type Event={revision:number;at:string;state:State;kind:'registered'|'heartbeat'|'state-changed'|'milestone'|'evidence';referenceId:string|null};
export type AgentRow={instanceId:string;sessionId:string;agentId:string;adapter:string;adapterVersion:string;mode:'external'|'fixture';binding:Binding|null;model:string|null;
  startedAt:string;heartbeatAt:string;lastActivityAt:string;effectiveState:State;usage:Stream[]|null;events:Event[];readOnly:true};
type Source={instanceId:string;adapter:string;version:string;mode:'external'|'fixture';status:'observed'|'unknown'|'stale';observedAt:string|null};
export type AgentFeed={schemaVersion:1;checkedAt:string;status:'ok'|'partial'|'unavailable'|'not-configured';sources:Source[];sessions:AgentRow[];readOnly:true};
const obj=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const text=(v:unknown):v is string=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,129}$/.test(v);
const date=(v:unknown):v is string=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
const count=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0;
const state=(v:unknown):v is State=>typeof v==='string'&&Object.hasOwn(agentStates,v);
const mode=(v:unknown)=>v==='external'||v==='fixture';
const finiteMoney=(v:unknown)=>typeof v==='string'&&v.length<=64&&Number.isFinite(Number(v))&&Number(v)>=0&&String(Number(v))===v;
const metric=(v:unknown,check:(x:unknown)=>boolean)=>obj(v)&&count(v.knownObservations)&&count(v.missingObservations)&&
  (v.knownSubtotal===null?v.knownObservations===0:check(v.knownSubtotal)&&v.knownObservations>0);
const stream=(v:unknown)=>obj(v)&&text(v.id)&&metric(v.tokens,count)&&['estimatedCostUsd','listPriceUsd','balanceChargeUsd','allowanceConsumptionUsd'].every(k=>metric(v[k],finiteMoney));
const event=(v:unknown)=>obj(v)&&count(v.revision)&&date(v.at)&&state(v.state)&&['registered','heartbeat','state-changed','milestone','evidence'].includes(String(v.kind))&&(v.referenceId===null||text(v.referenceId));
const binding=(v:unknown)=>obj(v)&&['projectId','taskId','runId','roleId'].every(k=>text(v[k]))&&count(v.attempt)&&v.attempt>0;
const row=(v:unknown)=>obj(v)&&['instanceId','sessionId','agentId','adapter','adapterVersion'].every(k=>text(v[k]))&&mode(v.mode)&&
  (v.binding===null||binding(v.binding))&&(v.model===null||text(v.model))&&date(v.startedAt)&&date(v.heartbeatAt)&&date(v.lastActivityAt)&&
  state(v.effectiveState)&&v.readOnly===true&&(v.usage===null||Array.isArray(v.usage)&&v.usage.length<=16&&v.usage.every(stream))&&
  Array.isArray(v.events)&&v.events.length<=32&&v.events.every(event);
const source=(v:unknown)=>obj(v)&&text(v.instanceId)&&text(v.adapter)&&text(v.version)&&mode(v.mode)&&
  ['observed','unknown','stale'].includes(String(v.status))&&(v.observedAt===null||date(v.observedAt));
function validFeed(v:unknown):v is AgentFeed{
  if(!obj(v)||v.schemaVersion!==1||v.readOnly!==true||!date(v.checkedAt)||!['ok','partial','unavailable','not-configured'].includes(String(v.status))||
    !Array.isArray(v.sources)||v.sources.length>16||!v.sources.every(source)||!Array.isArray(v.sessions)||v.sessions.length>1024||!v.sessions.every(row))return false;
  const f=v as AgentFeed;
  const sources=new Map(f.sources.map(s=>[s.instanceId,s]));
  if(sources.size!==f.sources.length||new Set(f.sessions.map(s=>s.instanceId+':'+s.sessionId)).size!==f.sessions.length)return false;
  return f.sessions.every(s=>{const src=sources.get(s.instanceId);return src?.mode===s.mode&&src.adapter===s.adapter&&src.version===s.adapterVersion;});
}
const eventNames={registered:'Registro',heartbeat:'Heartbeat','state-changed':'Cambio de estado',milestone:'Hito',evidence:'Evidencia'};
const groups=[{title:'Requieren atención',states:['waiting-for-human','stop-requested']},{title:'En curso',states:['active','idle','paused']},
  {title:'Terminados',states:['stopped','failed']},{title:'Sin conexión fiable',states:['stale','unknown']}];
const key=(r:AgentRow)=>r.instanceId+':'+r.sessionId;

@Component({
  selector:'app-agent-console',imports:[AgentQuestionInbox,AgentControlPanel],changeDetection:ChangeDetectionStrategy.OnPush,
  template:`
    <div class="agent-toolbar">
      <div><p class="eyebrow">Operaciones locales</p><p class="module-description">Sesiones conectadas explícitamente. Control real no habilitado; la bandeja de preguntas admite simulación supervisada.</p></div>
      <button type="button" class="secondary" (click)="refresh()" [disabled]="loading()">Actualizar ahora</button>
    </div>
    <p class="status" role="status">{{ statusText() }}</p>
    @if (feed(); as data) {
      <p class="meta">Última consulta: {{ time(data.checkedAt) }} · Actualización automática cada 15 s mientras esta vista está abierta.</p>
      @if (data.status==='not-configured') { <p>Registro sin configurar. Conecta un adaptador local autorizado mediante DI_AGENT_REGISTRY_DIR.</p> }
      @if (data.sources.length) {
        <div class="sources" aria-label="Fuentes registradas">
          @for (src of data.sources;track src.instanceId) {
            <span class="source" [class.warn]="src.status!=='observed'">{{ src.adapter }} {{ src.version }} · {{ src.mode==='fixture'?'Simulación':'Local' }} · {{ sourceLabel(src.status) }}</span>
          }
        </div>
      }
      @if (data.sessions.length) {
        <div class="summary-metrics" aria-label="Sesiones observadas">
          <div><strong>{{ countState('active') }}</strong><span>Activas observadas (incluye simulaciones)</span></div>
          <div><strong>{{ countState('waiting-for-human') }}</strong><span>Requieren atención</span></div>
          <div><strong>{{ countDisconnected() }}</strong><span>Sin conexión fiable</span></div>
          <div><strong>{{ data.sessions.length }}</strong><span>Sesiones registradas (incluye simulaciones)</span></div>
        </div>
        <div class="filters">
          <div class="field"><label for="agent-filter">Agente, tarea o proyecto</label><input id="agent-filter" type="search" [value]="query()" (input)="query.set($any($event.target).value)" placeholder="Buscar ID…" /></div>
          <div class="field"><label for="agent-state">Estado</label><select id="agent-state" [value]="filter()" (change)="filter.set($any($event.target).value)"><option value="">Todos</option>@for (s of stateOptions;track s) {<option [value]="s">{{ labels[s] }}</option>}</select></div>
        </div>
        @if (filtered().length===0) { <p>No hay sesiones que coincidan con los filtros.</p> }
        <div class="board">
          @for (g of columns();track g.title) {
            <div class="column"><h3>{{ g.title }} <span>{{ g.rows.length }}</span></h3>
              <ul class="items">
                @for (r of g.rows;track rowKey(r)) {
                  <li class="agent-card">
                    <div class="card-top"><span class="avatar" aria-hidden="true">{{ r.adapter.slice(0,2).toUpperCase() }}</span><div><h4>{{ r.agentId }}</h4><p class="meta">{{ r.adapter }} · {{ r.mode==='fixture'?'Simulación':'Local' }}</p></div></div>
                    <p class="badge" [class.warn]="r.effectiveState==='waiting-for-human'||r.effectiveState==='stale'||r.effectiveState==='unknown'">{{ labels[r.effectiveState] }}</p>
                    <p class="meta">{{ r.binding?.taskId ?? 'Sin tarea vinculada' }} · {{ r.binding?.roleId ?? 'Rol desconocido' }}</p>
                    <p class="meta">Modelo: {{ r.model ?? 'Desconocido' }}</p>
                    <p class="meta">Última señal: {{ time(r.heartbeatAt) }}</p>
                    <button class="secondary detail-button" type="button" [attr.aria-expanded]="selected()===rowKey(r)" (click)="toggleDetail(r)">Detalle de {{ r.agentId }}</button>
                  </li>
                }
              </ul>
            </div>
          }
        </div>
        @if (detail();as item) {
          <div class="detail" aria-labelledby="agent-detail-heading">
            <h3 id="agent-detail-heading">Detalle · {{ item.agentId }}</h3>
            <p class="meta">{{ item.sessionId }} · {{ item.instanceId }} · {{ labels[item.effectiveState] }}</p>
            <p class="meta">Sesión iniciada: {{ time(item.startedAt) }} · Última actividad: {{ time(item.lastActivityAt) }} · Duración observada: {{ duration(item) }}</p>
            @if (item.binding;as b) { <p>Proyecto {{ b.projectId }} · {{ b.taskId }} · {{ b.runId }} · Intento {{ b.attempt }} · {{ b.roleId }}</p> }
            @else { <p>Sin atribución explícita a un plan o tarea.</p> }
            <h4>Consumo por stream</h4>
            @if (item.usage?.length) {
              @for (u of item.usage;track u.id) {
                <div class="usage"><strong>{{ u.id }}</strong>
                  <dl><dt>Tokens observados</dt><dd>{{ formatMetric(u.tokens) }}</dd><dt>Coste estimado USD</dt><dd>{{ formatMetric(u.estimatedCostUsd) }}</dd>
                    <dt>Precio de lista USD</dt><dd>{{ formatMetric(u.listPriceUsd) }}</dd><dt>Cargo de saldo USD</dt><dd>{{ formatMetric(u.balanceChargeUsd) }}</dd><dt>Allowance USD</dt><dd>{{ formatMetric(u.allowanceConsumptionUsd) }}</dd></dl>
                </div>
              }
              <p class="meta">No se suman streams ni se confunde el coste estimado con el cargo real.</p>
            } @else { <p>Consumo desconocido; no equivale a cero.</p> }
            <h4>Timeline de eventos</h4>
            <ol class="timeline">
              @for (ev of item.events;track ev.revision) {
                <li><span>{{ time(ev.at) }}</span><strong>{{ eventLabel(ev.kind) }} · {{ labels[ev.state] }}</strong>@if(ev.referenceId){<span>Referencia {{ ev.referenceId }}</span>}</li>
              }
            </ol>
          </div>
        }
      } @else if (data.status==='ok') { <p>No hay sesiones registradas.</p> }
    }
    <app-agent-question-inbox />
    <app-agent-control-panel />
  `,
  styles:[panelStyles,`
    .agent-toolbar{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}
    .eyebrow{color:var(--accent);font-size:.76rem;font-weight:700;margin:0 0 4px;letter-spacing:.08em;text-transform:uppercase}
    .sources,.filters{display:flex;gap:8px;flex-wrap:wrap;margin:12px 0}
    .source,.badge{display:inline-block;background:var(--accent-soft);color:var(--accent);border-radius:8px;padding:5px 8px;font-size:.78rem;font-weight:650;margin:4px 0}
    .warn{background:var(--warning-bg);color:var(--warning)}
    .summary-metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(135px,1fr));gap:10px;margin:16px 0}
    .summary-metrics>div,.column,.detail{border:1px solid var(--line);border-radius:var(--radius-sm);padding:13px;background:var(--raised);min-width:0}
    .summary-metrics strong{display:block;font-size:1.55rem}.summary-metrics span{font-size:.79rem;color:var(--muted)}
    .board{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,210px),1fr));gap:10px}
    .column h3{display:flex;justify-content:space-between;gap:8px;align-items:center;font-size:.88rem}
    .column h3 span{color:var(--muted)}.column .items{margin:0}
    .agent-card{background:var(--field);border:1px solid var(--line);border-radius:8px;padding:11px;min-width:0;overflow-wrap:anywhere}
    .card-top{display:flex;align-items:center;gap:8px}.avatar{display:grid;place-items:center;width:34px;height:34px;border-radius:10px;background:var(--accent-soft);color:var(--accent);font-weight:750;flex:0 0 34px}
    h4{margin:2px 0;font-size:.88rem}.detail-button{width:100%;margin-top:9px;font-size:.78rem}
    .detail{margin-top:16px;overflow-wrap:anywhere}.detail h4{margin-top:18px}
    .usage{border-top:1px solid var(--line);padding:8px 0}.usage dl{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:5px;margin:6px 0;font-size:.84rem}.usage dd{margin:0;color:var(--text);font-weight:600}.usage dt{color:var(--muted)}
    .timeline{padding-left:22px}.timeline li{margin-bottom:8px}.timeline span{display:block;color:var(--muted);font-size:.78rem}.timeline strong{font-size:.86rem}
    button:disabled{opacity:.7;cursor:default}
  `]
})
export class AgentConsole {
  private readonly http=inject(HttpClient);
  private readonly destroy=inject(DestroyRef);
  private timer:ReturnType<typeof setTimeout>|undefined;
  private request:Subscription|undefined;
  private failures=0;
  private closed=false;
  readonly feed=signal<AgentFeed|null>(null);
  readonly loading=signal(false);
  readonly failed=signal(false);
  readonly query=signal('');
  readonly filter=signal('');
  readonly selected=signal<string|null>(null);
  readonly labels=agentStates;
  readonly stateOptions=Object.keys(agentStates) as State[];
  readonly rowKey=key;
  readonly filtered=computed(()=>{const q=this.query().trim().toLowerCase(), f=this.filter();return (this.feed()?.sessions??[]).filter(r=>
    (!f||r.effectiveState===f)&&(!q||[r.agentId,r.sessionId,r.binding?.taskId,r.binding?.projectId].some(v=>v?.toLowerCase().includes(q))));});
  readonly columns=computed(()=>groups.map(g=>({...g,rows:this.filtered().filter(r=>g.states.includes(r.effectiveState))})));
  readonly detail=computed(()=>this.filtered().find(r=>key(r)===this.selected())??null);
  readonly statusText=computed(()=>this.failed()?'No se pudo actualizar; conexión desconocida':!this.feed()?'Consultando registro…':
    ({ok:'Registro conectado',partial:'Algunas fuentes no disponibles',unavailable:'Fuentes no disponibles','not-configured':'Registro sin configurar'}[this.feed()!.status]));
  constructor(){
    this.destroy.onDestroy(()=>{this.closed=true;clearTimeout(this.timer);this.request?.unsubscribe();});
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
    this.feed.update(f=>f?{...f,status:'unavailable',sources:f.sources.map(s=>({...s,status:'unknown'})),sessions:f.sessions.map(s=>({...s,effectiveState:['failed','stopped'].includes(s.effectiveState)?s.effectiveState:'unknown'}))}:null);
    this.schedule();
  }
  private schedule(){this.loading.set(false);if(!this.closed)this.timer=setTimeout(()=>this.refresh(),Math.min(60_000,15_000*2**this.failures));}
  countState(s:State){return this.feed()?.sessions.filter(r=>r.effectiveState===s).length??0;}
  countDisconnected(){return this.countState('stale')+this.countState('unknown');}
  toggleDetail(r:AgentRow){this.selected.update(v=>v===key(r)?null:key(r));}
  sourceLabel(s:Source['status']){return s==='observed'?'Observada':s==='stale'?'Caducada':'Desconocida';}
  time(v:string){return new Date(v).toLocaleString('es-ES');}
  duration(r:AgentRow){return Math.max(0,Math.floor((Date.parse(r.lastActivityAt)-Date.parse(r.startedAt))/1000))+' s';}
  eventLabel(k:Event['kind']){return eventNames[k];}
  formatMetric(m:Metric<string|number>){return m.knownSubtotal===null?'Desconocido':String(m.knownSubtotal)+' · '+m.knownObservations+' observadas, '+m.missingObservations+' sin datos';}
}
