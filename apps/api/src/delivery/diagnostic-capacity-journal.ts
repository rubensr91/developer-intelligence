import { z } from 'zod';
import { decodeDeliveryJson } from './snapshots';

// Candidate representation only. The existing operational journal, startup
// guard, writer and transport do not recognize this profile or version.
export const CAPACITY_JOURNAL_CANDIDATE = Object.freeze({
  profile: 'comments-1000-posts-500-v1',
  schemaVersion: 3,
  mailboxComments: 1000,
  maxPosts: 500,
  retainedEpochs: 8,
  maxAncestors: 4000,
  chunkSize: 128,
  maxBytes: 768 * 1024,
  operational: false,
  executionAuthorized: false,
} as const);

const limit = CAPACITY_JOURNAL_CANDIDATE;
const invalid = (): never => { throw new Error('Invalid offline capacity journal'); };
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const utc = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  .refine(value => Number.isFinite(Date.parse(value)) && new Date(Date.parse(value)).toISOString() === value);
const reservation = z.strictObject({ id: z.string().regex(/^MSG-[A-Z0-9_-]{1,59}$/), digest: hash });
type Reservation = z.infer<typeof reservation>;

const base = {
  schemaVersion: z.literal(limit.schemaVersion),
  mode: z.literal('offline-capacity-journal'),
  profile: z.literal(limit.profile),
  bindingDigest: hash,
  lastFingerprint: hash.nullable(),
  lastPostAt: utc.nullable(),
  posts: z.number().int().min(0).max(limit.maxPosts),
};

const flatSchema = z.strictObject({
  ...base, ancestors: z.array(reservation).max(limit.maxAncestors),
  requests: z.array(reservation).max(limit.maxPosts),
}).refine(value => {
  if (value.requests.length > value.posts || (value.lastFingerprint === null) !== (value.lastPostAt === null) ||
    ((value.posts > 0 || value.ancestors.length > 0) && value.lastPostAt === null)) return false;
  const ids = new Set<string>();
  for (const list of [value.ancestors, value.requests]) {
    for (const item of list) {
      if (ids.has(item.id)) return false;
      ids.add(item.id);
    }
  }
  return true;
});
export type CapacityJournal = z.infer<typeof flatSchema>;

const chunkSchema = (maximum: number) => z.array(z.array(reservation).min(1).max(limit.chunkSize))
  .max(Math.ceil(maximum / limit.chunkSize))
  .refine(chunks => chunks.every((chunk, index) => index === chunks.length - 1 || chunk.length === limit.chunkSize) &&
    chunks.reduce((count, chunk) => count + chunk.length, 0) <= maximum);
const wireSchema = z.strictObject({
  ...base, ancestors: chunkSchema(limit.maxAncestors), requests: chunkSchema(limit.maxPosts),
});

function pack(list: Reservation[]): Reservation[][] {
  const chunks: Reservation[][] = [];
  for (let offset = 0; offset < list.length; offset += limit.chunkSize) {
    chunks.push(list.slice(offset, offset + limit.chunkSize).map(({ id, digest }) => ({ id, digest })));
  }
  return chunks;
}

// Fixed property order and restricted ASCII scalars are part of this wire
// contract. Do not widen canonicalDeliveryJson globally: it intentionally
// enforces a lower byte limit for unrelated delivery/control documents.
export function encodeCapacityJournal(input: unknown): Buffer {
  // Bound the trusted in-memory construction path before schema traversal.
  if (!input || typeof input !== 'object' || Array.isArray(input)) return invalid();
  for (const [key, maximum] of [['ancestors', limit.maxAncestors], ['requests', limit.maxPosts]] as const) {
    const field = Object.getOwnPropertyDescriptor(input, key);
    if (!field || !('value' in field) || !Array.isArray(field.value) || field.value.length > maximum) return invalid();
  }
  const parsed = flatSchema.safeParse(input);
  if (!parsed.success) return invalid();
  const v = parsed.data;
  const bytes = Buffer.from(JSON.stringify({
    schemaVersion: v.schemaVersion, mode: v.mode, profile: v.profile,
    bindingDigest: v.bindingDigest, lastFingerprint: v.lastFingerprint, lastPostAt: v.lastPostAt, posts: v.posts,
    ancestors: pack(v.ancestors), requests: pack(v.requests),
  }), 'utf8');
  if (bytes.length > limit.maxBytes) return invalid();
  return bytes;
}

// Private JSON parser's depth, node and per-container limits are unchanged.
// Only this fixed candidate codec may read its bounded higher byte envelope.
// No file access, authority, transport, migration or reservation occurs.
export function decodeCapacityJournal(bytes: Uint8Array): CapacityJournal {
  if (bytes.byteLength === 0 || bytes.byteLength > limit.maxBytes) return invalid();
  const parsed = wireSchema.safeParse(decodeDeliveryJson(bytes, limit.maxBytes));
  if (!parsed.success) return invalid();
  const flat = flatSchema.safeParse({
    ...parsed.data, ancestors: parsed.data.ancestors.flat(), requests: parsed.data.requests.flat(),
  });
  if (!flat.success || !encodeCapacityJournal(flat.data).equals(Buffer.from(bytes))) return invalid();
  return flat.data;
}
