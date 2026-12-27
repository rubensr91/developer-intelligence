import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { panelStyles } from './panel-ui';
import type { AgentFeed } from './agent-console.component';
import { AgentBudgetAttention } from './agent-budget-attention.component';
import { AgentTaskBudgetAttention } from './agent-task-budget-attention.component';

type Mode='external'|'fixture';
type RegistryStatus='ok'|'partial'|'unavailable'|'not-configured';
type AlertKind='question'|'human-wait'|'source-gap'|'session-gap'|'terminal-failure';
type AlertState='pending'|'expired'|'unknown'|'stale'|'waiting'|'reported-failure';
type Alert={id:string;kind:AlertKind;state:AlertState;priority:'high'|'normal';mode:Mode;instanceId:string;sessionId:string|null;
  agentId:string|null;taskId:string|null;questionId:string|null;questionKind:'ordinary'|'permission'|null;revision:number|null;
  evidenceAt:string|null;expiresAt:string|null;evidence:'observed'|'last-reported'|'unavailable'};
type Resolution={id:string;mode:Mode;instanceId:string;sessionId:string;questionId:string;state:'answered'|'denied';revision:number};
type Count={total:number;visible:number;omitted:number};
type Counts=Record<Mode,Count>;
type Projection={schemaVersion:1;readOnly:true;executionAuthorized:false;status:'projected';registryStatus:RegistryStatus;checkedAt:string;
  alerts:Alert[];resolutions:Resolution[];coverage:{alerts:Counts;resolutions:Counts}};
const modes:readonly Mode[]=['external','fixture'];
const limit=64,maxCount=16*64*8+16;
const object=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);
const exact=(value:unknown,keys:readonly string[]):value is Record<string,unknown>=>object(value)&&Object.keys(value).length===keys.length&&keys.every(k=>Object.hasOwn(value,k));
const opaque=(value:unknown,prefix:string):value is string=>typeof value==='string'&&new RegExp(`^${prefix}-[A-Z0-9][A-Z0-9_-]{0,62}$`).test(value);
const alertId=(value:unknown):value is string=>typeof value==='string'&&/^alert-[a-f0-9]{64}$/.test(value);
const date=(value:unknown):value is string=>typeof value==='string'&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===value;
const revision=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=1;
const count=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0&&value<=maxCount;
const mode=(value:unknown):value is Mode=>value==='external'||value==='fixture';
const labels:Record<AlertKind,readonly AlertState[]>={question:['pending','expired','unknown'],'human-wait':['waiting'],
  'source-gap':['stale','unknown'],'session-gap':['stale','unknown'],'terminal-failure':['reported-failure']};
function validAlert(value:unknown,checkedAt:string):value is Alert {
  if(!exact(value,['id','kind','state','priority','mode','instanceId','sessionId','agentId','taskId','questionId','questionKind','revision','evidenceAt','expiresAt','evidence'])||
    !alertId(value.id)||typeof value.kind!=='string'||!Object.hasOwn(labels,value.kind)||!labels[value.kind as AlertKind].includes(value.state as AlertState)||
    !mode(value.mode)||!opaque(value.instanceId,'INSTANCE')||!(value.priority==='high'||value.priority==='normal')||
    !(value.evidence==='observed'||value.evidence==='last-reported'||value.evidence==='unavailable')||
    !(value.evidenceAt===null||date(value.evidenceAt)&&value.evidenceAt<=checkedAt))return false;
  if(value.kind==='source-gap')return value.sessionId===null&&value.agentId===null&&value.taskId===null&&value.questionId===null&&
    value.questionKind===null&&value.revision===null&&value.expiresAt===null&&value.priority==='high'&&
    (value.evidenceAt===null?value.evidence==='unavailable':value.evidence==='last-reported');
  if(!opaque(value.sessionId,'SESSION')||!opaque(value.agentId,'AGENT')||!(value.taskId===null||opaque(value.taskId,'TASK'))||
    !revision(value.revision)||!date(value.evidenceAt))return false;
  if(value.kind==='question')return opaque(value.questionId,'QUESTION')&&value.taskId!==null&&
    (value.questionKind==='ordinary'||value.questionKind==='permission')&&date(value.expiresAt)&&value.expiresAt>value.evidenceAt&&
    (value.state==='unknown'||(value.state==='expired'?checkedAt>=value.expiresAt:checkedAt<value.expiresAt))&&value.evidence==='observed'&&
    value.priority===(value.questionKind==='permission'||value.state!=='pending'?'high':'normal');
  return value.questionId===null&&value.questionKind===null&&value.expiresAt===null&&
    (value.kind==='human-wait'?value.evidence==='observed'&&value.priority==='normal':value.evidence==='last-reported'&&value.priority==='high');
}
function validResolution(value:unknown):value is Resolution {
  return exact(value,['id','mode','instanceId','sessionId','questionId','state','revision'])&&alertId(value.id)&&mode(value.mode)&&
    opaque(value.instanceId,'INSTANCE')&&opaque(value.sessionId,'SESSION')&&opaque(value.questionId,'QUESTION')&&
    (value.state==='answered'||value.state==='denied')&&revision(value.revision);
}
function validCounts(value:unknown,rows:readonly {mode:Mode}[]) {
  return exact(value,modes)&&modes.every(m=>{
    const item=value[m];
    return exact(item,['total','visible','omitted'])&&count(item.total)&&count(item.visible)&&count(item.omitted)&&
      item.total===item.visible+item.omitted&&item.visible===rows.filter(r=>r.mode===m).length;
  });
}
// Do not accept arbitrary text or unbounded server payloads into the queue. An
// unsupported/absent projection does not invalidate the separate agent view.
function parseProjection(value:unknown,checkedAt:string,status:RegistryStatus):Projection|null {
  if(!exact(value,['schemaVersion','readOnly','executionAuthorized','status','registryStatus','checkedAt','alerts','resolutions','coverage'])||
    value.schemaVersion!==1||value.readOnly!==true||value.executionAuthorized!==false||value.status!=='projected'||
    value.registryStatus!==status||value.checkedAt!==checkedAt||!date(value.checkedAt)||
    !Array.isArray(value.alerts)||value.alerts.length>limit||!value.alerts.every(row=>validAlert(row,checkedAt))||
    !Array.isArray(value.resolutions)||value.resolutions.length>limit||!value.resolutions.every(validResolution)||
    new Set([...value.alerts,...value.resolutions].map(row=>row.id)).size!==value.alerts.length+value.resolutions.length||
    !exact(value.coverage,['alerts','resolutions'])||!validCounts(value.coverage.alerts,value.alerts)||!validCounts(value.coverage.resolutions,value.resolutions))return null;
  return value as Projection;
}

@Component({selector:'app-agent-attention',imports:[AgentBudgetAttention,AgentTaskBudgetAttention],changeDetection:ChangeDetectionStrategy.OnPush,styles:[panelStyles,`
  section.queue{margin:16px 0;background:var(--raised);box-shadow:none;padding:14px;}
  .queue h2{font-size:1.04rem;margin-bottom:4px;}
  .group{margin-top:12px;min-width:0;}
  .group h3{display:flex;gap:8px;align-items:baseline;flex-wrap:wrap;font-size:.88rem;}
  .group h3 span{color:var(--muted);font-size:.8rem;font-variant-numeric:tabular-nums;}
  .alerts{list-style:none;padding:0;margin:6px 0;display:grid;gap:5px;}
  .alerts li{min-width:0;overflow-wrap:anywhere;display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:4px 12px;
    background:var(--field);border:1px solid var(--line);border-radius:var(--radius-sm);padding:10px 12px;}
  .alerts li strong{font-size:.86rem;}
  .alerts li.high{border-inline-start:3px solid var(--warning);}
  .alerts li p{margin:0;font-size:.78rem;}
  .alerts .meta{color:var(--muted);}
  .priority{font-size:.75rem;color:var(--warning);font-weight:650;}
  summary{cursor:pointer;color:var(--accent);font-size:.84rem;margin:10px 0;}
  summary:focus-visible{outline:2px solid var(--focus);outline-offset:3px;}
  .resolution-list{margin:8px 0;padding-inline-start:18px;font-size:.81rem;overflow-wrap:anywhere;}
  .coverage{margin:4px 0;color:var(--muted);font-size:.8rem;}
  @media(max-width:600px){.alerts li{grid-template-columns:1fr;}.queue{padding:10px;}}
`],template:`
<section class="queue" aria-labelledby="attention-heading">
  <h2 id="attention-heading">Bandeja de atención</h2>
  <p class="module-description">Observaciones del registro, solo lectura. No concede permisos ni ejecuta acciones.</p>
  @if (projection(); as data) {
    <div role="status" aria-label="Estado de la bandeja de atención">
      @if (data.registryStatus==='not-configured') {<p class="meta">Registro sin configurar; no hay observación.</p>}
      @else if (data.registryStatus==='partial'||data.registryStatus==='unavailable') {<p class="meta">Cobertura incompleta del registro; no demuestra ausencia de actividad.</p>}
      @else {<p class="meta">{{ data.coverage.alerts.external.total }} alertas externas · {{ data.coverage.alerts.fixture.total }} de simulación.</p>}
    </div>
    @for (group of groups(); track group.mode) {
      @if (group.coverage.total || group.resolutionCoverage.total) {
        <div class="group" role="group" [attr.aria-label]="group.mode==='external'?'Alertas externas':'Alertas de simulación'">
          <h3>{{ group.mode==='external'?'Agentes externos':'Simulación · sin efectos reales' }} <span>{{group.coverage.total}} alertas</span></h3>
          @if (group.alerts.length) {
            <ul class="alerts">
              @for (alert of group.alerts; track alert.id) {
                <li [class.high]="alert.priority==='high'">
                  <div>
                    <strong>{{ title(alert) }}</strong>
                    @if (alert.priority==='high'){<p class="priority">Prioridad alta</p>}
                    <p class="meta">{{ alert.agentId ?? alert.instanceId }} @if(alert.taskId){ · {{ alert.taskId }}}</p>
                    @if(alert.questionId){<p class="meta">{{ alert.questionId }}</p>}
                  </div>
                  <div>
                    <p>{{ detail(alert) }}</p>
                    @if (alert.evidenceAt){<p class="meta">Evidencia: <time [attr.datetime]="alert.evidenceAt">{{ time(alert.evidenceAt) }}</time></p>}
                    @if (alert.expiresAt){<p class="meta">Vence: <time [attr.datetime]="alert.expiresAt">{{ time(alert.expiresAt) }}</time></p>}
                  </div>
                </li>
              }
            </ul>
          }
          @if(group.coverage.omitted){<p class="coverage">{{group.coverage.omitted}} alertas adicionales no mostradas por límite de la vista.</p>}
          @if(group.resolutionCoverage.total){
            <details><summary>Respuestas observadas ({{group.resolutionCoverage.total}})</summary>
              <ul class="resolution-list">
                @for (row of group.resolutions; track row.id){<li>{{row.questionId}} · {{row.sessionId}} · {{row.state==='answered'?'Respuesta observada':'Denegación observada'}}</li>}
              </ul>
              @if(group.resolutionCoverage.omitted){<p class="coverage">{{group.resolutionCoverage.omitted}} respuestas adicionales no mostradas.</p>}
              <p class="meta">Solo resoluciones explícitas; no es un historial completo.</p>
            </details>
          }
        </div>
      }
    }
    @if (data.registryStatus==='ok'&&!data.coverage.alerts.external.total&&!data.coverage.alerts.fixture.total){
      <p class="meta">Registro: <span>Sin alertas observadas en esta consulta.</span></p>
    }
  } @else {
    <p role="status" aria-label="Estado de la bandeja de atención" class="meta">Bandeja no disponible. No se confirman alertas ni resoluciones actuales.</p>
  }
  <app-agent-budget-attention [feed]="feed()" [connectionFailed]="connectionFailed()" />
  <app-agent-task-budget-attention />
</section>
`})
export class AgentAttention {
  readonly feed=input.required<AgentFeed|null>();
  readonly value=input<unknown>();
  readonly checkedAt=input.required<string>();
  readonly registryStatus=input.required<RegistryStatus>();
  readonly connectionFailed=input(false);
  readonly projection=computed(()=>this.connectionFailed()?null:parseProjection(this.value(),this.checkedAt(),this.registryStatus()));
  readonly groups=computed(()=>{
    const data=this.projection();
    return data?modes.map(mode=>({mode,alerts:data.alerts.filter(row=>row.mode===mode),resolutions:data.resolutions.filter(row=>row.mode===mode),
      coverage:data.coverage.alerts[mode],resolutionCoverage:data.coverage.resolutions[mode]})):[];
  });
  time(value:string){return new Date(value).toLocaleString('es-ES');}
  title(row:Alert):string {
    switch(row.kind){
      case 'question': {
        const name=row.questionKind==='permission'?'Solicitud de permiso':'Pregunta';
        return row.state==='expired'?`${name} caducada`:row.state==='unknown'?`${name}: resultado desconocido`:`${name} pendiente`;
      }
      case 'human-wait':return 'Espera de intervención humana';
      case 'source-gap':return row.state==='stale'?'Fuente sin observación reciente':'Observación de fuente desconocida';
      case 'session-gap':return row.state==='stale'?'Sesión sin observación reciente':'Observación de sesión desconocida';
      case 'terminal-failure':return 'Fallo reportado';
    }
  }
  detail(row:Alert):string {
    if(row.kind==='terminal-failure')return 'Último hecho terminal reportado; no confirma conexión actual.';
    if(row.kind==='source-gap'||row.kind==='session-gap')return 'No se puede confirmar el estado actual.';
    if(row.kind==='human-wait')return 'Sin plazo explícito observado.';
    if(row.state==='expired')return 'Plazo explícito vencido; no implica resolución.';
    if(row.state==='unknown')return 'No hay resultado confirmado.';
    return row.questionKind==='permission'?'No implica aprobación ni autoriza acciones.':'Pendiente según la observación.';
  }
}
