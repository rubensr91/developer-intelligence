import { ChangeDetectionStrategy,Component,computed,input,linkedSignal } from '@angular/core';
import type { AgentFeed,AgentRow } from './agent-console.component';
import { cacheReadShare,type CacheTokens } from '../../api/src/delivery/cache-efficiency-math';
import { cacheFields,sessionCacheState } from './session-cache';
import { panelStyles } from './panel-ui';

@Component({
  selector:'app-agent-cache-efficiency',changeDetection:ChangeDetectionStrategy.OnPush,
  styles:[panelStyles,`
    :host{display:block;min-width:0;margin-block:1rem}
    .cache-box{border:1px solid var(--line);border-radius:var(--radius-sm);padding:.75rem;min-width:0;overflow-wrap:anywhere}
    .fields{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,11rem),1fr));gap:.6rem}
    .fields>div{min-width:0} label{display:block;margin-bottom:.3rem}
    dl{display:grid;grid-template-columns:minmax(0,1fr);gap:.4rem} dt{font-weight:650} dd{margin:0 0 .4rem}
    .ratio{border-left:3px solid currentColor;padding:.5rem .7rem}
  `],template:`
  <div class="cache-box" role="region" aria-labelledby="session-cache-heading">
    <h3 id="session-cache-heading">Eficiencia de caché observada</h3>
    <p class="meta">Evidencia normalizada de actor y stream vinculados al registro; no se atribuyen totales de tareas importadas.</p>
    <p class="meta" role="status" aria-label="Estado de caché de sesión">{{ stateText() }}</p>
    @if (canSelect()) {
      <div class="fields">
        <div><label for="cache-session-stream">Stream de caché</label>
          <select #stream id="cache-session-stream" [value]="streamId()" (change)="chooseStream(stream.value)">
            <option value="">Seleccionar stream</option>
            @for(s of row().usage??[];track s.id){<option [value]="s.id">{{ s.id }}</option>}
          </select></div>
        <div><label for="cache-session-model">Modelo observado en el stream</label>
          <select #model id="cache-session-model" [value]="modelId()" [disabled]="!cache()||state()!=='current'" (change)="chooseModel(model.value)">
            <option value="">Seleccionar modelo o agregado</option>
            @if(cache();as c){<option value="aggregate">Agregado observado del stream</option>
              @for(m of c.models;track m.model){<option [value]="'model:'+m.model">{{ m.model }}</option>}}
          </select></div>
      </div>
    }
    @if(cache();as c){
      <p class="meta">Fecha de evidencia: <time [attr.datetime]="c.asOf">{{ c.asOf }}</time>. Cobertura global parcial; {{ c.omittedModels }} grupos de modelo no mostrados.</p>
    }
    @if (selectedUsage();as usage) {
      <p class="meta">{{ usage.observations }} observaciones del selector. No suma modelos ni streams.</p>
      <dl aria-label="Desglose de tokens del selector">
        @for(k of fieldNames;track k){<div><dt>{{ fields[k] }}</dt><dd>{{ metricText(usage.tokens[k]) }}</dd></div>}
      </dl>
      @if (result();as evidence){
        @if(evidence.ratio;as ratio){
          <p class="ratio" role="status" aria-label="Proporción observada de lectura de caché">
            {{ percent(ratio.basisPoints) }} % · {{ ratio.cacheReadTokens }} de {{ ratio.inputTokens }} tokens de entrada observados.
          </p>
          <p class="meta">Proporción ponderada por tokens, truncada a dos decimales; no es tasa de solicitudes acertadas en caché.</p>
        } @else {
          <p role="status" aria-label="Proporción observada de lectura de caché">No evaluable: {{ evidence.reason==='no-observed-input'?'no se observó entrada positiva':'faltan campos o filas de entrada' }}.</p>
        }
      }
    }
    <p class="meta">Salida y razonamiento no forman parte del denominador. Un ratio alto no garantiza ahorro ni calidad; no se estima dinero.</p>
    <h4>Qué revisar</h4>
    <ul class="meta">
      <li>Reutiliza prefijos estables cuando sea adecuado y comprueba cambios de orden o invalidaciones.</li>
      <li>Reduce contexto irrelevante sin descartar requisitos, restricciones ni pruebas necesarias.</li>
      <li>Comprueba cobertura del adaptador, semántica y tarifas antes de valorar lecturas o escrituras.</li>
    </ul>
  </div>`
})
export class AgentCacheEfficiency {
  readonly row=input.required<AgentRow>();
  readonly feed=input.required<AgentFeed|null>();
  readonly fields=cacheFields;
  readonly fieldNames=Object.keys(cacheFields) as (keyof CacheTokens)[];
  private readonly identity=computed(()=>{const r=this.row();return JSON.stringify([r.mode,r.instanceId,r.sessionId,r.adapter,r.adapterVersion]);});
  readonly canSelect=computed(()=>this.row().mode==='external'&&!!this.row().usage?.length&&['current','no-breakdown'].includes(sessionCacheState(this.row(),this.feed(),undefined)));
  readonly streamId=linkedSignal<{identity:string;current:boolean;available:string[]},string>({
    source:()=>({identity:this.identity(),current:this.canSelect(),available:this.row().usage?.map(s=>s.id)??[]}),
    computation:(next,prev)=>next.current&&prev?.source.current&&next.identity===prev.source.identity&&next.available.includes(prev.value)?prev.value:''
  });
  readonly selectedStream=computed(()=>this.row().usage?.find(s=>s.id===this.streamId())??null);
  readonly cache=computed(()=>this.selectedStream()?.cacheBreakdown);
  readonly state=computed(()=>sessionCacheState(this.row(),this.feed(),this.cache()));
  readonly modelId=linkedSignal<{identity:string;stream:string;current:boolean;available:string[]},string>({
    source:()=>({identity:this.identity(),stream:this.streamId(),current:this.state()==='current',
      available:this.cache()?['aggregate',...this.cache()!.models.map(m=>'model:'+m.model)]:[]}),
    computation:(next,prev)=>next.current&&prev?.source.current&&next.identity===prev.source.identity&&next.stream===prev.source.stream&&next.available.includes(prev.value)?prev.value:''
  });
  readonly selectedUsage=computed(()=>{
    const c=this.cache(),id=this.modelId();if(this.state()!=='current'||!c||!id)return null;
    return id==='aggregate'?c.aggregate:c.models.find(m=>'model:'+m.model===id)?.usage??null;
  });
  readonly result=computed(()=>{const usage=this.selectedUsage();return usage?cacheReadShare(usage):null;});
  readonly stateText=computed(()=>{
    this.modelId(); // Reset the dependent model selector even while hidden.
    if(this.canSelect()&&!this.selectedStream())return 'Selecciona un stream de consumo; no se mezclan fuentes.';
    return {current:'Evidencia vigente: selecciona agregado o modelo observado.',
      stale:'Observación caducada; eficiencia actual desconocida.',unknown:'Fuente u observación desconocida; no se calcula eficiencia.',
      fixture:'Simulación; no acredita eficiencia real.','no-usage':'Consumo de sesión no observado.',
      'no-breakdown':'Desglose normalizado no observado; el total de tokens no permite calcular la proporción.'}[this.state()];
  });
  chooseStream(v:string){this.streamId.set(v);this.modelId.set('');}
  chooseModel(v:string){this.modelId.set(v);}
  percent(bp:number){return new Intl.NumberFormat('es-ES',{minimumFractionDigits:2,maximumFractionDigits:2}).format(bp/100);}
  metricText(m:CacheTokens[keyof CacheTokens]){return (m.knownSubtotal===null?'Desconocido':String(m.knownSubtotal))+' · '+m.knownObservations+' observadas, '+m.missingObservations+' sin datos';}
}
