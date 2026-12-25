import type {
  EngineCapabilitiesV1, EvidenceRefV1, RunReceiptV1, SpecificationV1, TaskPlanV1,
} from './contracts';

// Synthetic schema fixtures only. Repeated hex values are not computed
// digests, materialized Git candidates, real identities or approvals.
const digest = '1'.repeat(64);
const start = '2026-01-01T10:00:00.000Z';
const end = '2026-01-01T10:01:00.000Z';

export function deliveryFixture(profile: 'frontend' | 'backend') {
  const fe = profile === 'frontend';
  const spec: SpecificationV1 = {
    schemaVersion: 1, taskId: fe ? 'TASK-FE-01' : 'TASK-BE-01',
    projectId: 'PROJECT-FIXTURE', specVersion: 1, previousSpecDigest: null,
    objective: fe ? 'Keep filter after retry' : 'Reject an invalid limit',
    requirements: [{ id: 'REQ-01', kind: 'functional', priority: 'required', state: 'active',
      statement: fe ? 'Filter persists' : 'Limit range is 1 to 100', rationale: 'Synthetic requirement' }],
    criteria: [{ id: 'AC-01', requirementIds: ['REQ-01'], state: 'active', priority: 'required',
      context: 'Synthetic dataset', stimulus: fe ? 'Retry after error' : 'Request limit zero',
      expected: fe ? 'Same selection' : 'HTTP 400', boundary: 'Invalid input',
      contractIds: ['CT-01'], gateIds: ['GT-01'], method: 'automated', oracleId: 'ORACLE-01', measure: null }],
    contracts: [{ id: 'CT-01', kind: fe ? 'ux' : 'http', revision: 1, contentDigest: digest,
      localRef: 'REF-CONTRACT-01', constraints: [] }],
    assumptions: [{ statement: 'No external services', confirmed: true }],
    openQuestions: [], deliverables: [{ id: 'DEL-01', description: 'Synthetic candidate' }],
    exclusions: ['Production data'],
  };
  const plan: TaskPlanV1 = {
    schemaVersion: 1, taskId: spec.taskId, projectId: spec.projectId, specVersion: 1,
    specDigest: digest, policy: { id: 'POLICY-01', revision: 1, digest },
    base: { algorithm: 'sha1', hash: 'a'.repeat(40) }, mode: 'manual',
    scope: { allowedPrefixes: ['src'], excludedPrefixes: ['src/private'], deliverableIds: ['DEL-01'], preserve: [] },
    profileId: fe ? 'PROFILE-FRONTEND' : 'PROFILE-BACKEND',
    roleIds: ['ROLE-IMPLEMENTER', 'ROLE-QA'], gates: [{
      id: 'GT-01', kind: fe ? 'e2e' : 'contract', priority: 'required',
      global: false, criterionIds: ['AC-01'], independentRequired: true,
      recipe: { id: 'RECIPE-01', revision: 1, digest }, oracle: { id: 'ORACLE-01', revision: 1, digest },
      slotIds: ['SLOT-01'], expected: 'Fixture oracle passes', limitMs: 1000,
    }],
    budget: { maxAttempts: 2, maxVerificationsPerCandidate: 1, maxInfrastructureRepeats: 0,
      maxTaskWallMs: 3_600_000, maxAttemptWallMs: 1_200_000, expiresAt: end,
      maxTokens: 0, maxRequests: 0, maxCostMicroUsd: 0, maxActiveSlots: 1, maxDepth: 0, maxFanOut: 0 },
    planDigest: '2'.repeat(64),
  };
  const receipt: RunReceiptV1 = {
    schemaVersion: 1, taskId: plan.taskId, projectId: plan.projectId, runId: 'RUN-01', attempt: 1,
    specDigest: plan.specDigest, planDigest: plan.planDigest, policyDigest: plan.policy.digest,
    base: { ...plan.base }, candidate: { algorithm: 'sha1', hash: 'b'.repeat(40) },
    adapterId: 'ADAPTER-MANUAL', adapterVersion: '1.0.0', profileId: plan.profileId,
    startedAt: start, finishedAt: end, status: 'completed', evidenceIds: ['EV-01'], metricsRefs: [],
  };
  const evidence: EvidenceRefV1 = {
    schemaVersion: 1, taskId: plan.taskId, projectId: plan.projectId, runId: receipt.runId, attempt: 1,
    specDigest: plan.specDigest, planDigest: plan.planDigest, policyDigest: plan.policy.digest,
    base: { ...plan.base }, candidate: { algorithm: 'sha1', hash: 'b'.repeat(40) },
    id: 'EV-01', verificationId: 'VER-01', gateId: 'GT-01', slotId: 'SLOT-01',
    criterionIds: ['AC-01'], manifestDigest: digest, recipeDigest: digest, oracleDigest: digest,
    environmentDigest: digest, fixtureDigest: digest, inventoryDigest: digest,
    claimedActorId: 'ACTOR-01', claimedRoleId: 'ROLE-QA', startedAt: start, finishedAt: end, durationMs: null,
    outcome: 'fail', reason: 'assertion-failed', artifactDigest: digest, localRef: 'REF-RESULT-01',
    counts: { expected: 1, selected: 1, executed: 1, passed: 0, failed: 1, skipped: 0, unknown: 0 },
  };
  const capabilities: EngineCapabilitiesV1 = {
    schemaVersion: 1, adapterId: 'ADAPTER-MANUAL', adapterVersion: '1.0.0',
    engineVersion: null, configState: 'unconfigured', capabilities: [{
      id: 'manual-plan', declared: 'supported', probed: 'not-run', enforced: 'not-verified',
      observedAt: null, proofRef: null,
    }], limitations: ['Fixture only'],
  };
  return { spec, plan, receipt, evidence, capabilities };
}
