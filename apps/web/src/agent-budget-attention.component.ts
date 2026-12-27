import { ChangeDetectionStrategy,Component,computed,inject,input } from '@angular/core';
import type { AgentFeed } from './agent-console.component';
import { SessionBudgetPreferences } from './session-budget-preferences';
import { projectSessionBudgetAttention,type LocalBudgetAlert } from './session-budget-attention';
import { dimensions } from './task-usage';
import { formatBudgetLimit } from './budget-display';
import { panelStyles } from './panel-ui';

@Component({selector:'app-agent-budget-attention',changeDetection:ChangeDetectionStrategy.OnPush,styles:[panelStyles,`
  .budget-attention{margin-top:12px;padding-top:10px;border-top:1px solid var(--line);min-width:0;}
  h3{font-size:.88rem;margin:0 0 4px;}
  .budget-alerts{list-style:none;padding:0;margin:6px 0;display:grid;gap:5px;}
  .budget-alerts li{min-width:0;overflow-wrap:anywhere;display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:4px 12px;
    background:var(--field);border:1px solid var(--line);border-radius:var(--radius-sm);padding:10px 12px;}
  .budget-alerts li.threshold{border-inline-start:3px solid var(--warning);}
  .budget-alerts li strong{font-size:.86rem;}
  .budget-alerts p{margin:0;font-size:.78rem;}
  .threshold-label{font-weight:650;color:var(--warning);}
  @media(max-width:600px){.budget-alerts li{grid-template-columns:1fr;}}
`],template:`
@if (result();as data) {
  @if(data.status==='unavailable'||data.configured) {
    <div class="budget-attention" role="region" aria-labelledby="budget-attention-heading">
      <h3 id="budget-attention-heading">Presupuestos locales de sesión · externos</h3>
      <p class="meta">Solo este navegador. Avisos de subtotales observados, no saldo disponible ni bloqueo; las simulaciones no cuentan.</p>
      <div role="status" aria-label="Estado de alertas de presupuesto">
        @if(data.status==='unavailable'){<p class="meta">Preferencias locales no disponibles; no hay evaluación de presupuesto.</p>}
        @else {
          <p class="meta">{{data.configured}} presupuestos de sesión · {{data.total}} avisos o umbrales indeterminados.</p>
          @if(data.below){<p class="meta">{{data.below}} subtotales observados por debajo del 70 %; no garantiza margen ni resolución.</p>}
        }
      </div>
      @if(data.alerts.length){
        <ul class="budget-alerts">
          @for(alert of data.alerts;track alert.id){
            <li [class.threshold]="alert.status!=='unknown'">
              <div>
                <strong>{{ title(alert) }}</strong>
                <p class="meta">{{alert.agentId ?? 'Sesión externa'}}</p>
                <p class="meta">{{alert.instanceId}} · {{alert.sessionId}}</p>
                <p class="meta">{{alert.adapter}} {{alert.adapterVersion}} · {{alert.streamId}} · {{labels[alert.dimension]}}</p>
              </div>
              <div>
                <p>Límite local: {{formatLimit(alert.limit,alert.dimension)}}</p>
                @if(alert.subtotal!==null){<p class="threshold-label">Subtotal observado: {{alert.subtotal}} {{alert.dimension==='totalTokens'?'tokens':'USD'}}</p>}
                <p>{{ detail(alert) }}</p>
                @if(alert.observedAt){<p class="meta">Observación: <time [attr.datetime]="alert.observedAt">{{time(alert.observedAt)}}</time></p>}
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
export class AgentBudgetAttention {
  private readonly budgets=inject(SessionBudgetPreferences);
  readonly feed=input.required<AgentFeed|null>();
  readonly connectionFailed=input(false);
  readonly labels=dimensions;
  readonly formatLimit=formatBudgetLimit;
  readonly result=computed(()=>projectSessionBudgetAttention(this.feed(),this.budgets.preferences(),this.budgets.ready(),this.connectionFailed()));
  time(value:string){return new Date(value).toLocaleString('es-ES');}
  title(row:LocalBudgetAlert):string {
    return {'observed-at-or-over':'Subtotal alcanzó o superó el 100 % del límite','observed-critical':'Subtotal alcanzó el 90 % del límite',
      'observed-warning':'Subtotal alcanzó el 70 % del límite',unknown:'Umbral de sesión indeterminado'}[row.status];
  }
  detail(row:LocalBudgetAlert):string {
    if(row.reason==='unverified-total')return 'Subtotal OpenCode input + salida visible sin total normalizado verificado; consumo no evaluado.';
    if(row.reason==='partial-below')return 'Subtotal parcial por debajo del umbral; faltan observaciones.';
    if(row.reason==='threshold')return row.coverage==='partial'?'Subtotal parcial: cota inferior observada.':'Sin faltantes declarados; cobertura no certificada.';
    if(row.reason==='stale')return 'Observación caducada; consumo actual no evaluado.';
    if(row.reason==='connection-unavailable'||row.reason==='unknown'||row.reason==='session-not-observed')return 'Sin observación externa actual de esta sesión; no confirma resolución.';
    return 'Sin valor fiable observado en este stream y dimensión.';
  }
}
