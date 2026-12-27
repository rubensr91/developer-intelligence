import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import { parseBudgets,storageKey,taskReadWindow,updateBudget,validTaskFeed,type BudgetKey,type LocalBudget,type TaskFeed,type TaskReadLoss } from './task-usage';

// View-scoped shared local state. The existing AgentTaskUsage panel remains the
// sole HTTP reader/timer; this service only accepts its validated observations
// and stores the existing task preference contract locally.
@Injectable()
export class TaskBudgetState {
  private readonly current=signal<TaskFeed|null>(null);
  private readonly loss=signal<TaskReadLoss|null>(null);
  private lastCheckedAt:number|null=null;
  private lastReadAt:number|null=null;
  private readonly entries=signal<LocalBudget[]>([]);
  private readonly available=signal(false);
  private readonly error=signal('');
  readonly feed=this.current.asReadonly();
  readonly readLoss=this.loss.asReadonly();
  readonly failed=computed(()=>this.loss()!==null);
  readonly preferences=this.entries.asReadonly();
  readonly ready=this.available.asReadonly();
  readonly storageError=this.error.asReadonly();
  constructor(){
    this.reload();
    if(typeof window!=='undefined'){
      const listener=(ev:StorageEvent)=>{if(ev.key===storageKey||ev.key===null)this.reload();};
      window.addEventListener('storage',listener);
      inject(DestroyRef).onDestroy(()=>window.removeEventListener('storage',listener));
    }
  }
  publish(value:unknown):boolean {
    if(!validTaskFeed(value)){this.fail('invalid-read');return false;}
    const window=taskReadWindow(value);
    if(window==='invalid-read'||window==='stale-read'){this.fail(window);return false;}
    const checkedAt=Date.parse(value.checkedAt),readAt=value.readAt===null?null:Date.parse(value.readAt);
    // A replay/regressed read after disconnection is not evidence of recovery.
    if(this.lastCheckedAt!==null&&(checkedAt<this.lastCheckedAt||this.loss()!==null&&checkedAt===this.lastCheckedAt)||
      readAt!==null&&this.lastReadAt!==null&&readAt<this.lastReadAt){this.fail('invalid-read');return false;}
    this.lastCheckedAt=checkedAt;if(readAt!==null)this.lastReadAt=readAt;
    this.current.set(value);this.loss.set(null);return true;
  }
  fail(reason:TaskReadLoss='transport'){this.current.set(null);this.loss.set(reason);}
  private unavailable(message:string){this.entries.set([]);this.available.set(false);this.error.set(message);}
  private accept(entries:LocalBudget[]){this.entries.set(entries);this.available.set(true);this.error.set('');}
  private read(){return parseBudgets(localStorage.getItem(storageKey));}
  private reload(){try{this.accept(this.read());}catch{this.unavailable('Presupuestos locales no disponibles o inválidos.');}}
  update(key:BudgetKey,limit:number|null):boolean {
    let saved:LocalBudget[];
    try{saved=this.read();}catch{this.unavailable('Presupuestos locales no disponibles o inválidos.');return false;}
    let next:LocalBudget[];
    try{next=updateBudget(saved,key,limit);}
    catch{this.accept(saved);this.error.set('Máximo de 32 presupuestos locales. Borra uno antes de continuar.');return false;}
    try{localStorage.setItem(storageKey,JSON.stringify({schemaVersion:1,entries:next}));this.accept(next);return true;}
    catch{this.unavailable('No se pudo guardar el presupuesto local.');return false;}
  }
  clear():boolean {
    try{localStorage.removeItem(storageKey);this.accept([]);return true;}
    catch{this.unavailable('No se pudieron borrar los presupuestos locales.');return false;}
  }
}
