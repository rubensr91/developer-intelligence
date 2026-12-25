import { Injectable, signal } from '@angular/core';
import { parseCvProfile, type CvProfile } from '../../api/src/cv-profile';

/** In-memory per-browser-session projection; never localStorage, never automatically sent to a provider. */
@Injectable({ providedIn: 'root' })
export class CvSession {
  private readonly profile = signal<CvProfile | null>(null);
  readonly confirmed = this.profile.asReadonly();
  confirm(profile: CvProfile): void { this.profile.set(parseCvProfile(profile)); }
  clear(): void { this.profile.set(null); }
}
