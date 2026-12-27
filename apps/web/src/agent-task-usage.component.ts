import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { timeout, type Subscription } from 'rxjs';
import { budgetKey, dimensions, isDimension, parseBudgets, parseLimit, selectedMetric, storageKey, taskThreshold, updateBudget,
  validTaskFeed, type LocalBudget, type BudgetKey, type TaskFeed } from './task-usage';
import type { BudgetDimension } from '../../api/src/delivery/budget-thresholds';
import { panelStyles } from './panel-ui';

@Component({
  selector:'app-agent-task-usage',changeDetection:ChangeDetectionStrategy.OnPush,
  styles:[panelStyles,`
    :host{display:block;min-width:0;margin-block:1.5rem} section{border:1px solid var(--line);border-radius:1rem;padding:1rem;min-width:0}
    header{display:flex;align-items:start;gap:1rem;justify-content:space-between;flex-wrap:wrap}
    h2{margin:0} p{overflow-wrap:anywhere} .fields{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,13rem),1fr));gap:1rem}
    .fields>div{min-width:0} label{display:block;font-weight:600;margin-bottom:.3rem}
    select,input{width:100%;min-width:0;box-sizing:border-box;padding:.6rem;font:inherit;color:inherit;background:var(--field);border:1px solid var(--line);border-radius:.5rem}
    .actions{display:flex;gap:.6rem;flex-wrap:wrap;align-items:center;margin-top:1rem}
    .result{border-left:3px solid currentColor;padding:.75rem;margin-top:1rem;overflow-wrap:anywhere}
    .metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,12rem),1fr));gap:.6rem;margin-block:1rem}
    .metrics div{min-width:0;border:1px solid var(--line);border-radius:.5rem;padding:.6rem;overflow-wrap:anywhere}
    dt{font-weight:600} dd{margin:0} .meta{font-size:.875rem}
  `],template:`
  <section aria-labelledby="task-usage-heading">
    <header><div><h2 id="task-usage-heading">Consumo por tarea importada</h2>
      <p>Datos de tareas del adaptador, sin vincular a agentes o sesiones. Las fuentes pueden solaparse y nunca se suman.</p></div>
      <button type="button" class="secondary" [disabled]="loading()" (click)="refresh()">Actualizar consumo</button></header>
    <p role="status">{{ connection() }}</p>
    @if (feed()?.snapshot; as snapshot) {
      <p class="meta">Adaptador: {{ snapshot.adapter.id }} · {{ snapshot.adapter.version }}. {{ snapshot.returnedTasks }} de {{ snapshot.totalTasks }} tareas; {{ snapshot.omittedEvents }} eventos omitidos.
        Última lectura: {{ feed()?.readAt }}. {{ feed()?.cached ? 'Lectura en caché.' : '' }} Frescura de ejecución no observada; no es consumo en directo.</p>
      @if (snapshot.tasks.length) {
        <div class="fields">
          <div><label for="import-task">Tarea de origen</label>
            <select id="import-task" #task [value]="taskId()" (change)="chooseTask(task.value)">
              <option value="">Seleccionar tarea</option>
              @for (t of snapshot.tasks; track t.taskId) { <option [value]="t.taskId">{{ t.taskId.slice(0,16) }}…</option> }
            </select></div>
          <div><label for="import-stream">Stream de consumo</label>
            <select id="import-stream" #stream [disabled]="!selectedTask()" [value]="streamId()" (change)="chooseStream(stream.value)">
              <option value="">Seleccionar stream</option>
              @for (s of selectedTask()?.streams??[]; track s.id) { <option [value]="s.id">{{ s.id }}</option> }
            </select></div>
          <div><label for="import-dimension">Dimensión del presupuesto</label>
            <select id="import-dimension" #dimension [disabled]="!selectedStream()" [value]="dimensionId()" (change)="chooseDimension(dimension.value)">
              <option value="">Seleccionar dimensión</option>
              @for (d of dimensionOptions; track d) { <option [value]="d">{{ labels[d] }}</option> }
            </select></div>
        </div>
      } @else { <p>No se observaron tareas en esta fuente.</p> }
      @if (selectedTask(); as selected) {
        <p class="meta">Identificador opaco: {{ selected.taskId }}. Cobertura: {{ selected.usageCoverage==='none'?'sin datos':'parcial' }}.</p>
      }
      @if (selectedStream(); as stream) {
        <dl class="metrics" aria-label="Dimensiones del stream seleccionado">
          @for (d of dimensionOptions; track d) {
            <div><dt>{{ labels[d] }}</dt><dd>{{ renderMetric(metricFor(stream,d)) }}</dd></div>
          }
        </dl>
        @if (selection(); as key) {
          <label for="import-limit">Límite local ({{ key.dimension==='totalTokens'?'tokens':'microUSD; 1 USD = 1 000 000 microUSD' }})</label>
          <input id="import-limit" inputmode="numeric" maxlength="16" #limit [value]="draft()" (input)="draft.set(limit.value)" aria-describedby="import-budget-note" />
          <p id="import-budget-note">Solo aviso sobre subtotales importados; no limita ni interrumpe agentes, no verifica facturas ni saldo.</p>
          <div class="actions">
            <button type="button" class="secondary" [disabled]="!validLimit()" (click)="save()">Guardar presupuesto local</button>
            @if (currentBudget()) { <button type="button" class="secondary" (click)="remove()">Quitar presupuesto</button> }
          </div>
          @if (assessment(); as outcome) {
            <p class="result" role="status">{{ outcome }}. Cobertura parcial; frescura de ejecución desconocida.</p>
          } @else { <p>Presupuesto sin configurar.</p> }
        }
      }
    }
    <p class="meta">Los límites guardados permanecen solo en este navegador (hasta 32 selecciones). No se envían a la API, al agente ni al modelo.</p>
    @if (preferences().length || storageError()) { <button type="button" class="secondary" (click)="clear()">Borrar todos los presupuestos locales</button> }
    @if (storageError()) { <p role="alert">{{ storageError() }}</p> }
  </section>
  `
})
export class AgentTaskUsage {
  private readonly http=inject(HttpClient);
  private readonly destroy=inject(DestroyRef);
  private timer:ReturnType<typeof setTimeout>|undefined;
  private request:Subscription|undefined;
  private closed=false;
  readonly feed=signal<TaskFeed|null>(null);
  readonly loading=signal(false);
  readonly failed=signal(false);
  readonly taskId=signal('');
  readonly streamId=signal('');
  readonly dimensionId=signal<BudgetDimension|''>('');
  readonly draft=signal('');
  readonly preferences=signal<LocalBudget[]>([]);
  readonly storageError=signal('');
  readonly labels=dimensions;
  readonly dimensionOptions=Object.keys(dimensions) as BudgetDimension[];
  readonly metricFor=selectedMetric;
  readonly selectedTask=computed(()=>this.feed()?.snapshot?.tasks.find(t=>t.taskId===this.taskId())??null);
  readonly selectedStream=computed(()=>this.selectedTask()?.streams.find(s=>s.id===this.streamId())??null);
  readonly selection=computed<BudgetKey|null>(()=>{
    const s=this.feed()?.snapshot,t=this.selectedTask(),stream=this.selectedStream(),dimension=this.dimensionId();
    return s&&t&&stream&&dimension?{adapterId:s.adapter.id,adapterVersion:s.adapter.version,taskId:t.taskId,streamId:stream.id,dimension}:null;
  });
  readonly currentBudget=computed(()=>{const key=this.selection();return key?this.preferences().find(p=>budgetKey(p)===budgetKey(key))??null:null;});
  readonly validLimit=computed(()=>parseLimit(this.draft())!==null);
  readonly assessment=computed(()=>{
    const stream=this.selectedStream(),budget=this.currentBudget();
    if(!stream||!budget)return null;
    const c=taskThreshold(selectedMetric(stream,budget.dimension),budget.dimension,budget.limit);
    if(c.status==='unknown')return c.reason==='partial-below'?'Umbral indeterminado: faltan observaciones':'Umbral indeterminado: sin valor observado';
    return {'observed-at-or-over':'Subtotal importado alcanzó o superó el 100 % del límite','observed-critical':'Subtotal importado alcanzó el 90 % del límite','observed-warning':'Subtotal importado alcanzó el 70 % del límite','observed-below':'Subtotal importado inferior al 70 %; no garantiza margen'}[c.status];
  });
  readonly connection=computed(()=>this.failed()?'No se pudo leer el consumo; datos desconocidos':!this.feed()?'Consultando consumo…':
    {ok:'Datos de consumo importados','not-configured':'Consumo sin configurar: DI_TASK_METRICS_DIR','unavailable':'Fuente de consumo no disponible','remote-disabled':'Consumo local no disponible en acceso remoto'}[this.feed()!.status]);
  constructor(){
    try{this.preferences.set(parseBudgets(localStorage.getItem(storageKey)));}catch{this.storageError.set('Presupuestos locales no disponibles o inválidos.');}
    this.destroy.onDestroy(()=>{this.closed=true;clearTimeout(this.timer);this.request?.unsubscribe();});
    this.refresh();
  }
  refresh(){
    if(this.closed||this.loading())return;
    clearTimeout(this.timer);this.loading.set(true);
    this.request=this.http.get<unknown>('/api/agents/task-usage').pipe(timeout(10_000)).subscribe({
      next:v=>{
        if(!validTaskFeed(v)){this.failure();return;}
        const old=this.feed()?.snapshot?.adapter;
        this.feed.set(v);this.failed.set(false);
        if(!this.selectedTask()||!old||old.id!==v.snapshot?.adapter.id||old.version!==v.snapshot?.adapter.version)this.chooseTask('');
        else if(!this.selectedStream())this.chooseStream('');
        this.schedule();
      },error:()=>this.failure()
    });
  }
  private failure(){this.feed.set(null);this.failed.set(true);this.chooseTask('');this.schedule();}
  private schedule(){this.loading.set(false);if(!this.closed)this.timer=setTimeout(()=>this.refresh(),60_000);}
  chooseTask(v:string){this.taskId.set(v);this.chooseStream('');}
  chooseStream(v:string){this.streamId.set(v);this.chooseDimension('');}
  chooseDimension(v:string){this.dimensionId.set(isDimension(v)?v:'');this.draft.set(String(this.currentBudget()?.limit??''));}
  private persist(next:LocalBudget[]){
    try{localStorage.setItem(storageKey,JSON.stringify({schemaVersion:1,entries:next}));this.preferences.set(next);this.storageError.set('');}
    catch{this.storageError.set('No se pudo guardar el presupuesto local.');}
  }
  save(){
    const key=this.selection(),limit=parseLimit(this.draft());
    if(!key||limit===null)return;
    try{this.persist(updateBudget(this.preferences(),key,limit));}
    catch{this.storageError.set('Máximo de 32 presupuestos locales. Borra uno antes de continuar.');}
  }
  remove(){const key=this.selection();if(key){this.persist(updateBudget(this.preferences(),key,null));this.draft.set('');}}
  clear(){
    try{localStorage.removeItem(storageKey);this.preferences.set([]);this.draft.set('');this.storageError.set('');}
    catch{this.storageError.set('No se pudieron borrar los presupuestos locales.');}
  }
  renderMetric(m:ReturnType<typeof selectedMetric>){return (m.knownSubtotal===null?'Desconocido':String(m.knownSubtotal))+' · '+m.knownObservations+' observadas, '+m.missingObservations+' sin datos';}
}
