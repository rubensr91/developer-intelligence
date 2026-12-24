import { ChangeDetectionStrategy, Component, computed, provideZonelessChangeDetection } from '@angular/core';
import { HttpErrorResponse, httpResource, provideHttpClient, withFetch } from '@angular/common/http';
import { bootstrapApplication } from '@angular/platform-browser';
import { JobIntelligence } from './job-intelligence.component';
import { AiRadar } from './ai-radar.component';
import { SkillGap } from './skill-gap.component';

@Component({
  selector: 'app-root',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [JobIntelligence, AiRadar, SkillGap],
  template: `
    <main id="contenido" tabindex="-1">
      <header>
        <div><p class="eyebrow">INTELIGENCIA PROFESIONAL</p><h1>Developer Intelligence</h1></div>
        <p class="api-status" role="status">API: {{ status() }}</p>
      </header>
      @if (health.isLoading()) {
        <p role="status">Comprobando acceso…</p>
      } @else if (accessDenied()) {
        <section class="access" aria-labelledby="access-heading">
          <h2 id="access-heading">Acceso restringido</h2>
          @if (needsLogin()) {
            <p>Identifícate como operador en el diálogo de autenticación del navegador. La contraseña no se guarda en la aplicación.</p>
            <a href="/api/health" target="_blank" rel="noopener noreferrer">Iniciar sesión (abre otra pestaña)</a>
            <p>Una vez identificado, vuelve aquí y comprueba el acceso.</p>
          } @else {
            <p>La API ha denegado la solicitud. Comprueba el origen de acceso o espera si has realizado demasiados intentos.</p>
          }
          <button type="button" (click)="health.reload()">Comprobar acceso</button>
        </section>
      } @else {
        <nav aria-label="Módulos del dashboard">
          <a href="#ofertas">Job Intelligence</a>
          <a href="#radar">AI Radar</a>
          <a href="#habilidades">Skill Gap Analyzer</a>
        </nav>
        <div class="modules">
          <app-job-intelligence />
          <app-ai-radar />
          <app-skill-gap />
        </div>
      }
      <footer>Instancia local · Datos de fuentes configuradas, sin publicación del perfil.</footer>
    </main>
  `,
  styles: [
    `
      main { max-width: 1200px; margin: 24px auto; padding: 24px; font-family: system-ui; color: #e2e8f0; background: #111827; border-radius: 16px; box-sizing: border-box; overflow-wrap: anywhere; }
      main, main * { box-sizing: border-box; }
      header { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 16px; }
      h1 { margin: 0; font-size: clamp(1.5rem, 3vw, 2.2rem); }
      .eyebrow { margin: 0 0 4px; color: #cbd5e1; font-size: .75rem; font-weight: 700; letter-spacing: .08em; }
      .api-status { color: #e2e8f0; border: 1px solid #64748b; padding: 8px 12px; border-radius: 8px; margin: 0; }
      nav { display: flex; flex-wrap: wrap; gap: 8px; margin: 20px 0; border-bottom: 1px solid #475569; padding-bottom: 16px; }
      nav a { color: #93c5fd; border: 1px solid #64748b; padding: 10px 14px; border-radius: 8px; text-decoration: underline; text-underline-offset: 2px; }
      nav a:hover { color: #bfdbfe; background: #1e293b; }
      nav a:focus-visible, main:focus-visible { outline: 2px solid #f8fafc; outline-offset: 2px; }
      .access { border: 1px solid #64748b; border-radius: 12px; padding: 16px; margin: 20px 0; }
      .access a { color: #93c5fd; text-decoration: underline; }
      .access button { background: #e2e8f0; color: #111827; border: 0; border-radius: 8px; padding: 10px 14px; cursor: pointer; font: inherit; }
      .access a:focus-visible, .access button:focus-visible { outline: 2px solid #f8fafc; outline-offset: 3px; }
      .modules { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; align-items: start; }
      app-job-intelligence { grid-column: 1 / -1; }
      footer { color: #cbd5e1; border-top: 1px solid #475569; padding-top: 16px; margin-top: 20px; font-size: .875rem; }
      @media (max-width: 760px) { main { margin: 16px 0; padding: 16px; } .modules { grid-template-columns: minmax(0, 1fr); } }
    `,
  ],
})
class App {
  readonly health = httpResource<{status: string}>(() => '/api/health');
  readonly accessCode = computed(() => {
    const error = this.health.error();
    return error instanceof HttpErrorResponse ? error.status : null;
  });
  readonly needsLogin = computed(() => this.accessCode() === 401);
  readonly accessDenied = computed(() => [401, 403, 429].includes(this.accessCode() ?? 0));
  readonly status = computed(() => this.health.isLoading() ? 'comprobando' : this.accessDenied() ? 'acceso restringido' : this.health.error() ? 'no disponible' : this.health.value()?.status === 'ok' ? 'conectada' : 'no disponible');
}

bootstrapApplication(App, {
  providers: [provideZonelessChangeDetection(), provideHttpClient(withFetch())],
}).catch(console.error);
