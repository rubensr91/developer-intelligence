import { ChangeDetectionStrategy, Component, DestroyRef, inject, signal } from '@angular/core';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { timeout, type Subscription } from 'rxjs';
import { panelStyles } from './panel-ui';

export type ControlActionName='pause'|'resume'|'cancel';
export type ControlBinding={instanceId:string;sessionId:string;taskId:string;runId:string;attempt:number;revision:number;planDigest:string;ledgerGeneration:number};
export type ControlReceipt={requestId:string;action:ControlActionName;status:'acknowledged'|'unknown';checkedAt:string;simulated:true};
export type ControlAction=ControlBinding&{requestId:string;action:ControlActionName;confirmation:ControlActionName};
export type ControlSession={binding:ControlBinding;mode:'fixture';source:string;capabilities:ControlActionName[];capabilityProof:'synthetic-only';available:ControlActionName[];
  observedState:'active'|'paused'|'stopped'|'unknown';pendingAction:ControlActionName|null;receipt:ControlReceipt|null;ledger:{phase:string;reservationRetained:boolean;retainedWallMs:number;attempts:number;generation:number;executionAuthorized:false};
  audit:Array<{requestId:string;action:ControlActionName;status:'acknowledged'|'unknown';at:string}>;checkedAt:string;executionAuthorized:false};
export type ControlFeed={schemaVersion:1;mode:'fixture'|'not-configured';session:ControlSession|null;checkedAt:string;executionAuthorized:false};
const actions=['pause','resume','cancel'] as const;
const action=(x:unknown):x is ControlActionName=>actions.includes(x as ControlActionName);
const obj=(x:unknown):x is Record<string,unknown>=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const text=(x:unknown):x is string=>typeof x==='string'&&/^[A-Za-z0-9._:-]{1,80}$/.test(x);
const date=(x:unknown)=>typeof x==='string'&&Number.isFinite(Date.parse(x))&&new Date(x).toISOString()===x;
const count=(x:unknown)=>typeof x==='number'&&Number.isSafeInteger(x)&&x>=0;
const receipt=(x:unknown):x is ControlReceipt=>obj(x)&&text(x.requestId)&&action(x.action)&&['acknowledged','unknown'].includes(String(x.status))&&date(x.checkedAt)&&x.simulated===true;
function isFeed(v:unknown):v is ControlFeed{
  if(!obj(v)||v.schemaVersion!==1||v.executionAuthorized!==false||!date(v.checkedAt))return false;
  if(v.mode==='not-configured')return v.session===null;
  if(v.mode!=='fixture'||!obj(v.session))return false;
  const s=v.session,b=s.binding,l=s.ledger;
  if(s.mode!=='fixture'||s.executionAuthorized!==false||s.capabilityProof!=='synthetic-only'||!text(s.source)||!obj(b)||!obj(l)||
    !['active','paused','stopped','unknown'].includes(String(s.observedState))||!(s.pendingAction===null||action(s.pendingAction))||
    !(s.receipt===null||receipt(s.receipt))||!Array.isArray(s.capabilities)||s.capabilities.length>3||!s.capabilities.every(action)||
    !Array.isArray(s.available)||s.available.length>3||!s.available.every(action)||(s.available.length>0&&(s.pendingAction!==null||s.observedState==='stopped'||s.observedState==='unknown'))||
    !Array.isArray(s.audit)||s.audit.length>32||!s.audit.every(a=>obj(a)&&text(a.requestId)&&action(a.action)&&['acknowledged','unknown'].includes(String(a.status))&&date(a.at))||
    !date(s.checkedAt)||l.executionAuthorized!==false||typeof l.reservationRetained!=='boolean'||!count(l.retainedWallMs)||!count(l.attempts)||!count(l.generation)||!text(l.phase))return false;
  const caps=s.capabilities;return s.available.every(a=>caps.includes(a))&&['instanceId','sessionId','taskId','runId'].every(k=>text(b[k]))&&
    count(b.attempt)&&count(b.revision)&&count(b.ledgerGeneration)&&typeof b.planDigest==='string'&&/^[a-f0-9]{64}$/.test(b.planDigest);
}
const names={pause:'Pausa',resume:'Reanudación',cancel:'Cancelación'};
const statuses={active:'Activo',paused:'Pausado',stopped:'Detenido confirmado (simulación)',unknown:'Desconocido'};
@Component({
  selector:'app-agent-control-panel',changeDetection:ChangeDetectionStrategy.OnPush,
  template:`
    <div class="control-panel" [class.quiet]="feed()?.mode!=='fixture'" role="region" aria-labelledby="control-heading">
      <div class="actions"><h3 id="control-heading">Acciones supervisadas</h3><button type="button" class="secondary" (click)="refresh()" [disabled]="loading()">Actualizar controles</button></div>
      <p aria-live="polite">{{ message() }}</p>
      @if (actionMessage()){<p aria-live="polite">{{ actionMessage() }}</p>}
      @if(feed()?.session;as s){
        <p class="simulation">Simulación local: ningún proceso real se ejecuta, pausa o detiene.</p>
        <p class="meta">{{ s.binding.sessionId }} · {{ s.binding.taskId }} · {{ s.binding.runId }} · Intento {{ s.binding.attempt }}</p>
        <div class="control-grid">
          <div><span>Estado observado</span><strong>{{ labels[s.observedState] }}</strong></div>
          <div><span>Solicitud pendiente</span><strong>{{ s.pendingAction?names[s.pendingAction]:'Ninguna' }}</strong></div>
          <div><span>Reserva simulada</span><strong>{{ s.ledger.reservationRetained?'Retenida':'Liquidada' }}</strong><span>Intentos {{ s.ledger.attempts }} · Generación {{ s.ledger.generation }}</span></div>
        </div>
        @if (s.receipt;as ack){<p class="meta">{{ names[ack.action] }}: {{ ack.status==='acknowledged'?'ACK recibido (no es confirmación de estado)':'Recepción desconocida' }}.</p>}
        @if(s.pendingAction==='cancel'){<p>Parada solicitada. La reserva se conserva hasta comprobar la terminación de raíz y descendientes.</p>}
        @if(s.observedState==='unknown'){<p>Estado desconocido. No se repite la acción ni se libera la reserva automáticamente.</p>}
        @if (!failed()&&uncertainRevision()!==s.binding.revision) {
          <div class="actions">
            @for(a of s.available;track a){<button class="secondary" type="button" (click)="choose(a,s)" [disabled]="sending()">Solicitar {{ names[a].toLowerCase() }}</button>}
          </div>
          @if(selected();as a){
            <div class="confirm">
              <strong>Confirmar {{ names[a].toLowerCase() }} simulada</strong>
              <p>{{ a==='cancel'?'La solicitud no implica que el agente se haya detenido.':'Se conserva el mismo intento y la reserva.' }}</p>
              <button type="button" (click)="submit(s,a)" [disabled]="sending()">Confirmar {{ names[a].toLowerCase() }} simulada</button>
              <button type="button" class="secondary" (click)="selected.set(null)" [disabled]="sending()">Volver</button>
            </div>
          }
        }
        @if(s.audit.length){<h4>Historial de solicitudes</h4><ul class="items">@for(e of s.audit;track e.requestId){<li class="meta">{{ names[e.action] }} · {{ e.status==='acknowledged'?'ACK':'Desconocida' }} · {{ time(e.at) }}</li>}</ul>}
      }
    </div>
  `,styles:[panelStyles,`
    .control-panel{margin-top:20px;border:1px solid var(--line);border-radius:var(--radius-sm);padding:16px;background:var(--panel);overflow-wrap:anywhere}
    .control-panel.quiet{border-width:1px 0 0;border-radius:0;padding:12px 0 0}
    .quiet h3,.quiet p{font-size:.84rem;margin:4px 0;color:var(--muted)}
    .quiet .actions{justify-content:space-between}
    .simulation{background:var(--warning-bg);color:var(--warning);padding:8px;border-radius:8px;font-size:.84rem;font-weight:650}
    .control-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,150px),1fr));gap:10px;margin:12px 0}
    .control-grid>div,.confirm{background:var(--raised);border:1px solid var(--line);border-radius:8px;padding:12px;min-width:0}
    .control-grid span{display:block;color:var(--muted);font-size:.77rem}.control-grid strong{display:block;font-size:.95rem;margin:5px 0}
    .confirm{margin-top:12px;border-color:var(--warning)}.confirm button{margin-right:8px}h4{font-size:.9rem;margin:16px 0 0}
  `]
})
export class AgentControlPanel{
  private readonly http=inject(HttpClient);private readonly destroy=inject(DestroyRef);
  private timer:ReturnType<typeof setTimeout>|undefined;private request:Subscription|undefined;private actionRequest:Subscription|undefined;
  private closed=false;private failures=0;private chosenRevision:number|null=null;
  readonly feed=signal<ControlFeed|null>(null);readonly loading=signal(false);readonly failed=signal(false);readonly sending=signal(false);
  readonly selected=signal<ControlActionName|null>(null);readonly uncertainRevision=signal<number|null>(null);
  readonly message=signal('Consultando controles…');readonly actionMessage=signal('');readonly labels=statuses;readonly names=names;
  constructor(){this.destroy.onDestroy(()=>{this.closed=true;clearTimeout(this.timer);this.request?.unsubscribe();this.actionRequest?.unsubscribe();});this.refresh();}
  refresh(){
    if(this.closed||this.loading())return;
    clearTimeout(this.timer);this.loading.set(true);
    this.request=this.http.get<unknown>('/api/agents/control').pipe(timeout(10_000)).subscribe({
      next:v=>{if(!isFeed(v)){this.failure();return;}this.feed.set(v);this.failed.set(false);this.failures=0;
        this.message.set(v.mode==='not-configured'?'Controles no configurados.':'Estado de la fixture observado.');
        const selection=this.selected();if(selection&&(!v.session?.available.includes(selection)||v.session.binding.revision!==this.chosenRevision))this.selected.set(null);
        this.schedule();},error:()=>this.failure()
    });
  }
  private failure(){this.failed.set(true);this.failures++;this.message.set('No se pudo actualizar. Controles deshabilitados.');this.schedule();}
  private schedule(){this.loading.set(false);if(!this.closed)this.timer=setTimeout(()=>this.refresh(),this.failed()?Math.min(60000,15000*2**this.failures):this.feed()?.session?.pendingAction?2000:15000);}
  choose(a:ControlActionName,s:ControlSession){if(this.failed()||!s.available.includes(a)||this.sending())return;this.selected.set(a);this.chosenRevision=s.binding.revision;this.actionMessage.set('');}
  submit(s:ControlSession,a:ControlActionName){
    if(this.closed||this.sending()||this.failed()||this.selected()!==a||s.binding.revision!==this.chosenRevision||!s.available.includes(a)||this.uncertainRevision()===s.binding.revision)return;
    const value:ControlAction={...s.binding,requestId:crypto.randomUUID(),action:a,confirmation:a};
    this.sending.set(true);this.actionMessage.set('Solicitando acción simulada…');
    this.actionRequest=this.http.post<unknown>('/api/agents/control/request',value,{headers:{'x-di-operator-action':'1'},withCredentials:true}).pipe(timeout(10000)).subscribe({
      next:x=>{this.sending.set(false);this.selected.set(null);
        if(!receipt(x)||x.requestId!==value.requestId||x.action!==a||x.status==='unknown'){this.unknown(s);return;}
        this.actionMessage.set('ACK recibido; esperando la observación del adaptador simulado.');this.refresh();},
      error:err=>{this.sending.set(false);this.selected.set(null);if(err instanceof HttpErrorResponse&&[400,401,403,409].includes(err.status)){this.actionMessage.set('Solicitud rechazada. Actualiza el estado.');this.refresh();return;}this.unknown(s);}
    });
  }
  private unknown(s:ControlSession){this.uncertainRevision.set(s.binding.revision);this.actionMessage.set('Recepción desconocida. No se reenvía automáticamente.');this.refresh();}
  time(x:string){return new Date(x).toLocaleString('es-ES');}
}
