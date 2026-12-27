import { ChangeDetectionStrategy,Component,computed,inject } from '@angular/core';
import { TaskBudgetState } from './task-budget-state';
import { projectTaskBudgetAttention,type TaskBudgetAlert } from './task-budget-attention';
import { dimensions } from './task-usage';
import { compactTaskDigest,formatBudgetLimit } from './budget-display';
import { panelStyles } from './panel-ui';

@Component({selector:'app-agent-task-budget-attention',changeDetection:ChangeDetectionStrategy.OnPush,styles:[panelStyles,`
  .task-attention{margin-top:12px;padding-top:10px;border-top:1px solid var(--line);min-width:0;}
  h3{font-size:.88rem;margin:0 0 4px;}
  .task-alerts{list-style:none;padding:0;margin:6px 0;display:grid;gap:5px;}
  .task-alerts li{min-width:0;overflow-wrap:anywhere;display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:4px 12px;
    background:var(--field);border:1px solid var(--line);border-radius:var(--radius-sm);padding:10px 12px;}
  .task-alerts li.threshold{border-inline-start:3px solid var(--warning);}
  .task-alerts li strong{font-size:.86rem;}
  .task-alerts p{margin:0;font-size:.78rem;}
  .threshold-label{font-weight:650;color:var(--warning);}
  .sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0;}
  @media(max-width:600px){.task-alerts li{grid-template-columns:1fr;}}
`],template:`
@if (result();as data) {
  @if(data.status==='unavailable'||data.configured) {
    <div class="task-attention" role="region" aria-labelledby="task-attention-heading">
      <h3 id="task-attention-heading">Presupuestos locales de tareas importadas · sin vincular</h3>
      <p class="meta">Solo este navegador. Datos parciales de origen, nunca atribuidos a agente o sesión. Frescura de ejecución desconocida; no es consumo en directo.</p>
      <div role="status" aria-label="Estado de alertas de presupuesto de tareas">
        @if(data.status==='unavailable'){<p class="meta">Preferencias de tareas locales no disponibles; no hay evaluación de presupuesto.</p>}
        @else {
          <p class="meta">{{data.configured}} presupuestos de tarea · {{data.total}} avisos o umbrales indeterminados.</p>
          @if(data.below){<p class="meta">{{data.below}} subtotales importados por debajo del 70 %; no garantiza margen ni resolución.</p>}
        }
      </div>
      @if(data.alerts.length){
        <ul class="task-alerts">
          @for(alert of data.alerts;track alert.id){
            <li [class.threshold]="alert.status!=='unknown'">
              <div>
                <strong>{{ title(alert) }}</strong>
                <p class="meta">Tarea de origen: <span [attr.title]="alert.taskId" aria-hidden="true">{{compactTask(alert.taskId)}}</span><span class="sr-only">{{alert.taskId}}</span></p>
                <p class="meta">{{alert.adapterId}} {{alert.adapterVersion}} · {{alert.streamId}} · {{labels[alert.dimension]}}</p>
              </div>
              <div>
                <p>Límite local: {{formatLimit(alert.limit,alert.dimension)}}</p>
                @if(alert.subtotal!==null){<p class="threshold-label">Subtotal importado: {{alert.subtotal}} {{alert.dimension==='totalTokens'?'tokens':'USD'}}</p>}
                <p>{{ detail(alert) }}</p>
                @if(alert.readAt){<p class="meta">Lectura importada: <time [attr.datetime]="alert.readAt">{{time(alert.readAt)}}</time>. @if(alert.cached){Lectura en caché.}</p>}
              </div>
            </li>
          }
        </ul>
      }
      @if(data.omitted){<p class="meta">{{data.omitted}} avisos adicionales no mostrados por límite de la vista.</p>}
    </div>
  }
}
`})
export class AgentTaskBudgetAttention {
  private readonly state=inject(TaskBudgetState);
  readonly labels=dimensions;
  readonly formatLimit=formatBudgetLimit;
  readonly compactTask=compactTaskDigest;
  readonly result=computed(()=>projectTaskBudgetAttention(this.state.feed(),this.state.preferences(),this.state.ready(),this.state.readLoss()));
  time(value:string){return new Date(value).toLocaleString('es-ES');}
  title(row:TaskBudgetAlert):string {
    return {'observed-at-or-over':'Subtotal importado alcanzó o superó el 100 % del límite','observed-critical':'Subtotal importado alcanzó el 90 % del límite',
      'observed-warning':'Subtotal importado alcanzó el 70 % del límite',unknown:'Umbral de tarea indeterminado'}[row.status];
  }
  detail(row:TaskBudgetAlert):string {
    if(row.reason==='threshold')return row.metricCoverage==='partial'?'Subtotal parcial: cota inferior importada.':'Sin faltantes declarados en la dimensión; colección parcial.';
    if(row.reason==='partial-below')return 'Subtotal parcial por debajo del umbral; faltan observaciones.';
    if(row.reason==='stale-read')return 'Lectura importada caducada; no confirma resolución.';
    if(row.reason==='task-not-observed'||row.reason==='stream-not-observed')return 'Tarea o stream no observado en el extracto; no confirma resolución.';
    if(row.reason==='invalid-read'||row.reason==='transport'||row.reason==='source-unavailable'||row.reason==='source-not-matched')
      return 'Sin lectura importada válida de esta fuente; no confirma resolución.';
    return 'Sin valor fiable importado en esta dimensión.';
  }
}
