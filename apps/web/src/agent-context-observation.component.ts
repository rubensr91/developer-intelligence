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
            <div><dt>Ruta nativa y recomendación</dt><dd>Sin evaluación vinculada</dd></div>
            <div><dt>Catálogo, llamadas y relecturas</dt><dd>No registrados</dd></div>
          </dl>
          <p class="meta">Fuente local: última respuesta de una concesión Gateway, sin atribución a una sesión, tarea o cliente. No es un histórico ni una medición de facturación.</p>
        </details>
      } @else {
        <p class="meta">Sin una observación vigente no se muestran cifras ni se infiere que el compactador esté activo. El consumo real y la estrategia no están verificados.</p>
      }
    </section>
  `
})
export class AgentContextObservation {
  readonly value = input<unknown>();
  readonly connectionFailed = input(false);
  readonly view = computed(() => gatewayObservationDisplay(this.value(), this.connectionFailed()));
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
  time(v: string) { return new Date(v).toLocaleString('es-ES'); }
}
