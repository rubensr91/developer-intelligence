import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { HttpClient, httpResource } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { CV_EDUCATION, CV_ROLES, emptyCvProfile, parseCvProfile, type CvEducation, type CvRole, type CvProfile, type CvStoreState } from '../../api/src/cv-profile';
import { SKILL_TAXONOMY, type SkillId } from '../../api/src/skill-taxonomy';
import { CvSession } from './cv-session';
import { readCvPdf } from './cv-pdf';
import { panelStyles } from './panel-ui';

const roleLabels: Record<CvRole,string> = { frontend:'Frontend', backend:'Backend', 'full-stack':'Full stack', software:'Software engineering', mobile:'Móvil', data:'Datos', platform:'Plataforma',devops:'DevOps',qa:'QA',security:'Seguridad','ai-engineering':'AI Engineering' };
const educationLabels: Record<CvEducation,string> = {degree:'Grado universitario',master:'Máster',vocational:'Formación profesional',certificate:'Certificación'};
@Component({
  selector:'app-cv-profile',
  changeDetection:ChangeDetectionStrategy.OnPush,
  template:`
    <section id="perfil" tabindex="-1" aria-labelledby="cv-heading">
      <h2 id="cv-heading">Mi perfil / CV</h2>
      <p class="module-description">Lectura local de PDF con texto o edición manual. No enviamos el documento, ni guardamos nombres, empresa, teléfono, dirección, correo u originales.</p>
      <div class="state-actions"><label for="cv-file">Importar PDF (máx. 5 MB, 20 páginas)</label><input id="cv-file" type="file" accept=".pdf,application/pdf" [disabled]="busy()" (change)="importFile($event)" /></div>
      <p class="status" role="status">{{ notice() }}</p>
      @if (busy()) { <button type="button" class="secondary" (click)="cancelImport()">Cancelar lectura</button> }
      <p class="meta">Las menciones detectadas no acreditan dominio, años ni titulación completada; revisa y corrige antes de confirmar. Lo no declarado queda desconocido.</p>
      <div class="cv-editor">
        <fieldset>
          <legend>Habilidades declaradas</legend>
          <div class="cv-skills">
            @for (skill of skills; track skill.id) {
              <div class="field"><label [for]="'cv-skill-'+skill.id">{{skill.label}}</label>
                <select [id]="'cv-skill-'+skill.id" [value]="skillState(skill.id)" [disabled]="busy()" (change)="setSkill(skill.id,$event)">
                  <option value="unknown">No consta</option><option value="known">Confirmada</option><option value="missing">Confirmo que no la domino</option>
                </select>
              </div>
            }
          </div>
        </fieldset>
        <fieldset><legend>Roles declarados</legend><div class="cv-checks">
          @for (role of roles; track role) { <label class="check"><input type="checkbox" [checked]="draft().roles.includes(role)" [disabled]="busy()" (change)="toggleRole(role)" />{{roleLabels[role]}}</label> }
        </div></fieldset>
        <fieldset><legend>Formación declarada (mención, no título verificado)</legend><div class="cv-checks">
          @for (entry of education; track entry) { <label class="check"><input type="checkbox" [checked]="draft().education.includes(entry)" [disabled]="busy()" (change)="toggleEducation(entry)" />{{educationLabels[entry]}}</label> }
        </div></fieldset>
        <label class="field" for="cv-years">Años de experiencia explícitamente declarados (vacío = desconocido)
          <input id="cv-years" type="number" min="0" max="60" step="1" [value]="draft().experienceYears ?? ''" [disabled]="busy()" (input)="setYears($event)" />
        </label>
        <div class="actions"><button type="button" [disabled]="busy() || invalidYears()" (click)="confirm()">Confirmar perfil para esta sesión</button><button type="button" class="secondary" [disabled]="busy()" (click)="resetDraft()">Limpiar borrador</button></div>
        @if (session.confirmed(); as profile) {
          <p class="meta">Perfil confirmado en esta sesión: {{profile.skills.length}} habilidades declaradas, {{profile.notSkills.length}} carencias confirmadas. Los nuevos cambios no se aplican hasta confirmar otra vez.</p>
          <button type="button" class="secondary" (click)="clearSession()">Eliminar perfil de esta sesión</button>
        }
      </div>
      <div class="cv-storage">
        <h3>Guardado privado opcional</h3>
        @if (store.isLoading()) { <p class="meta">Comprobando almacén local…</p> }
        @else if (store.error() || store.value()?.status === 'unavailable') {
          <p class="meta">Almacén no disponible. El perfil de sesión sigue siendo local.</p><button type="button" class="secondary" (click)="store.reload()">Reintentar</button>
        } @else if (store.value()?.status === 'disabled') {
          <p class="meta">Guardado deshabilitado. Puedes usar el perfil en memoria sin configurar nada.</p>
        } @else if (storageReady(); as saved) {
          <p class="meta">{{saved.profile ? 'Existe una proyección guardada.' : 'No hay perfil guardado.'}} Solo se guarda la proyección confirmada, nunca el archivo.</p>
          <div class="actions">
            <button type="button" [disabled]="!session.confirmed() || saving()" (click)="save()">Guardar perfil confirmado</button>
            @if (saved.profile) {
              <button type="button" class="secondary" [disabled]="saving()" (click)="loadSaved()">Cargar para revisar</button>
              @if (deleteConfirm()) {
                <button type="button" class="secondary" [disabled]="saving()" (click)="deleteSaved()">Confirmar eliminación guardada</button>
                <button type="button" class="secondary" (click)="deleteConfirm.set(false)">Cancelar</button>
              } @else { <button type="button" class="secondary" [disabled]="saving()" (click)="deleteConfirm.set(true)">Eliminar perfil guardado</button> }
            }
          </div>
        }
      </div>
    </section>
  `,
  styles:[panelStyles,`
    .cv-editor { display:grid; gap:14px; } fieldset { min-width:0; border:1px solid var(--line); border-radius:8px; padding:12px; }
    legend { color:var(--text); font-weight:650; font-size:.88rem; } .cv-skills { display:grid; gap:10px; grid-template-columns:repeat(auto-fit,minmax(min(100%,180px),1fr)); }
    .cv-checks { display:flex; flex-wrap:wrap; gap:8px 18px; } input[type=file], input[type=number] { max-width:100%; min-width:0; color:var(--text); }
    input[type=number] { width:100%; min-height:42px; border:1px solid var(--control-border); background:var(--field); border-radius:8px; padding:8px; font:inherit; }
    .cv-storage { border-top:1px solid var(--line); margin-top:20px; padding-top:14px; } button:disabled { opacity:.65; cursor:not-allowed; }
  `]
})
export class CvProfilePanel {
  readonly session=inject(CvSession);
  readonly skills=SKILL_TAXONOMY;
  readonly roles=CV_ROLES; readonly education=CV_EDUCATION; readonly roleLabels=roleLabels; readonly educationLabels=educationLabels;
  readonly draft=signal<CvProfile>(this.session.confirmed() ?? emptyCvProfile());
  readonly busy=signal(false); readonly invalidYears=signal(false); readonly saving=signal(false); readonly deleteConfirm=signal(false);
  readonly notice=signal('Introduce datos manualmente o importa un PDF');
  readonly store=httpResource<CvStoreState>(()=>'/api/profile');
  readonly storageReady=computed(()=>{ const state=this.store.hasValue()?this.store.value():undefined; return state?.status==='ready'?state:null; });
  private readonly http=inject(HttpClient);
  private controller:AbortController|undefined;
  constructor(){inject(DestroyRef).onDestroy(()=>this.controller?.abort());}
  private set(profile:CvProfile){this.draft.set(parseCvProfile(profile));this.invalidYears.set(false);}
  skillState(id:SkillId){return this.draft().skills.includes(id)?'known':this.draft().notSkills.includes(id)?'missing':'unknown';}
  setSkill(id:SkillId,event:Event){
    const value=(event.target as HTMLSelectElement).value, d=this.draft();
    this.draft.set({...d,skills:[...d.skills.filter(s=>s!==id),...(value==='known'?[id]:[])],notSkills:[...d.notSkills.filter(s=>s!==id),...(value==='missing'?[id]:[])]});
  }
  toggleRole(role:CvRole){this.draft.update(d=>({...d,roles:d.roles.includes(role)?d.roles.filter(r=>r!==role):[...d.roles,role]}));}
  toggleEducation(entry:CvEducation){this.draft.update(d=>({...d,education:d.education.includes(entry)?d.education.filter(e=>e!==entry):[...d.education,entry]}));}
  setYears(event:Event){const input=event.target as HTMLInputElement;const n=input.value===''?null:input.valueAsNumber;const valid=n===null||Number.isInteger(n)&&n>=0&&n<=60;this.invalidYears.set(!valid);if(valid)this.draft.update(d=>({...d,experienceYears:n}));}
  async importFile(event:Event){
    const input=event.target as HTMLInputElement, file=input.files?.[0]; input.value=''; if(!file)return;
    this.controller?.abort();const controller=this.controller=new AbortController();this.busy.set(true);this.notice.set('Leyendo PDF localmente…');
    try{const proposal=await readCvPdf(file,controller.signal);if(this.controller===controller){this.set(proposal);this.notice.set('Menciones extraídas. Revisa y confirma el borrador.');}}
    catch{if(this.controller===controller)this.notice.set('PDF no válido, protegido, sin texto o fuera de límites. Introduce los datos manualmente.');}
    finally{if(this.controller===controller){this.busy.set(false);this.controller=undefined;}}
  }
  cancelImport(){this.controller?.abort();this.controller=undefined;this.busy.set(false);this.notice.set('Lectura cancelada. El borrador anterior se conserva.');}
  resetDraft(){this.set(emptyCvProfile());this.notice.set('Borrador limpio; el perfil confirmado no cambia.');}
  confirm(){if(this.invalidYears()||this.busy())return;this.session.confirm(this.draft());this.notice.set('Proyección confirmada para esta sesión.');}
  clearSession(){this.session.clear();this.set(emptyCvProfile());this.notice.set('Perfil de sesión eliminado. El guardado privado, si existe, es independiente.');}
  loadSaved(){const saved=this.storageReady()?.profile;if(saved){this.set(saved);this.notice.set('Perfil guardado cargado como borrador; confirma para usarlo.');}}
  async save(){const profile=this.session.confirmed(), current=this.storageReady();if(!profile||!current||this.saving())return;await this.write({action:'save',confirmation:'save-confirmed-profile',expectedRevision:current.revision,profile});}
  async deleteSaved(){const current=this.storageReady();if(!current||!this.deleteConfirm()||this.saving())return;await this.write({action:'delete',confirmation:'delete-profile',expectedRevision:current.revision});this.deleteConfirm.set(false);}
  private async write(body:unknown){this.saving.set(true);try{const result=await firstValueFrom(this.http.post<CvStoreState>('/api/profile',body,{headers:{'Content-Type':'application/json','x-di-operator-action':'1'}}));
      if(result.status!=='ready')throw new Error();this.notice.set(result.profile?'Proyección privada guardada.':'Proyección guardada eliminada.');
    }catch{this.notice.set('Acción no confirmada. Comprueba el almacén antes de repetir.');}finally{this.saving.set(false);this.store.reload();}}
}
