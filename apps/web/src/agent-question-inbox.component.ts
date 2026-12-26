import { ChangeDetectionStrategy, Component, DestroyRef, inject, signal } from '@angular/core';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { timeout, type Subscription } from 'rxjs';
import { panelStyles } from './panel-ui';

export type QuestionBinding={instanceId:string;sessionId:string;taskId:string;runId:string;attempt:number;sessionRevision:number};
export type QuestionRow={binding:QuestionBinding;question:{id:string;revision:number;kind:'ordinary'|'permission';prompt:string;options:{id:string;label:string}[];allowText:boolean;createdAt:string;expiresAt:string;state:string};
  source:string;mode:'external'|'fixture';canRespond:boolean;displayState:'pending'|'answered'|'denied'|'unknown'|'expired';receipt:QuestionReceipt|null};
export type QuestionReceipt={requestId:string;questionId:string;revision:number;state:'acknowledged'|'unknown';checkedAt:string;simulated:true};
export type QuestionFeed={schemaVersion:1;checkedAt:string;mode:'fixture'|'read-only'|'not-configured';questions:QuestionRow[];executionAuthorized:false};
export type QuestionAction=QuestionBinding&{requestId:string;questionId:string;revision:number;choiceId:string|null;text:string|null;confirmation:'answer-question'|'deny-permission'};
const obj=(x:unknown):x is Record<string,unknown>=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const safeText=(v:string)=>[...v].every(c=>{const n=c.codePointAt(0)!;return n>=32&&!(n>=127&&n<=159)&&!(n>=0x202a&&n<=0x202e)&&!(n>=0x2066&&n<=0x2069);});
const text=(x:unknown,max=280):x is string=>typeof x==='string'&&x.length>0&&x.length<=max&&safeText(x);
const seq=(x:unknown)=>typeof x==='number'&&Number.isSafeInteger(x)&&x>0;
const date=(x:unknown)=>typeof x==='string'&&Number.isFinite(Date.parse(x))&&new Date(x).toISOString()===x;
const receipt=(x:unknown):x is QuestionReceipt=>obj(x)&&text(x.requestId,80)&&text(x.questionId,80)&&seq(x.revision)&&['acknowledged','unknown'].includes(String(x.state))&&date(x.checkedAt)&&x.simulated===true;
function isFeed(x:unknown):x is QuestionFeed{
  if(!obj(x)||x.schemaVersion!==1||x.executionAuthorized!==false||!['fixture','read-only','not-configured'].includes(String(x.mode))||
    !date(x.checkedAt)||!Array.isArray(x.questions)||x.questions.length>8200)return false;
  const valid=x.questions.every(r=>{
    if(!obj(r)||!obj(r.binding)||!obj(r.question)||!text(r.source,80)||!['external','fixture'].includes(String(r.mode))||
      !['pending','answered','denied','unknown','expired'].includes(String(r.displayState))||typeof r.canRespond!=='boolean'||(r.canRespond&&(x.mode!=='fixture'||r.mode!=='fixture'||r.displayState!=='pending'))||
      !(r.receipt===null||receipt(r.receipt)))return false;
    const b=r.binding,q=r.question;
    return ['instanceId','sessionId','taskId','runId'].every(k=>text(b[k],80))&&seq(b.attempt)&&seq(b.sessionRevision)&&text(q.id,80)&&seq(q.revision)&&
      ['ordinary','permission'].includes(String(q.kind))&&text(q.prompt)&&date(q.createdAt)&&date(q.expiresAt)&&typeof q.allowText==='boolean'&&
      Array.isArray(q.options)&&q.options.length<=6&&q.options.every(o=>obj(o)&&text(o.id,80)&&text(o.label,80))&&
      (q.kind!=='permission'||!q.allowText&&q.options.length===1&&q.options[0]?.id==='OPTION-DENY');
  });
  if(!valid)return false;
  const rows=x.questions as QuestionRow[];return new Set(rows.map(r=>key(r))).size===rows.length;
}
const key=(r:QuestionRow)=>r.binding.instanceId+':'+r.binding.sessionId+':'+r.question.id+':'+r.question.revision+':'+r.binding.sessionRevision;
const states={pending:'Pendiente',answered:'Respondida',denied:'Denegada',unknown:'Recepción o conexión desconocida',expired:'Caducada'};
@Component({
  selector:'app-agent-question-inbox',changeDetection:ChangeDetectionStrategy.OnPush,
  host:{'[hidden]':'(!feed() || feed()?.mode === "not-configured") && !failed()'},
  template:`
    <div class="inbox" role="region" aria-labelledby="questions-heading">
      <div class="actions"><h3 id="questions-heading">Preguntas y decisiones</h3><button type="button" class="secondary" (click)="refresh()" [disabled]="loading()">Actualizar preguntas</button></div>
      <p class="meta">Los mensajes de agentes se muestran como información no confiable. No se conceden permisos, gastos ni publicación desde esta bandeja.</p>
      <p aria-live="polite" class="notice">{{ message() }}</p>
      @if(actionMessage()){<p aria-live="polite" class="notice">{{ actionMessage() }}</p>}
      @if (feed();as data) {
        @if (data.mode==='fixture') {<p class="demo">Simulación local: las respuestas no llegan a ningún agente real.</p>}
        @if (data.questions.length===0) {<p>No hay preguntas registradas.</p>}
        <ul class="items">
          @for (r of data.questions;track rowKey(r)) {
            <li class="item">
              <h4>{{ r.question.kind==='permission'?'Solicitud de permiso':'Pregunta ordinaria' }} · {{ r.question.id }}</h4>
              <p class="meta">{{ r.source }} · {{ r.mode==='fixture'?'Simulación':'Local, solo lectura' }} · {{ r.binding.taskId }} · {{ r.binding.sessionId }} · {{ r.binding.runId }} · Intento {{ r.binding.attempt }}</p>
              <p class="badge">{{ labels[r.displayState] }}</p>
              <p>{{ r.question.prompt }}</p>
              <p class="meta">Caduca: {{ time(r.question.expiresAt) }} · Revisión {{ r.question.revision }}</p>
              @if(r.receipt;as ack){<p class="meta">{{ ack.state==='acknowledged'?'ACK recibido del adaptador simulado':'Sin confirmación de recepción' }} · {{ ack.requestId }}</p>}
              @if (r.canRespond&&!failed()&&!uncertain().has(rowKey(r))) {
                @if (selected()===rowKey(r)) {
                  @if(r.question.kind==='permission'){
                    <p>Denegar esta solicitud no concede ninguna autorización.</p>
                    <button type="button" (click)="submit(r,'OPTION-DENY')" [disabled]="sending()">Confirmar denegación</button>
                  } @else {
                    <div class="field"><label [for]="'option-'+r.question.id">Seleccionar respuesta</label>
                    <select [id]="'option-'+r.question.id" [value]="choice()" (change)="choice.set($any($event.target).value)">
                      <option value="">Elige una opción</option>@for(o of r.question.options;track o.id){<option [value]="o.id">{{ o.label }}</option>}
                      @if(r.question.allowText){<option value="FREE_TEXT">Otra respuesta</option>}
                    </select></div>
                    @if (choice()==='FREE_TEXT'){<div class="field"><label [for]="'text-'+r.question.id">Respuesta ordinaria</label><input type="text" [id]="'text-'+r.question.id" maxlength="500" [value]="answerText()" (input)="answerText.set($any($event.target).value)" /></div>}
                    <button type="button" (click)="submit(r,choice())" [disabled]="sending()||!choice()||(choice()==='FREE_TEXT'&&!answerText().trim())">Confirmar respuesta</button>
                  }
                  <button type="button" class="secondary" (click)="close()" [disabled]="sending()">Cerrar respuesta</button>
                } @else {<button type="button" class="secondary" (click)="open(r)" [disabled]="sending()">{{ r.question.kind==='permission'?'Revisar denegación':'Responder pregunta' }}</button>}
              } @else if (r.displayState==='pending') {<p class="meta">No se puede responder: capacidad no demostrada o conexión no fiable.</p>}
            </li>
          }
        </ul>
      }
    </div>
  `,styles:[panelStyles,`
    :host([hidden]){display:none}
    .inbox{margin-top:20px;border:1px solid var(--line);border-radius:var(--radius-sm);padding:16px;background:var(--panel);overflow-wrap:anywhere}
    .demo{background:var(--warning-bg);color:var(--warning);padding:8px;border-radius:8px;font-size:.84rem;font-weight:650}
    .badge{color:var(--accent);font-weight:650;font-size:.84rem} .badge,p{margin:8px 0}
    .field{margin-bottom:10px} .item button{margin:5px 8px 0 0} h4{margin:0;font-size:.95rem}
  `]
})
export class AgentQuestionInbox{
  private readonly http=inject(HttpClient);private readonly destroy=inject(DestroyRef);
  private timer:ReturnType<typeof setTimeout>|undefined;private request:Subscription|undefined;private action:Subscription|undefined;
  private closed=false;private failures=0;
  readonly feed=signal<QuestionFeed|null>(null);readonly loading=signal(false);readonly failed=signal(false);readonly sending=signal(false);
  readonly selected=signal<string|null>(null);readonly choice=signal('');readonly answerText=signal('');readonly uncertain=signal(new Set<string>());
  readonly message=signal('Consultando preguntas…');readonly actionMessage=signal('');readonly labels=states;readonly rowKey=key;
  constructor(){this.destroy.onDestroy(()=>{this.closed=true;clearTimeout(this.timer);this.request?.unsubscribe();this.action?.unsubscribe();});this.refresh();}
  refresh(){
    if(this.closed||this.loading())return;
    clearTimeout(this.timer);this.loading.set(true);
    this.request=this.http.get<unknown>('/api/agents/questions').pipe(timeout(10_000)).subscribe({
      next:value=>{if(!isFeed(value)){this.failure();return;}this.feed.set(value);this.failed.set(false);this.failures=0;
        if(!this.sending())this.message.set(value.mode==='not-configured'?'Bandeja sin configurar.':value.questions.length?'Preguntas observadas.':'No hay preguntas pendientes.');
        if(this.selected()&&!value.questions.some(r=>key(r)===this.selected()&&r.canRespond))this.close();this.schedule();},
      error:()=>this.failure()
    });
  }
  private failure(){this.failed.set(true);this.failures++;this.message.set('No se pudo actualizar la bandeja. Respuestas deshabilitadas.');this.schedule();}
  private schedule(){this.loading.set(false);if(!this.closed)this.timer=setTimeout(()=>this.refresh(),Math.min(60_000,15_000*2**this.failures));}
  open(r:QuestionRow){this.actionMessage.set('');this.selected.set(key(r));this.choice.set('');this.answerText.set('');}
  close(){this.selected.set(null);this.choice.set('');this.answerText.set('');}
  submit(r:QuestionRow,choice:string){
    if(this.closed||this.sending()||this.failed()||!r.canRespond||this.selected()!==key(r)||this.uncertain().has(key(r)))return;
    const q=r.question;
    if(q.kind==='permission'?choice!=='OPTION-DENY':choice==='FREE_TEXT'?!q.allowText||!this.answerText().trim():!q.options.some(o=>o.id===choice))return;
    const request:QuestionAction={...r.binding,requestId:crypto.randomUUID(),questionId:q.id,revision:q.revision,
      choiceId:choice==='FREE_TEXT'?null:choice,text:choice==='FREE_TEXT'?this.answerText().trim():null,
      confirmation:q.kind==='permission'?'deny-permission':'answer-question'};
    this.sending.set(true);this.actionMessage.set('Enviando respuesta explícita…');
    this.action=this.http.post<unknown>('/api/agents/questions/respond',request,{headers:{'x-di-operator-action':'1'},withCredentials:true}).pipe(timeout(10_000)).subscribe({
      next:value=>{
        this.sending.set(false);
        if(!receipt(value)||value.requestId!==request.requestId||value.questionId!==request.questionId||value.revision!==request.revision||value.state==='unknown'){this.unknown(r);return;}
        this.actionMessage.set('ACK recibido del adaptador simulado.');this.close();this.refresh();
      },
      error:(error:unknown)=>{
        this.sending.set(false);
        if(error instanceof HttpErrorResponse&&[400,401,403,409].includes(error.status)){this.actionMessage.set('Respuesta rechazada. Actualiza la pregunta.');this.close();this.refresh();return;}
        this.unknown(r);
      }
    });
  }
  private unknown(r:QuestionRow){this.uncertain.update(v=>new Set([...v,key(r)]));this.actionMessage.set('Recepción desconocida. No se reenvía automáticamente.');this.close();this.refresh();}
  time(v:string){return new Date(v).toLocaleString('es-ES');}
}
