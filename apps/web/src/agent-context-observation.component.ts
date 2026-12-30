import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { panelStyles } from './panel-ui';

const operations = { skeleton: 'Esqueleto', slice: 'Rango', search: 'Búsqueda', output: 'Salida compactada' } as const;
const statuses = { ok: 'Completa', partial: 'Parcial', blocked: 'Bloqueada', unavailable: 'No disponible' } as const;
const emptyStates = { 'not-configured': 'Observación local sin configurar', 'remote-disabled': 'No disponible en acceso remoto',
  missing: 'Aún no hay respuestas observadas', stale: 'Última observación caducada', unavailable: 'Observación no disponible' } as const;
type Sample = { observedAt: string; operation: keyof typeof operations; status: keyof typeof statuses; selectedCount: number;
  omittedCount: number | null; sourceBytes: number | null; responseBytes: number; estimatedTokens: { before: number; after: number } | null };
const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const keys = (v: Record<string, unknown>, list: string[]) => Object.keys(v).length === list.length && list.every(k => Object.hasOwn(v, k));
const count = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const date = (v: unknown): v is string => typeof v === 'string' && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
function sample(v: unknown): Sample | null {
  if (!obj(v) || !keys(v, ['schemaVersion','observedAt','operation','status','selectedCount','omittedCount','sourceBytes','responseBytes','estimatedTokens','observedTokens','executionAuthorized']) ||
    v.schemaVersion !== 1 || v.executionAuthorized !== false || v.observedTokens !== null || !date(v.observedAt) ||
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
  return { observedAt: v.observedAt, operation: v.operation as Sample['operation'], status: v.status as Sample['status'],
    selectedCount: v.selectedCount, omittedCount: v.omittedCount, sourceBytes: v.sourceBytes, responseBytes: v.responseBytes,
    estimatedTokens: obj(e) ? { before: e.before as number, after: e.after as number } : null };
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
  styles: [panelStyles, ':host { margin-block: 12px; } dl { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(150px,100%),1fr)); gap:12px; } dt { color:var(--muted); font-size:.84rem; } dd { margin:4px 0 0; overflow-wrap:anywhere; }'],
  template: `
    <section aria-label="Observación del compactador">
      <h2>Compactador de contexto</h2>
      <p class="module-description">Última respuesta local anotada, no un total ni una medición de facturación.</p>
      <p class="status" role="status">{{ view().label }}</p>
      @if (view().sample; as s) {
        <p>{{ operations[s.operation] }} · {{ statuses[s.status] }} · <time [attr.datetime]="s.observedAt">{{ time(s.observedAt) }}</time></p>
        <dl>
          <div><dt>Elementos devueltos</dt><dd>{{ number(s.selectedCount) }}</dd></div>
          <div><dt>Omisiones declaradas</dt><dd>{{ number(s.omittedCount) }}</dd></div>
          <div><dt>Bytes de origen</dt><dd>{{ number(s.sourceBytes) }}</dd></div>
          <div><dt>Bytes de respuesta</dt><dd>{{ number(s.responseBytes) }}</dd></div>
          <div><dt>Tokens estimados (heurística)</dt><dd>{{ s.estimatedTokens ? number(s.estimatedTokens.before) + ' → ' + number(s.estimatedTokens.after) : 'Sin estimación' }}</dd></div>
          <div><dt>Tokens reales</dt><dd>No observados</dd></div>
        </dl>
        <p class="meta">Los bytes y las estimaciones no demuestran ahorro real ni se atribuyen a una sesión.</p>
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
  private readonly format = new Intl.NumberFormat('es-ES');
  number(v: number | null) { return v === null ? 'Desconocido' : this.format.format(v); }
  time(v: string) { return new Date(v).toLocaleString('es-ES'); }
}
