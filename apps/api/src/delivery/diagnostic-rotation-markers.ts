import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { z } from 'zod';
import { canonicalDeliveryJson, decodeDeliveryJson } from './snapshots';

export const DIAGNOSTIC_TRANSITION_MARKER = 'di-relay-diagnostic-transition.json';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const uuid = z.string().regex(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
const pendingSchema = z.strictObject({
  schemaVersion: z.literal(1),
  mode: z.literal('offline-diagnostic-rotation-pending'),
  transitionId: uuid,
  planDigest: hash,
  consentDigest: hash,
  role: z.enum(['source', 'destination']),
  configSha256: hash,
});
const completedSchema = z.strictObject({
  schemaVersion: z.literal(1),
  mode: z.literal('offline-diagnostic-rotation-completed'),
  pendingSha256: hash,
});
export type DiagnosticRotationPendingMarker = z.infer<typeof pendingSchema>;
export type DiagnosticRotationCompletedMarker = z.infer<typeof completedSchema>;

const invalid = (): never => { throw new Error('DI diagnostic rotation marker blocked'); };
const sha256 = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex');

export function rotationPendingPath(configPath: string): string {
  return `${configPath}.rotation-pending.json`;
}

export function rotationCompletedPath(configPath: string): string {
  return `${configPath}.rotation-completed.json`;
}

export function rotationPendingRaw(value: unknown): string {
  return canonicalDeliveryJson(pendingSchema.parse(value)) + '\n';
}

export function rotationCompletedRaw(value: unknown): string {
  return canonicalDeliveryJson(completedSchema.parse(value)) + '\n';
}

function readPrivateMarker(path: string, max = 4096): Buffer | null {
  let before;
  try {
    before = lstatSync(path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw invalid();
  }
  if (!before.isFile() || before.isSymbolicLink() || process.getuid === undefined ||
    before.uid !== BigInt(process.getuid()) || (before.mode & 0o7777n) !== 0o600n ||
    before.nlink !== 1n || before.size <= 0n || before.size > BigInt(max)) return invalid();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino ||
      opened.uid !== before.uid || opened.mode !== before.mode || opened.nlink !== before.nlink ||
      opened.size !== before.size) return invalid();
    const out = Buffer.alloc(Number(opened.size));
    let read = 0;
    while (read < out.length) {
      const count = readSync(fd, out, read, out.length - read, null);
      if (count === 0) return invalid();
      read += count;
    }
    const after = fstatSync(fd, { bigint: true });
    if (after.size !== opened.size || after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs) return invalid();
    return out;
  } finally {
    closeSync(fd);
  }
}

function decodeMarker<T>(raw: Buffer, schema: z.ZodType<T>): T {
  const decoded = decodeDeliveryJson(raw);
  const value = schema.parse(decoded);
  if (Buffer.from(canonicalDeliveryJson(value) + '\n', 'utf8').compare(raw) !== 0) return invalid();
  return value;
}

export function readRotationPendingBytes(path: string): Buffer | null {
  return readPrivateMarker(path);
}

export function parseRotationPending(raw: Buffer): DiagnosticRotationPendingMarker {
  return decodeMarker(raw, pendingSchema);
}

export function readRotationCompletedBytes(path: string): Buffer | null {
  return readPrivateMarker(path);
}

export function parseRotationCompleted(raw: Buffer): DiagnosticRotationCompletedMarker {
  return decodeMarker(raw, completedSchema);
}

export function assertConfigRotationAbsent(configPath: string): void {
  if (readPrivateMarker(rotationPendingPath(configPath)) !== null) return invalid();
  if (readPrivateMarker(rotationCompletedPath(configPath)) !== null) return invalid();
}

export function assertConfigRotationSendAllowed(configPath: string): void {
  const pendingRaw = readPrivateMarker(rotationPendingPath(configPath));
  const completedRaw = readPrivateMarker(rotationCompletedPath(configPath));
  if (pendingRaw === null) {
    if (completedRaw !== null) return invalid();
    return;
  }
  const pending = parseRotationPending(pendingRaw);
  if (completedRaw === null) return invalid();
  const completed = parseRotationCompleted(completedRaw);
  if (pending.role !== 'destination' || completed.pendingSha256 !== sha256(pendingRaw)) return invalid();
}
