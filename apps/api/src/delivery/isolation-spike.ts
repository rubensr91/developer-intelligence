import { z } from 'zod';
import { deliveryDigest } from './snapshots';

// Closed inventory for the future authorized isolation spike. These are
// expectations, NOT OS probe results; this module has no process or FS API.
export const isolationCaseIds=['host-denied','home-denied','credentials-denied','egress-denied','scope-write-denied',
  'permission-revoked','broker-request-limit','token-cost-mediated','wall-limit','process-limit','memory-limit','cpu-limit',
  'crash-accounted','cancel-ack-not-stop','descendants-terminated','cleanup-verified'] as const;
const entry=z.strictObject({id:z.enum(isolationCaseIds),outcome:z.enum(['pass','fail','not-run','unknown'])});
const amounts=z.strictObject({requests:z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  tokens:z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),costMicroUsd:z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  wallMs:z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)});
export function assessMockIsolation(input:unknown){
  const cases=z.array(entry).max(isolationCaseIds.length).parse(input);
  if(new Set(cases.map(c=>c.id)).size!==cases.length)throw new Error('Invalid isolation fixture');
  const results=isolationCaseIds.map(id=>({id,outcome:cases.find(c=>c.id===id)?.outcome??'not-run'}));
  const fixturePass=results.every(r=>r.outcome==='pass');
  return {source:'synthetic-only',results,fixturePass,actualProbeStatus:'not-run',osIsolationVerified:false,
    scopedBrokerVerified:false,resourceEnforcementVerified:false,go:false,requiresSpecificAuthorization:true,
    digest:deliveryDigest('evidence',{mockIsolation:results})};
}
const cancellation=z.strictObject({requested:z.boolean(),acknowledged:z.boolean(),mockRootStopped:z.boolean(),mockAllDescendantsStopped:z.boolean(),
  mockCleanupVerified:z.boolean(),mockSettlementKnown:z.boolean()});
export function mockCancellation(input:unknown,reservationInput:unknown){
  const c=cancellation.parse(input),reservation=amounts.parse(reservationInput);
  const mockStopped=c.requested&&c.mockRootStopped&&c.mockAllDescendantsStopped&&c.mockCleanupVerified&&c.mockSettlementKnown;
  return {source:'synthetic-only',fixtureState:mockStopped?'simulated-stop':c.requested?'unknown':'not-requested',
    acknowledgementOnly:c.acknowledged&&!mockStopped,fixtureRetained:mockStopped?null:reservation,
    actualTerminationVerified:false,actualReleaseAuthorized:false,actualLedgerMutation:false,processSignalSent:false};
}
// Preparation only: no synthetic proof can admit a real pilot, no model,
// provider, price, budget or credentials are selected by this function.
export function pilotPreparation(){
  const prerequisites=[
    'exact-a-b-fixture-readiness','operator-selected-engine-artifact-version','authorized-real-acp-handshake',
    'independent-os-isolation-probe','verified-egress-and-broker-mediation','verified-cumulative-quotas-and-termination',
    'approved-provider-model-and-tariff','explicit-request-token-cost-wall-ceilings','operator-run-approval',
    'separate-publication-approval-if-needed',
  ];
  return {schemaVersion:1,mode:'preparation-only',decision:'no-go',pilot:'not-run',engine:null,provider:null,model:null,tariff:null,
    budget:{requests:null,tokens:null,costMicroUsd:null,wallMs:null},rounds:[{profile:'frontend',arm:'single'},{profile:'frontend',arm:'multi'},
      {profile:'backend',arm:'multi'},{profile:'backend',arm:'single'}],maxRounds:4,maxAttemptsPerRound:2,serial:true,
    prerequisites:prerequisites.map(id=>({id,state:id==='exact-a-b-fixture-readiness'?'review-required':'not-established'})),
    stopReasons:['high-or-critical-finding','unknown-or-overrun-budget','scope-or-policy-violation','missing-progress',
      'uncertain-cancellation','loss-of-independent-evidence'],autoApprove:false,autoDispatch:false,autoPublish:false,realCalls:0};
}
