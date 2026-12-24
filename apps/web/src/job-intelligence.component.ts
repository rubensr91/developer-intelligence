import { ChangeDetectionStrategy, Component, computed, input, signal } from '@angular/core';
import { httpResource } from '@angular/common/http';
import { isHttpsUrl } from './panel-ui';
import { DEFAULT_REGIONS, regionLabel } from './deployment-preferences';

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
};

type JobsStatus = 'not-configured' | 'ok' | 'partial' | 'unavailable';

type JobsResponse = {
  items: JobItem[];
  status: JobsStatus;
  failedSources?: string[];
  checkedAt?: string;
};

type AppliedFilters = {
  location?: string;
  remote?: boolean;
};

@Component({
  selector: 'app-job-intelligence',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section
      id="ofertas"
      tabindex="-1"
      class="jobs"
      aria-labelledby="job-intelligence-heading"
      [attr.aria-busy]="jobs.isLoading() ? 'true' : null"
    >
      <h2 id="job-intelligence-heading">Job Intelligence</h2>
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
        <button type="submit">Aplicar filtros</button>
      </form>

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
                  @for (job of response.items; track job.source + ':' + job.id) {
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
                      @if (job.country) {
                        <p class="meta">País: {{ job.country }}</p>
                      }
                      @if (job.workplaceType) {
                        <p class="meta">Modalidad: {{ job.workplaceType }}</p>
                      }
                      @if (salaryText(job.salary); as salary) {
                        <p class="meta">Salario: {{ salary }}</p>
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
        }
      }
    </section>
  `,
  styles: `
    :host {
      display: block;
      min-width: 0;
      padding: 20px;
      border: 1px solid #475569;
      border-radius: 12px;
    }
    :host * {
      box-sizing: border-box;
    }
    section { scroll-margin-top: 16px; }
    section:focus-visible { outline: 2px solid #f8fafc; outline-offset: 2px; }
    h2 {
      margin: 0 0 16px;
      font-size: 1.25rem;
    }
    form {
      display: flex;
      flex-wrap: wrap;
      gap: 12px;
      align-items: flex-end;
      margin: 0 0 16px;
    }
    .field {
      display: flex;
      flex-direction: column;
      gap: 4px;
      flex: 1 1 200px;
      min-width: 0;
    }
    label {
      color: #cbd5e1;
      font-weight: 600;
    }
    select {
      width: 100%;
      max-width: 100%;
      padding: 8px 10px;
      border: 1px solid #64748b;
      border-radius: 6px;
      background: #0f172a;
      color: #e2e8f0;
      font: inherit;
    }
    select option {
      background: #0f172a;
      color: #e2e8f0;
    }
    .check {
      display: flex;
      align-items: center;
      gap: 8px;
      min-height: 40px;
      flex: 0 1 auto;
      cursor: pointer;
    }
    .check input {
      width: 18px;
      height: 18px;
      margin: 0;
      accent-color: #93c5fd;
    }
    button {
      padding: 9px 14px;
      border: 1px solid #93c5fd;
      border-radius: 6px;
      background: #93c5fd;
      color: #111827;
      font: inherit;
      font-weight: 600;
      cursor: pointer;
    }
    button:hover {
      background: #bfdbfe;
      border-color: #bfdbfe;
    }
    button.secondary {
      background: transparent;
      color: #93c5fd;
    }
    button.secondary:hover {
      background: #1e293b;
      color: #bfdbfe;
      border-color: #bfdbfe;
    }
    button:focus-visible,
    select:focus-visible,
    input:focus-visible,
    a:focus-visible {
      outline: 2px solid #f8fafc;
      outline-offset: 2px;
    }
    .status {
      margin: 0 0 12px;
      color: #cbd5e1;
    }
    .job-list {
      display: grid;
      gap: 12px;
      margin: 0;
      padding: 0;
      list-style: none;
    }
    .job {
      min-width: 0;
      padding: 12px;
      border: 1px solid #475569;
      border-radius: 8px;
      overflow-wrap: anywhere;
    }
    .job-title {
      margin: 0 0 6px;
      font-size: 1rem;
      line-height: 1.4;
      font-weight: 600;
    }
    a {
      color: #93c5fd;
      text-decoration: underline;
      text-underline-offset: 2px;
    }
    a:hover {
      color: #bfdbfe;
    }
    .meta {
      margin: 2px 0;
      color: #cbd5e1;
      font-size: 0.925rem;
    }
    .requirements {
      margin: 6px 0 0;
      padding-left: 20px;
      color: #e2e8f0;
    }
    .requirements li {
      margin: 2px 0;
    }
    .state-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 12px;
      align-items: center;
    }
    .state-actions p {
      margin: 0;
    }
  `,
})
export class JobIntelligence {
  readonly regions = input<readonly string[]>(DEFAULT_REGIONS);
  readonly regionLabel = regionLabel;
  readonly isHttpsUrl = isHttpsUrl;
  private readonly applied = signal<AppliedFilters>({});

  readonly jobs = httpResource<JobsResponse>(() => {
    const filters = this.applied();
    const params: Record<string, string> = {};
    if (filters.location && filters.location !== 'EU') params['country'] = filters.location;
    if (filters.location === 'EU') params['region'] = 'EU';
    if (filters.remote) params['workplaceType'] = 'remote';
    return { url: '/api/jobs', params };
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
