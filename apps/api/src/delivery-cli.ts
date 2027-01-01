import { dogfoodReview, prepareDogfoodTrustedDraft } from './delivery/dogfood-review';
import { dogfoodTraceReport } from './delivery/dogfood-trace';
import { dogfoodComparison } from './delivery/dogfood-comparison';
import { nativeTapObservationExclusions, recordLinkedEvaluation } from './delivery/context-gateway-observation';
import { evaluateGatewayAttempts, selectGatewayRoute } from './delivery/context-gateway-evaluation';
import { buildDogfoodDraft, dogfoodCheck } from './delivery/dogfood';
import { relayFixture } from './delivery/relay';
import { randomUUID } from 'node:crypto';
import { readSync } from 'node:fs';
import { resolve } from 'node:path';
import { DELIVERY_MAX_BYTES } from './delivery/contracts';
import { rebuildTaskUsageLinkInventory } from './delivery/task-usage-link-inventory';
import { catalogFixture } from './delivery/catalog-fixtures';
import { executionBinding, type ExecutionEventV1, type ExecutionStateV1 } from './delivery/execution';
import type { ExecutionLedgerV1, LedgerOperationV1, ObservedAmountsV1, ResourceAmountsV1 } from './delivery/ledger';
import { encodeDraftPlanExchange, PrivateDeliveryStore, validateDraftPlanExchange, type TrustedPlanContext } from './delivery/private-store';
import { decodeDeliveryJson, policySnapshot, sealPlan } from './delivery/snapshots';
import { benchmarkFixture, deliveryReport } from './delivery/report';
import { summarizeCiTiming } from './delivery/ci-timing';
import { assessMergeReadiness } from './delivery/merge-readiness';
import { readCodexQuotaLocal } from './delivery/codex-quota-reader';
import { createGoQuotaObserver } from './delivery/go-quota-reader';
import { previewQuotaObservation } from './delivery/quota-observation';
import { previewQuotaContinuity } from './delivery/quota-continuity';
import { observeRegisteredWorktrees } from './delivery/git-manifest';
import { pilotPreparation } from './delivery/isolation-spike';

const help = {
  status: 'preview', mode: 'manual-only', execution: false,
  commands: {
    fixture: 'fixture --profile frontend|backend (synthetic JSON to stdout)',
    'ci-timing': 'ci-timing < job-metadata.json (offline, caller-declared)',
    'merge-readiness': 'merge-readiness --checkout ABS < integration-observations.json (read-only, caller-declared)',
    'quota-status': 'quota-status --cache ABS (read-only local reported quota cache, no network)',
    'quota-codex-read': 'quota-codex-read --account ACCOUNT-ID --pool POOL-ID --codex-bin ABS --sha256 DIGEST [--cache ABS] [--confirm resume-authentication] --execute (one local App Server read, operator only)',
    'quota-codex-watch': 'quota-codex-watch --account ACCOUNT-ID --pool POOL-ID --codex-bin ABS --sha256 DIGEST --cache ABS [--confirm resume-authentication] --execute (one owned long-lived stdio connection, stop with Ctrl+C)',
    'quota-go-read': 'quota-go-read --account ACCOUNT-ID --pool POOL-ID [--cache ABS] [--confirm resume-authentication] --execute < explicit-key-stdin (one HTTPS GET, local operator only)',
    'quota-go-watch': 'quota-go-watch --account ACCOUNT-ID --pool POOL-ID --cache ABS [--confirm resume-authentication] --execute < explicit-key-stdin (foreground supervised GET, stop with Ctrl+C)',
    'quota-preview': 'quota-preview < quota-observations.json (offline Go/Codex, caller-declared)',
    'quota-continuity-preview': 'quota-continuity-preview < continuity.json (offline hold and checkpoint review, no dispatch)',
    'worktree-inventory': 'worktree-inventory --checkout ABS (read-only local Git registration counts)',
    'validate-plan': 'validate-plan < draft.json',
    'import-plan': 'import-plan --execute < draft.json',
    init: 'init --task TASK-ID --plan DIGEST --execute',
    'approve-plan': 'approve-plan --task TASK-ID --plan DIGEST --actor ACTOR-ID --confirm DIGEST --execute',
    'export-plan': 'export-plan --task TASK-ID --plan DIGEST (private stdout)',
    'reserve-attempt': 'reserve-attempt --task TASK-ID --actor ACTOR-ID --implementer ACTOR-ID --run RUN-ID --requests N --tokens N --cost-microusd N --wall-ms N --confirm DIGEST --execute',
    'record-dispatch': 'record-dispatch --task TASK-ID --actor ACTOR-ID --confirm DIGEST --execute',
    'import-receipt': 'import-receipt --execute < receipt.json',
    'record-receipt': 'record-receipt --task TASK-ID --actor ACTOR-ID --run RUN-ID --confirm DIGEST --execute',
    'import-evidence': 'import-evidence --execute < evidence.json (reported only)',
    'record-candidate': 'record-candidate --task TASK-ID --actor ACTOR-ID --manifest-digest DIGEST --termination-ref REF-ID --settlement-ref REF-ID --requests N --tokens N --cost-microusd N --wall-ms N --confirm DIGEST --execute',
    'request-cancel': 'request-cancel --task TASK-ID --actor ACTOR-ID --confirm DIGEST --execute',
    'mark-unknown': 'mark-unknown --task TASK-ID --actor ACTOR-ID [--requests N|unknown --tokens N|unknown --cost-microusd N|unknown --wall-ms N|unknown] --confirm DIGEST --execute',
    'confirm-stop': 'confirm-stop --task TASK-ID --actor ACTOR-ID --termination-ref REF-ID --settlement-ref REF-ID [actual amounts when reserved] --confirm DIGEST --execute',
    'reconcile-unknown': 'reconcile-unknown --task TASK-ID --actor ACTOR-ID --termination-ref REF-ID --settlement-ref REF-ID [actual amounts when reserved] --confirm DIGEST --execute',
    'revoke-plan': 'revoke-plan --task TASK-ID --plan DIGEST --actor ACTOR-ID --confirm DIGEST --execute',
    'replace-plan': 'replace-plan --task TASK-ID --plan NEW-DIGEST --actor ACTOR-ID --confirm NEW-DIGEST --execute',
    status: 'status --task TASK-ID',
    report: 'report --task TASK-ID [--observations stdin < observations.json] (read-only)',
    'benchmark-fixture': 'benchmark-fixture (offline synthetic 2 × 2, no model)',
    'pilot-preparation': 'pilot-preparation (read-only no-go checklist, no model)',
    'trace-plan': 'trace-plan < scope.json (read-only unapproved specification and plan)',
    'trace-prepare': 'trace-prepare < private-policy-input.json (protected catalogue; importable draft only)',
    'trace-report': 'trace-report < report-input.json (observed only)',
    'dogfood-comparison': 'dogfood-comparison < paired-comparison-input.json (read-only, caller-declared)',
    'gateway-evaluation': 'gateway-evaluation < gateway-attempts.json (read-only, caller-declared)',
    'gateway-evaluation-observe': 'gateway-evaluation-observe --execute < gateway-attempts.json (local metadata only, explicit opt-in)',
    'gateway-route': 'gateway-route < gateway-route-input.json (advisory, no grant or execution)',
    'trace-review': 'trace-review --task TASK --checkout ABS [--confirm DIGEST] < review-input.json (protected local authority; preview without confirm)',
    'self-check': 'self-check --checkout ABS --base SHA --candidate SHA --head SHA (read-only real DI materialized Git)',
    'relay-fixture': 'relay-fixture (synthetic private-mailbox conversation, no connection or process)',
    'task-link-rebuild': 'task-link-rebuild --source ABS --destination ABS --confirm rebuild-task-usage-link-offline --execute (offline copy; source untouched, stop writers first)',
  },
  note: 'No command requests model inference, approves QA/audit, publishes or merges. Only explicit quota-codex-read/watch start an owned local App Server for quota reads; quota-go-read/watch use the documented usage endpoint. Reserve and settle only local observations.',
};
const fail = (): never => { throw new Error('Invalid delivery command arguments'); };
type Flags = Map<string, string>;
const amounts = ['requests', 'tokens', 'cost-microusd', 'wall-ms'];
const common = ['task', 'actor', 'confirm'];
const commands: Record<string, { required: string[]; optional?: string[]; write?: true }> = {
  fixture: { required: ['profile'] },
  'ci-timing': { required: [] },
  'merge-readiness': { required: ['checkout'] },
  'quota-preview': { required: [] },
  'quota-continuity-preview': { required: [] },
  'quota-status': { required: ['cache'] },
  'quota-codex-read': { required: ['account','pool','codex-bin','sha256'], optional: ['cache','confirm'], write: true },
  'quota-codex-watch': { required: ['account','pool','codex-bin','sha256','cache'], optional: ['confirm'], write: true },
  'quota-go-read': { required: ['account','pool'], optional: ['cache','confirm'], write: true },
  'quota-go-watch': { required: ['account','pool','cache'], optional: ['confirm'], write: true },
  'worktree-inventory': { required: ['checkout'] },
  'validate-plan': { required: [] },
  'import-plan': { required: [], write: true },
  init: { required: ['task','plan'], write: true },
  'approve-plan': { required: [...common,'plan'], write: true },
  'export-plan': { required: ['task','plan'] },
  'reserve-attempt': { required: [...common,'implementer','run',...amounts], write: true },
  'record-dispatch': { required: common, write: true },
  'import-receipt': { required: [], write: true },
  'record-receipt': { required: [...common,'run'], write: true },
  'import-evidence': { required: [], write: true },
  'record-candidate': { required: [...common,'manifest-digest','termination-ref','settlement-ref',...amounts], write: true },
  'request-cancel': { required: common, write: true },
  'mark-unknown': { required: common, optional: amounts, write: true },
  'confirm-stop': { required: [...common,'termination-ref','settlement-ref'], optional: amounts, write: true },
  'reconcile-unknown': { required: [...common,'termination-ref','settlement-ref'], optional: amounts, write: true },
  'revoke-plan': { required: [...common,'plan'], write: true },
  'replace-plan': { required: [...common,'plan'], write: true },
  status: { required: ['task'] },
  report: { required: ['task'], optional: ['observations'] },
  'benchmark-fixture': { required: [] },
  'pilot-preparation': { required: [] },
  'relay-fixture': { required: [] },
  'trace-plan': { required: [] },
  'trace-prepare': { required: [] },
  'trace-report': { required: [] },
  'dogfood-comparison': { required: [] },
  'gateway-evaluation': { required: [] },
  'gateway-evaluation-observe': { required: [], write: true },
  'gateway-route': { required: [] },
  'trace-review': { required: ['task','checkout'], optional: ['confirm'] },
  'self-check': { required: ['checkout','base','candidate','head'] },
  'task-link-rebuild': { required: ['source','destination','confirm'], write: true },
};
function parseArgs(raw: string[]): { command: string; flags: Flags } {
  const args = raw[0] === '--' ? raw.slice(1) : raw;
  if (!args.length || (args.length === 1 && ['-h', '--help', 'help', 'preview'].includes(args[0]))) return { command: 'help', flags: new Map() };
  const command = args[0];
  if (!Object.hasOwn(commands, command)) return fail();
  const shape = commands[command], flags = new Map<string,string>();
  for (let i=1; i<args.length; i++) {
    const name = args[i].slice(2);
    if (!args[i].startsWith('--') || flags.has(name)) return fail();
    if (name === 'execute') {
      if (!shape.write) return fail();
      flags.set(name, 'true'); continue;
    }
    if (!shape.required.includes(name) && !shape.optional?.includes(name)) return fail();
    const value = args[++i];
    if (!value || value.startsWith('--') || value.length > 256) return fail();
    flags.set(name, value);
  }
  if (shape.required.some((name) => !flags.has(name)) || (shape.write && !flags.has('execute'))) return fail();
  return { command, flags };
}
function stdin(): Buffer {
  if (process.stdin.isTTY) throw new Error('Expected explicit JSON on stdin');
  const bytes = Buffer.alloc(DELIVERY_MAX_BYTES + 1);
  let length = 0;
  while (length < bytes.length) {
    const n = readSync(0, bytes, length, bytes.length-length, null);
    if (!n) break;
    length += n;
  }
  if (!length || length > DELIVERY_MAX_BYTES) throw new Error('Invalid delivery JSON');
  return bytes.subarray(0, length);
}
function get(flags: Flags, key: string): string { return flags.get(key) ?? fail(); }
function confirm(flags: Flags, digest: string): void {
  if (get(flags, 'confirm') !== digest) throw new Error('Explicit confirmation does not match plan digest');
}
function numberFlag(flags: Flags, key: string): number {
  const raw = get(flags, key);
  if (!/^(0|[1-9][0-9]*)$/.test(raw)) return fail();
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) return fail();
  return n;
}
function actual(flags: Flags): ResourceAmountsV1 {
  return { requests: numberFlag(flags,'requests'), tokens: numberFlag(flags,'tokens'),
    costMicroUsd: numberFlag(flags,'cost-microusd'), wallMs: numberFlag(flags,'wall-ms') };
}
function observations(flags: Flags): ObservedAmountsV1 {
  const observe = (key: string) => !flags.has(key) || flags.get(key) === 'unknown' ? null : numberFlag(flags,key);
  return { requests: observe('requests'), tokens: observe('tokens'), costMicroUsd: observe('cost-microusd'), wallMs: observe('wall-ms') };
}
const opaque = (prefix: string) => prefix + '-' + randomUUID().replace(/-/g,'').toUpperCase();
const now = () => new Date().toISOString();
function makeEvent(state: ExecutionStateV1, actorId: string, kind: string, channel: string, fields: Record<string,unknown>, time = now()): ExecutionEventV1 {
  const b = state.binding;
  return { schemaVersion: 1, id: opaque('EVENT'), taskId: b.taskId, projectId: b.projectId, specDigest: b.specDigest,
    planDigest: b.planDigest, policyDigest: b.policyDigest, sequence: state.stateVersion+1,
    expectedStateVersion: state.stateVersion, previousEventDigest: state.lastEventDigest, at: time, actorId, kind, channel, ...fields } as ExecutionEventV1;
}
const preview = (value: unknown) => process.stdout.write(JSON.stringify(value) + '\n');
function summary(ledger: ExecutionLedgerV1) {
  const state = ledger.execution;
  const lease = ledger.reservations.find((r) => r.ref === ledger.activeReservationRef);
  return { status: 'ok', mode: 'manual-only', taskId: state.binding.taskId, planDigest: state.binding.planDigest,
    phase: state.phase, attempts: state.attempts.length, stateVersion: state.stateVersion, activeRunId: state.activeRunId,
    reason: state.reason, cancellationReason: state.cancellationReason, committed: ledger.committed, retained: ledger.retained,
    overrun: ledger.overrun, activeLease: lease ? { ref: lease.ref, generation: lease.generation,
      operation: lease.operation, status: lease.status, expiresAt: lease.expiresAt, expired: now() >= lease.expiresAt,
      maximum: lease.maximum, observed: lease.observed } : null,
    verification: 'not-certified-by-cli', noAutomaticExecution: true };
}
function fixture(profile: string) {
  if (profile !== 'frontend' && profile !== 'backend') return fail();
  const f = catalogFixture(profile);
  const expiresAt = new Date(Date.now() + 60*60*1000).toISOString();
  const budget = { ...f.policy.budget, expiresAt };
  const policy = { ...f.policy, budget };
  const bundle = sealPlan(f.spec, policy, { ...f.preimage, budget,
    policy: { ...f.preimage.policy, digest: policySnapshot(policy).digest } });
  // Fully fictitious placeholders, not actual materialized Git candidates.
  return { status: 'synthetic-only', catalog: f.catalog, roster: f.roster,
    draftPlan: JSON.parse(encodeDraftPlanExchange(bundle).toString('utf8')) };
}
const noOp: LedgerOperationV1 = { kind: 'none' };
function doDecision(store: PrivateDeliveryStore, trusted: TrustedPlanContext, flags: Flags, command: string) {
  const task = get(flags,'task'), digest = get(flags,'plan'), actorId = get(flags,'actor');
  confirm(flags, digest);
  const ledger = store.readExecution(task);
  if (ledger.execution.binding.planDigest !== digest) fail();
  const role = trusted.roster as Array<{ id: string; roleIds: string[] }>;
  const catalogue = trusted.catalog as { roles: Array<{ id: string; actions: string[] }> };
  const roleId = role.find((r) => r.id === actorId)?.roleIds.find((id) =>
    catalogue.roles.some((r) => r.id === id && r.actions.includes('record-local-decision')));
  if (!roleId) throw new Error('Manual role or scope denied');
  const time = now();
  const previous = store.latestPlanDecision(task, digest);
  if (command === 'approve-plan') {
    // Restore only the explicitly repeated decision after an interruption
    // between the protected approval record and the execution journal.
    if (!['draft','plan_approved'].includes(ledger.execution.phase)) fail();
    const approval = previous?.decision === 'approved' ?
      store.readCurrentPlanApproval(task, digest, trusted, time) :
      store.decide(task, digest, trusted, { actorId, roleId, id: opaque('APPROVAL'), at: time, decision: 'approved' });
    if (approval.actorId !== actorId) fail();
    if (ledger.execution.phase === 'plan_approved') {
      if (ledger.execution.planApproval?.digest !== approval.approvalDigest) fail();
      return ledger;
    }
    return store.commitExecution(makeEvent(ledger.execution, actorId, 'approve-plan', 'local-operator',
      { approvalId: approval.id, approvalDigest: approval.approvalDigest }, time), noOp, trusted);
  }
  if (previous?.decision === 'revoked') {
    if (previous.actorId !== actorId) fail();
  } else store.decide(task, digest, trusted, { actorId, roleId, id: opaque('APPROVAL'), at: time, decision: 'revoked' });
  if (ledger.execution.planApproval === null) return ledger;
  const settled = ledger.reservations.filter((r) => r.runId === ledger.execution.activeRunId && r.status === 'settled').at(-1);
  return store.commitExecution(makeEvent(ledger.execution, actorId, 'invalidate', 'local-operator',
    { reason: 'revoked', settlementRef: settled?.settlementRef ?? null }, time), noOp, trusted);
}
async function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));
  if (command === 'help') return preview(help);
  if (command === 'ci-timing') return preview(summarizeCiTiming(decodeDeliveryJson(stdin())));
  if (command === 'merge-readiness') return preview(assessMergeReadiness(get(flags,'checkout'),decodeDeliveryJson(stdin())));
  if (command === 'quota-status') return preview((await import('./delivery/quota-cache')).readQuotaCache(get(flags,'cache')));
  if (command === 'quota-codex-read'||command==='quota-codex-watch') {
    const binding={accountId:get(flags,'account'),poolId:get(flags,'pool')};
    const resume=flags.has('confirm');if(resume&&(!flags.has('cache')||get(flags,'confirm')!=='resume-authentication'))return fail();
    if(!flags.has('cache'))return preview(await readCodexQuotaLocal(binding,get(flags,'codex-bin'),get(flags,'sha256')));
    const {watchCodexQuota}=await import('./delivery/codex-quota-watch'),controller=new AbortController();const stop=()=>controller.abort();process.once('SIGINT',stop);process.once('SIGTERM',stop);
    try{return preview(await watchCodexQuota(get(flags,'cache'),binding,get(flags,'codex-bin'),get(flags,'sha256'),controller.signal,resume,{once:command==='quota-codex-read',onEvent:command==='quota-codex-watch'?preview:undefined}));}
    finally{process.off('SIGINT',stop);process.off('SIGTERM',stop);}
  }
  if (command === 'quota-go-read'||command==='quota-go-watch') {
    const binding={accountId:get(flags,'account'),poolId:get(flags,'pool')};
    const resume=flags.has('confirm');if(resume&&(!flags.has('cache')||get(flags,'confirm')!=='resume-authentication'))return fail();
    // Read the explicit local key before a claim so waiting for stdin cannot
    // consume/expire a GET lease. No config discovery, arguments or persistence.
    let credential='';
    if(!process.stdin.isTTY){const bytes=Buffer.alloc(2052);let length=0;
      try{while(length<bytes.length){const n=readSync(0,bytes,length,bytes.length-length,null);if(!n)break;length+=n;}
        if(length>0&&length<bytes.length)credential=new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,length)).replace(/\r?\n$/,'');
      }catch{/* invalid input => credential unavailable */}finally{bytes.fill(0);}
    }
    try{
      if(command==='quota-go-watch'){
        const {watchGoQuota}=await import('./delivery/go-quota-watch'),controller=new AbortController();const stop=()=>controller.abort();process.once('SIGINT',stop);process.once('SIGTERM',stop);
        try{return preview(await watchGoQuota(get(flags,'cache'),binding,()=>credential,controller.signal,resume,{onEvent:preview}));}
        finally{process.off('SIGINT',stop);process.off('SIGTERM',stop);}
      }
      if(flags.has('cache')){const {createCoordinatedGoReader}=await import('./delivery/go-quota-watch');return preview(await createCoordinatedGoReader(get(flags,'cache'),binding,()=>credential).once(resume));}
      return preview(await createGoQuotaObserver(binding,()=>credential).observe());
    }finally{credential='';}
  }
  if (command === 'quota-preview') return preview(previewQuotaObservation(decodeDeliveryJson(stdin())));
  if (command === 'quota-continuity-preview') return preview(previewQuotaContinuity(decodeDeliveryJson(stdin())));
  if (command === 'worktree-inventory') return preview(observeRegisteredWorktrees(get(flags,'checkout')));
  if (command === 'fixture') return preview(fixture(get(flags,'profile')));
  if (command === 'benchmark-fixture') return preview(benchmarkFixture());
  if (command === 'pilot-preparation') return preview(pilotPreparation());
  if (command === 'trace-plan') { const {scope,bundle}=buildDogfoodDraft(decodeDeliveryJson(stdin())); return preview({status:'read-only-draft',scope,bundle,approved:false,executionAuthorized:false}); }
  if (command === 'dogfood-comparison') return preview(dogfoodComparison(decodeDeliveryJson(stdin())));
  if (command === 'gateway-evaluation') return preview(evaluateGatewayAttempts(decodeDeliveryJson(stdin())));
  if (command === 'gateway-evaluation-observe') {
    const status = recordLinkedEvaluation(process.env.DI_NATIVE_TAP_OBSERVATION_DIR, nativeTapObservationExclusions(process.env), decodeDeliveryJson(stdin()));
    if (status !== 'recorded') process.exitCode = 1;
    return preview({ status, executionAuthorized: false });
  }
  if (command === 'gateway-route') return preview(selectGatewayRoute(decodeDeliveryJson(stdin())));
  if (command === 'trace-report') return preview(dogfoodTraceReport(decodeDeliveryJson(stdin())));
  if (command === 'self-check') return preview(dogfoodCheck(get(flags,'checkout'),get(flags,'base'),get(flags,'candidate'),get(flags,'head')));
  if (command === 'relay-fixture') return preview(relayFixture());
  if (command === 'task-link-rebuild') {
    const projectRoot = process.env.DI_DELIVERY_PROJECT_ROOT || resolve(__dirname, '../../..');
    return preview(rebuildTaskUsageLinkInventory(get(flags,'source'), get(flags,'destination'),
      projectRoot, get(flags,'confirm')));
  }
  const store = new PrivateDeliveryStore({
    dataRoot: process.env.DI_DELIVERY_DATA_DIR ?? '', authorityRoot: process.env.DI_DELIVERY_AUTHORITY_DIR ?? '',
    projectRoot: process.env.DI_DELIVERY_PROJECT_ROOT,
  });
  const trusted = store.loadTrustedContext();
  if (command === 'trace-prepare') return process.stdout.write(encodeDraftPlanExchange(prepareDogfoodTrustedDraft(decodeDeliveryJson(stdin()),trusted)).toString('utf8'));
  if (command === 'validate-plan') {
    const b = validateDraftPlanExchange(stdin(), trusted.catalog);
    return preview({ status: 'valid-draft', taskId: b.plan.taskId, planDigest: b.plan.planDigest, approved: false });
  }
  if (command === 'import-plan') return preview(store.importPlan(stdin(), trusted.catalog));
  if (command === 'import-receipt') return preview(store.importReceipt(stdin()));
  if (command === 'import-evidence') return preview(store.importEvidence(stdin()));
  const task = get(flags,'task');
  if (command === 'trace-review') {
    const ledger=store.readExecution(task),state=ledger.execution;
    store.readCurrentPlanApproval(task,state.binding.planDigest,trusted,now());
    return preview(dogfoodReview(store.readPlan(task,state.binding.planDigest),state,trusted,get(flags,'checkout'),decodeDeliveryJson(stdin()),flags.get('confirm')));
  }
  if (command === 'export-plan') return process.stdout.write(store.exportApprovedPlan(task, get(flags,'plan'), trusted, now()));
  if (command === 'init') return preview(summary(store.initExecution(task, get(flags,'plan'))));
  if (command === 'approve-plan' || command === 'revoke-plan') return preview(summary(doDecision(store, trusted, flags, command)));
  const ledger = store.readExecution(task), state = ledger.execution;
  if (command === 'status') return preview(summary(ledger));
  if (command === 'report') {
    if (flags.has('observations')&&get(flags,'observations')!=='stdin') return fail();
    return preview(deliveryReport(store.readPlan(task,ledger.execution.binding.planDigest),ledger,now(),
      flags.has('observations')?decodeDeliveryJson(stdin()):undefined));
  }
  const actorId = get(flags,'actor');
  const active = ledger.reservations.find((r) => r.ref === ledger.activeReservationRef);
  let fields: Record<string, unknown>, operation: LedgerOperationV1 = noOp;
  let kind: string = command, channel: string = 'local-operator';
  if (command === 'replace-plan') {
    const digest = get(flags,'plan'); confirm(flags, digest);
    fields = { next: executionBinding(store.readPlan(task, digest)) };
  } else {
    confirm(flags, state.binding.planDigest);
    switch (command) {
      case 'reserve-attempt': {
        const reservationRef = opaque('REF');
        fields = { runId: get(flags,'run'), attempt: state.attempts.length+1, reservationRef,
          implementerActorId: get(flags,'implementer'), dispatchAuthorizationRef: opaque('REF') };
        operation = { kind: 'reserve', reservationRef, expectedGeneration: ledger.generation, maximum: actual(flags) };
        break;
      }
      case 'record-dispatch':
        if (!active) return fail();
        kind = 'dispatch-manual'; fields = { runId: active.runId, reservationRef: active.ref };
        operation = { kind: 'dispatch', reservationRef: active.ref, generation: active.generation }; break;
      case 'record-receipt': {
        const receipt = store.readReceipt(task, get(flags,'run'));
        fields = { receipt };
        if (receipt.status === 'unknown' && active) operation = { kind: 'observe-unknown',
          reservationRef: active.ref, generation: active.generation,
          observed: { requests: null, tokens: null, costMicroUsd: null, wallMs: null } };
        break;
      }
      case 'record-candidate': {
        if (!active) return fail();
        const receipt = store.readReceipt(task, active.runId);
        if (!receipt.candidate) return fail();
        channel = 'local-supervisor'; kind = 'freeze-candidate';
        fields = { runId: active.runId, candidate: receipt.candidate,
          manifestDigest: get(flags,'manifest-digest'), terminationRef: get(flags,'termination-ref'), settlementRef: get(flags,'settlement-ref') };
        operation = { kind: 'settle', reservationRef: active.ref, generation: active.generation,
          settlementRef: get(flags,'settlement-ref'), actual: actual(flags) }; break;
      }
      case 'request-cancel':
        fields = { reason: 'operator-stop' }; break;
      case 'mark-unknown':
        if (!state.activeRunId) return fail();
        channel = 'local-supervisor'; fields = { runId: state.activeRunId, reason: 'uncertain' };
        if (active) operation = { kind: 'observe-unknown', reservationRef: active.ref, generation: active.generation, observed: observations(flags) };
        else if (amounts.some((key) => flags.has(key))) return fail();
        break;
      case 'confirm-stop': case 'reconcile-unknown':
        if (!state.activeRunId) return fail();
        channel = 'local-supervisor';
        fields = { runId: state.activeRunId, terminationRef: get(flags,'termination-ref'), settlementRef: get(flags,'settlement-ref') };
        if (active) operation = { kind: 'settle', reservationRef: active.ref, generation: active.generation,
          settlementRef: get(flags,'settlement-ref'), actual: actual(flags) };
        else if (amounts.some((key) => flags.has(key))) return fail();
        break;
      default: return fail();
    }
  }
  const result = store.commitExecution(makeEvent(state, actorId, kind, channel, fields), operation, trusted);
  return preview(summary(result));
}
const safeErrors = new Set([
  'Invalid DI dogfood declaration or candidate', 'Invalid or conflicting DI trace observation', 'DI dogfood review requires distinct trusted local authority and exact binding', 'Git manifest or scope verification failed', 'Invalid delivery command arguments', 'Explicit confirmation does not match plan digest',
  'Expected explicit JSON on stdin', 'Invalid delivery JSON', 'Unsafe or unavailable private delivery storage',
  'Missing local catalogue or roster', 'Invalid trusted delivery catalogue', 'Invalid trusted actor roster',
  'Delivery store busy or requires operator recovery', 'Invalid delivery plan exchange', 'Invalid delivery document',
  'Delivery snapshot or binding mismatch', 'Delivery catalogue or profile policy mismatch', 'Invalid delivery identity',
  'No local execution journal', 'Unknown stored delivery plan', 'No current local plan approval',
  'Plan not ready for local approval', 'Invalid execution transition', 'Ledger admission or correlation denied',
  'Private delivery record conflict', 'Unknown reported receipt', 'Missing reported receipt', 'Manual role or scope denied',
  'Cannot approve an obsolete specification or policy', 'Invalid protected approval record', 'Approval chain mismatch',
  'Task usage link inventory unavailable', 'Task usage link inventory full',
]);
main().catch((e:unknown) => {
  const message = e instanceof Error && safeErrors.has(e.message) ? e.message : 'Delivery command rejected';
  process.stderr.write(JSON.stringify({ status: 'error', message, noAutomaticExecution: true }) + '\n');
  process.exitCode = 1;
});
