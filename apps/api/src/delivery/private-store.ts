import { randomUUID } from 'node:crypto';
import { constants, closeSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, opendirSync,
  readSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { DELIVERY_MAX_BYTES, parseDeliveryDocument, sha256, type EvidenceRefV1, type RunReceiptV1 } from './contracts';
import {
  canonicalDeliveryJson, decodeDeliveryJson, deliveryDigest, validateProtectedApprovalHistory,
  specificationSnapshot, validateSpecSuccessor, verifyPlanBundle,
  type ApprovalRecordV1, type VerifiedPlanBundleV1,
} from './snapshots';
import { actorRosterDigest, parseCatalog, assertCatalogAdmission, assertTrustedActorAction, assertTrustedImplementer, recordCataloguedPlanDecision, requireCataloguedPlanApproval } from './catalog';

import { executionBinding, parseExecutionEvent, type ExecutionEventV1 } from './execution';
import { assertCorrectionDecision, type CorrectionDecisionV1 } from './progress';
import { applyLedgerTransition, parseLedgerOperation, startLedger, type ExecutionLedgerV1, type LedgerOperationV1 } from './ledger';
import { preparePilotInference, type PilotInferencePlan } from './pilot-inference';
import { acquireDirectoryLock } from './directory-lock.js';
import { createShadowReservationJournal, prepareShadowReservation, readShadowReservations,
  SHADOW_RESERVATION_LIMIT } from './issue-reservations';

const MAX_EXECUTION_ENTRIES = 512;
const MAX_FILES = 4096;
const MAX_APPROVALS = 128;
const MAX_BYTES = DELIVERY_MAX_BYTES;
const taskSchema = z.string().regex(/^TASK-[A-Z0-9][A-Z0-9_-]{0,62}$/);
const runSchema = z.string().regex(/^RUN-[A-Z0-9][A-Z0-9_-]{0,62}$/);
const evSchema = z.string().regex(/^EV-[A-Z0-9][A-Z0-9_-]{0,62}$/);
const executionStartEnvelope = z.strictObject({ schemaVersion: z.literal(1), kind: z.literal('start'),
  taskId: taskSchema, sequence: z.literal(0), initialPlanDigest: sha256, digest: sha256 });
const executionTransitionEnvelope = z.strictObject({ schemaVersion: z.literal(1), kind: z.literal('transition'),
  taskId: taskSchema, sequence: z.number().int().min(1).max(MAX_EXECUTION_ENTRIES), previous: sha256,
  event: z.unknown(), operation: z.unknown(), digest: sha256 });
const planEnvelope = z.strictObject({ schemaVersion: z.literal(1), kind: z.literal('plan'),
  specification: z.unknown(), policy: z.unknown(), plan: z.unknown() });
const journalEnvelope = z.strictObject({ schemaVersion: z.literal(1), taskId: taskSchema,
  sequence: z.number().int().min(1).max(MAX_APPROVALS), previous: sha256.nullable(),
  planDigest: sha256, approval: z.unknown(), digest: sha256 });
type JournalEntry = z.infer<typeof journalEnvelope>;
type DataWrite = 'created' | 'unchanged';
type RootIdentity = { path: string; uid: number; dev: number; ino: number };
const fsError = () => new Error('Unsafe or unavailable private delivery storage');
const conflict = () => new Error('Private delivery record conflict');
const code = (error: unknown) => (error as NodeJS.ErrnoException)?.code;
const inside = (parent: string, child: string) => {
  const rel = relative(parent, child);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
};
const overlap = (a: string, b: string) => inside(a, b) || inside(b, a);

function privateRoot(path: string): RootIdentity {
  try {
    if (!process.getuid || !isAbsolute(path) || path !== resolve(path) || path === resolve(path, '..') ||
        realpathSync(path) !== path) throw fsError();
    const st = lstatSync(path);
    if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid() || (st.mode & 0o7777) !== 0o700)
      throw fsError();
    return { path, uid: st.uid, dev: st.dev, ino: st.ino };
  } catch { throw fsError(); }
}
function checkRoot(root: RootIdentity): void {
  const actual = privateRoot(root.path);
  if (actual.dev !== root.dev || actual.ino !== root.ino || actual.uid !== root.uid) throw fsError();
}
function verifyName(name: string): void {
  if (!/^[A-Za-z0-9._-]{1,220}$/.test(name) || name === '.' || name === '..') throw fsError();
}
function filename(root: RootIdentity, name: string): string {
  verifyName(name); checkRoot(root); return join(root.path, name);
}
function fileNames(root: RootIdentity): string[] {
  try {
    checkRoot(root);
    const dir = opendirSync(root.path);
    try {
      const names: string[] = [];
      for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
        if (names.length >= MAX_FILES) throw fsError();
        names.push(entry.name);
      }
      return names;
    } finally { dir.closeSync(); }
  } catch { throw fsError(); }
}
function directorySync(root: RootIdentity): void {
  checkRoot(root);
  const fd = openSync(root.path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const st = fstatSync(fd);
    if (!st.isDirectory() || st.ino !== root.ino || st.dev !== root.dev ||
      st.uid !== root.uid || (st.mode & 0o7777) !== 0o700) throw fsError();
    fsyncSync(fd);
  } finally { closeSync(fd); }
}
function readPrivate(root: RootIdentity, name: string): Buffer | null {
  try {
    const path = filename(root, name);
    let st;
    try { st = lstatSync(path); } catch (e) { if (code(e) === 'ENOENT') return null; throw e; }
    const safe = (s: typeof st) => s.isFile() && !s.isSymbolicLink() && s.uid === root.uid &&
      (s.mode & 0o7777) === 0o600 && s.nlink === 1 && s.size > 0 && s.size <= MAX_BYTES;
    if (!safe(st)) throw fsError();
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const a = fstatSync(fd);
      if (!safe(a) || a.ino !== st.ino || a.dev !== st.dev || a.size !== st.size) throw fsError();
      const buf = Buffer.alloc(a.size + 1);
      let offset = 0;
      while (offset < buf.length) {
        const n = readSync(fd, buf, offset, buf.length - offset, offset);
        if (!n) break;
        offset += n;
      }
      const b = fstatSync(fd);
      if (!safe(b) || offset !== a.size || b.size !== a.size || b.ino !== a.ino || b.dev !== a.dev ||
          b.mtimeMs !== a.mtimeMs || b.ctimeMs !== a.ctimeMs) throw fsError();
      checkRoot(root);
      return buf.subarray(0, offset);
    } finally { closeSync(fd); }
  } catch { throw fsError(); }
}
function canonicalBytes(input: unknown): Buffer {
  return Buffer.from(canonicalDeliveryJson(input), 'utf8');
}
function readCanonical(root: RootIdentity, name: string): unknown | null {
  const bytes = readPrivate(root, name);
  if (bytes === null) return null;
  const decoded = decodeDeliveryJson(bytes);
  if (decoded === null) throw conflict();
  if (!canonicalBytes(decoded).equals(bytes)) throw conflict();
  return decoded;
}
function writeImmutable(root: RootIdentity, name: string, value: unknown): DataWrite {
  const body = canonicalBytes(value);
  const old = readPrivate(root, name);
  if (old !== null) {
    if (!old.equals(body)) throw conflict();
    return 'unchanged';
  }
  if (fileNames(root).length >= MAX_FILES - 1) throw fsError(); // Include temporary link.
  const path = filename(root, name);
  const temp = filename(root, '.tmp-' + randomUUID());
  let createdTemp = false;
  let result: DataWrite | undefined;
  let failure: Error | undefined;
  try {
    const fd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    createdTemp = true;
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.uid !== root.uid || (st.mode & 0o7777) !== 0o600 || st.nlink !== 1) throw fsError();
      writeFileSync(fd, body); fsyncSync(fd);
    } finally { closeSync(fd); }
    checkRoot(root);
    try { linkSync(temp, path); result = 'created'; }
    catch (e) {
      if (code(e) !== 'EEXIST') throw e;
      const actual = readPrivate(root, name);
      if (!actual?.equals(body)) throw conflict();
      result = 'unchanged';
    }
    directorySync(root);
  } catch (e) {
    failure = e instanceof Error && e.message === conflict().message ? e : fsError();
  }
  // Cleanup must run after success or failure, and a cleanup failure blocks
  // the caller regardless of outcome (do not report a safe durable commit).
  try {
    if (createdTemp) unlinkSync(temp);
    directorySync(root);
  } catch { throw fsError(); }
  if (failure) throw failure;
  if (!result) throw fsError();
  return result;
}
function checkedId(schema: z.ZodType<string>, input: unknown): string {
  const check = schema.safeParse(input);
  if (!check.success) throw new Error('Invalid delivery identity');
  return check.data;
}
function specFile(task: string, version: number): string {
  return 'spec.' + task + '.' + String(version).padStart(8, '0') + '.json';
}
function policyFile(id: string, version: number): string {
  return 'policy.' + id + '.' + String(version).padStart(8, '0') + '.json';
}
function planFile(task: string, digest: string): string {
  return 'bundle.' + task + '.' + digest + '.json';
}
function receiptFile(task: string, run: string): string { return 'receipt.' + task + '.' + run + '.json'; }
function evidenceFile(task: string, ev: string): string { return 'evidence.' + task + '.' + ev + '.json'; }
function executionFile(task: string, seq: number): string {
  return 'execution.' + task + '.' + String(seq).padStart(8, '0') + '.json';
}
function authorityFile(task: string, seq: number): string {
  return 'decision.' + task + '.' + String(seq).padStart(8, '0') + '.json';
}
function envelope(bundle: VerifiedPlanBundleV1) {
  return { schemaVersion: 1, kind: 'plan', specification: bundle.specification, policy: bundle.policy, plan: bundle.plan };
}
function parseEnvelope(input: unknown): VerifiedPlanBundleV1 {
  const check = planEnvelope.safeParse(input);
  if (!check.success) throw new Error('Invalid delivery plan exchange');
  return verifyPlanBundle(check.data.specification, check.data.policy, check.data.plan);
}
export function validateDraftPlanExchange(bytes: Uint8Array, trustedCatalog: unknown): VerifiedPlanBundleV1 {
  return assertCatalogAdmission(parseEnvelope(decodeDeliveryJson(bytes)), trustedCatalog);
}
export function encodeDraftPlanExchange(bundle: VerifiedPlanBundleV1): Buffer {
  return canonicalBytes(envelope(verifyPlanBundle(bundle.specification, bundle.policy, bundle.plan)));
}
function same(a: unknown, b: unknown): boolean { return canonicalDeliveryJson(a) === canonicalDeliveryJson(b); }

export interface DeliveryStoreOptions { dataRoot: string; authorityRoot: string; projectRoot?: string }
export interface ImportedPlan { taskId: string; planDigest: string; status: DataWrite }
export interface ReportedImport { id: string; status: DataWrite; source: 'reported' }
export interface TrustedPlanContext { catalog: unknown; roster: unknown }
export interface PilotLedgerClaim {
  schemaVersion:1;taskId:string;runId:string;attempt:1;sessionRef:string;planDigest:string;deliveryPlanDigest:string;
  approvalDigest:string;ledgerGeneration:number;reservationRef:string;maximum:ExecutionLedgerV1['retained'];
  expiresAt:string;claimedAt:string;actorId:string;stateVersion:number;lastEventDigest:string|null;claimDigest:string;
  ledgerDispatched:true;executionAuthorized:false;
}

// Dedicated operator-owned local roots. The authority directory and its
// permissions/contents must never be granted to a candidate or motor. This is
// not protection against a hostile process with the same UID/root access.
export class PrivateDeliveryStore {
  private readonly data: RootIdentity;
  private readonly authority: RootIdentity;

  constructor(options: DeliveryStoreOptions) {
    this.data = privateRoot(options.dataRoot);
    this.authority = privateRoot(options.authorityRoot);
    const install = realpathSync(resolve(__dirname, '../../../..'));
    const project = options.projectRoot === undefined ? install : this.projectRoot(options.projectRoot);
    if (overlap(this.data.path, this.authority.path) || [install, project].some((repo) =>
      overlap(repo, this.data.path) || overlap(repo, this.authority.path))) throw fsError();
  }
  // The trusted inputs have fixed names in the private authority root, never
  // a caller-supplied path from a plan/receipt. JSON need not be canonical;
  // the schemas and its digest pin the parsed content.
  loadTrustedContext(): TrustedPlanContext {
    const catalogBytes = readPrivate(this.authority, 'catalog.json');
    const rosterBytes = readPrivate(this.authority, 'roster.json');
    if (!catalogBytes || !rosterBytes) throw new Error('Missing local catalogue or roster');
    const catalog = parseCatalog(decodeDeliveryJson(catalogBytes));
    const roster = decodeDeliveryJson(rosterBytes);
    actorRosterDigest(roster);
    return { catalog, roster };
  }
  latestPlanDecision(taskInput: string, digestInput: string): ApprovalRecordV1 | null {
    const task = checkedId(taskSchema, taskInput), digest = checkedId(sha256, digestInput);
    return this.exclusive(() => this.journal(task).filter((r) => r.entry.planDigest === digest).at(-1)?.approval ?? null);
  }
  readCurrentPlanApproval(taskInput: string, digestInput: string, trusted: TrustedPlanContext, at: string): ApprovalRecordV1 {
    const task = checkedId(taskSchema, taskInput), digest = checkedId(sha256, digestInput);
    return this.exclusive(() => {
      this.currentApproval(task, digest, trusted, at);
      return this.journal(task).at(-1)!.approval;
    });
  }
  private projectRoot(path: string): string {
    try {
      if (!isAbsolute(path) || path !== resolve(path) || realpathSync(path) !== path || !lstatSync(path).isDirectory()) throw fsError();
      return path;
    } catch { throw fsError(); }
  }
  private exclusive<T>(fn: () => T): T {
    const lock = filename(this.authority, '.delivery-lock');
    try { mkdirSync(lock, { mode: 0o700 }); }
    catch { throw new Error('Delivery store busy or requires operator recovery'); }
    let result: T | undefined;
    let completed = false;
    let failure: unknown;
    try {
      directorySync(this.authority);
      checkRoot(this.data);
      result = fn();
      completed = true;
    } catch (e) { failure = e; }
    // No automatic cleanup of a lock left by a different crashed process.
    try { checkRoot(this.authority); rmdirSync(lock); directorySync(this.authority); } catch { throw fsError(); }
    if (!completed) throw failure;
    return result as T;
  }
  private bundle(task: string, planDigest: string): VerifiedPlanBundleV1 {
    const record = readCanonical(this.data, planFile(task, planDigest));
    if (record === null) throw new Error('Unknown stored delivery plan');
    const bundle = parseEnvelope(record);
    if (bundle.plan.taskId !== task || bundle.plan.planDigest !== planDigest) throw conflict();
    const spec = readCanonical(this.data, specFile(task, bundle.specification.specVersion));
    if (spec === null || !same(spec, bundle.specification)) throw conflict();
    const policy = readCanonical(this.data, policyFile(bundle.policy.id, bundle.policy.revision));
    if (policy === null || !same(policy, bundle.policy)) throw conflict();
    return bundle;
  }
  private latestSpecVersion(task: string): number {
    const prefix = 'spec.' + task + '.';
    const versions = fileNames(this.data).filter((name) => name.startsWith(prefix)).map((name) => {
      const match = /^(\d{8})\.json$/.exec(name.slice(prefix.length));
      if (!match) throw conflict();
      return Number(match[1]);
    }).sort((a,b) => a-b);
    versions.forEach((v,i) => { if (v !== i+1) throw conflict(); });
    return versions.at(-1) ?? 0;
  }
  private latestPolicyRevision(id: string): number {
    const prefix = 'policy.' + id + '.';
    const versions = fileNames(this.data).filter((name) => name.startsWith(prefix)).map((name) => {
      const match = /^(\d{8})\.json$/.exec(name.slice(prefix.length));
      if (!match || Number(match[1]) < 1) throw conflict();
      return Number(match[1]);
    });
    return versions.length ? Math.max(...versions) : 0;
  }
  private journal(task: string): Array<{ entry: JournalEntry; approval: ApprovalRecordV1 }> {
    const prefix = 'decision.' + task + '.';
    const names = fileNames(this.authority).filter((n) => n.startsWith(prefix)).sort();
    if (names.length > MAX_APPROVALS) throw conflict();
    const entries: JournalEntry[] = [];
    const byPlan = new Map<string, unknown[]>();
    for (const [i, name] of names.entries()) {
      if (name !== authorityFile(task, i+1)) throw conflict();
      const raw = readCanonical(this.authority, name);
      const check = journalEnvelope.safeParse(raw);
      if (!check.success) throw conflict();
      const entry = check.data;
      const { digest: actual, ...payload } = entry;
      if (entry.taskId !== task || entry.sequence !== i+1 || entry.previous !== (entries.at(-1)?.digest ?? null) ||
        actual !== deliveryDigest('approval', { journal: payload })) throw conflict();
      entries.push(entry);
      const records = byPlan.get(entry.planDigest) ?? [];
      records.push(entry.approval);
      byPlan.set(entry.planDigest, records);
    }
    const verified = new Map<string, ApprovalRecordV1[]>();
    for (const [digest, records] of byPlan) {
      verified.set(digest, [...validateProtectedApprovalHistory(this.bundle(task, digest), records)]);
    }
    const journal = entries.map((entry) => ({ entry, approval: verified.get(entry.planDigest)!.shift()! }));
    for (let i=1; i<journal.length; i++) {
      if (journal[i].approval.at < journal[i-1].approval.at) throw conflict();
    }
    return journal;
  }
  importPlan(bytes: Uint8Array, trustedCatalog: unknown): ImportedPlan {
    const bundle = validateDraftPlanExchange(bytes, trustedCatalog);
    return this.exclusive(() => {
      const task = bundle.plan.taskId;
      const latest = this.latestSpecVersion(task);
      const version = bundle.specification.specVersion;
      if (version > latest+1) throw conflict();
      if (version > 1) {
        const previous = readCanonical(this.data, specFile(task, version-1));
        if (previous === null) throw conflict();
        validateSpecSuccessor(previous, bundle.specification);
      }
      const snapshot = specificationSnapshot(bundle.specification);
      if (snapshot.digest !== bundle.plan.specDigest) throw conflict();
      // Pin the effective policy independently; same policy ID/revision with
      // changed content is never a new policy. A later policy blocks old approval.
      writeImmutable(this.data, policyFile(bundle.policy.id, bundle.policy.revision), bundle.policy);
      writeImmutable(this.data, specFile(task, version), bundle.specification);
      const status = writeImmutable(this.data, planFile(task, bundle.plan.planDigest), envelope(bundle));
      return { taskId: task, planDigest: bundle.plan.planDigest, status };
    });
  }
  decide(taskInput: string, digestInput: string, trusted: TrustedPlanContext,
    local: Parameters<typeof recordCataloguedPlanDecision>[4]): ApprovalRecordV1 {
    const task = checkedId(taskSchema, taskInput);
    const digest = checkedId(sha256, digestInput);
    return this.exclusive(() => {
      const bundle = this.bundle(task, digest);
      const journal = this.journal(task);
      if (journal.length >= MAX_APPROVALS) throw conflict();
      if (local.decision === 'approved' && (bundle.specification.specVersion !== this.latestSpecVersion(task) ||
        bundle.policy.revision !== this.latestPolicyRevision(bundle.policy.id)))
        throw new Error('Cannot approve an obsolete specification or policy');
      if (local.decision === 'revoked' && journal.at(-1)?.entry.planDigest !== digest) throw conflict();
      const history = journal.filter((r) => r.entry.planDigest === digest).map((r) => r.approval);
      if (journal.some((r) => r.approval.id === local.id) || (journal.length && local.at < journal.at(-1)!.approval.at)) throw conflict();
      const approval = recordCataloguedPlanDecision(bundle, trusted.catalog, trusted.roster, history, local);
      const payload = { schemaVersion: 1, taskId: task, sequence: journal.length + 1,
        previous: journal.at(-1)?.entry.digest ?? null, planDigest: digest, approval };
      const entry = { ...payload, digest: deliveryDigest('approval', { journal: payload }) };
      writeImmutable(this.authority, authorityFile(task, payload.sequence), entry);
      return approval;
    });
  }
  private currentApproval(task: string, digest: string, trusted: TrustedPlanContext, at: string): VerifiedPlanBundleV1 {
    const bundle = this.bundle(task, digest);
    const journal = this.journal(task);
    const latest = journal.at(-1);
    if (!latest || latest.entry.planDigest !== digest || latest.approval.decision !== 'approved' ||
      bundle.specification.specVersion !== this.latestSpecVersion(task) ||
      bundle.policy.revision !== this.latestPolicyRevision(bundle.policy.id)) throw new Error('No current local plan approval');
    const history = journal.filter((r) => r.entry.planDigest === digest).map((r) => r.approval);
    requireCataloguedPlanApproval(bundle, trusted.catalog, trusted.roster, history, at);
    return bundle;
  }
  exportApprovedPlan(taskInput: string, digestInput: string, trusted: TrustedPlanContext, at: string): Buffer {
    const task = checkedId(taskSchema, taskInput);
    const digest = checkedId(sha256, digestInput);
    return this.exclusive(() => canonicalBytes(envelope(this.currentApproval(task, digest, trusted, at))));
  }
  readPlan(taskInput: string, digestInput: string): VerifiedPlanBundleV1 {
    return this.exclusive(() => this.bundle(checkedId(taskSchema, taskInput), checkedId(sha256, digestInput)));
  }
  private executionJournal(task: string): { ledger: ExecutionLedgerV1; tail: string; bundle: VerifiedPlanBundleV1;
    entries: Array<{ event: ExecutionEventV1; operation: LedgerOperationV1 }> } {
    const prefix = 'execution.' + task + '.';
    const names = fileNames(this.authority).filter((n) => n.startsWith(prefix)).sort();
    if (!names.length) throw new Error('No local execution journal');
    if (names.length > MAX_EXECUTION_ENTRIES || names[0] !== executionFile(task, 0)) throw conflict();
    const first = executionStartEnvelope.safeParse(readCanonical(this.authority, names[0]));
    if (!first.success) throw conflict();
    const { digest: startDigest, ...start } = first.data;
    if (start.taskId !== task || deliveryDigest('event', { executionJournal: start }) !== startDigest) throw conflict();
    const initialBundle = this.bundle(task, start.initialPlanDigest);
    let bundle = initialBundle;
    let ledger = startLedger(bundle);
    let tail = startDigest;
    const entries: Array<{ event: ExecutionEventV1; operation: LedgerOperationV1 }> = [];
    for (let i=1; i<names.length; i++) {
      if (names[i] !== executionFile(task, i)) throw conflict();
      const check = executionTransitionEnvelope.safeParse(readCanonical(this.authority, names[i]));
      if (!check.success) throw conflict();
      const { digest: actual, ...payload } = check.data;
      if (payload.taskId !== task || payload.sequence !== i || payload.previous !== tail ||
          actual !== deliveryDigest('event', { executionJournal: payload })) throw conflict();
      const e = parseExecutionEvent(payload.event), op = parseLedgerOperation(payload.operation);
      const next = e.kind === 'replace-plan' ? this.bundle(task, e.next.planDigest) : undefined;
      ledger = applyLedgerTransition(ledger, e, op, bundle, next);
      if (next) bundle = next;
      entries.push({ event: e, operation: op }); tail = actual;
    }
    return { ledger, tail, bundle: initialBundle, entries };
  }
  initExecution(taskInput: string, digestInput: string): ExecutionLedgerV1 {
    const task = checkedId(taskSchema, taskInput), digest = checkedId(sha256, digestInput);
    return this.exclusive(() => {
      const bundle = this.bundle(task, digest);
      const name = executionFile(task, 0);
      const old = readCanonical(this.authority, name);
      if (old !== null) {
        const first = executionStartEnvelope.safeParse(old);
        if (!first.success || first.data.initialPlanDigest !== digest) throw conflict();
        return this.executionJournal(task).ledger;
      }
      if (fileNames(this.authority).some((n) => n.startsWith('execution.' + task + '.'))) throw conflict();
      const start = { schemaVersion: 1, kind: 'start', sequence: 0, taskId: task, initialPlanDigest: digest };
      writeImmutable(this.authority, name, { ...start, digest: deliveryDigest('event', { executionJournal: start }) });
      return startLedger(bundle);
    });
  }
  readExecution(taskInput: string): ExecutionLedgerV1 {
    const task = checkedId(taskSchema, taskInput);
    return this.exclusive(() => this.executionJournal(task).ledger);
  }
  readTaskUsageExecution(taskInput: string): { bundle: VerifiedPlanBundleV1; events: ExecutionEventV1[] } {
    const task = checkedId(taskSchema, taskInput);
    return this.exclusive(() => {
      const journal = this.executionJournal(task);
      return { bundle: journal.bundle, events: journal.entries.map((entry) => entry.event) };
    });
  }
  private pilotClaimContext(plan:PilotInferencePlan,actorId:string,at:string) {
    const p=plan.policy,task=p.taskId,trusted=this.loadTrustedContext();
    const current=this.currentApproval(task,p.deliveryPlanDigest,trusted,at);
    assertTrustedActorAction(current,trusted.catalog,trusted.roster,actorId,'record-local-decision');
    const ledger=this.executionJournal(task).ledger,s=ledger.execution;
    const latest=this.journal(task).at(-1)?.approval;
    const reservation=ledger.reservations.find(r=>r.ref===ledger.activeReservationRef);
    const attempt=s.attempts.at(-1);
    if(!latest||latest.approvalDigest!==p.approvalDigest||latest.actorId!==actorId||
      s.planApproval?.digest!==p.approvalDigest||s.binding.planDigest!==p.deliveryPlanDigest||
      s.phase!=='dispatched_manually'||ledger.overrun||s.activeRunId!==p.runId||
      !attempt||attempt.number!==p.attempt||attempt.runId!==p.runId||!attempt.dispatchedAt||attempt.dispatchedAt>at||
      !reservation||reservation.status!=='dispatched'||reservation.operation!=='implementation'||
      reservation.runId!==p.runId||reservation.planDigest!==p.deliveryPlanDigest||reservation.generation!==ledger.generation||
      reservation.ref!==attempt.reservationRef||!same(reservation.maximum,plan.maximum))throw conflict();
    const expiresAt=reservation.expiresAt<p.expiresAt?reservation.expiresAt:p.expiresAt;
    if(Date.parse(expiresAt)-Date.parse(at)<1000)throw conflict();
    return {schemaVersion:1 as const,taskId:task,runId:p.runId,attempt:1 as const,sessionRef:p.sessionRef,
      planDigest:plan.digest,deliveryPlanDigest:p.deliveryPlanDigest,approvalDigest:p.approvalDigest,
      ledgerGeneration:ledger.generation,reservationRef:reservation.ref,maximum:structuredClone(reservation.maximum),
      expiresAt,actorId,stateVersion:s.stateVersion,lastEventDigest:s.lastEventDigest,ledgerDispatched:true as const,executionAuthorized:false as const};
  }
  /** Local supervisor claim for a previously approved and dispatched pilot.
   * The operator must explicitly confirm the exact broker digest. This never
   * infers provider/engine verification, starts a request or settles resources.
   * A lost/uncertain claim remains consumed and must be reconciled, not retried. */
  claimPilotInference(policy:unknown,confirmation:string,actorId:string,at:string):PilotLedgerClaim {
    const plan=preparePilotInference(policy,new Date(at));if(plan.digest!==confirmation)throw conflict();
    return this.exclusive(()=>{
      const context=this.pilotClaimContext(plan,actorId,at);
      const name='pilot-claim.'+context.taskId+'.'+context.reservationRef+'.json';
      if(readCanonical(this.authority,name)!==null)throw conflict();
      const payload={...context,claimedAt:at};
      const claim={...payload,claimDigest:deliveryDigest('evidence',{pilotLedgerClaim:payload})};
      if(writeImmutable(this.authority,name,claim)!=='created')throw conflict();
      return claim;
    });
  }
  /** Recheck a retained claim immediately before any separately authorized
   * provider I/O. Revocation, a new ledger event or expiry blocks reuse.
   * No guarantee of remote termination is inferred from this read. */
  verifyPilotInferenceClaim(policy:unknown,confirmation:string,claimDigest:string,actorId:string,at:string):PilotLedgerClaim {
    const plan=preparePilotInference(policy,new Date(at));if(plan.digest!==confirmation)throw conflict();
    return this.exclusive(()=>{
      const context=this.pilotClaimContext(plan,actorId,at),name='pilot-claim.'+context.taskId+'.'+context.reservationRef+'.json';
      const stored=readCanonical(this.authority,name);
      if(!stored||typeof stored!=='object'||Array.isArray(stored))throw conflict();
      const claimedAt=(stored as {claimedAt?:unknown}).claimedAt;
      if(typeof claimedAt!=='string'||claimedAt>at||!Number.isFinite(Date.parse(claimedAt))||new Date(Date.parse(claimedAt)).toISOString()!==claimedAt)throw conflict();
      const payload={...context,claimedAt};const expected={...payload,claimDigest:deliveryDigest('evidence',{pilotLedgerClaim:payload})};
      if(expected.claimDigest!==claimDigest||!same(stored,expected))throw conflict();
      return expected;
    });
  }
  // Protected local journal entry point. The caller must establish that an
  // explicit operator/verifier/supervisor action actually occurred. Never
  // call this function from receipt import or untrusted runtime events.
  commitExecution(eventInput: unknown, operationInput: unknown, trusted: TrustedPlanContext, correction?: CorrectionDecisionV1): ExecutionLedgerV1 {
    const event = parseExecutionEvent(eventInput), operation = parseLedgerOperation(operationInput);
    return this.exclusive(() => {
      const journal = this.executionJournal(event.taskId);
      const old = journal.entries.find((r) => r.event.id === event.id);
      if (old) {
        if (!same(old.event, event) || !same(old.operation, operation)) throw conflict();
        return journal.ledger;
      }
      if (journal.entries.length >= MAX_EXECUTION_ENTRIES - 1) throw conflict();
      const current = this.bundle(event.taskId, journal.ledger.execution.binding.planDigest);
      const action = event.channel === 'local-operator' ? 'record-local-decision' : event.channel === 'local-verifier' ?
        'record-qa' : event.channel === 'local-auditor' ? 'record-audit' : 'record-stop';
      assertTrustedActorAction(current, trusted.catalog, trusted.roster, event.actorId, action);
      if (['approve-plan','reserve-attempt','dispatch-manual','begin-validation','begin-audit','approve-review',
        'propose-correction'].includes(event.kind)) {
        this.currentApproval(event.taskId, current.plan.planDigest, trusted, event.at);
      }
      if (event.kind === 'propose-correction') assertCorrectionDecision(journal.ledger, event, correction);
      if (event.kind === 'approve-plan') {
        const approval = this.journal(event.taskId).at(-1)?.approval;
        if (!approval || approval.id !== event.approvalId || approval.approvalDigest !== event.approvalDigest ||
          approval.actorId !== event.actorId) throw conflict();
      }
      if (event.kind === 'reserve-attempt') {
        // The roster is digest-pinned; logical role selection does not grant
        // access to files or start the external implementer.
        const catalog = trusted.catalog;
        const roster = trusted.roster;
        // A specific candidate writer must be present in approved roster.
        // Checking a receipt/report action avoids inventing a write path.
        assertTrustedImplementer(current, catalog, roster, event.implementerActorId);
      }
      if (event.kind === 'record-receipt') {
        const raw = readCanonical(this.data, receiptFile(event.taskId, event.receipt.runId));
        if (raw === null || !same(raw, event.receipt)) throw conflict();
        this.correlate(event.receipt, current);
      }
      const next = event.kind === 'replace-plan' ? this.bundle(event.taskId, event.next.planDigest) : undefined;
      if (next && !same(executionBinding(next), event.kind === 'replace-plan' ? event.next : null)) throw conflict();
      const ledger = applyLedgerTransition(journal.ledger, event, operation, current, next);
      const payload = { schemaVersion: 1, kind: 'transition', taskId: event.taskId, sequence: journal.entries.length+1,
        previous: journal.tail, event, operation };
      // One immutable durable write: transition and reservation/settlement are
      // part of the same record; never dispatch merely because a write started.
      writeImmutable(this.authority, executionFile(event.taskId, payload.sequence),
        { ...payload, digest: deliveryDigest('event', { executionJournal: payload }) });
      return ledger;
    });
  }
  private correlate(r: RunReceiptV1 | EvidenceRefV1, bundle: VerifiedPlanBundleV1): void {
    const plan = bundle.plan;
    if (r.taskId !== plan.taskId || r.projectId !== plan.projectId || r.planDigest !== plan.planDigest ||
      r.specDigest !== plan.specDigest || r.policyDigest !== plan.policy.digest || !same(r.base, plan.base)) throw conflict();
  }
  importReceipt(bytes: Uint8Array): ReportedImport {
    const receipt = parseDeliveryDocument('receipt', decodeDeliveryJson(bytes));
    return this.exclusive(() => {
      const bundle = this.bundle(receipt.taskId, receipt.planDigest);
      this.correlate(receipt, bundle);
      if (receipt.profileId !== bundle.plan.profileId) throw conflict();
      const status = writeImmutable(this.data, receiptFile(receipt.taskId, receipt.runId), receipt);
      return { id: receipt.runId, status, source: 'reported' };
    });
  }
  private verifyReportedEvidence(e: EvidenceRefV1): void {
    const bundle = this.bundle(e.taskId, e.planDigest);
    this.correlate(e, bundle);
    const raw = readCanonical(this.data, receiptFile(e.taskId, e.runId));
    if (raw === null) throw new Error('Missing reported receipt');
    const receipt = parseDeliveryDocument('receipt', raw);
    this.correlate(receipt, bundle);
    const gate = bundle.plan.gates.find((g) => g.id === e.gateId);
    if (receipt.runId !== e.runId || receipt.profileId !== bundle.plan.profileId ||
      receipt.attempt !== e.attempt || !receipt.candidate || !same(receipt.candidate, e.candidate) ||
      !receipt.evidenceIds.includes(e.id) || !gate || !gate.slotIds.includes(e.slotId) ||
      e.criterionIds.some((id) => !gate.criterionIds.includes(id)) || e.recipeDigest !== gate.recipe.digest ||
      e.oracleDigest !== gate.oracle.digest) throw conflict();
  }
  importEvidence(bytes: Uint8Array): ReportedImport {
    const e = parseDeliveryDocument('evidence', decodeDeliveryJson(bytes));
    return this.exclusive(() => {
      this.verifyReportedEvidence(e);
      return { id: e.id, status: writeImmutable(this.data, evidenceFile(e.taskId, e.id), e), source: 'reported' };
    });
  }
  readReceipt(taskInput: string, runInput: string): RunReceiptV1 {
    const task = checkedId(taskSchema, taskInput), run = checkedId(runSchema, runInput);
    return this.exclusive(() => {
      const raw = readCanonical(this.data, receiptFile(task, run));
      if (raw === null) throw new Error('Unknown reported receipt');
      const r = parseDeliveryDocument('receipt', raw);
      if (r.taskId !== task || r.runId !== run) throw conflict();
      const bundle = this.bundle(task, r.planDigest);
      this.correlate(r, bundle);
      if (r.profileId !== bundle.plan.profileId) throw conflict();
      return r;
    });
  }
  readEvidence(taskInput: string, evInput: string): EvidenceRefV1 {
    const task = checkedId(taskSchema, taskInput), ev = checkedId(evSchema, evInput);
    return this.exclusive(() => {
      const raw = readCanonical(this.data, evidenceFile(task, ev));
      if (raw === null) throw new Error('Unknown reported evidence');
      const e = parseDeliveryDocument('evidence', raw);
      if (e.taskId !== task || e.id !== ev) throw conflict();
      this.verifyReportedEvidence(e);
      return e;
    });
  }
}


// Dedicated operator-local coordination journal. NOT a budget ledger or an
// authority for real execution; never place it in a worktree or share it
// with an engine. Reuse the same private immutable-file checks as delivery.
export class ShadowIssueReservationStore {
  private readonly root: RootIdentity;

  constructor(root: string, projectRoot: string) {
    this.root = privateRoot(root);
    if (!isAbsolute(projectRoot) || realpathSync(projectRoot) !== projectRoot ||
        !lstatSync(projectRoot).isDirectory() ||
        [realpathSync(resolve(__dirname,'../../../..')),projectRoot].some(p=>overlap(p,this.root.path))) throw fsError();
  }
  private exclusive<T>(fn:()=>T):T {
    checkRoot(this.root);
    const lock=acquireDirectoryLock(this.root.path);
    try {
      checkRoot(this.root); lock.assertCurrent();
      if(!lock.matchesIdentity(lstatSync(this.root.path,{bigint:true})))throw fsError();
      const result=fn();
      checkRoot(this.root); lock.assertCurrent();
      return result;
    }finally{lock.release();}
  }
  private name(sequence:number) {return 'shadow-reservation.'+String(sequence).padStart(4,'0')+'.json';}
  private entries():unknown[] {
    const names=fileNames(this.root).sort();
    if(!names.length||names.length>SHADOW_RESERVATION_LIMIT+1||
      names.some((n,i)=>n!==this.name(i)))throw conflict();
    // Any gap, residue or unknown file blocks. Never repair/delete evidence.
    return names.map(n=>{
      const entry=readCanonical(this.root,n);
      if(entry===null)throw conflict();
      return entry;
    });
  }
  initialize(repository:unknown,now=Date.now()) {
    return this.exclusive(()=>{
      // Initialization must be explicit, on a dedicated empty root.
      if(fileNames(this.root).length)throw conflict();
      const entry=createShadowReservationJournal(repository,now);
      writeImmutable(this.root,this.name(0),entry);
      return readShadowReservations(this.entries(),now);
    });
  }
  read(now=Date.now()) {
    return this.exclusive(()=>readShadowReservations(this.entries(),now));
  }
  mutate(request:unknown,now=Date.now()) {
    return this.exclusive(()=>{
      const entries=this.entries();
      const {entry,result}=prepareShadowReservation(entries,request,now);
      if(entry){
        if(writeImmutable(this.root,this.name(entry.sequence),entry)!=='created')throw conflict();
        const actual=readShadowReservations(this.entries(),now);
        if(actual.head!==result.head||actual.generation!==result.generation)throw conflict();
      }
      return result;
    });
  }
}
