import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { panelStyles } from './panel-ui';
const providers={'opencode-go':'OpenCode Go / Plus','openai-codex':'OpenAI Codex'} as const;
const states={'fresh-complete':'Observación completa','fresh-partial':'Cobertura parcial',stale:'Observación caducada',conflict:'Observaciones en conflicto',unavailable:'Sin lectura válida'} as const;
const levels={normal:'Sin alerta observada',warning:'Aviso ≥ 70 %',checkpoint:'Guardar checkpoint ≥ 90 %',exhausted:'Límite observado alcanzado',unknown:'Nivel desconocido'} as const;
const actions={observe:'Supervisar',watch:'Vigilar el consumo','checkpoint-before-new-work':'Guardar checkpoint antes de iniciar trabajo','wait-for-confirmed-reset':'Esperar renovación confirmada','refresh-required':'Requiere observación nueva','authentication-required':'Revisar autenticación','access-unavailable':'Acceso no disponible','wait-before-recheck':'Esperar antes de consultar','provider-blocked':'Proveedor bloqueado','insufficient-evidence':'Evidencia insuficiente','operator-required':'Requiere intervención local'} as const;
const pollStates={unknown:'Estado de sondeo desconocido','operator-required':'Sondeo requiere operador','in-flight':'Consulta en curso',cooldown:'En espera',ready:'Puede consultarse según la cadencia local'} as const;
const kinds={rolling:'5 horas',weekly:'Semanal',monthly:'Mensual',primary:'Ventana principal',secondary:'Ventana secundaria'} as const;
const emptyStates={'not-configured':'Caché de cuotas sin configurar','remote-disabled':'Cuotas locales no disponibles en acceso remoto',unavailable:'Caché no disponible'} as const;
const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const keys=(v:Record<string,unknown>,expected:string[])=>Object.keys(v).length===expected.length&&expected.every(k=>Object.hasOwn(v,k));
const label=<T extends object>(v:unknown,map:T):v is keyof T=>typeof v==='string'&&Object.hasOwn(map,v);
const count=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0;
const date=(v:unknown):v is string=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
const optionalDate=(v:unknown)=>v===null||date(v);
const optionalBool=(v:unknown)=>v===null||typeof v==='boolean';
type Window={bucketRef:string;kind:keyof typeof kinds;usedPercent:number;resetsAt:string|null;serverLimited:boolean|null};
type Item={provider:keyof typeof providers;poolRef:string;observedAt:string;state:keyof typeof states;level:keyof typeof levels;advice:keyof typeof actions;operatorRequired:boolean;providerBlocked:boolean|null;nextPollAt:string|null;retryAt:string|null;pollState:keyof typeof pollStates|null;windowCount:number;omittedWindows:number;windows:Window[]};
function window(v:unknown):v is Window{return object(v)&&keys(v,['bucketRef','kind','usedPercent','resetsAt','serverLimited'])&&typeof v.bucketRef==='string'&&/^[a-f0-9]{12}$/.test(v.bucketRef)&&label(v.kind,kinds)&&count(v.usedPercent)&&v.usedPercent<=100&&optionalDate(v.resetsAt)&&optionalBool(v.serverLimited);}
function item(v:unknown):v is Item{
 if(!object(v)||!keys(v,['provider','poolRef','observedAt','state','level','advice','operatorRequired','providerBlocked','nextPollAt','retryAt','pollState','windowCount','omittedWindows','windows'])||!label(v.provider,providers)||typeof v.poolRef!=='string'||!/^[a-f0-9]{16}$/.test(v.poolRef)||!date(v.observedAt)||!label(v.state,states)||!label(v.level,levels)||!label(v.advice,actions)||typeof v.operatorRequired!=='boolean'||!optionalBool(v.providerBlocked)||!optionalDate(v.nextPollAt)||!optionalDate(v.retryAt)||!(v.pollState===null||label(v.pollState,pollStates))||!count(v.windowCount)||v.windowCount>32||!count(v.omittedWindows)||!Array.isArray(v.windows)||v.windows.length>6||!v.windows.every(window)||v.windowCount!==v.omittedWindows+v.windows.length)return false;
 const fresh=v.state==='fresh-complete'||v.state==='fresh-partial';if(!fresh&&(v.level!=='unknown'||v.windows.length>0))return false;
 return new Set(v.windows.map(w=>w.bucketRef+':'+w.kind)).size===v.windows.length;
}
export function quotaOverviewDisplay(value:unknown,failure:boolean){
 const unknown={label:'Caché no disponible',items:[] as Item[],omitted:0};
 if(failure)return {...unknown,label:'Conexión no verificada'};
 if(!object(value)||!keys(value,['schemaVersion','readOnly','executionAuthorized','capacityVerified','networkUsed','trust','status','checkedAt','total','omitted','items'])||value.schemaVersion!==1||value.readOnly!==true||value.executionAuthorized!==false||value.capacityVerified!==false||value.networkUsed!==false||value.trust!=='local-reported-unverified'||!date(value.checkedAt)||!count(value.total)||value.total>32||!count(value.omitted)||!Array.isArray(value.items)||value.items.length>8||!value.items.every(item)||value.total!==value.omitted+value.items.length)return unknown;
 if(value.status!=='ok')return label(value.status,emptyStates)&&value.total===0?{...unknown,label:emptyStates[value.status]}:unknown;
 if(new Set(value.items.map(p=>p.poolRef)).size!==value.items.length)return unknown;
 return {label:value.total===0?'Sin observaciones de cuotas':'Cuotas locales observadas (no certificadas)',items:value.items,omitted:value.omitted};
}
@Component({selector:'app-agent-quota-overview',changeDetection:ChangeDetectionStrategy.OnPush,
 styles:[panelStyles,`:host{margin-block:12px}.quota-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(240px,100%),1fr));gap:12px;margin:12px 0}.quota-card{border:1px solid var(--line);border-radius:var(--radius-sm);padding:14px;background:var(--field);min-width:0}.quota-card h3{display:flex;flex-wrap:wrap;justify-content:space-between;gap:6px}.quota-card .level{font-weight:700;margin:5px 0}.window{margin-block:10px}.window-row{display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:.88rem}.window meter{display:block;width:100%;height:13px;margin:6px 0;accent-color:var(--accent)}.notice{overflow-wrap:anywhere}.subline{font-size:.84rem;margin:4px 0}.watcher{color:var(--muted);font-size:.84rem}`],
 template:`<section aria-label="Cuotas de proveedores">
  <h2>Cuotas de proveedores</h2><p class="module-description">Límites de uso por pool y ventana; no equivalen a tokens, saldo ni permiso de ejecución.</p>
  <p class="status" role="status">{{ view().label }}</p>
  @if(view().items.length){<div class="quota-grid">
   @for(p of view().items;track p.poolRef){<article class="quota-card" [attr.aria-label]="providers[p.provider]+' · '+p.poolRef.slice(0,8)">
    <h3>{{ providers[p.provider] }} <span class="meta">Pool {{ p.poolRef.slice(0,8) }}</span></h3>
    <p class="meta">{{ states[p.state] }} · <time [attr.datetime]="p.observedAt">{{ time(p.observedAt) }}</time></p>
    <p class="level">{{ p.providerBlocked===true?'Bloqueo reportado':p.operatorRequired?'Intervención requerida':levels[p.level] }}</p><p class="subline">{{ actions[p.advice] }}</p>
    @if(p.pollState){<p class="watcher">Sondeo: {{ pollStates[p.pollState] }}</p>}
    @if(p.nextPollAt){<p class="meta">Próxima espera local: <time [attr.datetime]="p.nextPollAt">{{ time(p.nextPollAt) }}</time></p>}
    @if(p.retryAt){<p class="meta">Espera del proveedor: <time [attr.datetime]="p.retryAt">{{ time(p.retryAt) }}</time></p>}
    @if(p.operatorRequired){<p class="notice">Se necesita intervención local.</p>}
    @if(p.providerBlocked===true){<p class="notice">Proveedor reporta bloqueo.</p>}
    @for(w of p.windows;track w.bucketRef+':'+w.kind){<div class="window">
      <div class="window-row"><span>{{ kinds[w.kind] }} @if(p.provider==='openai-codex'){<span class="meta">{{ w.bucketRef.slice(0,6) }}</span>}</span><strong>{{ w.usedPercent }} % usado</strong></div>
      <meter min="0" max="100" low="70" high="90" optimum="0" [value]="w.usedPercent" [attr.aria-label]="providers[p.provider]+' '+kinds[w.kind]+' '+w.usedPercent+' por ciento usado'"></meter>
      @if(w.serverLimited===true){<p class="meta">Limitación reportada por proveedor.</p>}
      <p class="meta">{{ w.resetsAt?'Renueva: ':'Sin fecha de renovación confirmada' }}@if(w.resetsAt){<time [attr.datetime]="w.resetsAt">{{ time(w.resetsAt) }}</time>}</p>
    </div>}
    @if(!p.windows.length){<p class="meta">No hay ventanas frescas que mostrar.</p>}
    @if(p.omittedWindows){<p class="meta">{{ p.omittedWindows }} ventanas sin mostrar.</p>}
   </article>}
  </div>}
  @if(view().omitted){<p class="meta">{{ view().omitted }} pools sin mostrar; consulta los detalles locales.</p>}
  <p class="meta">La renovación debe confirmarse con una observación nueva; la caché no verifica capacidad real.</p>
 </section>`})
export class AgentQuotaOverview{
 readonly value=input<unknown>();readonly connectionFailed=input(false);readonly view=computed(()=>quotaOverviewDisplay(this.value(),this.connectionFailed()));
 readonly providers=providers;readonly states=states;readonly levels=levels;readonly actions=actions;readonly pollStates=pollStates;readonly kinds=kinds;
 time(v:string){return new Date(v).toLocaleString('es-ES');}
}
