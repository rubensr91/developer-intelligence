import { z } from 'zod';

// Offline, intentionally non-executable. Every state is declared/synthetic;
// a future trusted local adapter must obtain real provider and process evidence.
const sha=z.string().regex(/^[a-f0-9]{40}$/).refine(v=>v!=='0'.repeat(40));
const repo=z.string().regex(/^[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/).refine(v=>v.split('/').every(s=>s!=='.'&&s!=='..'));
const providerId=z.string().regex(/^[1-9][0-9]{0,20}$/);
const utc=z.string().refine(s=>Number.isFinite(Date.parse(s))&&new Date(Date.parse(s)).toISOString()===s);
const check=z.enum(['pass','fail','unknown']);
const runtimes=['22.22.3','24.24.0','26.15.1'] as const;
const job=z.strictObject({runtime:z.enum(runtimes),outcome:check,checks:z.strictObject({scope:check,secrets:check,lint:check,test:check,build:check,postgres:check,smoke:check,browser:check})});
const policy=z.strictObject({schemaVersion:z.literal(1),mode:z.literal('synthetic-only'),repository:repo,repositoryId:providerId,branch:z.literal('develop'),maxAttempts:z.literal(1)});
const ci=z.strictObject({repository:repo,repositoryId:providerId,head:sha,branch:z.string().max(64),event:z.string().max(48),workflowPath:z.string().max(128),runId:providerId,completedAt:utc,outcome:check,jobs:z.array(job).max(3)});
const candidate=z.strictObject({repository:repo,repositoryId:providerId,origin:z.string().max(256),branch:z.string().max(64),sha,observedAt:utc,ancestry:z.enum(['initial','same','fast-forward','diverged','unknown']),ancestryBase:sha.nullable(),ci});
const health=z.enum(['healthy','unhealthy','unknown','free']);
const owned=z.strictObject({state:z.enum(['not-started','owned-running','owned-stopped','foreign','unknown']),sha:sha.nullable(),stopProof:z.enum(['verified','not-recorded','unknown']),api:health,web:health,proxy:health,apiRecordSha:sha.nullable(),webRecordSha:sha.nullable()});
const staging=z.strictObject({sha,tree:check,dependencies:check,build:check,outcome:z.enum(['pending','pass','fail','unknown'])});
const ledger=z.strictObject({phase:z.enum(['stable','preparing','staged','verifying','rollback-pending','rollback-verifying','failed','unknown']),activeVerifiedSha:sha.nullable(),candidateSha:sha.nullable(),attempts:z.number().int().min(0).max(1),rollbackAttempts:z.number().int().min(0).max(1),previousRelease:sha.nullable(),previousReleaseEvidence:check});
const evidence=z.strictObject({schemaVersion:z.literal(1),source:z.literal('synthetic-fixture'),checkedAt:utc,candidate,checkout:z.strictObject({originMatches:z.boolean(),branch:z.string().max(64),trackedClean:z.boolean(),untrackedClean:z.boolean(),nodeCompatible:z.boolean(),packageManagerPinned:z.boolean()}),owned,staging:staging.nullable(),ledger,verificationDeadlinePassed:z.boolean(),cancelRequested:z.boolean()});
export type ReconcileFixtureEvidence=z.infer<typeof evidence>;
export type ReconcilePolicy=z.infer<typeof policy>;
const good=(ciEvidence:z.infer<typeof ci>)=>ciEvidence.outcome==='pass'&&ciEvidence.jobs.length===runtimes.length&&new Set(ciEvidence.jobs.map(j=>j.runtime)).size===runtimes.length&&ciEvidence.jobs.every(j=>j.outcome==='pass'&&Object.values(j.checks).every(v=>v==='pass'));
const healthy=(o:z.infer<typeof owned>,expected:string)=>o.state==='owned-running'&&o.sha===expected&&o.apiRecordSha===expected&&o.webRecordSha===expected&&o.api==='healthy'&&o.web==='healthy'&&o.proxy==='healthy';
const free=(o:z.infer<typeof owned>)=>o.api==='free'&&o.web==='free'&&o.proxy==='free';
const stopped=(o:z.infer<typeof owned>)=>o.state==='owned-stopped'&&o.stopProof==='verified'&&free(o);
const seenOwned=(o:z.infer<typeof owned>,l:z.infer<typeof ledger>)=>o.state==='owned-running'&&o.sha!==null&&(o.sha===l.activeVerifiedSha||o.sha===l.candidateSha||o.sha===l.previousRelease);
function response(decision:string,reason:string,shaValue:string|null=null){return {schemaVersion:1,mode:'synthetic-only' as const,decision,reason,sha:shaValue,providerIdentityVerified:false,processOwnershipVerified:false,executionAuthorized:false,automaticMutation:false};}
export function planLocalReconciliation(input:unknown,raw:unknown,nowInput:string){
  const p=policy.parse(input),e=evidence.parse(raw),now=Date.parse(utc.parse(nowInput)),c=e.candidate,l=e.ledger,o=e.owned;
  const block=(reason:string)=>response('blocked',reason);
  if(Date.parse(e.checkedAt)>now||now-Date.parse(e.checkedAt)>120000||Date.parse(c.observedAt)>Date.parse(e.checkedAt)||Date.parse(e.checkedAt)-Date.parse(c.observedAt)>120000)return block('stale-observation');
  // Cancellation never uses process IDs supplied in evidence and never kills anything.
  if(e.cancelRequested){if(seenOwned(o,l))return response('propose-stop-owned','operator-cancel',o.sha);if(stopped(o)||(o.state==='not-started'&&free(o)))return response('stopped-observed','declared-stop');return block('ownership-or-stop-unknown');}
  if(l.phase==='unknown'||l.phase==='failed')return block('reconciliation-required');
  if(c.repository!==p.repository||c.repositoryId!==p.repositoryId||c.origin!==`https://github.com/${p.repository}.git`||c.branch!==p.branch||c.ci.repository!==p.repository||c.ci.repositoryId!==p.repositoryId||c.ci.branch!==p.branch||c.ci.head!==c.sha||c.ci.event!=='push'||c.ci.workflowPath!=='.github/workflows/ci.yml'||Date.parse(c.ci.completedAt)>Date.parse(c.observedAt)||!good(c.ci))return block('candidate-or-ci-unverified');
  if(!e.checkout.originMatches||e.checkout.branch!==p.branch||!e.checkout.trackedClean||!e.checkout.untrackedClean||!e.checkout.nodeCompatible||!e.checkout.packageManagerPinned)return block('checkout-or-runtime-not-ready');
  if(o.state==='foreign'||o.state==='unknown')return block('foreign-or-unknown-process');
  if(seenOwned(o,l)===false&&o.state==='owned-running')return block('process-sha-unrecognized');
  if(l.phase==='stable'){
    if(l.candidateSha!==null||l.attempts!==0||l.rollbackAttempts!==0)return block('unreconciled-ledger');
    if(l.activeVerifiedSha===c.sha){return healthy(o,c.sha)?response('no-change','active-candidate-healthy',c.sha):response('diagnose-active','no-new-release',c.sha);}
    if(l.activeVerifiedSha===null){if(c.ancestry!=='initial'||c.ancestryBase!==null||o.state!=='not-started'||!free(o))return block('initial-install-not-proven');}
    else if(c.ancestry!=='fast-forward'||c.ancestryBase!==l.activeVerifiedSha||!healthy(o,l.activeVerifiedSha))return block('ancestry-or-previous-health-unverified');
    return response('propose-stage','exact-candidate-eligible',c.sha);
  }
  if(l.candidateSha!==c.sha||l.attempts!==1||l.previousRelease!==l.activeVerifiedSha)return block('attempt-binding-invalid');
  if(l.activeVerifiedSha===null?(c.ancestry!=='initial'||c.ancestryBase!==null):(c.sha===l.activeVerifiedSha||c.ancestry!=='fast-forward'||c.ancestryBase!==l.activeVerifiedSha))return block('attempt-ancestry-invalid');
  const stage=e.staging,staged=stage?.sha===c.sha&&stage.outcome==='pass'&&stage.tree==='pass'&&stage.dependencies==='pass'&&stage.build==='pass';
  if(l.phase==='preparing'){if(stage?.outcome==='fail'||stage?.outcome==='unknown')return block('staging-failed-or-unknown');return staged?response('record-staged','declared-stage-evidence',c.sha):response('wait','staging-pending',c.sha);}
  if(!staged)return block('stage-evidence-invalid');
  if(l.phase==='staged'){
    if(o.state==='owned-running'&&o.sha===l.activeVerifiedSha)return response('propose-stop-owned','stage-ready-before-switch',o.sha);
    if(stopped(o)||(l.activeVerifiedSha===null&&o.state==='not-started'&&free(o)))return response('propose-start-candidate','owned-stop-and-free-ports',c.sha);
    return block('stop-or-port-unverified');
  }
  if(l.phase==='verifying'){
    if(healthy(o,c.sha))return response('record-verified','candidate-health-and-sha-observed',c.sha);
    if(o.state==='owned-running'&&o.sha!==c.sha)return block('wrong-process-during-verification');
    if(!e.verificationDeadlinePassed&&![o.api,o.web,o.proxy].includes('unhealthy'))return response('wait','verification-pending',c.sha);
    return response('record-rollback-pending','candidate-health-failed',c.sha);
  }
  if(l.phase==='rollback-pending'){
    if(l.rollbackAttempts!==0)return block('rollback-unavailable-or-used');
    if(o.state==='owned-running'&&o.sha===c.sha)return response('propose-stop-owned','stop-failed-candidate-before-rollback',c.sha);
    if(l.previousRelease===null||l.previousReleaseEvidence!=='pass')return block('rollback-unavailable-or-used');
    if(stopped(o))return response('propose-rollback','last-verified-release-declared',l.previousRelease);
    return block('rollback-stop-unknown');
  }
  if(l.phase==='rollback-verifying'){
    if(l.rollbackAttempts!==1||l.previousRelease===null||l.previousReleaseEvidence!=='pass')return block('rollback-binding-invalid');
    if(healthy(o,l.previousRelease))return response('record-rollback-verified','previous-health-and-sha-observed',l.previousRelease);
    if(o.state==='owned-running'&&o.sha===l.previousRelease&&!e.verificationDeadlinePassed&&![o.api,o.web,o.proxy].includes('unhealthy'))return response('wait','rollback-verification-pending',l.previousRelease);
    return block('rollback-health-unknown-or-failed');
  }
  return block('unsupported-transition');
}
