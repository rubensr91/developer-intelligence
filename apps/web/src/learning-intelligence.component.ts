import { ChangeDetectionStrategy, Component, computed, signal } from '@angular/core';
import { LEARNING_MODULES, LEARNING_CATALOG_VERSION, parseLearningProgress } from './learning-catalog';

@Component({
 selector: 'app-learning-intelligence',
 changeDetection: ChangeDetectionStrategy.OnPush,
 template: `
 <section aria-labelledby="learning-heading">
 <h2 id="learning-heading">Learning Intelligence</h2>
 <p>Itinerario inicial de Agentic AI Engineering · catálogo v{{version}}</p>
 <p role="status">{{completed().length}} de {{modules.length}} módulos marcados como completados. Autoevaluación, no certificación.</p>
 <progress [value]="completed().length" [max]="modules.length" aria-label="Progreso formativo"></progress>
 @if (storageError()) { <p role="status">No se pudo guardar el progreso; se conserva solo durante esta sesión.</p> }
 <div class="learning-grid">
 <nav aria-label="Temario de aprendizaje">
 @for (module of modules; track module.id) {
 <button type="button" [attr.aria-pressed]="selected().id === module.id" (click)="select(module.id)">{{module.title}} @if(completed().includes(module.id)){ · Completado }</button>
 }
 </nav>
 <article aria-labelledby="lesson-title">
 <h3 id="lesson-title">{{selected().title}}</h3>
 <p>Ejercicio introductorio</p><p>{{selected().exercise}}</p>
 <p><a [href]="selected().resource" target="_blank" rel="noopener noreferrer">Documentación de referencia (nueva pestaña)</a></p>
 <p>Fuente candidata: revisión de enlace y contenido pendiente. Temario inicial, no actualizado automáticamente todavía.</p>
 <label><input type="checkbox" [checked]="completed().includes(selected().id)" (change)="toggle()"> Marcar módulo como completado</label>
 </article>
 </div>
 <p>Progreso guardado en este navegador; no se envía a proveedores de IA.</p>
 </section>`,
 styles:[`section{border:1px solid var(--border,#777);border-radius:12px;padding:20px} progress{width:100%;margin-bottom:16px}.learning-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,2fr);gap:20px}nav{display:grid;gap:6px;align-content:start}button{font:inherit;text-align:left;padding:10px;border:1px solid currentColor;border-radius:6px;background:transparent;color:inherit;cursor:pointer}button[aria-pressed=true]{font-weight:bold;outline:2px solid currentColor;outline-offset:-3px}a{color:inherit;text-decoration:underline}article{min-width:0;overflow-wrap:anywhere} @media(max-width:700px){.learning-grid{grid-template-columns:1fr}}`]
})
export class LearningIntelligence {
 readonly modules = LEARNING_MODULES;
 readonly version = LEARNING_CATALOG_VERSION;
 readonly storageError = signal(false);
 readonly completed = signal(this.load());
 readonly selectedId = signal(this.modules[0].id);
 readonly selected = computed(() => this.modules.find(m => m.id === this.selectedId()) ?? this.modules[0]);
 select(id: string): void { this.selectedId.set(id); }
 toggle(): void {
  const id = this.selected().id;
  this.completed.update(old => old.includes(id) ? old.filter(x => x !== id) : [...old,id]);
  try { localStorage.setItem('di.learning.progress.v1', JSON.stringify(this.completed())); this.storageError.set(false); } catch { this.storageError.set(true); }
 }
 private load(): string[] { try { return parseLearningProgress(localStorage.getItem('di.learning.progress.v1')); } catch { this.storageError.set(true); return []; } }
}
