import { z } from 'zod';

// A pilot is deliberately not a generic prompt or command channel. A local
// one-use grant controls session creation/queueing; model start is a separate
// operation that is not supported by this protocol.
export const pilotGrantIdSchema = z.uuidv4();
export const PILOT_REQUEST = 'di-agent-create-queue-pilot' as const;
export const pilotRequestId = (grantId: string) => `MSG-PILOT-${pilotGrantIdSchema.parse(grantId).replace(/-/g, '').toUpperCase()}`;
const utc = z.string().refine(s => Number.isFinite(Date.parse(s)) && new Date(Date.parse(s)).toISOString() === s);
const common = {
  schemaVersion: z.literal(1), mode: z.literal('di-agent-create-queue-pilot'), observedAt: utc,
  executionAuthorized: z.literal(false), modelStartRequested: z.literal(false), developmentResult: z.null(), rawDataIncluded: z.literal(false)
};
export const pilotReportSchema = z.discriminatedUnion('status', [
  z.strictObject({...common, status:z.literal('queued'), sessionRef:z.string().regex(/^PILOT-[a-f0-9]{32}$/), sessionCreated:z.literal(true), taskQueued:z.literal(true)}),
  z.strictObject({...common, status:z.literal('created-not-queued'), sessionRef:z.string().regex(/^PILOT-[a-f0-9]{32}$/), sessionCreated:z.literal(true), taskQueued:z.literal(false)}),
  z.strictObject({...common, status:z.literal('created-queue-unknown'), sessionRef:z.string().regex(/^PILOT-[a-f0-9]{32}$/), sessionCreated:z.literal(true), taskQueued:z.null()}),
  z.strictObject({...common, status:z.literal('creation-unknown'), sessionRef:z.null(), sessionCreated:z.null(), taskQueued:z.null()}),
  z.strictObject({...common, status:z.literal('blocked'), sessionRef:z.null(), sessionCreated:z.literal(false), taskQueued:z.literal(false)})
]);
export type PilotReport = z.infer<typeof pilotReportSchema>;
