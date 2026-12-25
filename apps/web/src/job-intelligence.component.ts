import { ChangeDetectionStrategy, Component, computed, inject, input, linkedSignal, signal } from '@angular/core';
import { httpResource } from '@angular/common/http';
import { isHttpsUrl, panelStyles, type SummaryMetric } from './panel-ui';
import { DEFAULT_REGIONS, regionLabel } from './deployment-preferences';
import { CvSession } from './cv-session';
import { CvLearning } from './cv-learning.component';
import { jobEvidenceCoverage, rankCvJobs, type RankingMode, type PreferenceMatch } from '../../api/src/cv-matching';
import { SKILL_TAXONOMY, type SkillId } from '../../api/src/skill-taxonomy';

type JobWorkplaceType = 'on-site' | 'remote' | 'hybrid';

type JobSalary = {
  currency: string;
  interval: string;
  min?: number;
  max?: number;
};

type JobItem = {
  id: string;
  title: string;
  url: string;
  source: string;
  country?: string;
  workplaceType?: JobWorkplaceType;
  salary?: JobSalary;
  requirements?: string[];
  remoteEligibility?: { kind: string; label: string; countries?: string[] };
};

type JobsStatus = 'not-configured' | 'ok' | 'partial' | 'unavailable';

type JobsResponse = {
  items: JobItem[];
  status: JobsStatus;
  failedSources?: string[];
  checkedAt?: string;
  coverage?: Array<{ source: string; label: string; checkedAt: string; ok: boolean; count: number; limit: number; error?: string }>;
};

type AppliedFilters = {
  location?: string;
  remote?: boolean;
  source?: string;
  eligibleFromSpain?: boolean;
};

@Component({
  selector: 'app-job-intelligence',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [CvLearning],
  template: `
    <section
      [id]="profileMode() ? 'perfil-ofertas' : 'ofertas'"
      tabindex="-1"
      class="jobs"
      aria-labelledby="job-intelligence-heading"
      [attr.aria-busy]="jobs.isLoading() ? 'true' : null"
    >
      <h2 id="job-intelligence-heading">{{profileMode() ? 'Ofertas y compatibilidad' : 'Job Intelligence'}}</h2>
      <p class="module-description">Ofertas de empleo de las fuentes habilitadas. Filtra por ubicación y modalidad.</p>
      <form (submit)="applyFilters($event)" (reset)="resetFilters()">
        <div class="field">
          <label for="jobs-location">Ubicación</label>
          <select id="jobs-location" name="location">
            <option value="">Todas</option>
            @for (code of regions(); track code) { <option [value]="code">{{ regionLabel(code) }}</option> }
          </select>
        </div>
        <label class="check" for="jobs-remote">
          <input id="jobs-remote" type="checkbox" name="remote" />
          Solo remoto
        </label>
        @if (jobs.hasValue() ? jobs.value()?.coverage : undefined; as sources) {
          <div class="field">
            <label for="jobs-source">Fuente</label>
            <select id="jobs-source" name="source" [value]="sourceFilter()">
              <option value="">Todas</option>
              @for (source of sources; track source.source) { <option [value]="source.source">{{ source.source }}</option> }
            </select>
          </div>
          <label class="check" for="jobs-eligible">
            <input id="jobs-eligible" type="checkbox" name="eligible" [checked]="eligibleFilter()" /> Remoto con elegibilidad explícita desde España
          </label>
        }
        <div class="actions"><button type="submit">Aplicar filtros</button><button type="reset" class="secondary">Limpiar</button></div>
      </form>

      @if (cv.confirmed()) {
        <div class="personalization">
          <label class="check"><input type="checkbox" [checked]="personalized()" (change)="toggleMatching($event)" /> Personalizar con perfil confirmado</label>
          @if (personalized()) {
            <label for="cv-ranking">Orden de compatibilidad</label>
            <select id="cv-ranking" [value]="ranking()" (change)="setRanking($event)"><option value="matches">Más coincidencias confirmadas</option><option value="gaps">Menos carencias confirmadas</option></select>
            <p class="meta">Orden local solo de ofertas observadas; no es una probabilidad de contratación. Las habilidades no declaradas son desconocidas, no carencias.</p>
          }
        </div>
      }
      <p class="status" role="status" aria-live="polite">{{ statusMessage() }}</p>

      @if (jobs.isLoading()) {
        <p class="meta">Consultando las fuentes configuradas.</p>
      } @else if (jobs.error()) {
        <div class="state-actions">
          <p class="meta">La API de ofertas no respondió o devolvió un error.</p>
          <button type="button" (click)="retry()">Reintentar</button>
        </div>
      } @else {
        @if (jobs.value(); as response) {
          @if (response.coverage; as sources) {
            <div class="source-coverage" aria-label="Cobertura de fuentes">
              <h3>Cobertura de fuentes</h3>
              <p class="meta">La cobertura del feed no confirma el país de una oferta. El filtro España usa el país publicado; la elegibilidad remota es independiente.</p>
              @for (source of sources; track source.source) {
                <p class="meta"><strong>{{ source.source }}</strong> · {{ source.label }} · {{ source.ok ? source.count + ' ofertas observadas' : 'No disponible' }} @if (source.ok && source.count >= source.limit) { (límite alcanzado) } · Consulta: <time [attr.datetime]="source.checkedAt">{{ source.checkedAt }}</time></p>
              }
            </div>
          }
          @if (response.status === 'ok' || response.status === 'partial') {
            @if (evidenceCoverage(); as sample) {
              <div class="source-coverage sample-coverage" role="region" aria-label="Evidencia en la muestra filtrada">
                <p><strong>Evidencia en la muestra filtrada</strong></p>
                <p class="meta">Ofertas únicas: {{sample.totalJobs}} · Elegibilidad remota explícita desde España: {{sample.eligibleFromSpain}} · Con requisitos publicados: {{sample.withRequirements}} · Con habilidades reconocidas: {{sample.withRecognizedSkills}}.</p>
                <p class="meta">Solo la muestra seleccionada y deduplicada; los recuentos por fuente no son el total del mercado.</p>
                @if (!sample.totalJobs) { <p class="meta">Muestra vacía: no hay ofertas para analizar.</p> }
                @else if (!sample.withRequirements) { <p class="meta">Las fuentes seleccionadas sirven para descubrir ofertas, pero no aportan requisitos para comparar tu CV.</p> }
                @else if (!sample.withRecognizedSkills) { <p class="meta">Hay requisitos publicados, pero no contienen habilidades reconocidas por el vocabulario actual.</p> }
                @for (source of sample.bySource; track source.source) {
                  <p class="meta"><strong>{{source.source}}</strong> · Únicas: {{source.totalJobs}} · Elegibles en remoto desde España: {{source.eligibleFromSpain}} · Con requisitos: {{source.withRequirements}} · Con habilidades reconocidas: {{source.withRecognizedSkills}}.
                    @if (!source.withRequirements) { Solo descubrimiento en esta muestra. }
                    @else if (!source.withRecognizedSkills) { Requisitos sin habilidades reconocidas. }
                  </p>
                }
              </div>
            }
          }
          @switch (response.status) {
            @case ('not-configured') {
              <p class="meta">La instalación no tiene fuentes de ofertas habilitadas.</p>
            }
            @case ('unavailable') {
              @if (failedSourcesText(response); as failed) {
                <p class="meta">{{ failed }}</p>
              }
              <div class="state-actions">
                <p class="meta">Ninguna fuente de ofertas respondió.</p>
                <button type="button" (click)="retry()">Reintentar</button>
              </div>
            }
            @default {
              @if (response.status === 'partial') {
                @if (failedSourcesText(response); as failed) {
                  <p class="meta">{{ failed }}</p>
                }
                <div class="state-actions">
                  <button type="button" class="secondary" (click)="retry()">
                    Reintentar
                  </button>
                </div>
              }
              @if (response.items.length === 0) {
                <p class="meta">Ninguna oferta coincide con los filtros aplicados.</p>
              } @else {
                <ul class="job-list">
                  @for (row of visibleJobs(); track row.job.source + ':' + row.job.id) {
                    @let job = row.job;
                    <li class="job">
                      <h3 class="job-title">
                        @if (isHttpsUrl(job.url)) {
                          <a [href]="job.url" target="_blank" rel="noopener noreferrer">{{
                            job.title
                          }}</a>
                        } @else {
                          {{ job.title }}
                        }
                      </h3>
                      <p class="meta">Procedencia: {{ job.source }}</p>
                      <div class="job-facts">
                        @if (job.country) { <span class="fact">País: {{ job.country }}</span> }
                        @if (job.remoteEligibility; as eligibility) { <span class="fact">Elegibilidad remota: {{ eligibility.label }}</span> }
                        @if (job.workplaceType) { <span class="fact">Modalidad: {{ job.workplaceType }}</span> }
                        @if (salaryText(job.salary); as salary) { <span class="fact salary">Salario: {{ salary }}</span> }
                      </div>
                      @if (row.match; as match) {
                        <div class="match-details">
                          <h4>Compatibilidad con tu perfil</h4>
                          @if (match.recognized) {
                            <p>{{match.matched.length}} de {{match.recognized}} habilidades reconocidas coinciden.</p>
                            <p class="meta">Coincidencias: {{skillNames(match.matched)}}.</p>
                            <p class="meta">Carencias confirmadas: {{skillNames(match.gaps)}}.</p>
                            <p class="meta">No declaradas / desconocidas: {{skillNames(match.unknown)}}.</p>
                          } @else if (!match.hasRequirements) { <p class="meta">La oferta no aporta requisitos para comparar tu CV; no evaluable.</p> }
                          @else { <p class="meta">Sin habilidades reconocibles en requisitos publicados; no evaluable.</p> }
                          @if (match.requirementsWithNoRecognizedSkills) { <p class="meta">Requisitos sin habilidad reconocida: {{match.requirementsWithNoRecognizedSkills}}.</p> }
                          @if (match.location !== 'not-selected') { <p class="meta">Ubicación: {{preferenceText(match.location)}}.</p> }
                          @if (match.modality !== 'not-selected') { <p class="meta">Modalidad: {{preferenceText(match.modality)}}.</p> }
                          @if (match.eligibility !== 'not-selected') { <p class="meta">Elegibilidad remota: {{preferenceText(match.eligibility)}}.</p> }
                          <p class="meta">Experiencia e idioma: no evaluados; faltan datos estructurados.</p>
                        </div>
                      }
                      @if (job.requirements; as requirements) {
                        @if (requirements.length > 0) {
                          <p class="meta">Requisitos:</p>
                          <ul class="requirements">
                            @for (requirement of requirements; track $index) {
                              <li>{{ requirement }}</li>
                            }
                          </ul>
                        }
                      }
                    </li>
                  }
                </ul>
              }
            }
          }
          @if (cv.confirmed(); as profile) { <app-cv-learning [jobs]="response.items" [coverageStatus]="response.status" [profile]="profile" /> }
        }
      }
    </section>
  `,
  styles: [panelStyles, `
    .personalization,.match-details { border:1px solid var(--line); padding:10px 12px; border-radius:8px; margin:8px 0; }
    .match-details h4 { margin:0 0 6px; font-size:.88rem; } .match-details p {margin:4px 0;}
    .source-coverage { border: 1px solid var(--border); padding: 10px 12px; border-radius: 8px; overflow-wrap: anywhere; }
    .sample-coverage { margin: 8px 0; } .sample-coverage p { margin: 4px 0; }
    .source-coverage h3 { margin: 0 0 6px; font-size: .9rem; }
    .job-title { margin: 0 0 5px; font-size: 1.04rem; letter-spacing: -.015em; }
    .job-title a { color: var(--text); text-decoration-color: var(--accent); }
    .job-title a:hover { color: var(--accent); }
    .job-facts { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin: 10px 0; }
    .job-facts:empty { display: none; }
    .fact { display: inline-block; color: var(--muted); background: var(--raised); padding: 3px 8px; font-size: .76rem; border-radius: 6px; }
    .fact.salary { color: var(--success); background: var(--success-bg); }
    .requirements { margin: 5px 0 0; padding-left: 20px; font-size: .83rem; color: var(--text); }
    .requirements li { margin: 3px 0; }
    @media (min-width: 1120px) { .job-list { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
  `],
})
export class JobIntelligence {
  readonly cv = inject(CvSession);
  readonly profileMode = input(false);
  readonly personalized = linkedSignal(() => this.profileMode());
  readonly ranking = signal<RankingMode>('matches');
  readonly regions = input<readonly string[]>(DEFAULT_REGIONS);
  readonly regionLabel = regionLabel;
  readonly isHttpsUrl = isHttpsUrl;
  private readonly applied = signal<AppliedFilters>({});

  readonly sourceFilter = computed(() => this.applied().source ?? '');
  readonly eligibleFilter = computed(() => this.applied().eligibleFromSpain === true);

  readonly jobs = httpResource<JobsResponse>(() => {
    const filters = this.applied();
    const params: Record<string, string> = {};
    if (filters.location && filters.location !== 'EU') params['country'] = filters.location;
    if (filters.location === 'EU') params['region'] = 'EU';
    if (filters.remote) params['workplaceType'] = 'remote';
    if (filters.source) params['source'] = filters.source;
    if (filters.eligibleFromSpain) params['eligibleFrom'] = 'ES';
    return { url: '/api/jobs', params };
  });

  readonly evidenceCoverage = computed(() => this.jobs.hasValue() ? jobEvidenceCoverage(this.jobs.value()?.items ?? []) : null);

  readonly visibleJobs = computed(() => {
    const response=this.jobs.hasValue()?this.jobs.value():undefined, filters=this.applied();
    return rankCvJobs(response?.items??[],this.personalized()?this.cv.confirmed():null,this.ranking(),{
      ...(filters.location==='EU'?{region:'EU' as const}:filters.location?{country:filters.location}:{}),
      ...(filters.remote?{workplaceType:'remote' as const}:{}),...(filters.eligibleFromSpain?{eligibleFrom:'ES'}:{}),
    });
  });
  toggleMatching(event:Event){this.personalized.set((event.target as HTMLInputElement).checked&&!!this.cv.confirmed());}
  setRanking(event:Event){this.ranking.set((event.target as HTMLSelectElement).value==='gaps'?'gaps':'matches');}
  skillNames(ids:readonly SkillId[]){return ids.map(id=>SKILL_TAXONOMY.find(skill=>skill.id===id)?.label??id).join(', ')||'Ninguna';}
  preferenceText(value:PreferenceMatch){return value==='match'?'Coincide con tu filtro':value==='different'?'Distinta de tu filtro':'Desconocida';}

  readonly summaryMetric = computed<SummaryMetric>(() => {
    if (this.jobs.isLoading()) return { count: null, note: 'Consultando datos' };
    if (this.jobs.error()) return { count: null, note: 'Datos no disponibles' };
    const r = this.jobs.value();
    if (!r || r.status === 'not-configured') return { count: null, note: 'Fuentes sin configurar' };
    if (r.status === 'unavailable') return { count: null, note: 'Datos no disponibles' };
    return { count: r.items.length, note: r.status === 'partial' ? 'Cobertura parcial' : 'Resultados de la consulta' };
  });

  readonly statusMessage = computed(() => {
    if (this.jobs.isLoading()) return 'Cargando ofertas';
    if (this.jobs.error()) return 'No se pudieron cargar las ofertas';
    const response = this.jobs.value();
    if (!response) return 'Cargando ofertas';
    switch (response.status) {
      case 'not-configured':
        return 'Sin fuentes configuradas';
      case 'unavailable':
        return 'Ofertas no disponibles';
      case 'partial':
        return 'Resultados parciales: algunas fuentes no respondieron';
      default: {
        const count = response.items.length;
        return count === 0 ? 'Sin resultados' : `${count} ${count === 1 ? 'oferta' : 'ofertas'}`;
      }
    }
  });

  applyFilters(event: Event): void {
    event.preventDefault();
    const form = event.currentTarget;
    if (!(form instanceof HTMLFormElement)) return;
    const data = new FormData(form);
    const location = data.get('location');
    const next: AppliedFilters = {};
    if (typeof location === 'string' && this.regions().includes(location)) next.location = location;
    if (data.get('remote') !== null) next.remote = true;
    const source = data.get('source');
    if (typeof source === 'string' && this.jobs.hasValue() && this.jobs.value()?.coverage?.some(value => value.source === source)) next.source = source;
    if (data.get('eligible') !== null) next.eligibleFromSpain = true;
    this.applied.set(next);
  }

  resetFilters(): void {
    this.applied.set({});
  }

  retry(): void {
    void this.jobs.reload();
  }

  salaryText(salary: JobSalary | undefined): string | null {
    if (!salary) return null;
    const hasMin = salary.min !== undefined;
    const hasMax = salary.max !== undefined;
    if (!hasMin && !hasMax) return null;
    const range =
      hasMin && hasMax
        ? `${salary.min} - ${salary.max}`
        : hasMin
          ? `desde ${salary.min}`
          : `hasta ${salary.max}`;
    return `${range} ${salary.currency} (${salary.interval})`;
  }

  failedSourcesText(response: JobsResponse): string {
    const failed = response.failedSources ?? [];
    return failed.length > 0 ? `Fuentes con error: ${failed.join(', ')}` : '';
  }
}
