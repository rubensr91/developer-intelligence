import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, renameSync,
  rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { checkAgentRegistryRoot, openAgentRegistryRoot, readAgentRegistryFile } from './agent-registry';
import { canonicalDeliveryJson, deliveryDigest } from './snapshots';

// Storage-only primitive. This module cannot authorize or dispatch controls.
const filename = 'journal.json';
const directoryName = 'opencode-interrupt-journal';
const lockName = 'journal.lock';
export const INTERRUPT_JOURNAL_LIMIT = 128;
const id = (prefix: string) => z.string().regex(new RegExp(`^${prefix}-[A-Z0-9][A-Z0-9_-]{0,62}$`));
const utc = z.string().refine(value => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
export const interruptJournalTargetSchema = z.strictObject({
  instanceId:id('INSTANCE'), sessionId:id('SESSION'), executionRef:id('REF'), executionStartedAt:utc,
  revision:z.number().int().min(1).max(Number.MAX_SAFE_INTEGER), scope:z.enum(['turn','shell'])
});
// Candidate eligibility is read-only before the live workload reveals its scope.
const candidateSchema = interruptJournalTargetSchema.partial({scope:true});
export type InterruptJournalCandidate = z.infer<typeof candidateSchema>;
const reservationFields = {reservationId:z.uuid(), target:interruptJournalTargetSchema, reservedAt:utc};
const reservationSchema = z.strictObject({...reservationFields, status:z.literal('reserved')});
const outcome = z.enum(['interrupted','not-interrupted','unconfirmed']);
const completed = z.strictObject({...reservationFields, status:outcome, completedAt:utc});
const recordSchema = z.union([reservationSchema, completed]);
const dataSchema = z.strictObject({schemaVersion:z.literal(1), records:z.array(recordSchema).max(INTERRUPT_JOURNAL_LIMIT)});
const storedSchema = dataSchema.extend({digest:z.string().regex(/^[a-f0-9]{64}$/)});
export type InterruptJournalTarget = z.infer<typeof interruptJournalTargetSchema>;
export type InterruptReservation = z.infer<typeof reservationSchema>;
export type InterruptJournalRecord = z.infer<typeof recordSchema>;
export type InterruptOutcome = z.infer<typeof outcome>;
type JournalData = z.infer<typeof dataSchema>;
type Root = ReturnType<typeof openAgentRegistryRoot>;
const invalid = ():never => { throw new Error('Interruption journal unavailable or conflicting'); };
const same = (left:unknown, right:unknown) => canonicalDeliveryJson(left) === canonicalDeliveryJson(right);
const digest = (data:JournalData) => deliveryDigest('evidence', {interruptJournal:data});

function sameSession(left:InterruptJournalCandidate, right:InterruptJournalCandidate) {
  return left.instanceId === right.instanceId && left.sessionId === right.sessionId;
}
function nextTarget(records:readonly InterruptJournalRecord[], target:InterruptJournalCandidate) {
  return records.every(row => row.target.executionRef !== target.executionRef &&
    (!sameSession(row.target, target) || target.revision > row.target.revision &&
      target.executionStartedAt > row.target.executionStartedAt));
}
function validated(raw:unknown):JournalData {
  const {digest:storedDigest, ...data} = storedSchema.parse(raw);
  if (digest(data) !== storedDigest) return invalid();
  const prior:InterruptJournalRecord[] = [];
  const reservations = new Set<string>();
  for (const row of data.records) {
    if (reservations.has(row.reservationId) || !nextTarget(prior,row.target) || row.reservedAt < row.target.executionStartedAt ||
      prior.length && row.reservedAt < prior.at(-1)!.reservedAt ||
      row.status !== 'reserved' && row.completedAt < row.reservedAt) return invalid();
    prior.push(row);
    reservations.add(row.reservationId);
  }
  return data;
}
function encoded(data:JournalData) {
  const stored = {...data,digest:digest(data)};
  validated(stored);
  return canonicalDeliveryJson(stored);
}
function syncDirectory(root:Root) {
  checkAgentRegistryRoot(root);
  const fd = openSync(root.path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const st = fstatSync(fd);
    if (!st.isDirectory() || st.uid !== root.uid || st.dev !== root.dev || st.ino !== root.ino ||
        (st.mode & 0o7777) !== 0o700) return invalid();
    fsyncSync(fd);
  } finally { closeSync(fd); }
  checkAgentRegistryRoot(root);
}
function writeJournal(root:Root, data:JournalData) {
  const bytes = encoded(data);
  checkAgentRegistryRoot(root);
  const temporary = join(root.path, `.journal-${randomUUID()}.tmp`);
  let created = false;
  try {
    const fd = openSync(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    created = true;
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.uid !== root.uid || st.nlink !== 1 || (st.mode & 0o7777) !== 0o600) return invalid();
      writeFileSync(fd,bytes);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    checkAgentRegistryRoot(root);
    renameSync(temporary,join(root.path,filename));
    syncDirectory(root);
  } finally {
    if (created) rmSync(temporary,{force:true});
  }
}

// A fresh journal can only be created via an explicit call into a missing
// dedicated directory. An existing incomplete/deleted journal cannot be reset.
export function initializeOpenCodeInterruptJournal(registryDirectory:string):void {
  try {
    const parent = openAgentRegistryRoot(registryDirectory);
    const path = join(parent.path,directoryName);
    mkdirSync(path,{mode:0o700});
    const root = openAgentRegistryRoot(path);
    writeJournal(root,{schemaVersion:1,records:[]});
    syncDirectory(parent);
  } catch { invalid(); }
}

export class OpenCodeInterruptJournal {
  private readonly parent:Root;
  private readonly root:Root;
  private readonly ownedReservations = new Set<string>();
  constructor(registryDirectory:string, private readonly clock:()=>Date = () => new Date()) {
    try {
      this.parent = openAgentRegistryRoot(registryDirectory);
      this.root = openAgentRegistryRoot(join(this.parent.path,directoryName));
      this.read(); // Never create/reinitialize on access.
    } catch { throw new Error('Interruption journal unavailable or conflicting'); }
  }
  private check() {
    checkAgentRegistryRoot(this.parent);
    checkAgentRegistryRoot(this.root);
  }
  private read():JournalData {
    this.check();
    const data = validated(readAgentRegistryFile(this.root,filename));
    this.check();
    return data;
  }
  private withLock<T>(fn:()=>T):T {
    this.check();
    const path = join(this.root.path,lockName);
    // Any existing lock (including a crash remnant) blocks; no lease expiry or
    // guessed owner/PID. It is local operator work to reconcile such a lock.
    mkdirSync(path,{mode:0o700});
    const lock = openAgentRegistryRoot(path);
    try {
      this.check();
      return fn();
    } finally {
      this.check();
      checkAgentRegistryRoot(lock);
      rmdirSync(path);
      syncDirectory(this.root);
    }
  }
  snapshot():InterruptJournalRecord[] {
    try { return this.read().records; } catch { return invalid(); }
  }
  canReserve(input:unknown):boolean {
    try {
      const target = candidateSchema.parse(input);
      this.check();
      try { lstatSync(join(this.root.path,lockName)); return false; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false; }
      const {records} = this.read();
      const now = this.clock().toISOString();
      return records.length < INTERRUPT_JOURNAL_LIMIT && nextTarget(records,target) &&
        now >= target.executionStartedAt && (!records.length || now >= records.at(-1)!.reservedAt);
    } catch { return false; }
  }
  reserve(input:unknown):InterruptReservation {
    try {
      const target = interruptJournalTargetSchema.parse(input);
      const reservation = this.withLock(() => {
        const data = this.read();
        if (data.records.length >= INTERRUPT_JOURNAL_LIMIT || !nextTarget(data.records,target)) return invalid();
        const row = reservationSchema.parse({reservationId:randomUUID(), target, reservedAt:this.clock().toISOString(), status:'reserved'});
        writeJournal(this.root,{...data, records:[...data.records,row]});
        return row;
      });
      this.ownedReservations.add(reservation.reservationId);
      return reservation;
    } catch { return invalid(); }
  }
  complete(reservation:unknown, result:unknown):InterruptJournalRecord {
    try {
      const expected = reservationSchema.parse(reservation);
      const status = outcome.parse(result);
      if (!this.ownedReservations.has(expected.reservationId)) return invalid();
      const completedRow = this.withLock(() => {
        const data = this.read();
        const index = data.records.findIndex(row => row.reservationId === expected.reservationId);
        if (index < 0 || !same(data.records[index],expected)) return invalid();
        const row = completed.parse({...expected,status,completedAt:this.clock().toISOString()});
        data.records[index] = row;
        writeJournal(this.root,data);
        return row;
      });
      this.ownedReservations.delete(expected.reservationId);
      return completedRow;
    } catch { return invalid(); }
  }
}
