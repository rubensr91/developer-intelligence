import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { timeout, type Subscription } from 'rxjs';
import { panelStyles } from './panel-ui';

const kinds={heartbeat:'Señal',status:'Estado',question:'Pregunta',response:'Respuesta',ack:'Recepción',error:'Error','diagnostic-request':'Solicitud de diagnóstico','diagnostic-result':'Resultado de diagnóstico','diagnostic-status':'Estado de diagnóstico'} as const;
const statuses={'not-configured':'Historial sin configurar','not-recorded':'Todavía no hay observaciones',unavailable:'Historial no disponible',stopped:'Observador detenido; histórico no actual',fresh:'Última observación disponible',stale:'Observación antigua; histórico no actual'} as const;
type Kind=keyof typeof kinds;type Status=keyof typeof statuses;
type Direction='dot-to-agent'|'agent-to-dot';
type Row={messageId:string;kind:Kind;direction:Direction;sentAt:string;expiresAt:string;freshness:'within-ttl'|'expired';acknowledgedBy:string|null;answeredBy:string|null;replyTo:string|null;text:string|null;textOmitted:boolean;summary:string|null};
export type RelayHistoryView={status:Status;checkedAt:string;observedAt:string|null;source:'github-provider-observation'|'synthetic-http-fixture'|null;rows:Row[]};
const obj=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const utc=(v:unknown):v is string=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&new Date(Date.parse(v)).toISOString()===v;
const message=(v:unknown):v is string=>typeof v==='string'&&/^MSG-[A-Z0-9_-]{1,59}$/.test(v);
const reference=(v:unknown)=>v===null||message(v);
const one=(v:unknown,choices:readonly string[]):v is string=>typeof v==='string'&&choices.includes(v);
const health=['healthy','authentication-required','unexpected-service-or-http-error','unexpected-response','timeout','not-listening','access-denied','unavailable','unknown'];
const healthLabels:Record<string,string>={healthy:'sano','authentication-required':'requiere autenticación','unexpected-service-or-http-error':'error HTTP o servicio inesperado','unexpected-response':'respuesta inesperada',timeout:'tiempo agotado','not-listening':'no escucha','access-denied':'acceso denegado',unavailable:'no disponible',unknown:'desconocido'};
const risk=new RegExp(String.raw`https?://|\p{C}|(?:/home/|/Users/|~/|\.pem\b)|\b(?:token|secret|password|contrase(?:ñ|n)a|clave|api[_ -]?key)\s*[:=]|\bbearer\s+|\b[A-Za-z0-9_-]{32,}\b|\b[^\s@]+@[^\s@]+\.[A-Za-z]{2,}\b`,'iu');
function parseRow(v:unknown):Row|null{
 if(!obj(v)||!message(v.messageId)||!one(v.direction,['dot-to-agent','agent-to-dot'])||!utc(v.sentAt)||!utc(v.expiresAt)||!one(v.freshness,['within-ttl','expired'])||!reference(v.acknowledgedBy)||!reference(v.answeredBy)||!obj(v.payload)||!one(v.payload.kind,Object.keys(kinds)))return null;
 const p=v.payload,kind=p.kind as Kind;let text:string|null=null,textOmitted=false,summary:string|null=null;
 if(kind==='question'||kind==='response'){
  if(typeof p.textOmitted!=='boolean'||(p.textOmitted?p.text!==null:typeof p.text!=='string'||p.text.length>500||!p.text.trim()))return null;
  textOmitted=p.textOmitted||typeof p.text==='string'&&(risk.test(p.text)||p.text.includes('```'));
  text=textOmitted?null:p.text as string;
 }
 if(kind==='diagnostic-result'||kind==='diagnostic-status'){
  const d=p.diagnostics;if(!obj(d)||!utc(d.observedAt)||!obj(d.health)||!one(d.health.api,health)||!one(d.health.web,health)||!one(d.health.proxy,health)||!one(d.lock,['match','different','missing','unknown']))return null;
  summary=`API: ${healthLabels[d.health.api]} · Web: ${healthLabels[d.health.web]} · Proxy: ${healthLabels[d.health.proxy]} · Lockfile: ${d.lock==='match'?'coincide':d.lock==='different'?'distinto':d.lock==='missing'?'ausente':'desconocido'}`;
 }
 if(kind==='status'){if(!one(p.observedState,['active','idle','waiting-for-human','stopped','unknown']))return null;summary=({active:'Activo',idle:'Inactivo','waiting-for-human':'En espera',stopped:'Detenido',unknown:'Desconocido'} as Record<string,string>)[p.observedState];}
 if(kind==='error'){if(!one(p.code,['unsupported','unavailable','needs-human']))return null;summary=({unsupported:'No soportado',unavailable:'No disponible','needs-human':'Requiere atención'} as Record<string,string>)[p.code];}
 const correlated=kind==='response'||kind==='ack'||kind==='diagnostic-result';if(correlated&&!message(p.replyTo))return null;
 return {messageId:v.messageId,kind,direction:v.direction as Direction,sentAt:v.sentAt,expiresAt:v.expiresAt,freshness:v.freshness as Row['freshness'],acknowledgedBy:v.acknowledgedBy as string|null,answeredBy:v.answeredBy as string|null,replyTo:correlated?p.replyTo as string:null,text,textOmitted,summary};
}
function parseHistory(v:unknown):RelayHistoryView|null{
 if(!obj(v)||v.schemaVersion!==1||v.readOnly!==true||v.executionAuthorized!==false||!utc(v.checkedAt)||!one(v.status,Object.keys(statuses)))return null;
 const base={status:v.status as Status,checkedAt:v.checkedAt,observedAt:null,source:null,rows:[]};
 if(v.status==='not-configured'||v.status==='not-recorded'||v.status==='unavailable')return base;
 if(!obj(v.snapshot)||v.snapshot.schemaVersion!==1||v.snapshot.readOnly!==true||v.snapshot.executionAuthorized!==false||!utc(v.snapshot.checkedAt)||v.snapshot.checkedAt>v.checkedAt||v.snapshot.state!==(v.status==='stopped'?'stopped':'observed'))return null;
 if(v.status==='stopped'&&v.snapshot.history===null&&v.snapshot.reportedSource===null)return {...base,observedAt:v.snapshot.checkedAt};
 const h=v.snapshot.history;
  if(!one(v.snapshot.reportedSource,['github-provider-observation','synthetic-http-fixture'])||!obj(h)||h.schemaVersion!==1||h.source!=='validated-history-projection'||h.readOnly!==true||h.executionAuthorized!==false||h.providerIdentityVerified!==false||h.checkedAt!==v.snapshot.checkedAt||(h.historyLimit!==100&&h.historyLimit!==200)||!Array.isArray(h.entries)||h.entries.length>h.historyLimit)return null;
 const rows=h.entries.map(parseRow);if(rows.some(r=>r===null))return null;
 const valid=rows as Row[];if(new Set(valid.map(r=>r.messageId)).size!==valid.length)return null;
 return {...base,observedAt:v.snapshot.checkedAt,source:v.snapshot.reportedSource as RelayHistoryView['source'],rows:valid};
}

@Component({selector:'app-relay-history',changeDetection:ChangeDetectionStrategy.OnPush,styles:[panelStyles,`
 :host{display:block;margin:20px 0 0}.history{border:1px solid var(--line);border-radius:var(--radius-sm);padding:clamp(12px,2vw,20px);background:var(--panel)}
 .title{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}.title h2{margin:0;font-size:1.13rem}.filters{display:flex;gap:10px;flex-wrap:wrap;margin:12px 0}.filters label{display:grid;gap:4px;flex:1;min-width:140px}
 .timeline{list-style:none;padding:0;display:grid;gap:8px;margin:12px 0 0}.entry{background:var(--raised);border:1px solid var(--line);border-radius:var(--radius-sm);padding:12px;overflow-wrap:anywhere;min-width:0}.entry p{margin:4px 0;white-space:pre-wrap}.badge{font-size:.8rem;color:var(--muted);font-weight:650}.simulation{background:var(--warning-bg);color:var(--warning);padding:8px;border-radius:8px}details{font-size:.82rem;margin-top:8px;overflow-wrap:anywhere}summary{cursor:pointer}
 `],template:`
 <section class="history" aria-labelledby="relay-history-heading">
  <div class="title"><h2 id="relay-history-heading">Historial de comunicación</h2><button class="secondary" type="button" (click)="refresh()" [disabled]="loading()">Actualizar histórico</button></div>
  <p class="meta" aria-live="polite">{{ statusText() }}</p>
  @if(feed();as data){
   @if(data.source==='synthetic-http-fixture'){<p class="simulation">Simulación · no son comunicaciones reales.</p>}
   @if(data.source==='github-provider-observation'){<p class="meta">Fuente declarada: observador local del relay privado. No confirma conexión actual ni ejecución.</p>}
   @if(data.observedAt){<p class="meta">Observado <time [attr.datetime]="data.observedAt">{{ date(data.observedAt) }}</time></p>}
   @if(data.rows.length){
    <div class="filters"><label>Dirección<select #dir (change)="direction.set(dir.value)"><option value="">Todas</option><option value="dot-to-agent">Dot → Agente</option><option value="agent-to-dot">Agente → Dot</option></select></label>
    <label>Tipo de mensaje<select #kind (change)="type.set(kind.value)"><option value="">Todos</option>@for(k of kindOptions;track k){<option [value]="k">{{ names[k] }}</option>}</select></label></div>
    <ol class="timeline">@for(row of filtered();track row.messageId){<li class="entry">
     <div class="title"><strong>{{ names[row.kind] }} · {{ row.direction==='dot-to-agent'?'Dot → Agente':'Agente → Dot' }}</strong><time class="badge" [attr.datetime]="row.sentAt">{{ date(row.sentAt) }}</time></div>
     <p class="badge">{{ row.freshness==='expired'?'Caducado al observar':'Vigente al observar' }} @if(row.acknowledgedBy){ · Recepción correlacionada } @if(row.answeredBy){ · Respuesta correlacionada }</p>
     @if(row.textOmitted){<p>Texto omitido por privacidad.</p>}@else if(row.text){<p>{{ row.text }}</p>}
     @if(row.summary){<p>{{ row.summary }}</p>}
     <details><summary>Correlación</summary><p>Mensaje: {{ row.messageId }}</p>@if(row.replyTo){<p>Responde a: {{ row.replyTo }}</p>}@if(row.acknowledgedBy){<p>Recepción: {{ row.acknowledgedBy }}</p>}@if(row.answeredBy){<p>Respuesta: {{ row.answeredBy }}</p>}</details>
    </li>}@empty{<li class="meta">No hay mensajes que coincidan con los filtros.</li>}</ol>
   }@else if(data.source){<p class="meta">No hay mensajes válidos registrados.</p>}
  }
  <p class="meta">Solo lectura · no se envían mensajes ni acciones desde este historial.</p>
 </section>`})
export class RelayHistory {
 private readonly http=inject(HttpClient);private readonly destroy=inject(DestroyRef);private timer:ReturnType<typeof setTimeout>|undefined;private request:Subscription|undefined;private closed=false;
 readonly feed=signal<RelayHistoryView|null>(null);readonly loading=signal(false);readonly failed=signal(false);readonly direction=signal('');readonly type=signal('');readonly names=kinds;readonly kindOptions=Object.keys(kinds) as Kind[];
 readonly filtered=computed(()=>this.feed()?.rows.filter(r=>(!this.direction()||this.direction()===r.direction)&&(!this.type()||this.type()===r.kind))??[]);
 readonly statusText=computed(()=>this.failed()?'No se pudo consultar el histórico':this.feed()?statuses[this.feed()!.status]:'Consultando histórico…');
 constructor(){this.destroy.onDestroy(()=>{this.closed=true;clearTimeout(this.timer);this.request?.unsubscribe();});this.refresh();}
 date(v:string){return new Date(v).toLocaleString('es-ES');}
 refresh(){if(this.closed||this.loading())return;clearTimeout(this.timer);this.loading.set(true);this.request=this.http.get<unknown>('/api/agents/relay-history').pipe(timeout(8000)).subscribe({next:raw=>{const parsed=parseHistory(raw);this.feed.set(parsed);this.failed.set(!parsed);this.finish();},error:()=>{this.feed.set(null);this.failed.set(true);this.finish();}});}
 private finish(){this.loading.set(false);if(!this.closed)this.timer=setTimeout(()=>this.refresh(),this.failed()?60_000:30_000);}
}
