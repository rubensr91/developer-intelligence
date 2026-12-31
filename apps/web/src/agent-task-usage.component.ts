import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { timeout, type Subscription } from 'rxjs';
import { budgetKey, dimensions, isDimension, parseLimit, selectedMetric, taskThreshold, type BudgetKey, type TaskFeed } from './task-usage';
import { TaskBudgetState } from './task-budget-state';
import { compactTaskDigest,formatBudgetLimit } from './budget-display';
import type { BudgetDimension } from '../../api/src/delivery/budget-thresholds';
import { panelStyles } from './panel-ui';

type HistoryTask=NonNullable<TaskFeed['snapshot']>['tasks'][number];
const dates=new Intl.DateTimeFormat('es',{dateStyle:'medium',timeStyle:'short'});
const numbers=new Intl.NumberFormat('es');
const outcomes={completed:'Terminada',failed:'Fallida',blocked:'Bloqueada',cancelled:'Cancelada',unknown:'Resultado pendiente'};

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
    .history{list-style:none;padding:0;margin:1rem 0}
    .history li{border-top:1px solid var(--line);padding:.8rem 0;overflow-wrap:anywhere}
    .history h3,.history p{margin:0 0 .35rem}
    .usage-line{display:flex;flex-wrap:wrap;gap:.25rem 1rem;font-variant-numeric:tabular-nums}
    summary{cursor:pointer;font-weight:600;padding:.5rem 0}
    form{max-width:28rem;margin-top:.7rem}
    .sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0;}
  `],template:`
  <section aria-labelledby="task-usage-heading">
    <header><div><h2 id="task-usage-heading">Historial de consumo por tarea</h2>
      <p>Consulta los tokens registrados para cada tarea. Puedes ponerle un nombre para reconocerla después.</p></div>
      <button type="button" class="secondary" [disabled]="loading()" (click)="refresh()">Actualizar consumo</button></header>
    <p role="status" aria-label="Estado de importación">{{ connection() }}</p>
    @if (feed()?.snapshot; as snapshot) {
      @if (snapshot.tasks.length) {
        <p class="meta">{{ snapshot.returnedTasks }} de {{ snapshot.totalTasks }} tareas. Los valores pueden estar incompletos; las fuentes se muestran por separado.</p>
        <ul class="history" aria-label="Tareas recientes">
          @for (t of snapshot.tasks; track t.taskId) {
            <li>
              <h3>{{ names()[t.taskId] || 'Tarea sin nombre' }}</h3>
              <p class="meta">{{ taskDate(t) }} · {{ taskOutcome(t) }}</p>
              <p class="usage-line">
                @for (source of t.streams; track source.id) {
                  <span>{{ sourceName(source.id) }}: {{ observedTokens(source) }}</span>
                } @empty { <span>Sin datos de consumo</span> }
              </p>
              <details>
                <summary [attr.aria-label]="'Cambiar nombre: ' + (names()[t.taskId] || 'tarea sin nombre') + ', ' + taskDate(t)">Cambiar nombre</summary>
                <form (submit)="$event.preventDefault(); saveName(t.taskId, name.value)">
                  <label [for]="'task-name-' + $index">Nombre de la tarea</label>
                  <input [id]="'task-name-' + $index" #name maxlength="80" [value]="names()[t.taskId] || ''" />
                  <p class="meta">Se guarda en este navegador. Déjalo vacío para quitar el nombre.</p>
                  <button type="submit" class="secondary">Guardar nombre</button>
                </form>
              </details>
            </li>
          }
        </ul>
        <p role="status">{{ nameFeedback() }}</p>
      } @else { <p>Aún no hay tareas registradas.</p> }
    }
    <details>
      <summary>Costes, presupuestos y datos técnicos</summary>
      <p>Consumo sin vincular a agentes o sesiones. Las fuentes pueden solaparse y nunca se suman.</p>
    @if (feed()?.snapshot; as snapshot) {
      <p class="meta">Adaptador: {{ snapshot.adapter.id }} · {{ snapshot.adapter.version }}. {{ snapshot.returnedTasks }} de {{ snapshot.totalTasks }} tareas; {{ snapshot.omittedEvents }} eventos omitidos.
        Última lectura: {{ feed()?.readAt }}. {{ feed()?.cached ? 'Lectura en caché.' : '' }} Frescura de ejecución no observada; no es consumo en directo.</p>
    }
    <p class="result" role="status" aria-label="Estado de declaración persistida">{{ declarationStatus() }}</p>
    <p class="meta">La declaración persistida es una acción explícita del operador. La coincidencia usa solo el digest de observación (sin instancia de origen); no modifica el binding ni atribuye el consumo a un agente, y las fuentes pueden haber cambiado después de confirmar.</p>
    @if (feed()?.snapshot; as snapshot) {
      @if (snapshot.tasks.length) {
        <div class="fields">
          <div><label for="import-task">Tarea de origen</label>
            <select id="import-task" #task [value]="taskId()" (change)="chooseTask(task.value)">
              <option value="">Seleccionar tarea</option>
              @for (t of snapshot.tasks; track t.taskId) { <option [value]="t.taskId">{{ names()[t.taskId] || taskDate(t) }} · {{ compactTask(t.taskId) }}</option> }
            </select></div>
           <div><label for="import-stream">Fuente de consumo</label>
            <select id="import-stream" #stream [disabled]="!selectedTask()" [value]="streamId()" (change)="chooseStream(stream.value)">
              <option value="">Seleccionar stream</option>
               @for (s of selectedTask()?.streams??[]; track s.id) { <option [value]="s.id">{{ sourceName(s.id) }}</option> }
            </select></div>
          <div><label for="import-dimension">Dimensión del presupuesto</label>
            <select id="import-dimension" #dimension [disabled]="!selectedStream()" [value]="dimensionId()" (change)="chooseDimension(dimension.value)">
              <option value="">Seleccionar dimensión</option>
              @for (d of dimensionOptions; track d) { <option [value]="d">{{ labels[d] }}</option> }
            </select></div>
        </div>
      } @else { <p>No se observaron tareas en esta fuente.</p> }
      @if (selectedTask(); as selected) {
        <p class="meta">Identificador opaco: <span [attr.title]="selected.taskId" aria-hidden="true">{{compactTask(selected.taskId)}}</span><span class="sr-only">{{selected.taskId}}</span>. Cobertura: {{ selected.usageCoverage==='none'?'sin datos':'parcial' }}.</p>
      }
      @if (selectedStream(); as stream) {
        <dl class="metrics" aria-label="Dimensiones del stream seleccionado">
          @for (d of dimensionOptions; track d) {
            <div><dt>{{ labels[d] }}</dt><dd>{{ renderMetric(metricFor(stream,d)) }}</dd></div>
          }
        </dl>
        @if (selection(); as key) {
          <label for="import-limit">Límite local ({{ key.dimension==='totalTokens'?'tokens':'microUSD; 1 USD = 1 000 000 microUSD' }})</label>
          <input id="import-limit" inputmode="numeric" maxlength="16" #limit [value]="draft()" (input)="draft.set(limit.value)" [attr.aria-describedby]="draftUsd()?'import-budget-note import-budget-usd':'import-budget-note'" />
          @if(draftUsd();as usd){<p id="import-budget-usd" class="meta">Equivale a {{usd}}.</p>}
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
    </details>
  </section>
  `
})
export class AgentTaskUsage {
  private readonly http=inject(HttpClient);
  private readonly destroy=inject(DestroyRef);
  private timer:ReturnType<typeof setTimeout>|undefined;
  private request:Subscription|undefined;
  private closed=false;
  private readonly state=inject(TaskBudgetState);
  readonly feed=this.state.feed;
  readonly loading=signal(false);
  readonly failed=this.state.failed;
  readonly taskId=signal('');
  readonly streamId=signal('');
  readonly dimensionId=signal<BudgetDimension|''>('');
  readonly draft=signal('');
  readonly names=signal<Record<string,string>>({});
  readonly nameFeedback=signal('');
  readonly preferences=this.state.preferences;
  readonly storageError=this.state.storageError;
  readonly labels=dimensions;
  readonly compactTask=compactTaskDigest;
  readonly dimensionOptions=Object.keys(dimensions) as BudgetDimension[];
  readonly metricFor=selectedMetric;
  readonly selectedTask=computed(()=>this.feed()?.snapshot?.tasks.find(t=>t.taskId===this.taskId())??null);
  readonly selectedStream=computed(()=>this.selectedTask()?.streams.find(s=>s.id===this.streamId())??null);
  readonly declarationStatus=computed(()=>{
    const feed=this.feed(),task=this.selectedTask();
    if(!feed){
      return this.failed()
        ? 'No se pudo leer el consumo; estado de declaraciones desconocido; no se afirma vínculo.'
        : 'Estado de declaraciones: consultando…';
    }
    if(feed.linkDeclarations.status==='not-configured')return 'Declaraciones persistentes: sin configurar (DI_TASK_USAGE_LINK_DIR); no se afirma vínculo alguno.';
    if(feed.linkDeclarations.status==='unavailable')return 'Inventario de declaraciones ilegible o no disponible; estado desconocido; no se afirma vínculo.';
    if(feed.linkDeclarations.status==='remote-disabled')return 'Declaraciones persistentes no disponibles en acceso remoto; no se afirma vínculo alguno.';
    if(feed.status!=='ok')return 'Inventario de declaraciones disponible; sin snapshot de consumo no hay tareas para seleccionar; no se afirma vínculo.';
    if(!task)return 'Inventario de declaraciones disponible; selecciona una tarea para ver la coincidencia por digest de observación (instancia de origen sin verificar).';
    const status=task.declaration.status,match=task.declaration.match;
    if(status==='absent')return 'Declaración persistida: ausente para esta observación; no se afirma vínculo ni instancia de origen.';
    if(status==='not-configured')return 'Declaraciones persistentes: sin configurar (DI_TASK_USAGE_LINK_DIR); no se afirma vínculo alguno.';
    if(status==='unreadable')return 'Declaraciones persistentes: inventario ilegible o no disponible; estado desconocido; no se afirma vínculo.';
    const suffix=match==='observation-digest-only'?'; coincidencia solo por digest de observación, instancia de origen sin verificar y binding sin cambios.':'';
    if(status==='possible-declaration')return 'Declaración persistida: posible declaración explícita de operador; coincidencia solo por digest de observación (no es prueba exacta de vínculo), instancia de origen sin verificar y binding sin cambios.';
    if(status==='expired')return 'Declaración persistida: expirada'+suffix;
    if(status==='revoked')return 'Declaración persistida: revocada'+suffix;
    if(!task.declaration.declarationPersisted&&task.declaration.conflictAttempt)return 'Declaración persistida: ambigua por intento conflictivo sin declaración persistida; no se afirma vínculo ni instancia de origen.';
    return 'Declaración persistida: ambigua por conflicto contra la declaración activa, varias coincidencias o histórico mixto; no se afirma vínculo ni instancia de origen.';
  });
  readonly selection=computed<BudgetKey|null>(()=>{
    const s=this.feed()?.snapshot,t=this.selectedTask(),stream=this.selectedStream(),dimension=this.dimensionId();
    return s&&t&&stream&&dimension?{adapterId:s.adapter.id,adapterVersion:s.adapter.version,taskId:t.taskId,streamId:stream.id,dimension}:null;
  });
  readonly currentBudget=computed(()=>{const key=this.selection();return key?this.preferences().find(p=>budgetKey(p)===budgetKey(key))??null:null;});
  readonly validLimit=computed(()=>parseLimit(this.draft())!==null);
  readonly draftUsd=computed(()=>{
    const limit=parseLimit(this.draft()),dimension=this.dimensionId();
    return limit!==null&&dimension&&dimension!=='totalTokens'?formatBudgetLimit(limit,dimension):null;
  });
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
    this.destroy.onDestroy(()=>{this.closed=true;clearTimeout(this.timer);this.request?.unsubscribe();this.state.fail();});
    this.refresh();
  }
  refresh(){
    if(this.closed||this.loading())return;
    clearTimeout(this.timer);this.loading.set(true);
    this.request=this.http.get<unknown>('/api/agents/task-usage').pipe(timeout(10_000)).subscribe({
      next:v=>{
        const old=this.feed()?.snapshot?.adapter;
         if(!this.state.publish(v)){this.chooseTask('');this.schedule();return;}
         this.readNames();
        const next=this.feed()?.snapshot?.adapter;
        if(!this.selectedTask()||!old||old.id!==next?.id||old.version!==next?.version)this.chooseTask('');
        else if(!this.selectedStream())this.chooseStream('');
        this.schedule();
      },error:()=>this.failure()
    });
  }
  private failure(){this.state.fail();this.chooseTask('');this.schedule();}
  private schedule(){this.loading.set(false);if(!this.closed)this.timer=setTimeout(()=>this.refresh(),60_000);}
  taskDate(task:HistoryTask){
    const date=task.startedAt??task.finishedAt;
    return date?dates.format(new Date(date)):'Fecha desconocida';
  }
  taskOutcome(task:HistoryTask){return outcomes[task.outcome??'unknown'];}
  sourceName(id:string){return id==='native'?'OpenCode':id==='go'?'OpenCode Go':id;}
  observedTokens(stream:HistoryTask['streams'][number]){
    const total=selectedMetric(stream,'totalTokens').knownSubtotal;
    return total===null?'sin tokens registrados':`${numbers.format(total)} tokens`;
  }
  private nameKey(taskId:string){
    const adapter=this.feed()?.snapshot?.adapter;
    return JSON.stringify(['di.task-name.v1',adapter?.id,adapter?.version,taskId]);
  }
  private readNames(){
    const names:Record<string,string>={};
    try {
      for(const task of this.feed()?.snapshot?.tasks??[]){
        const name=localStorage.getItem(this.nameKey(task.taskId));
        if(name&&name.length<=80)names[task.taskId]=name;
      }
    } catch { this.nameFeedback.set('No se pudieron leer los nombres guardados en este navegador.'); }
    this.names.set(names);
  }
  saveName(taskId:string,value:string){
    const name=value.trim();
    if(name.length>80||!this.feed()?.snapshot?.tasks.some(t=>t.taskId===taskId))return;
    try {
      if(name)localStorage.setItem(this.nameKey(taskId),name);
      else localStorage.removeItem(this.nameKey(taskId));
      this.names.update(names=>({...names,[taskId]:name}));
      this.nameFeedback.set(name?'Nombre guardado.':'Nombre quitado.');
    } catch { this.nameFeedback.set('No se pudo guardar el nombre en este navegador.'); }
  }
  chooseTask(v:string){this.taskId.set(v);this.chooseStream('');}
  chooseStream(v:string){this.streamId.set(v);this.chooseDimension('');}
  chooseDimension(v:string){this.dimensionId.set(isDimension(v)?v:'');this.draft.set(String(this.currentBudget()?.limit??''));}
  save(){
    const key=this.selection(),limit=parseLimit(this.draft());
    if(!key||limit===null)return;
    this.state.update(key,limit);
  }
  remove(){const key=this.selection();if(key&&this.state.update(key,null))this.draft.set('');}
  clear(){if(this.state.clear())this.draft.set('');}
  renderMetric(m:ReturnType<typeof selectedMetric>){return (m.knownSubtotal===null?'Desconocido':String(m.knownSubtotal))+' · '+m.knownObservations+' observadas, '+m.missingObservations+' sin datos';}
}
