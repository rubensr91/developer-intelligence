import { ChangeDetectionStrategy, Component, computed, input, signal } from '@angular/core';
import { httpResource } from '@angular/common/http';
import { isHttpsUrl, panelStyles, type SummaryMetric } from './panel-ui';
import { DEFAULT_REGIONS, regionLabel } from './deployment-preferences';

type Evidence = { id: string; title: string; url: string; source: string };
type SkillItem = { id: string; label: string; inProfile: boolean; jobCount: number; frequency: number; recommendation: 'review' | 'maintain'; evidence: Evidence[] };
type SkillsResponse =
  | { status: 'not-configured'; items: [] }
  | { status: 'ok' | 'partial' | 'unavailable'; items: SkillItem[]; totalJobs: number; jobsWithRequirements: number; jobsWithRecognizedSkills: number; checkedAt: string; failedSources: string[]; taxonomyVersion: number };
const percentFormatter = new Intl.NumberFormat('es-ES', { style: 'percent', maximumFractionDigits: 1 });

@Component({
  selector: 'app-skill-gap',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section id="habilidades" tabindex="-1" aria-labelledby="skills-heading" [attr.aria-busy]="skills.isLoading() ? 'true' : null">
      <h2 id="skills-heading">Skill Gap Analyzer</h2>
      <p class="module-description">Compara las menciones de habilidades en ofertas con tu perfil local. Filtros independientes del listado de ofertas.</p>
      <form (submit)="applyFilters($event)" (reset)="resetFilters()">
        <div class="field">
          <label for="skills-location">Ubicación</label>
          <select id="skills-location" name="location"><option value="">Todas</option>@for (code of regions(); track code) { <option [value]="code">{{ regionLabel(code) }}</option> }</select>
        </div>
        <label class="check" for="skills-remote"><input id="skills-remote" name="remote" type="checkbox" /> Solo remoto</label>
        <div class="actions"><button type="submit">Aplicar filtros</button><button type="reset" class="secondary">Limpiar</button></div>
      </form>
      <p class="status" role="status">{{ statusMessage() }}</p>
      @if (skills.isLoading()) {
        <p class="meta">Analizando las ofertas disponibles.</p>
      } @else if (skills.error()) {
        <p class="meta">La API de habilidades no respondió o devolvió un error.</p>
        <button type="button" (click)="retry()">Reintentar</button>
      } @else if (skills.value(); as response) {
        @if (response.status === 'not-configured') {
          <p class="meta">Configura un perfil local privado (SKILLS_PROFILE_PATH) y fuentes autorizadas de empleo (JOBS_LEVER_SOURCES) en el servidor. No introduzcas tu perfil en el navegador.</p>
        } @else {
          @if (response.status !== 'ok') {
            @if (response.failedSources.length) { <p class="meta">Fuentes con error: {{ response.failedSources.join(', ') }}</p> }
            <button type="button" class="secondary" (click)="retry()">Reintentar</button>
          }
          @if (response.status !== 'unavailable') {
            <dl class="coverage">
              <div><dt>Ofertas analizadas</dt><dd>{{ response.totalJobs }}</dd></div>
              <div><dt>Con requisitos publicados</dt><dd>{{ response.jobsWithRequirements }}</dd></div>
              <div><dt>Con habilidades reconocidas</dt><dd>{{ response.jobsWithRecognizedSkills }}</dd></div>
            </dl>
            @if (response.status === 'partial') { <p class="meta">La muestra solo contiene datos de las fuentes que respondieron.</p> }
            @if (response.totalJobs === 0) { <p class="meta">No hay ofertas que coincidan con los filtros.</p> }
            @else if (response.jobsWithRequirements === 0) { <p class="meta">Las ofertas no publican requisitos; no se pueden estimar brechas.</p> }
            @else if (!response.items.length) { <p class="meta">No se han reconocido habilidades de la taxonomía en los requisitos.</p> }
            @else {
              <p class="meta">Frecuencia sobre {{ response.jobsWithRequirements }} ofertas con requisitos. Una mención no demuestra que la habilidad sea obligatoria ni que te falte.</p>
              <div class="field view-filter">
                <label for="skills-view">Mostrar habilidades</label>
                <select id="skills-view" [value]="view()" (change)="changeView($event)">
                  <option value="all">Todas</option><option value="review">Por revisar</option><option value="maintain">En tu perfil</option>
                </select>
              </div>
              @if (!visibleItems().length) { <p class="meta">No hay habilidades en esta categoría.</p> }
              @else {
                <ul class="items">
                  @for (item of visibleItems(); track item.id) {
                    <li class="item">
                      <div class="skill-title"><h3>{{ item.label }}</h3><span class="tag" [class.review]="!item.inProfile">{{ item.inProfile ? 'En tu perfil' : 'Por revisar' }}</span></div>
                      <p class="meta">{{ item.jobCount }} de {{ response.jobsWithRequirements }} ofertas ({{ formatFrequency(item.frequency) }})</p>
                      <div class="frequency-track" aria-hidden="true"><div [style.width.%]="item.frequency * 100"></div></div>
                      <p class="meta">{{ item.recommendation === 'review' ? 'Revisar si te interesa aprender o añadir esta habilidad al perfil.' : 'Mantenerla actualizada.' }}</p>
                      @if (item.evidence.length) {
                        <h4>Evidencias</h4>
                        <ul class="evidence">
                          @for (evidence of item.evidence; track evidence.source + ':' + evidence.id) {
                            <li>@if (isHttpsUrl(evidence.url)) { <a [href]="evidence.url" target="_blank" rel="noopener noreferrer">{{ evidence.title }}</a> } @else { {{ evidence.title }} }<br /><span class="meta">{{ evidence.source }}</span></li>
                          }
                        </ul>
                      }
                    </li>
                  }
                </ul>
              }
            }
            <p class="meta">Taxonomía v{{ response.taxonomyVersion }} · Consulta: <time [attr.datetime]="response.checkedAt">{{ response.checkedAt.slice(0, 10) }}</time></p>
          } @else { <p class="meta">No hay datos frescos para calcular recomendaciones.</p> }
        }
      }
    </section>
  `,
  styles: [panelStyles, `
    .coverage { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 112px), 1fr)); gap: 8px; margin: 12px 0; }
    .coverage div { padding: 10px; background: var(--raised); border: 1px solid var(--line); border-radius: 8px; }
    dt { color: var(--muted); font-size: .85rem; } dd { margin: 4px 0 0; font-size: 1.4rem; font-weight: 700; }
    .view-filter { margin-top: 12px; }
    .skill-title { display: flex; align-items: start; gap: 8px; flex-wrap: wrap; justify-content: space-between; }
    .tag { background: var(--success-bg); border: 1px solid var(--success); color: var(--success); padding: 3px 8px; border-radius: 999px; font-size: .8rem; font-weight: 600; }
    .tag.review { background: var(--warning-bg); border-color: var(--warning); color: var(--warning); }
    .frequency-track { height: 6px; border-radius: 4px; background: var(--line); margin: 8px 0; overflow: hidden; }
    .frequency-track div { height: 100%; background: var(--accent); }
    h4 { margin: 12px 0 6px; font-size: .925rem; } .evidence { margin: 0; padding-left: 20px; } .evidence li { margin: 6px 0; }
  `],
})
export class SkillGap {
  readonly regions = input<readonly string[]>(DEFAULT_REGIONS);
  readonly regionLabel = regionLabel;
  readonly isHttpsUrl = isHttpsUrl;
  readonly view = signal<'all' | 'review' | 'maintain'>('all');
  private readonly applied = signal<Record<string, string>>({});
  readonly skills = httpResource<SkillsResponse>(() => ({ url: '/api/skills', params: this.applied() }));
  readonly visibleItems = computed(() => {
    if (this.skills.isLoading() || this.skills.error()) return [];
    const response = this.skills.value();
    if (!response || response.status === 'not-configured' || response.status === 'unavailable') return [];
    const view = this.view();
    return view === 'all' ? response.items : response.items.filter(item => item.recommendation === view);
  });
  readonly summaryMetric = computed<SummaryMetric>(() => {
    if (this.skills.isLoading()) return { count: null, note: 'Analizando datos' };
    if (this.skills.error()) return { count: null, note: 'Datos no disponibles' };
    const r = this.skills.value();
    if (!r || r.status === 'not-configured') return { count: null, note: 'Perfil sin configurar' };
    if (r.status === 'unavailable') return { count: null, note: 'Datos no disponibles' };
    if (!r.jobsWithRequirements || !r.jobsWithRecognizedSkills) return { count: null, note: 'Sin evidencia suficiente' };
    return { count: r.items.filter(item => item.recommendation === 'review').length,
      note: r.status === 'partial' ? 'Cobertura parcial' : 'Menciones en ofertas' };
  });
  readonly statusMessage = computed(() => {
    if (this.skills.isLoading()) return 'Analizando habilidades';
    if (this.skills.error()) return 'No se pudieron analizar las habilidades';
    const response = this.skills.value();
    if (!response) return 'Analizando habilidades';
    if (response.status === 'not-configured') return 'Análisis sin configurar';
    if (response.status === 'unavailable') return 'Análisis no disponible';
    if (response.status === 'partial') return 'Análisis parcial: algunas fuentes no respondieron';
    return response.items.length ? `${response.items.length} habilidades detectadas` : 'Sin habilidades detectadas';
  });
  applyFilters(event: Event): void {
    event.preventDefault();
    if (!(event.currentTarget instanceof HTMLFormElement)) return;
    const data = new FormData(event.currentTarget);
    const next: Record<string, string> = {};
    const location = data.get('location');
    if (typeof location === 'string' && this.regions().includes(location)) {
      if (location === 'EU') next['region'] = 'EU';
      else next['country'] = location;
    }
    if (data.get('remote') !== null) next['workplaceType'] = 'remote';
    this.applied.set(next);
  }
  resetFilters(): void { this.applied.set({}); this.view.set('all'); }
  retry(): void { void this.skills.reload(); }
  changeView(event: Event): void {
    if (!(event.currentTarget instanceof HTMLSelectElement)) return;
    const value = event.currentTarget.value;
    if (value === 'all' || value === 'review' || value === 'maintain') this.view.set(value);
  }
  formatFrequency(value: number): string { return percentFormatter.format(value); }
}
