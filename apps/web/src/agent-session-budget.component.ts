import { ChangeDetectionStrategy,Component,computed,input,linkedSignal,signal } from '@angular/core';
import type { AgentFeed,AgentRow } from './agent-console.component';
import type { BudgetDimension } from '../../api/src/delivery/budget-thresholds';
import { dimensions,isDimension,parseLimit } from './task-usage';
import { isLegacyOpenCodeSubtotal,parseSessionBudgets,sessionBudgetKey,sessionSelection,sessionStorageKey,sessionThreshold,sessionUsageLabels,sessionUsageState,updateSessionBudget,
  type SessionBudget } from './session-budget';
import { panelStyles } from './panel-ui';

@Component({
  selector:'app-agent-session-budget',changeDetection:ChangeDetectionStrategy.OnPush,
  styles:[panelStyles,`
    :host{display:block;min-width:0;margin-block:1rem}
    .budget-box{border:1px solid var(--line);border-radius:var(--radius-sm);padding:.75rem;min-width:0;overflow-wrap:anywhere}
    .fields{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,11rem),1fr));gap:.6rem}
    .fields>div{min-width:0} label{display:block;margin-bottom:.3rem}
    .actions{margin-top:.7rem}.result{border-left:3px solid currentColor;padding:.5rem .7rem}
  `],template:`
  <div class="budget-box" role="region" aria-labelledby="session-budget-heading">
    <h3 id="session-budget-heading">Presupuesto de sesión</h3>
    <p class="meta" role="status" aria-label="Estado del presupuesto de sesión">{{ stateText() }}</p>
    @if (state()==='current') {
      <div class="fields">
        <div><label for="session-budget-stream">Stream de sesión</label>
          <select id="session-budget-stream" #stream [value]="streamId()" (change)="chooseStream(stream.value)">
            <option value="">Seleccionar stream</option>
            @for (s of row().usage??[];track s.id) { <option [value]="s.id">{{ s.id }}</option> }
          </select></div>
        <div><label for="session-budget-dimension">Dimensión de sesión</label>
          <select id="session-budget-dimension" #dimension [value]="dimensionId()" [disabled]="!selectedStream()||legacySubtotal()" (change)="chooseDimension(dimension.value)">
            <option value="">Seleccionar dimensión</option>
            @for(d of dimensionOptions;track d){<option [value]="d">{{ labels[d] }}</option>}
          </select></div>
      </div>
      @if (legacySubtotal()) {
        <p role="status" aria-label="Presupuesto de subtotal no acreditado">Umbral indeterminado: subtotal OpenCode input + salida visible, no total normalizado. Los límites guardados para este stream no generan alertas.</p>
      }
      @if (selection();as key) {
        <label for="session-budget-limit">Límite de sesión ({{ key.dimension==='totalTokens'?'tokens':'microUSD; 1 USD = 1 000 000 microUSD' }})</label>
        <input id="session-budget-limit" type="text" inputmode="numeric" maxlength="16" #limit [value]="draft()" (input)="draft.set(limit.value)" aria-describedby="session-budget-description" />
        <p id="session-budget-description" class="meta">Solo subtotales de este stream de sesión, sin sumar otros agentes ni tareas. Aviso, no bloqueo ni saldo disponible.</p>
        <div class="actions">
          <button type="button" class="secondary" [disabled]="!validLimit()" (click)="save()">Guardar presupuesto de sesión</button>
          @if(currentBudget()){<button type="button" class="secondary" (click)="remove()">Quitar presupuesto de sesión</button>}
        </div>
        @if (assessment();as result) { <p class="result" role="status" aria-label="Umbral observado de sesión">{{ result }}. Cobertura no certificada.</p> }
        @else {<p>Presupuesto de sesión sin configurar.</p>}
      }
    }
    <p class="meta">Preferencias de sesión separadas de las tareas importadas. Se guardan únicamente en este navegador; no se envían a agentes o modelos.</p>
    @if(row().mode==='external'&&(preferences().length||storageError())){
      <button type="button" class="secondary" (click)="clear()">Borrar todos los presupuestos de sesión</button>
    }
    @if(storageError()){<p role="alert">{{ storageError() }}</p>}
  </div>`
})
export class AgentSessionBudget {
  readonly row=input.required<AgentRow>();
  readonly feed=input.required<AgentFeed|null>();
  readonly labels=dimensions;
  readonly dimensionOptions=Object.keys(dimensions) as BudgetDimension[];
  readonly draft=signal('');
  readonly preferences=signal<SessionBudget[]>([]);
  readonly storageError=signal('');
  readonly state=computed(()=>sessionUsageState(this.row(),this.feed()));
  private readonly identity=computed(()=>{const r=this.row();return JSON.stringify([r.mode,r.instanceId,r.sessionId,r.adapter,r.adapterVersion]);});
  // Reset dependent selection synchronously with a new target or lost observation.
  // An asynchronous effect can overwrite the next user selection after switching details.
  readonly streamId=linkedSignal<{identity:string;current:boolean;available:string[]},string>({
    source:()=>({identity:this.identity(),current:this.state()==='current',available:this.row().usage?.map(s=>s.id)??[]}),
    computation:(next,previous)=>next.current&&previous?.source.current&&previous.source.identity===next.identity&&next.available.includes(previous.value)?previous.value:''
  });
  readonly dimensionId=linkedSignal<BudgetDimension|''>(()=>{
    // Track both target identity and selected stream; never carry a dimension across either.
    this.identity();this.streamId();return '';
  });
  readonly stateText=computed(()=>{
    // Evaluate the linked selections even while controls are hidden for stale/unknown data,
    // so recovery always starts with explicit selection rather than a prior stale limit.
    this.streamId();this.dimensionId();return sessionUsageLabels[this.state()];
  });
  readonly selectedStream=computed(()=>this.row().usage?.find(s=>s.id===this.streamId())??null);
  readonly legacySubtotal=computed(()=>{const s=this.selectedStream();return !!s&&isLegacyOpenCodeSubtotal(s);});
  readonly selection=computed(()=>{
    const stream=this.selectedStream(),dimension=this.dimensionId();
    return this.state()==='current'&&stream&&dimension?sessionSelection(this.row(),stream,dimension):null;
  });
  readonly currentBudget=computed(()=>{const key=this.selection();return key?this.preferences().find(p=>sessionBudgetKey(p)===sessionBudgetKey(key))??null:null;});
  readonly validLimit=computed(()=>parseLimit(this.draft())!==null);
  readonly assessment=computed(()=>{
    const budget=this.currentBudget(),stream=this.selectedStream();
    if(!budget||!stream||this.state()!=='current')return null;
    const c=sessionThreshold(stream,budget.dimension,budget.limit);
    if(c.status==='unknown')return c.reason==='partial-below'?'Umbral indeterminado: faltan observaciones':'Umbral indeterminado: sin valor observado';
    return {'observed-at-or-over':'Subtotal de sesión alcanzó o superó el 100 % del límite','observed-critical':'Subtotal de sesión alcanzó el 90 % del límite',
      'observed-warning':'Subtotal de sesión alcanzó el 70 % del límite','observed-below':'Subtotal de sesión inferior al 70 %; no garantiza margen'}[c.status];
  });
  constructor(){
    try{this.preferences.set(parseSessionBudgets(localStorage.getItem(sessionStorageKey)));}catch{this.storageError.set('Presupuestos de sesión locales no disponibles o inválidos.');}
  }
  chooseStream(v:string){this.streamId.set(v);this.chooseDimension('');}
  chooseDimension(v:string){this.dimensionId.set(isDimension(v)?v:'');this.draft.set(String(this.currentBudget()?.limit??''));}
  private persist(next:SessionBudget[]){
    if(this.row().mode!=='external')return;
    try{localStorage.setItem(sessionStorageKey,JSON.stringify({schemaVersion:1,entries:next}));this.preferences.set(next);this.storageError.set('');}
    catch{this.storageError.set('No se pudo guardar el presupuesto de sesión.');}
  }
  save(){
    const key=this.selection(),limit=parseLimit(this.draft());if(!key||limit===null)return;
    try{this.persist(updateSessionBudget(this.preferences(),key,limit));}
    catch{this.storageError.set('Máximo de 32 presupuestos de sesión. Borra uno antes de continuar.');}
  }
  remove(){const key=this.selection();if(key){this.persist(updateSessionBudget(this.preferences(),key,null));this.draft.set('');}}
  clear(){
    if(this.row().mode!=='external')return;
    try{localStorage.removeItem(sessionStorageKey);this.preferences.set([]);this.draft.set('');this.storageError.set('');}
    catch{this.storageError.set('No se pudieron borrar los presupuestos de sesión.');}
  }
}
