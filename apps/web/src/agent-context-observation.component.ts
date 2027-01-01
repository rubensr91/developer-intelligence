import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { panelStyles } from './panel-ui';

const operations = { skeleton: 'Esqueleto', slice: 'Rango', search: 'Búsqueda', output: 'Salida compactada' } as const;
const statuses = { ok: 'Completa', partial: 'Parcial', blocked: 'Bloqueada', unavailable: 'No disponible' } as const;
const emptyStates = { 'not-configured': 'Observación local sin configurar', 'remote-disabled': 'No disponible en acceso remoto',
  missing: 'Aún no hay respuestas observadas', stale: 'Última observación caducada', unavailable: 'Observación no disponible' } as const;
const computeCacheLabels = { hit: 'Acierto de cómputo', miss: 'Fallo de caché de cómputo', 'not-observed': 'No observado', 'not-applicable': 'No aplica a esta operación' } as const;
type Sample = { observedAt: string; operation: keyof typeof operations; status: keyof typeof statuses; selectedCount: number;
  omittedCount: number | null; sourceBytes: number | null; responseBytes: number; estimatedTokens: { before: number; after: number } | null;
  outputPayload: { structuredBytes: number; compactedBytes: number } | null; computeCache: keyof typeof computeCacheLabels | null };
const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const keys = (v: Record<string, unknown>, list: string[]) => Object.keys(v).length === list.length && list.every(k => Object.hasOwn(v, k));
const count = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const date = (v: unknown): v is string => typeof v === 'string' && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
function sample(v: unknown): Sample | null {
  const baseKeys = ['schemaVersion','observedAt','operation','status','selectedCount','omittedCount','sourceBytes','responseBytes','estimatedTokens','observedTokens','executionAuthorized'];
  if (!obj(v) || (v.schemaVersion === 1 ? !keys(v,baseKeys) : v.schemaVersion !== 2 || !keys(v,[...baseKeys,'outputPayload','computeCache'])) ||
    v.executionAuthorized !== false || v.observedTokens !== null || !date(v.observedAt) ||
    typeof v.operation !== 'string' || !Object.hasOwn(operations,v.operation) ||
    typeof v.status !== 'string' || !Object.hasOwn(statuses,v.status) ||
    !count(v.selectedCount) || v.selectedCount > 50 || !(v.omittedCount === null || count(v.omittedCount)) ||
    !(v.sourceBytes === null || count(v.sourceBytes)) || !count(v.responseBytes) || v.responseBytes < 1 || v.responseBytes > 16384) return null;
  const served = v.status === 'ok' || v.status === 'partial';
  if (served ? v.sourceBytes === null : v.sourceBytes !== null || v.selectedCount !== 0 || v.omittedCount !== null) return null;
  if (v.status === 'ok' && v.omittedCount !== 0) return null;
  const e = v.estimatedTokens;
  if (v.operation === 'output' && served) {
    if (!obj(e) || !keys(e,['before','after','method']) || e.method !== 'heuristic-utf8-bytes-div-4-v1' || !count(e.before) || !count(e.after)) return null;
  } else if (e !== null) return null;
  let outputPayload: Sample['outputPayload'] = null;
  let computeCache: Sample['computeCache'] = null;
  if (v.schemaVersion === 2) {
    if (typeof v.computeCache !== 'string' || !Object.hasOwn(computeCacheLabels,v.computeCache)) return null;
    computeCache = v.computeCache as Sample['computeCache'];
    if (v.operation === 'skeleton' ? computeCache === 'not-applicable' || !served && computeCache !== 'not-observed' : computeCache !== 'not-applicable') return null;
    const p = v.outputPayload;
    if (v.operation === 'output' && served) {
      if (!obj(p) || !keys(p,['structuredBytes','compactedBytes']) || !count(p.structuredBytes) || p.structuredBytes > 262144 || !count(p.compactedBytes) ||
          p.compactedBytes > v.responseBytes || v.sourceBytes === null || !Number.isSafeInteger(v.sourceBytes + p.structuredBytes) ||
          !obj(e) || e.before !== Math.ceil((v.sourceBytes + p.structuredBytes) / 4) || e.after !== Math.ceil(p.compactedBytes / 4)) return null;
      outputPayload = { structuredBytes: p.structuredBytes, compactedBytes: p.compactedBytes };
    } else if (p !== null) return null;
  }
  return { observedAt: v.observedAt, operation: v.operation as Sample['operation'], status: v.status as Sample['status'],
    selectedCount: v.selectedCount, omittedCount: v.omittedCount, sourceBytes: v.sourceBytes, responseBytes: v.responseBytes,
    estimatedTokens: obj(e) ? { before: e.before as number, after: e.after as number } : null, outputPayload, computeCache };
}
export function gatewayObservationDisplay(value: unknown, failure: boolean): { label: string; sample: Sample | null } {
  const unknown = { label: 'Observación no disponible', sample: null };
  if (failure) return { label: 'Conexión no verificada', sample: null };
  if (!obj(value) || !keys(value,['schemaVersion','readOnly','executionAuthorized','coverage','status','observation']) ||
    value.schemaVersion !== 1 || value.readOnly !== true || value.executionAuthorized !== false || value.coverage !== 'last-record-only') return unknown;
  if (value.status === 'observed') {
    const s = sample(value.observation);
    return s ? { label: 'Última respuesta observada', sample: s } : unknown;
  }
  if (typeof value.status !== 'string' || !Object.hasOwn(emptyStates,value.status) || value.observation !== null) return unknown;
  return { label: emptyStates[value.status as keyof typeof emptyStates], sample: null };
}
const nativeStatuses = { 'reported-pass': 'Pruebas reportadas verdes', 'reported-fail': 'Pruebas reportadas fallidas', unavailable: 'Extracción no disponible' } as const;
const nativeReasons = { 'unsupported-tap': 'Formato TAP no admitido', 'unsafe-content': 'Contenido no admitido', 'limit-exceeded': 'Límite excedido' } as const;
type NativeSample = { observedAt: string; status: keyof typeof nativeStatuses; reason: keyof typeof nativeReasons | null;
  sourceBytes: number | null; responseBytes: number; summary: { total:number; passed:number; failed:number } | null };
function nativeSample(v: unknown): NativeSample | null {
  if (!obj(v) || !keys(v,['schemaVersion','observedAt','source','trust','status','reason','sourceBytes','responseBytes','summary',
    'observedTokens','actualCost','taskAcceptance','processExitCode','executionAuthorized']) ||
    v.schemaVersion !== 1 || v.source !== 'native-tap-summary' || v.trust !== 'caller-supplied-unverified' ||
    v.observedTokens !== null || v.actualCost !== null || v.taskAcceptance !== null || v.processExitCode !== null ||
    v.executionAuthorized !== false || !date(v.observedAt) || typeof v.status !== 'string' || !Object.hasOwn(nativeStatuses,v.status) ||
    !count(v.responseBytes) || v.responseBytes < 1 || v.responseBytes > 16385) return null;
  let summary: NativeSample['summary'] = null;
  if (v.status === 'unavailable') {
    if (v.sourceBytes !== null || v.summary !== null || typeof v.reason !== 'string' || !Object.hasOwn(nativeReasons,v.reason)) return null;
  } else {
    const q=v.summary;
    if (v.reason !== null || !count(v.sourceBytes) || v.sourceBytes < 1 || v.sourceBytes > 262144 ||
      !obj(q) || !keys(q,['total','passed','failed']) || !count(q.total) || !count(q.passed) || !count(q.failed) ||
      q.total < 1 || q.total > 4096 || q.failed > 32 || q.passed + q.failed !== q.total ||
      (v.status === 'reported-pass' ? q.failed !== 0 : q.failed === 0)) return null;
    summary={total:q.total,passed:q.passed,failed:q.failed};
  }
  return {observedAt:v.observedAt,status:v.status as NativeSample['status'],reason:v.reason as NativeSample['reason'],
    sourceBytes:v.sourceBytes as number | null,responseBytes:v.responseBytes,summary};
}
function nativeObservationDisplay(value: unknown, failure: boolean): {label:string;sample:NativeSample|null} {
  const unknown={label:'Evidencia TAP no disponible',sample:null};
  if(failure)return {label:'Conexión no verificada',sample:null};
  if(value === undefined)return {label:'Sin observación nativa',sample:null};
  if(!obj(value) || !keys(value,['schemaVersion','readOnly','executionAuthorized','coverage','status','observation']) ||
    value.schemaVersion !== 1 || value.readOnly !== true || value.executionAuthorized !== false || value.coverage !== 'last-record-only')return unknown;
  if(value.status === 'observed') {
    const s=nativeSample(value.observation);
    return s?{label:'Última salida TAP observada',sample:s}:unknown;
  }
  if(value.observation !== null)return unknown;
  const labels={ 'not-configured':'Observación nativa sin configurar', 'remote-disabled':'Evidencia local no disponible en remoto',
    missing:'Sin salidas TAP observadas', stale:'Observación TAP caducada', unavailable:'Evidencia TAP no disponible' } as const;
  if(typeof value.status!=='string'||!Object.hasOwn(labels,value.status))return unknown;
  return {label:labels[value.status as keyof typeof labels],sample:null};
}
type EvaluationArm = { attempts:number; nonCompleted:number; accepted:number|null; linkedPartialAttempts:number;
  representation:{totalBytes:number;catalogBytes:number;initializationBytes:number;toolCalls:number;rereads:number;toolFailures:number}|null };
type EvaluationSample = { observedAt:string; mode:'gateway-enabled-unused'|'gateway-used'; status:'compared'|'observed-only'|'not-comparable';
  pairs:number; qualityRegression:boolean|null; baseline:EvaluationArm|null; candidate:EvaluationArm|null };
function evaluationArm(v:unknown,pairs:number):EvaluationArm|null {
  if(!obj(v)||!keys(v,['attempts','nonCompleted','accepted','linkedPartialAttempts','representation'])||
    !count(v.attempts)||v.attempts<pairs||v.attempts>1024||!count(v.nonCompleted)||v.nonCompleted>v.attempts||
    (v.accepted!==null&&(!count(v.accepted)||v.accepted>pairs||v.accepted>v.attempts-v.nonCompleted))||
    !count(v.linkedPartialAttempts)||v.linkedPartialAttempts>v.attempts)return null;
  let representation:EvaluationArm['representation']=null;
  if(v.representation!==null){
    const r=v.representation;
    if(!obj(r)||!keys(r,['totalBytes','catalogBytes','initializationBytes','toolCalls','rereads','toolFailures'])||
      !count(r.totalBytes)||!count(r.catalogBytes)||!count(r.initializationBytes)||!count(r.toolCalls)||!count(r.rereads)||
      !count(r.toolFailures)||!Number.isSafeInteger(r.catalogBytes+r.initializationBytes)||r.catalogBytes+r.initializationBytes>r.totalBytes||
      r.rereads>r.toolCalls||r.toolFailures>r.toolCalls)return null;
    representation={totalBytes:r.totalBytes,catalogBytes:r.catalogBytes,initializationBytes:r.initializationBytes,
      toolCalls:r.toolCalls,rereads:r.rereads,toolFailures:r.toolFailures};
  }
  return {attempts:v.attempts,nonCompleted:v.nonCompleted,accepted:v.accepted,linkedPartialAttempts:v.linkedPartialAttempts,representation};
}
function linkedEvaluationDisplay(value:unknown,failure:boolean):{label:string;sample:EvaluationSample|null}{
  const unknown={label:'Evaluación vinculada no disponible',sample:null};
  if(failure)return {label:'Conexión no verificada',sample:null};
  if(value===undefined)return {label:'Sin evaluación vinculada',sample:null};
  if(!obj(value)||!keys(value,['schemaVersion','readOnly','executionAuthorized','coverage','status','observation'])||
    value.schemaVersion!==1||value.readOnly!==true||value.executionAuthorized!==false||value.coverage!=='last-record-only')return unknown;
  if(value.status!=='observed'){
    const labels={'not-configured':'Evaluación sin configurar','remote-disabled':'Evaluación local no disponible en remoto',
      missing:'Sin evaluación vinculada',stale:'Evaluación caducada',unavailable:'Evaluación vinculada no disponible'} as const;
    return value.observation===null&&typeof value.status==='string'&&Object.hasOwn(labels,value.status)?
      {label:labels[value.status as keyof typeof labels],sample:null}:unknown;
  }
  const v=value.observation;
  if(!obj(v)||!keys(v,['schemaVersion','observedAt','source','trust','mode','status','pairs','qualityRegression','baseline','candidate',
    'observedTokens','actualCost','independentAcceptanceVerified','executionAuthorized'])||
    v.schemaVersion!==1||v.source!=='linked-gateway-evaluation'||v.trust!=='caller-declared-unverified'||
    v.observedTokens!==null||v.actualCost!==null||v.independentAcceptanceVerified!==false||v.executionAuthorized!==false||
    !date(v.observedAt)||!count(v.pairs)||v.pairs>32||(v.mode!=='gateway-enabled-unused'&&v.mode!=='gateway-used')||
    (v.status!=='compared'&&v.status!=='observed-only'&&v.status!=='not-comparable'))return unknown;
  if(v.status==='not-comparable'){
    if(v.baseline!==null||v.candidate!==null||v.qualityRegression!==null)return unknown;
    return {label:'Evaluación no comparable',sample:{observedAt:v.observedAt,mode:v.mode,status:v.status,pairs:v.pairs,qualityRegression:null,baseline:null,candidate:null}};
  }
  const b=evaluationArm(v.baseline,v.pairs),c=evaluationArm(v.candidate,v.pairs);
  if(!b||!c||!v.pairs||typeof v.qualityRegression!=='boolean'||(b.representation===null)!==(c.representation===null)||
    (b.representation!==null&&(v.qualityRegression||!b.accepted||!c.accepted)))return unknown;
  return {label:'Evaluación declarada · no verificada',sample:{observedAt:v.observedAt,mode:v.mode,status:v.status,pairs:v.pairs,
    qualityRegression:v.qualityRegression,baseline:b,candidate:c}};
}
@Component({
  selector: 'app-agent-context-observation', changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [panelStyles, `
    :host { margin-block: 12px; }
    .heading { display:flex; flex-wrap:wrap; align-items:flex-start; justify-content:space-between; gap:8px; }
    .heading h2 { margin-bottom:5px; }
    .route { margin:0; color:var(--muted); font-size:.84rem; }
    .cards { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,225px),1fr)); gap:10px; margin:10px 0; }
    .card { border:1px solid var(--line); background:var(--field); border-radius:var(--radius-sm); padding:12px; min-width:0; }
    .card h3 { margin:0 0 6px; }
    .large { font-size:1.25rem; font-weight:750; font-variant-numeric:tabular-nums; margin:4px 0; overflow-wrap:anywhere; }
    .bar-row { display:flex; justify-content:space-between; gap:8px; font-size:.82rem; margin-top:7px; }
    .bar { height:7px; border-radius:5px; background:var(--line); overflow:hidden; margin:4px 0; }
    .bar span { display:block; height:100%; background:var(--accent); border-radius:5px; }
    .bar.raw span { background:var(--muted); }
    .native { border-top:1px solid var(--line); padding-top:12px; margin-top:12px; }
    .native h3 { margin:0 0 6px; }
    .details { border-top:1px solid var(--line); padding-top:10px; }
    summary { cursor:pointer; font-weight:650; font-size:.87rem; }
    summary:focus-visible { outline:2px solid var(--focus); outline-offset:3px; }
    dl { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(150px,100%),1fr)); gap:12px; margin:14px 0 8px; }
    dt { color:var(--muted); font-size:.84rem; } dd { margin:4px 0 0; overflow-wrap:anywhere; }
  `],
  template: `
    <section aria-label="Observación del compactador">
      <div class="heading"><div><h2>Compactador de contexto</h2><p class="module-description">Eficiencia de la última respuesta local · representación y consumo separados.</p></div>
        <p class="status" role="status">{{ view().label }}</p></div>
      @if (view().sample; as s) {
        <p class="route">Ruta observada: Gateway local · {{ operations[s.operation] }} · {{ statuses[s.status] }} · <time [attr.datetime]="s.observedAt">{{ time(s.observedAt) }}</time></p>
        @if (s.operation === 'skeleton') { <p class="meta">Caché AST: {{ s.computeCache ? cacheLabels[s.computeCache] : 'No registrada en esta versión' }}</p> }
        <div class="cards">
          <article class="card" aria-label="Comparación de bytes de representación">
            <h3>Representación</h3>
            @if (comparison(); as c) {
              <div class="bar-row"><span>Entrada (fuente + estructurado)</span><strong>{{ number(c.before) }} B</strong></div>
              <div class="bar raw" aria-hidden="true"><span [style.width.%]="c.beforeWidth"></span></div>
              <div class="bar-row"><span>Respuesta serializada</span><strong>{{ number(c.after) }} B</strong></div>
              <div class="bar" aria-hidden="true"><span [style.width.%]="c.afterWidth"></span></div>
              <p class="large">{{ deltaLabel(c.delta) }}</p>
              <p class="meta">Solo esta respuesta. No incluye catálogo, llamadas o relecturas.</p>
            } @else {
              <p class="large">{{ number(s.responseBytes) }} B</p>
              <p class="meta">Respuesta serializada; no hay desglose comparable de salida.</p>
            }
          </article>
          <article class="card" aria-label="Estimación de tokens del payload">
            <h3>Tokens del payload · estimación</h3>
            <p class="large">{{ s.estimatedTokens ? number(s.estimatedTokens.before) + ' → ' + number(s.estimatedTokens.after) : 'Sin estimación' }}</p>
            <p class="meta">Heurística de bytes/4; no son tokens del modelo ni el coste total de la petición.</p>
          </article>
          <article class="card" aria-label="Consumo y coste reales">
            <h3>Consumo de la tarea</h3><p class="large">No observado</p>
            <p class="meta">Tokens y coste reales pendientes de vincular a un intento. No se calcula ahorro facturado.</p>
          </article>
        </div>
        <details class="details"><summary>Detalle de la observación y cobertura</summary>
          <dl>
            <div><dt>Elementos devueltos</dt><dd>{{ number(s.selectedCount) }}</dd></div>
            <div><dt>Omisiones declaradas</dt><dd>{{ number(s.omittedCount) }}</dd></div>
            <div><dt>Bytes de origen</dt><dd>{{ number(s.sourceBytes) }}</dd></div>
            <div><dt>Payload compactado</dt><dd>{{ number(s.outputPayload?.compactedBytes ?? null) }}</dd></div>
            <div><dt>Estructurado de entrada</dt><dd>{{ number(s.outputPayload?.structuredBytes ?? null) }}</dd></div>
            <div><dt>Bytes de respuesta</dt><dd>{{ number(s.responseBytes) }}</dd></div>
            <div><dt>Caché AST de esta llamada</dt><dd>{{ s.computeCache ? cacheLabels[s.computeCache] : 'No registrado en esta versión' }}</dd></div>
            <div><dt>Tokens reales</dt><dd>No observados</dd></div>
            <div><dt>Ruta nativa y recomendación</dt><dd>Sin vínculo con esta respuesta individual</dd></div>
            <div><dt>Catálogo, llamadas y relecturas</dt><dd>No registrados</dd></div>
          </dl>
          <p class="meta">Fuente local: última respuesta de una concesión Gateway, sin atribución a una sesión, tarea o cliente. No es un histórico ni una medición de facturación.</p>
        </details>
      } @else {
        <p class="meta">Sin una observación vigente no se muestran cifras ni se infiere que el compactador esté activo. El consumo real y la estrategia no están verificados.</p>
      }
      <section class="native" aria-label="Evidencia del extractor nativo">
        <div class="heading"><h3>Extractor nativo TAP</h3><p class="status" role="status">{{ nativeView().label }}</p></div>
        @if (nativeView().sample; as n) {
          <p class="route">Ruta observada: CLI nativa · {{ nativeStatusLabels[n.status] }} · <time [attr.datetime]="n.observedAt">{{ time(n.observedAt) }}</time></p>
          @if (n.summary; as q) {
            <div class="cards">
              <article class="card" aria-label="Bytes de la extracción nativa">
                <h3>Entrada y salida</h3>
                <p class="large">{{ number(n.sourceBytes) }} B → {{ number(n.responseBytes) }} B</p>
                <p class="meta">{{ deltaLabel(n.sourceBytes! - n.responseBytes) }} · representación de una sola salida, no consumo del modelo.</p>
              </article>
              <article class="card" aria-label="Veredicto TAP declarado">
                <h3>Conteo reportado</h3>
                <p class="large">{{ number(q.passed) }}/{{ number(q.total) }}</p>
                <p class="meta">{{ number(q.failed) }} fallidas. Sin código de salida observado ni aceptación de tarea.</p>
              </article>
            </div>
          } @else {
            <p class="meta">{{ n.reason ? nativeReasonLabels[n.reason] : 'Extracción no disponible' }}. Sin cifras comparables.</p>
          }
          <p class="meta">Fuente: entrada TAP suministrada localmente, sin atribución a una tarea. No comparable con la última respuesta Gateway sin evidencia vinculada. Tokens y coste reales no observados.</p>
        } @else {
          <p class="meta">No se muestra ahorro ni se elige ruta a partir de una observación ausente.</p>
        }
      </section>
      <section class="native" aria-label="Evaluación vinculada del compactador">
        <div class="heading"><h3>Comparación por tarea</h3><p class="status" role="status">{{ evaluationView().label }}</p></div>
        @if (evaluationView().sample; as e) {
          <p class="route">{{ e.mode === 'gateway-used' ? 'Nativo frente a Gateway utilizado' : 'Nativo frente a Gateway habilitado sin uso' }}
            · {{ number(e.pairs) }} pares declarados · <time [attr.datetime]="e.observedAt">{{ time(e.observedAt) }}</time></p>
          @if (e.qualityRegression) { <p class="meta">Regresión de aceptación declarada. No se calcula ahorro.</p> }
          @if (e.baseline && e.candidate) {
            <div class="cards">
              @for (arm of [{name:'Base nativa',data:e.baseline},{name:'Candidato Gateway',data:e.candidate}]; track arm.name) {
                <article class="card" [attr.aria-label]="arm.name">
                  <h3>{{ arm.name }}</h3>
                  <p class="large">{{ number(arm.data.accepted) }}/{{ number(e.pairs) }} aceptadas</p>
                  <p class="meta">{{ number(arm.data.attempts) }} intentos · {{ number(arm.data.nonCompleted) }} no completados</p>
                  @if (arm.data.representation; as r) {
                    <p class="large">{{ number(r.totalBytes) }} B</p>
                    <p class="meta">{{ rate(r.totalBytes,arm.data.accepted) }} B/tarea aceptada · incluye todos los intentos</p>
                    <p class="meta">Catálogo {{ number(r.catalogBytes) }} B · inicio {{ number(r.initializationBytes) }} B</p>
                    <p class="meta">{{ number(r.toolCalls) }} llamadas · {{ number(r.rereads) }} relecturas · {{ number(r.toolFailures) }} fallos de herramienta</p>
                  } @else { <p class="meta">Sin comparación completa de representación.</p> }
                  <p class="meta">{{ number(arm.data.linkedPartialAttempts) }}/{{ number(arm.data.attempts) }} intentos con vínculo de métricas parcial</p>
                </article>
              }
            </div>
          } @else { <p class="meta">Los criterios de comparación no coinciden. No se muestran totales.</p> }
          <p class="meta">Atribución y aceptación independientes no verificadas. Tokens y coste reales no observados; sin recomendación automática.</p>
        } @else { <p class="meta">No se comparan las muestras individuales ni se infiere ahorro por tarea.</p> }
      </section>
    </section>
  `
})
export class AgentContextObservation {
  readonly value = input<unknown>();
  readonly nativeValue = input<unknown>();
  readonly evaluationValue = input<unknown>();
  readonly connectionFailed = input(false);
  readonly view = computed(() => gatewayObservationDisplay(this.value(), this.connectionFailed()));
  readonly evaluationView = computed(() => linkedEvaluationDisplay(this.evaluationValue(),this.connectionFailed()));
  readonly nativeView = computed(() => nativeObservationDisplay(this.nativeValue(),this.connectionFailed()));
  readonly nativeStatusLabels = nativeStatuses;
  readonly nativeReasonLabels = nativeReasons;
  readonly operations = operations;
  readonly statuses = statuses;
  readonly cacheLabels = computeCacheLabels;
  readonly comparison = computed(() => {
    const sample = this.view().sample;
    if (!sample?.outputPayload || sample.sourceBytes === null) return null;
    const before = sample.sourceBytes + sample.outputPayload.structuredBytes, after = sample.responseBytes;
    const scale = Math.max(before, after, 1);
    return { before, after, delta: before - after, beforeWidth: 100 * before / scale, afterWidth: 100 * after / scale };
  });
  deltaLabel(delta: number) { return delta === 0 ? 'Mismo tamaño' : `${this.number(Math.abs(delta))} B ${delta > 0 ? 'menos' : 'más'} de respuesta`; }

  private readonly format = new Intl.NumberFormat('es-ES');
  number(v: number | null) { return v === null ? 'Desconocido' : this.format.format(v); }
  rate(bytes:number,accepted:number|null) { return !accepted ? 'Desconocido' : this.format.format(bytes/accepted); }
  time(v: string) { return new Date(v).toLocaleString('es-ES'); }
}
