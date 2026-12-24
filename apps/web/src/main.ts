import {
  ChangeDetectionStrategy,
  Component,
  provideZonelessChangeDetection,
  signal,
} from '@angular/core';
import { provideHttpClient, withFetch } from '@angular/common/http';
import { bootstrapApplication } from '@angular/platform-browser';
import { JobIntelligence } from './job-intelligence.component';

type RadarItem = { title: string; url: string; source: string };

@Component({
  selector: 'app-root',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [JobIntelligence],
  template: `
    <main>
      <h1>Developer Intelligence</h1>
      <p>Inteligencia profesional</p>
      <p role="status">API: {{ status() }}</p>
      <div class="modules">
        <app-job-intelligence />
        <section class="module" aria-labelledby="radar-heading">
          <h2 id="radar-heading">AI Radar</h2>
          <p>{{ radarStatus() }}</p>
          @if (radarItems().length > 0) {
            <ul class="radar-list">
              @for (item of radarItems(); track item.url) {
                <li>
                  <a [href]="item.url" target="_blank" rel="noopener noreferrer">{{
                    item.title
                  }}</a>
                  ({{ item.source }})
                </li>
              }
            </ul>
          }
        </section>
        <section class="module" aria-labelledby="skills-heading">
          <h2 id="skills-heading">Skill Gap Analyzer</h2>
          <p>Fuente pendiente de configurar</p>
        </section>
      </div>
    </main>
  `,
  styles: [
    `
      main {
        max-width: 1000px;
        margin: 48px auto;
        padding: 24px;
        font-family: system-ui;
        color: #e2e8f0;
        background: #111827;
        border-radius: 16px;
        box-sizing: border-box;
        overflow-wrap: anywhere;
      }
      main,
      main * {
        box-sizing: border-box;
      }
      .modules {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 16px;
        align-items: start;
      }
      app-job-intelligence {
        grid-column: 1 / -1;
      }
      .module {
        min-width: 0;
        padding: 20px;
        border: 1px solid #475569;
        border-radius: 12px;
      }
      .module h2 {
        margin: 0 0 12px;
        font-size: 1.25rem;
      }
      a {
        color: #93c5fd;
        text-decoration: underline;
        text-underline-offset: 2px;
      }
      a:hover {
        color: #bfdbfe;
      }
      a:focus-visible {
        outline: 2px solid #f8fafc;
        outline-offset: 2px;
      }
      .radar-list {
        margin: 0;
        padding-left: 20px;
      }
      .radar-list li {
        margin: 4px 0;
      }
      @media (max-width: 640px) {
        main {
          margin: 16px 8px;
          padding: 16px;
        }
        .modules {
          grid-template-columns: minmax(0, 1fr);
        }
      }
    `,
  ],
})
class App {
  readonly status = signal('comprobando');
  readonly radarStatus = signal('Cargando novedades');
  readonly radarItems = signal<RadarItem[]>([]);

  constructor() {
    fetch('/api/radar')
      .then((response) => {
        if (!response.ok) throw new Error();
        return response.json();
      })
      .then((data) => {
        this.radarItems.set(data.items);
        this.radarStatus.set(
          data.status === 'ok'
            ? 'Fuentes consultadas'
            : data.status === 'partial'
              ? 'Algunas fuentes no disponibles'
              : 'Fuentes no disponibles',
        );
      })
      .catch(() => this.radarStatus.set('Radar no disponible'));
    fetch('/api/health')
      .then((response) => {
        if (!response.ok) throw new Error();
        return response.json();
      })
      .then(() => this.status.set('conectada'))
      .catch(() => this.status.set('no disponible'));
  }
}

bootstrapApplication(App, {
  providers: [provideZonelessChangeDetection(), provideHttpClient(withFetch())],
}).catch(console.error);
