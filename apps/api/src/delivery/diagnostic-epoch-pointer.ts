import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { localRelayConfig, privateRelayFile } from './relay-local-config';
import { parseRelayBinding } from './relay';
import { canonicalDeliveryJson, decodeDeliveryJson } from './snapshots';
import {
  assertDiagnosticRuntimeHandoff, assertDiagnosticRuntimeNotRetired,
  inspectDiagnosticRotationTransition, verifyDiagnosticRuntimeActivation,
} from './diagnostic-rotation-activation';
import { assertConfigRotationSendAllowed } from './diagnostic-rotation-markers';
import { inspectDiagnosticRotationStore } from './diagnostic-rotation-store';
import pointerCore from './diagnostic-epoch-pointer-core.js';

const JOURNAL = 'di-relay-diagnostic-journal.json';
const invalid = (): never => { throw new Error('DI diagnostic epoch pointer blocked'); };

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
  readonly ancestorsCount: number;
  readonly priorPosts: number;
  readonly priorReservedRequests: number;
  readonly providerVerified: false;
  readonly executionAuthorized: false;
  readonly automaticActivation: false;
  readonly automaticReplay: false;
  readonly externalNetworkUsed: false;
}

/** Offline verification of an operator-written private epoch pointer. It
 * revalidates the pointer and marker state with the existing activation,
 * marker and evidence-store APIs; it never writes, starts processes, reads
 * signing keys or contacts a provider. */
export function verifyDiagnosticEpochPointer(pointerPath: string): VerifiedDiagnosticEpochPointer {
  try {
    const verified = pointerCore.verifyDiagnosticEpochPointer(pointerPath) as unknown as VerifiedDiagnosticEpochPointer;
    if (verified.status !== 'verified' || verified.handoffVerified !== true) return invalid();
    const handoff = assertDiagnosticRuntimeHandoff(verified.destinationStateDir, verified.destinationConfig);
    if (handoff.status !== 'offline-runtime-handoff-verified' ||
      handoff.transitionId !== verified.transitionId ||
      handoff.activationDigest !== verified.activationDigest) return invalid();
    assertDiagnosticRuntimeNotRetired(verified.destinationStateDir);
    assertConfigRotationSendAllowed(verified.destinationConfig);
    const inspected = inspectDiagnosticRotationTransition({
      stateDir: verified.sourceStateDir,
      priorConfig: verified.sourceConfig,
      priorJournalDir: verified.sourceJournalDir,
      nextConfig: verified.destinationConfig,
      nextJournalDir: verified.destinationStateDir,
    }, verified.root, verified.planDigest);
    if (inspected.status !== 'activated-marker-observed' ||
      inspected.planDigest !== verified.planDigest ||
      inspected.transitionId !== verified.transitionId) return invalid();
    const destinationConfig = localRelayConfig(verified.destinationConfig);
    const bindingDigest = createHash('sha256')
      .update(JSON.stringify(parseRelayBinding(destinationConfig.github.binding))).digest('hex');
    const rawJournal = privateRelayFile(join(verified.destinationStateDir, JOURNAL));
    const journal = decodeDeliveryJson(rawJournal);
    const activation = verifyDiagnosticRuntimeActivation(
      verified.destinationStateDir, bindingDigest, rawJournal, journal,
    );
    if (activation.status !== 'offline-epoch-marker-verified' ||
      activation.activationDigest !== verified.activationDigest) return invalid();
    const store = inspectDiagnosticRotationStore(
      verified.evidenceDir, verified.root, verified.evidencePin,
    );
    const recovery = store.recovery;
    if (!recovery.latestIntent || recovery.state !== 'reconciliation-declared' ||
      recovery.epochs < 1 || recovery.nextJournalVersion !== 2 ||
      recovery.ancestralGuarantee !== 'activated-v2-exact' ||
      recovery.evidence !== 'caller-declared-unverified' ||
      recovery.providerVerified !== false || recovery.retirementVerified !== false ||
      recovery.executionAuthorized !== false || recovery.automaticReplay !== false ||
      recovery.automaticActivation !== false) return invalid();
    if (store.pin.sequence !== recovery.epochs * 4 ||
      canonicalDeliveryJson(store.pin) !== canonicalDeliveryJson(verified.evidencePin)) return invalid();
    const provider = {
      repository: destinationConfig.github.repository,
      appId: destinationConfig.github.appId,
      appSlug: destinationConfig.github.appSlug,
      installationId: destinationConfig.github.installationId,
    };
    if (recovery.latestIntent.planDigest !== verified.planDigest ||
      recovery.latestIntent.operatorConsentDigest !== verified.consentDigest ||
      canonicalDeliveryJson(recovery.latestIntent.provider) !== canonicalDeliveryJson(provider) ||
      recovery.latestIntent.nextJournalSha256 !== createHash('sha256').update(rawJournal).digest('hex')) return invalid();
    return verified;
  } catch {
    throw new Error('DI diagnostic epoch pointer blocked');
  }
}
