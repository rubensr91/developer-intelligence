import { DestroyRef, Injectable, inject, signal } from '@angular/core';
import { parseSessionBudgets,sessionStorageKey,updateSessionBudget,type SessionBudget,type SessionBudgetKey } from './session-budget';

// One local preference reader/writer per mounted agent console. Inspector and
// queue share the same signals; no HTTP, execution or credential dependency.
@Injectable()
export class SessionBudgetPreferences {
  private readonly entries=signal<SessionBudget[]>([]);
  private readonly available=signal(false);
  private readonly error=signal('');
  readonly preferences=this.entries.asReadonly();
  readonly ready=this.available.asReadonly();
  readonly storageError=this.error.asReadonly();
  constructor(){
    this.reload();
    if(typeof window!=='undefined'){
      const listener=(ev:StorageEvent)=>{if(ev.key===sessionStorageKey||ev.key===null)this.reload();};
      window.addEventListener('storage',listener);
      inject(DestroyRef).onDestroy(()=>window.removeEventListener('storage',listener));
    }
  }
  private unavailable(message:string){this.entries.set([]);this.available.set(false);this.error.set(message);}
  private accept(entries:SessionBudget[]){this.entries.set(entries);this.available.set(true);this.error.set('');}
  private read(){return parseSessionBudgets(localStorage.getItem(sessionStorageKey));}
  private reload(){
    try{this.accept(this.read());}
    catch{this.unavailable('Presupuestos de sesión locales no disponibles o inválidos.');}
  }
  update(key:SessionBudgetKey,limit:number|null):boolean {
    let saved:SessionBudget[];
    // Read the latest persisted preferences before editing. A corrupt or
    // unavailable store is never overwritten except explicit operator clear.
    try{saved=this.read();}
    catch{this.unavailable('Presupuestos de sesión locales no disponibles o inválidos.');return false;}
    let next:SessionBudget[];
    try{next=updateSessionBudget(saved,key,limit);}
    catch{this.accept(saved);this.error.set('Máximo de 32 presupuestos de sesión. Borra uno antes de continuar.');return false;}
    try{localStorage.setItem(sessionStorageKey,JSON.stringify({schemaVersion:1,entries:next}));this.accept(next);return true;}
    catch{this.unavailable('No se pudo guardar el presupuesto de sesión.');return false;}
  }
  clear():boolean {
    try{localStorage.removeItem(sessionStorageKey);this.accept([]);return true;}
    catch{this.unavailable('No se pudieron borrar los presupuestos de sesión.');return false;}
  }
}
