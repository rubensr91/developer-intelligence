import { createHash } from 'node:crypto';
import { extractTypeScriptSkeleton, type SkeletonExtraction } from './context-gateway-ast';

export const SKELETON_CACHE_LIMITS = Object.freeze({ entries: 8, serializedBytes: 256 * 1024 });
type Projection = Extract<SkeletonExtraction, { ok: true }>;
type VerifiedInput = { readonly path: string; readonly sha256: string; readonly text: string };
type Entry = { readonly json: string; readonly bytes: number };
export type SkeletonCacheStats = Readonly<{
  schemaVersion: 1;
  hits: number;
  misses: number;
  evictions: number;
  invalidations: number;
  entries: number;
  serializedBytes: number;
}>;

const elapsed = (): SkeletonExtraction => ({ ok: false, status: 'blocked', reason: 'limit-exceeded' });
const add = (value: number, amount = 1): number => Math.min(Number.MAX_SAFE_INTEGER, value + amount);

/**
 * A private, per-reader compute cache. This is not a source reader: the caller
 * must verify the exact bytes, scope and snapshot before EVERY call. Its owner
 * is one immutable normalized snapshot (session/revision/policy) and the
 * parser loaded in this process. No cross-reader or on-disk sharing.
 */
export function createSkeletonComputeCache() {
  const entries = new Map<string, Entry>();
  let bytes = 0, hits = 0, misses = 0, evictions = 0, invalidations = 0;
  let generation = {};
  const clear = () => {
    invalidations = add(invalidations, entries.size);
    entries.clear();
    bytes = 0;
    generation = {};
  };
  const stats = (): SkeletonCacheStats => Object.freeze({
    schemaVersion: 1, hits, misses, evictions, invalidations, entries: entries.size, serializedBytes: bytes,
  });
  const compute = (input: VerifiedInput, includeDocs: boolean, timedOut: () => boolean):
    { readonly extraction: SkeletonExtraction; readonly commit: () => void } => {
    const noCommit = () => { /* no cache admission */ };
    if (timedOut()) return { extraction: elapsed(), commit: noCommit };
    const key = createHash('sha256').update(JSON.stringify([input.path, input.sha256, includeDocs])).digest('hex');
    const cached = entries.get(key);
    if (cached) {
      // Only our own serialized projection is parsed; callers cannot mutate
      // stored results, and every response still goes through the normal sealer.
      const extraction = JSON.parse(cached.json) as Projection;
      if (timedOut()) return { extraction: elapsed(), commit: noCommit };
      entries.delete(key);
      entries.set(key, cached);
      hits = add(hits);
      return { extraction, commit: noCommit };
    }
    misses = add(misses);
    const extraction = extractTypeScriptSkeleton(input.path, input.text, includeDocs, timedOut);
    if (!extraction.ok || extraction.overflow || extraction.truncatedSignatures !== 0)
      return { extraction, commit: noCommit };
    if (timedOut()) return { extraction: elapsed(), commit: noCommit };
    const json = JSON.stringify(extraction);
    const size = Buffer.byteLength(key, 'utf8') + Buffer.byteLength(json, 'utf8');
    if (timedOut()) return { extraction: elapsed(), commit: noCommit };
    if (size > SKELETON_CACHE_LIMITS.serializedBytes)
      return { extraction, commit: noCommit };
    const revision = generation;
    let committed = false;
    return {
      extraction,
      // Admit only after a response has been successfully sealed before its
      // deadline. Revocation/clear invalidates even a prepared admission.
      commit: () => {
        if (committed || revision !== generation || timedOut()) return;
        committed = true;
        if (entries.has(key)) return;
        while (entries.size >= SKELETON_CACHE_LIMITS.entries ||
               bytes + size > SKELETON_CACHE_LIMITS.serializedBytes) {
          const oldest = entries.keys().next().value;
          if (oldest === undefined) break;
          bytes -= entries.get(oldest)!.bytes;
          entries.delete(oldest);
          evictions = add(evictions);
        }
        entries.set(key, { json, bytes: size });
        bytes += size;
      },
    };
  };
  return Object.freeze({ compute, clear, stats });
}
