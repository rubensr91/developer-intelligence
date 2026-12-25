import { ChangeDetectionStrategy, Component, computed, input, signal } from '@angular/core';
import { httpResource } from '@angular/common/http';
import { isHttpsUrl, panelStyles, type SummaryMetric } from './panel-ui';
import { DEFAULT_RADAR_SOURCES } from './deployment-preferences';

type RadarItem = { title: string; url: string; source: string; publishedAt?: string; categories?: string[] };
type RadarResponse = { items: RadarItem[]; status: 'ok' | 'partial' | 'unavailable'; failedSources: string[]; checkedAt: string };
const SOURCES = [
  ['angular-releases', 'Angular'], ['typescript-releases', 'TypeScript'],
  ['mcp-releases', 'MCP'], ['openai-releases', 'OpenAI SDK'],
  ['python-blog', 'Python Blog'], ['cloudflare-blog', 'Cloudflare Blog'],
] as const;

@Component({
  selector: 'app-ai-radar',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section id="radar" tabindex="-1" aria-labelledby="radar-heading" [attr.aria-busy]="radar.isLoading() ? 'true' : null">
      <h2 id="radar-heading">AI Radar</h2>
      <p class="module-description">Novedades de las fuentes tecnológicas configuradas.</p>
      <form (submit)="applyFilters($event)" (reset)="resetFilters()">
        <div class="field">
          <label for="radar-source">Fuente</label>
          <select id="radar-source" name="source">
            <option value="">Todas</option>
            @for (source of sources(); track source[0]) { <option [value]="source[0]">{{ source[1] }}</option> }
          </select>
        </div>
        <div class="field">
          <label for="radar-query">Buscar novedades</label>
          <input id="radar-query" name="q" type="search" maxlength="100" placeholder="Ej. Docker" [attr.list]="technologies().length ? 'radar-technologies' : null" />
          <datalist id="radar-technologies">@for (tech of technologies(); track tech) { <option [value]="tech"></option> }</datalist>
        </div>
        <div class="field">
          <label for="radar-category">Categoría exacta</label>
          <input id="radar-category" name="category" type="text" maxlength="64" />
        </div>
        <div class="field">
          <label for="radar-limit">Máximo de resultados</label>
          <select id="radar-limit" name="limit">
            <option value="">Todos</option><option value="5">5</option><option value="10">10</option><option value="20">20</option><option value="100">100</option>
          </select>
        </div>
        <div class="actions">
          <button type="submit">Aplicar filtros</button><button type="reset" class="secondary">Limpiar</button>
        </div>
      </form>
      <p class="status" role="status">{{ statusMessage() }}</p>
      @if (radar.isLoading()) {
        <p class="meta">Consultando novedades.</p>
      } @else if (radar.error()) {
        <p class="meta">La API del radar no respondió o devolvió un error.</p>
        <button type="button" (click)="retry()">Reintentar</button>
      } @else if (radar.value(); as response) {
        @if (response.status !== 'ok') {
          @if (response.failedSources.length) { <p class="meta">Fuentes con error: {{ response.failedSources.join(', ') }}</p> }
          <button type="button" class="secondary" (click)="retry()">Reintentar</button>
        }
        @if (response.status !== 'unavailable') {
          @if (!response.items.length) { <p class="meta">Ninguna novedad coincide con los filtros aplicados.</p> }
          @else {
            <ul class="items">
              @for (item of response.items; track item.url) {
                <li class="item">
                  <h3>@if (isHttpsUrl(item.url)) { <a [href]="item.url" target="_blank" rel="noopener noreferrer">{{ item.title }}</a> } @else { {{ item.title }} }</h3>
                  <p class="meta">{{ item.source }}</p>
                  @if (item.publishedAt) { <p class="meta">Publicación: <time [attr.datetime]="item.publishedAt">{{ item.publishedAt.slice(0, 10) }}</time></p> }
                  @if (item.categories?.length) { <p class="meta">Categorías: {{ item.categories?.join(', ') }}</p> }
                </li>
              }
            </ul>
          }
        } @else { <p class="meta">No hay datos frescos disponibles de las fuentes configuradas.</p> }
      }
    </section>
  `,
  styles: [panelStyles],
})
export class AiRadar {
  readonly sourceIds = input<readonly string[]>(DEFAULT_RADAR_SOURCES);
  readonly technologies = input<readonly string[]>([]);
  readonly sources = computed(() => this.sourceIds().map(id => [id, SOURCES.find(([known]) => known === id)?.[1] ?? id] as const));
  readonly isHttpsUrl = isHttpsUrl;
  private readonly applied = signal<Record<string, string>>({});
  readonly radar = httpResource<RadarResponse>(() => ({ url: '/api/radar', params: this.applied() }));
  readonly summaryMetric = computed<SummaryMetric>(() => {
    if (this.radar.isLoading()) return { count: null, note: 'Consultando datos' };
    if (this.radar.error()) return { count: null, note: 'Datos no disponibles' };
    const r = this.radar.value();
    if (!r || r.status === 'unavailable') return { count: null, note: 'Datos no disponibles' };
    return { count: r.items.length, note: r.status === 'partial' ? 'Cobertura parcial' : 'Resultados de la consulta' };
  });
  readonly statusMessage = computed(() => {
    if (this.radar.isLoading()) return 'Cargando novedades';
    if (this.radar.error()) return 'Radar no disponible';
    const response = this.radar.value();
    if (!response) return 'Cargando novedades';
    if (response.status === 'unavailable') return 'Fuentes no disponibles';
    if (response.status === 'partial') return 'Algunas fuentes no disponibles';
    return response.items.length ? 'Fuentes consultadas' : 'Sin novedades';
  });
  applyFilters(event: Event): void {
    event.preventDefault();
    if (!(event.currentTarget instanceof HTMLFormElement)) return;
    const form = new FormData(event.currentTarget);
    const next: Record<string, string> = {};
    for (const key of ['source', 'q', 'category', 'limit']) {
      const value = form.get(key);
      if (typeof value === 'string' && value.trim()) next[key] = value.trim();
    }
    this.applied.set(next);
  }
  resetFilters(): void { this.applied.set({}); }
  retry(): void { void this.radar.reload(); }
}
