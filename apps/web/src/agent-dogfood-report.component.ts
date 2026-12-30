import { ChangeDetectionStrategy, Component, signal } from '@angular/core';
import { parseDogfoodReport, type DogfoodReport } from './dogfood-report';
import { panelStyles } from './panel-ui';

@Component({
  selector: 'app-agent-dogfood-report', changeDetection: ChangeDetectionStrategy.OnPush,
  styles: [panelStyles, `
    :host{display:block;margin-block:1.5rem;min-width:0}
    input[type=file]{display:block;max-width:100%;margin-block:.5rem;color:var(--text);font:inherit}
    .table-wrap{overflow-x:auto;margin-block:1rem}
    table{width:100%;border-collapse:collapse;text-align:left;font-size:.875rem}
    th,td{padding:.6rem;border-bottom:1px solid var(--line);vertical-align:top;overflow-wrap:anywhere}
    .actions{margin-top:1rem}
  `],
  template: `
    <section aria-labelledby="dogfood-report-title">
      <h2 id="dogfood-report-title">Informe dogfood</h2>
      <p>Selecciona un informe comparativo generado localmente. El archivo se lee solo en este navegador; no se guarda ni se envía.</p>
      <label for="dogfood-file">Seleccionar informe JSON</label>
      <input id="dogfood-file" type="file" accept=".json,application/json" aria-describedby="dogfood-help" (change)="load($event)" />
      <p id="dogfood-help" class="meta">Máximo 256 KiB. No selecciones archivos que no quieras mostrar en esta pantalla.</p>
      @if (error()) { <p role="alert">{{ error() }}</p> }
      @if (report(); as item) {
        <p role="status">Informe cargado en memoria. Declaración no verificada: no acredita aceptación independiente, causalidad ni ahorro real.</p>
        <p>Stream: {{ item.stream }}. Estrategia: {{ item.strategy }}. Estado:
          {{ item.status === 'compared' ? 'comparación completa' : item.status === 'observed-only' ? 'observación parcial' : 'no comparable' }}.</p>
        <p>Pares comparables: {{ item.comparablePairs }} de {{ item.suppliedPairs }}. Recomendación declarada: <strong>{{ item.action }}</strong>.</p>
        @if (item.rows.length) {
          <div class="table-wrap">
            <table>
              <caption>Distribución por tarea declarada aceptada; incluye sus intentos fallidos.</caption>
              <thead><tr><th scope="col">Dimensión</th><th scope="col">Base: mediana, rango y cobertura</th><th scope="col">Candidato: mediana, rango y cobertura</th></tr></thead>
              <tbody>
                @for (row of item.rows; track row.label) {
                  <tr><th scope="row">{{ row.label }} ({{ row.unit }})</th>
                    <td>{{ render(row.baseline) }}</td><td>{{ render(row.candidate) }}</td></tr>
                }
              </tbody>
            </table>
          </div>
        } @else { <p>No hay distribuciones comparables completas.</p> }
        <div class="actions"><button type="button" class="secondary" (click)="clear()">Borrar informe</button></div>
      } @else if (!error()) { <p role="status">Ningún informe seleccionado</p> }
    </section>
  `
})
export class AgentDogfoodReport {
  readonly report = signal<DogfoodReport | null>(null);
  readonly error = signal('');
  private revision = 0;
  async load(event: Event) {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    const revision = ++this.revision;
    this.report.set(null);
    this.error.set('');
    if (!file) return;
    if (file.size > 256 * 1024) { this.error.set('Informe inválido o demasiado grande.'); return; }
    try {
      const parsed = parseDogfoodReport(JSON.parse(await file.text()) as unknown);
      if (revision !== this.revision) return;
      if (!parsed) { this.error.set('Informe inválido o incompatible.'); return; }
      this.report.set(parsed);
    } catch {
      if (revision === this.revision) this.error.set('Informe inválido o incompatible.');
    }
  }
  clear() { this.revision++; this.report.set(null); this.error.set(''); }
  render(side: DogfoodReport['rows'][number]['baseline']) {
    return side.median ? `${side.median.numerator} / ${side.median.denominator}; ${side.min}–${side.max}; ${side.n}/${side.denominator}` :
      `Sin mediana; ${side.n}/${side.denominator}`;
  }
}
