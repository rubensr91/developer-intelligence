import { createHash } from 'node:crypto';
import { z } from 'zod';
import { CAPACITY_JOURNAL_CANDIDATE as limit } from './diagnostic-capacity-journal';
import { canonicalDeliveryJson, decodeDeliveryJson } from './snapshots';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const baseCapacitySelectionSchema = z.strictObject({
  schemaVersion: z.literal(1), profile: z.literal(limit.profile), installationDigest: hash, firstBindingDigest: hash,
});

// Preserve the exact existing ordinary selection domain. The migration
// projection uses this digest before a separate migrated selection is derived.
export function baseCapacitySelectionDigest(input: unknown): string {
  const parsed = baseCapacitySelectionSchema.parse(decodeDeliveryJson(Buffer.from(canonicalDeliveryJson(input), 'utf8')));
  return createHash('sha256').update('di:offline-capacity-selection:v1\n' + canonicalDeliveryJson(parsed)).digest('hex');
}
