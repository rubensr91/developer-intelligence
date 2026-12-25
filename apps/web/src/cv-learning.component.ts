import { ChangeDetectionStrategy, Component, computed, input, signal } from '@angular/core';
import { cvLearningPlan } from '../../api/src/cv-learning';
import type { CvProfile } from '../../api/src/cv-profile';
import type { MatchableJob } from '../../api/src/cv-matching';
import { SKILL_TAXONOMY, type SkillId } from '../../api/src/skill-taxonomy';
import { isHttpsUrl, panelStyles } from './panel-ui';

@Component({
 selector:'app-cv-learning',
 changeDetection:ChangeDetectionStrategy.OnPush,
 template:`
   @if (plan(); as result) {
     <section aria-labelledby="cv-learning-heading" class="learning">
       <h3 id="cv-learning-heading">Plan de aprendizaje según tu CV</h3>
       <p class="meta">Muestra: {{result.totalJobs}} ofertas únicas · {{result.withRequirements}} con requisitos publicados · {{result.withRecognizedSkills}} con habilidades reconocidas.</p>
       @if (coverageStatus() === 'partial') { <p class="meta">Cobertura parcial: algunas fuentes fallaron. El plan no representa todo el mercado.</p> }
       @else if (coverageStatus() !== 'ok') { <p class="meta">Sin datos de ofertas suficientes para establecer demanda.</p> }
       <p class="meta">Prioridad: carencias que confirmaste, habilidades por revisar y mantenimiento. La cercanía es una sugerencia por grupo tecnológico, no un nivel probado.</p>
       <label for="cv-learning-goal">Objetivo de aprendizaje (opcional)</label>
       <select id="cv-learning-goal" [value]="goal() ?? ''" (change)="changeGoal($event)"><option value="">Priorizar demanda observada</option>
         @for(skill of vocabulary;track skill.id){<option [value]="skill.id">{{skill.label}}</option>}
       </select>
       @if (result.goalObserved === false) { <p class="meta">El objetivo elegido no aparece en los requisitos reconocidos de esta muestra; no inventamos demanda.</p> }
       @if (!result.totalJobs) { <p class="meta">Muestra vacía: no hay ofertas para establecer demanda.</p> }
       @else if (!result.withRequirements) { <p class="meta">Las ofertas de esta muestra no aportan requisitos para proponer mejoras. No es una carencia del perfil.</p> }
       @else if (!result.withRecognizedSkills) { <p class="meta">Hay requisitos publicados, pero sin habilidades reconocidas por el vocabulario actual. No es una carencia del perfil.</p> }
       @else {
         <ol class="learning-list">
           @for(item of result.items;track item.id){
             <li class="item"><h4>{{item.label}} · {{stateLabel(item.state)}}</h4>
               <p class="meta">Demanda observada: {{item.jobCount}} de {{result.withRequirements}} ofertas con requisitos ({{percent(item.frequency)}}%).</p>
               @if(item.goal){<p class="meta">Objetivo elegido.</p>}
               @if(item.nearby){<p class="meta">Mismo grupo tecnológico que una habilidad declarada.</p>}
               <p>{{item.state==='unknown'?'Comprueba primero tu conocimiento: ':item.state==='confirmed'?'Ejercicio de mantenimiento: ':'Ejercicio de mejora: '}}{{item.exercise}}</p>
               <ul class="evidence">
                 @for(e of item.evidence;track e.source+':'+e.id){<li>@if(isHttpsUrl(e.url)){<a [href]="e.url" target="_blank" rel="noopener noreferrer">{{e.title}}</a>}@else{ {{e.title}} } · {{e.source}}</li>}
               </ul>
             </li>
           }
         </ol>
       }
       <p class="meta">Plan calculado aquí, sin enviar ni exportar tu CV. Las ofertas sin requisitos no prueban ausencia de demanda.</p>
       <p><a href="#radar">Consultar novedades en AI Radar</a></p>
     </section>
   }
 `,
 styles:[panelStyles,`.learning{margin-top:16px;box-shadow:none;background:var(--raised);} .learning-list{margin:12px 0;padding-left:22px;display:grid;gap:8px;} .learning-list h4{margin:0 0 4px;font-size:.94rem;} .evidence{padding-left:20px;color:var(--muted);font-size:.82rem;overflow-wrap:anywhere;}`]
})
export class CvLearning {
 readonly jobs=input.required<readonly MatchableJob[]>();
 readonly profile=input.required<CvProfile>();
 readonly coverageStatus=input.required<string>();
 readonly vocabulary=SKILL_TAXONOMY;
 readonly goal=signal<SkillId|null>(null);
 readonly isHttpsUrl=isHttpsUrl;
 readonly plan=computed(()=>cvLearningPlan(this.jobs(),this.profile(),this.goal()));
 changeGoal(event:Event){const value=(event.target as HTMLSelectElement).value;this.goal.set(this.vocabulary.find(skill=>skill.id===value)?.id??null);}
 stateLabel(state:'gap'|'unknown'|'confirmed'){return state==='gap'?'Carencia confirmada':state==='unknown'?'Por revisar (no declarada)':'Declarada';}
 percent(value:number){return Math.round(value*100);}
}
