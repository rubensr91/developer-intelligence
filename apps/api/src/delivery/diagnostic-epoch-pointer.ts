import pointerCore from './diagnostic-epoch-pointer-core.js';

export interface VerifiedDiagnosticEpochPointer {
  readonly schemaVersion: 1;
  readonly mode: 'offline-diagnostic-epoch-handoff';
  readonly status: 'verified';
  readonly handoffVerified: true;
  readonly root: string;
  readonly sourceConfig: string;
  readonly sourceStateDir: string;
  readonly sourceJournalDir: string;
  readonly destinationConfig: string;
  readonly destinationStateDir: string;
  readonly evidenceDir: string;
  readonly supervisorDir: string;
  readonly planDigest: string;
  readonly consentDigest: string;
  readonly transitionId: string;
  readonly activationDigest: string;
  readonly selectionDigest: string;
  readonly evidencePin: unknown;
  readonly lifecyclePin: unknown;
  readonly grant: unknown;
  readonly lifecycleOpen: boolean;
  readonly lifecycleSequence: number;
  readonly ancestorsCount: number;
  readonly priorPosts: number;
  readonly priorReservedRequests: number;
  readonly providerVerified: false;
  readonly executionAuthorized: false;
  readonly automaticActivation: false;
  readonly automaticReplay: false;
  readonly externalNetworkUsed: false;
}

/** Canonical offline pointer verifier shared by API tests, startup guard,
 * di-up and bootstrap. All B.2/B.3/B.4 invariants live in the shared core and
 * are evaluated against the caller's trusted checkout root; nothing writes,
 * contacts a provider, reads keys or grants execution. */
export function verifyDiagnosticEpochPointer(
  pointerPath: string,
  trustedRoot: string,
): VerifiedDiagnosticEpochPointer {
  try {
    const verified = pointerCore.verifyDiagnosticEpochPointer(pointerPath, trustedRoot) as unknown as VerifiedDiagnosticEpochPointer;
    if (verified.status !== 'verified' || verified.handoffVerified !== true) {
      throw new Error('DI diagnostic epoch pointer blocked');
    }
    return verified;
  } catch {
    throw new Error('DI diagnostic epoch pointer blocked');
  }
}
