import { ChangeDetectionStrategy, Component, computed, signal, viewChild, provideZonelessChangeDetection, afterNextRender, inject, Injector } from '@angular/core';
import { HttpErrorResponse, httpResource, provideHttpClient, withFetch } from '@angular/common/http';
import { bootstrapApplication } from '@angular/platform-browser';
import { LearningIntelligence } from './learning-intelligence.component';
import { JobIntelligence } from './job-intelligence.component';
import { AiRadar } from './ai-radar.component';
import { AgentConsole } from './agent-console.component';
import { SkillGap } from './skill-gap.component';
import { CvProfilePanel } from './cv-profile.component';
import { CvSession } from './cv-session';
import { dashboardTheme } from './dashboard-theme';
import { defaultPublicConfig, validPublicConfig, languageLabel, roleLabel } from './deployment-preferences';

@Component({
  selector: 'app-root',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [JobIntelligence, AiRadar, SkillGap, AgentConsole, CvProfilePanel, LearningIntelligence],
  host: { '(window:hashchange)': 'updateHash()' },
  template: `
    <div class="workspace" [class.light]="lightTheme()">
      <a class="skip" href="#contenido">Saltar al contenido</a>
      <aside class="sidebar" aria-label="Espacio de trabajo">
        <div class="brand">
          <div class="brand-mark" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 6 3 12l5 6M16 6l5 6-5 6M14 4l-4 16"/></svg></div>
          <div><strong>DI Workspace</strong><span>Developer Intelligence</span></div>
        </div>
        @if (ready()) {
          <div><p class="nav-label">Operaciones y análisis</p>
            <nav aria-label="Módulos del dashboard">
              <a href="#agentes" [attr.aria-current]="active('agentes') ? 'location' : null">
                <svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="3"/><path d="M8 10h1m6 0h1M8 15h8M12 5V2"/></svg>Centro de control de agentes
              </a>
              <a href="#resumen" [attr.aria-current]="active('resumen') ? 'location' : null">
                <svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>Resumen
              </a>
              <a href="#ofertas" [attr.aria-current]="active('ofertas') ? 'location' : null">
                <svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="7" width="18" height="14" rx="2"/><path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M3 13h18M10 13v2h4v-2"/></svg>Job Intelligence
              </a>
              <a href="#radar" [attr.aria-current]="active('radar') ? 'location' : null">
                <svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4"/><path d="m12 12 7-7"/><circle cx="12" cy="12" r="1" fill="currentColor"/></svg>AI Radar
              </a>
              <a href="#habilidades" [attr.aria-current]="active('habilidades') ? 'location' : null">
                <svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20V4m0 16h16M8 16v-4m4 4V8m4 8v-6m4 6V5"/></svg>Skill Gap Analyzer
              </a>
              <a href="#aprendizaje" [attr.aria-current]="active('aprendizaje') ? 'location' : null">Learning Intelligence</a>
              <a href="#perfil" [attr.aria-current]="active('perfil') ? 'location' : null"><svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><circle cx="12" cy="8" r="3"/><path d="M5 21v-3a7 7 0 0 1 14 0v3"/></svg>Mi perfil / CV</a>
            </nav>
          </div>
        }
        <div class="sidebar-note"><strong>Entorno local</strong>Datos de fuentes configuradas. Tu perfil no se publica.</div>
      </aside>
      <main id="contenido" tabindex="-1">
        <div class="topbar">
          <p class="breadcrumb">Workspace / <strong>{{ navigationLabel() }}</strong></p>
          <div class="top-actions">
            <p class="api-status" [class.connected]="status() === 'conectada'" role="status"><span class="dot" aria-hidden="true"></span>API: {{ status() }}</p>
            <button type="button" class="theme-toggle" (click)="toggleTheme()" [attr.aria-pressed]="lightTheme()" aria-label="Tema claro">
              @if (lightTheme()) {
                <svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4m0-14.2-1.4 1.4M6.3 17.7l-1.4 1.4"/></svg>
              } @else {
                <svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M20.5 15.5A8.5 8.5 0 0 1 8.5 3.5a9 9 0 1 0 12 12Z"/></svg>
              }
              Tema
            </button>
          </div>
        </div>
        <div class="content">
          @if (!active('agentes') || health.isLoading() || accessDenied() || configuration.isLoading()) {
            <header class="hero">
              <div><p class="eyebrow">Inteligencia profesional</p><h1>Developer Intelligence</h1>
                <p class="intro">Explora el mercado, descubre novedades y orienta tu siguiente paso profesional.</p></div>
            </header>
          }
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
          } @else if (configuration.isLoading()) {
            <p role="status">Cargando configuración…</p>
          } @else {
            @if (configuration.error() || invalidConfiguration()) { <p class="configuration" role="status">No se pudo cargar la configuración. Se usan las opciones locales por defecto.</p> }
            @if (active('perfil')) {
              <div class="profile-workspace">
                <div class="profile-overview">
                  <div><p class="eyebrow">Espacio profesional privado</p><h2>Tu perfil, tus oportunidades</h2>
                    <p class="meta">1. Revisa y confirma el CV · 2. Explora ofertas · 3. Define qué aprender.</p>
                  </div>
                  @if (cv.confirmed(); as profile) {
                    <div class="profile-overview-actions">
                      <span class="profile-badge">Perfil confirmado · {{profile.skills.length}} habilidades declaradas</span>
                      <button type="button" class="theme-toggle" (click)="showPersonalizedJobs()">Ver ofertas y aprendizaje</button>
                    </div>
                  } @else { <span class="profile-badge">Sin perfil confirmado</span> }
                </div>
                <app-cv-profile />
                @if (cv.confirmed()) {
                  <app-job-intelligence [regions]="preferences().regions" [profileMode]="true" />
                } @else {
                  <section class="profile-empty" aria-labelledby="profile-empty-heading">
                    <h2 id="profile-empty-heading">Tus oportunidades</h2>
                    <p>Confirma tu perfil para ver ofertas compatibles y un plan de aprendizaje basado en requisitos publicados.</p>
                    <p class="meta">No se consultan ofertas desde esta pantalla hasta confirmar. Sin CV enviado ni solicitudes automáticas.</p>
                  </section>
                }
              </div>
            } @else if (active('aprendizaje')) {
              <section id="aprendizaje" tabindex="-1"><app-learning-intelligence /></section>
            } @else if (active('agentes')) {
              <section class="agent-section" id="agentes" tabindex="-1" aria-labelledby="agents-heading">
                <h1 id="agents-heading">Centro de control de agentes</h1>
                <app-agent-console />
              </section>
            } @else {
            @if (preferences().role !== 'general' || preferences().technologies.length || preferences().languages.length) {
              <section class="configuration" aria-labelledby="preference-heading">
                <h2 id="preference-heading">Objetivos profesionales</h2>
                <p>Perfil objetivo: {{ roleLabel(preferences().role) }}</p>
                @if (preferences().technologies.length) { <p>Tecnologías de interés: {{ preferences().technologies.join(', ') }}</p> }
                @if (preferences().languages.length) { <p>Idiomas de interés: {{ languagesText() }} (preferencia, no filtro de ofertas)</p> }
              </section>
            }
            <section class="overview" id="resumen" tabindex="-1" aria-labelledby="overview-heading">
              <div class="overview-heading"><h2 id="overview-heading">Resumen</h2><p>Según las consultas y filtros actuales</p></div>
              <div class="stats">
                @for (stat of summaries(); track stat.id) {
                  <a class="stat" [href]="'#' + stat.id" [attr.data-metric]="stat.id">
                    <span class="stat-top">{{ stat.label }}<span class="stat-icon" aria-hidden="true">
                      @switch (stat.id) {
                        @case ('ofertas') { <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="7" width="18" height="14" rx="2"/><path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M3 13h18"/></svg> }
                        @case ('radar') { <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4"/><path d="m12 12 7-7"/></svg> }
                        @default { <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M4 20V4m0 16h16M8 16v-4m4 4V8m4 8v-6m4 6V5"/></svg> }
                      }
                    </span></span>
                    <strong class="stat-value">{{ stat.count === null ? '—' : stat.count }}</strong><span class="stat-note">{{ stat.note }}</span>
                  </a>
                }
              </div>
            </section>
            <div class="modules">
              <app-job-intelligence [regions]="preferences().regions" />
              <app-ai-radar [sourceIds]="publicConfig().radarSourceIds" [technologies]="preferences().technologies" />
              <app-skill-gap [regions]="preferences().regions" />
            </div>
            }
          }
          <footer>Instancia local · Datos de fuentes configuradas, sin publicación del perfil.</footer>
        </div>
      </main>
    </div>
  `,
  styles: [dashboardTheme],

})
class App {
  readonly cv = inject(CvSession);
  readonly health = httpResource<{status: string}>(() => '/api/health');
  readonly configuration = httpResource<unknown>(() => !this.health.isLoading() && !this.health.error() && this.health.value()?.status === 'ok' ? '/api/config' : undefined);
  readonly invalidConfiguration = computed(() => !this.configuration.error() && !this.configuration.isLoading() && this.configuration.value() !== undefined && !validPublicConfig(this.configuration.value()));
  readonly publicConfig = computed(() => {
    const value = this.configuration.error() || this.configuration.isLoading() ? undefined : this.configuration.value();
    return validPublicConfig(value) ? value : defaultPublicConfig();
  });
  readonly preferences = computed(() => this.publicConfig().preferences);
  readonly roleLabel = roleLabel;
  readonly languagesText = computed(() => this.preferences().languages.map(languageLabel).join(', '));
  readonly accessCode = computed(() => {
    const error = this.health.error() ?? this.configuration.error();
    return error instanceof HttpErrorResponse ? error.status : null;
  });
  readonly needsLogin = computed(() => this.accessCode() === 401);
  readonly accessDenied = computed(() => [401, 403, 429].includes(this.accessCode() ?? 0));
  readonly ready = computed(() => !this.health.isLoading() && !this.accessDenied() && !this.configuration.isLoading());
  private readonly injector = inject(Injector);
  readonly activeHash = signal(location.hash.slice(1) || 'agentes');
  readonly lightTheme = signal(this.loadTheme());
  readonly jobPanel = viewChild(JobIntelligence);
  readonly radarPanel = viewChild(AiRadar);
  readonly skillsPanel = viewChild(SkillGap);
  readonly navigationLabel = computed(() => (({ ofertas: 'Job Intelligence', radar: 'AI Radar', habilidades: 'Skill Gap Analyzer', agentes:'Centro de control de agentes',perfil:'Mi perfil / CV',aprendizaje:'Learning Intelligence' } as Record<string,string>)[this.activeHash()] ?? 'Resumen'));
  readonly summaries = computed(() => [
    { id: 'ofertas', label: 'Ofertas en vista', ...(this.jobPanel()?.summaryMetric() ?? {count:null,note:'Consultando datos'}) },
    { id: 'radar', label: 'Novedades en vista', ...(this.radarPanel()?.summaryMetric() ?? {count:null,note:'Consultando datos'}) },
    { id: 'habilidades', label: 'Habilidades por revisar', ...(this.skillsPanel()?.summaryMetric() ?? {count:null,note:'Consultando datos'}) },
  ]);
  active(id: string): boolean { return this.activeHash() === id; }
  updateHash(): void {
    const previous=this.activeHash(), next=location.hash.slice(1) || 'agentes';
    this.activeHash.set(next);
    if ((['agentes','perfil','aprendizaje'].includes(previous)||['agentes','perfil','aprendizaje'].includes(next))&&['agentes','perfil','aprendizaje','resumen','ofertas','radar','habilidades'].includes(next)) {
      afterNextRender(()=>document.getElementById(next)?.focus(),{injector:this.injector});
    }
  }
  showPersonalizedJobs(): void { document.getElementById('perfil-ofertas')?.focus(); }
  private loadTheme(): boolean {
    try { return localStorage.getItem('di.theme.v1') === 'light'; } catch { return false; }
  }
  toggleTheme(): void {
    this.lightTheme.update(value => !value);
    try { localStorage.setItem('di.theme.v1', this.lightTheme() ? 'light' : 'dark'); } catch { /* Optional local preference only. */ }
  }
  readonly status = computed(() => this.health.isLoading() ? 'comprobando' : this.accessDenied() ? 'acceso restringido' : this.health.error() ? 'no disponible' : this.health.value()?.status === 'ok' ? 'conectada' : 'no disponible');
}

bootstrapApplication(App, {
  providers: [provideZonelessChangeDetection(), provideHttpClient(withFetch())],
}).catch(console.error);
