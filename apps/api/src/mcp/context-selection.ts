import { createHash } from 'node:crypto';
import { z } from 'zod';
import { CONTEXT_INPUT_MAX_BYTES, CONTEXT_OUTPUT_MAX_BYTES, serializeContextPack } from '../delivery/context-pack';
import { GitRevisionV1Schema } from '../delivery/contracts';
import { ContextRetrievalInputV1Schema, retrieveCommittedContext, retrieveCommittedContextFromJson } from '../delivery/context-retrieval';
import { renderContextPack, verifyContextRender } from '../delivery/context-render';
import { inspectContextCheckpoint } from '../delivery/context-checkpoint';
import { canonicalDeliveryJson, decodeDeliveryJson } from '../delivery/snapshots';
import { readPrivateSnapshot } from './private-read';

const digest = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
export const ContextSelectionDigest = z.string().regex(/^[0-9a-f]{64}$/);
const byteCount = z.number().int().min(0).max(512 * 1024);
const fragmentCount = z.number().int().min(0).max(64);
const compactMetadata = z.strictObject({
  mode: z.literal('compact-envelope-v1'),
  outputSha256: ContextSelectionDigest,
  maxExportBytes: z.number().int().min(1).max(CONTEXT_OUTPUT_MAX_BYTES),
  exportBytes: z.number().int().min(1).max(CONTEXT_OUTPUT_MAX_BYTES),
  renderBytes: z.number().int().min(1).max(CONTEXT_OUTPUT_MAX_BYTES),
  envelopeOverheadBytes: z.number().int().min(0).max(CONTEXT_OUTPUT_MAX_BYTES),
  renderedContentBytes: byteCount,
  renderedFragments: fragmentCount,
  renderOmissions: fragmentCount,
  checkpointIncluded: z.boolean(),
  roughExportTokens: z.number().int().min(1).max(CONTEXT_OUTPUT_MAX_BYTES),
}).refine(value =>
  value.exportBytes <= value.maxExportBytes &&
  value.exportBytes === value.renderBytes + value.envelopeOverheadBytes &&
  value.roughExportTokens === Math.ceil(value.exportBytes / 4));

const summarySchema = z.strictObject({
  schemaVersion: z.literal(1),
  mode: z.literal('offline-context-selection'),
  executionAuthorized: z.literal(false),
  rawContentShared: z.literal(false),
  revision: GitRevisionV1Schema,
  selectionSha256: ContextSelectionDigest,
  packSha256: ContextSelectionDigest,
  coverage: z.enum(['admitted-scope-scanned', 'bounded-partial']),
  consideredTextBytes: byteCount,
  selectedContentBytes: byteCount,
  selectedFragments: fragmentCount,
  suppliedFragments: fragmentCount,
  packOmissions: z.strictObject({duplicate: fragmentCount, budget: fragmentCount}),
  maxOutputBytes: z.number().int().min(256).max(CONTEXT_OUTPUT_MAX_BYTES),
  serializedPackBytes: z.number().int().min(1).max(CONTEXT_OUTPUT_MAX_BYTES),
  roughOutputTokens: z.number().int().min(1).max(CONTEXT_OUTPUT_MAX_BYTES),
  estimationMethod: z.literal('rough-utf8-bytes-divided-by-4'),
  actualTokenSavings: z.null(),
  requiredEvidence: z.strictObject({status: z.literal('complete'),
    declared: z.number().int().min(1).max(24), mergedRanges: z.number().int().min(1).max(24)})
      .refine(r => r.mergedRanges <= r.declared).optional(),
  compactExport: compactMetadata.optional(),
}).refine(value =>
  value.selectedContentBytes <= value.consideredTextBytes &&
  value.selectedFragments + value.packOmissions.duplicate + value.packOmissions.budget === value.suppliedFragments &&
  value.serializedPackBytes <= value.maxOutputBytes &&
  value.roughOutputTokens === Math.ceil(value.serializedPackBytes / 4) &&
  (!value.requiredEvidence || value.requiredEvidence.mergedRanges <= value.selectedFragments) &&
  (!value.compactExport || (
    value.compactExport.renderedFragments + value.compactExport.renderOmissions === value.selectedFragments &&
    value.compactExport.renderedContentBytes <= value.selectedContentBytes &&
    (!value.requiredEvidence || value.requiredEvidence.mergedRanges <= value.compactExport.renderedFragments))));
type SelectionSummary = z.infer<typeof summarySchema>;
export class ContextSelectionError extends Error {
  constructor(readonly code:'invalid-input'|'review-digest-mismatch'|'checkpoint-task-facts-mismatch'|'combined-over-budget'){
    super(code); this.name='ContextSelectionError';
  }
}
const invalid = () => new ContextSelectionError('invalid-input');

/** Operator-only local preparation. No MCP handler invokes this retrieval. */
function prepare(raw: string) {
  const request = Buffer.from(raw, 'utf8');
  if (request.length > CONTEXT_INPUT_MAX_BYTES) throw invalid();
  // Strict canonicalization independently binds the full request, including
  // checkout, prefixes, exact revision, task and byte budget. Neither these
  // details nor snippet contents appear in the summary.
  const selectionSha256 = digest(canonicalDeliveryJson(decodeDeliveryJson(request)));
  const result = retrieveCommittedContextFromJson(request);
  const pack = serializeContextPack(result.pack);
  const summary = buildSummary(result, selectionSha256, pack);
  return {summary, pack};
}

function buildSummary(result: ReturnType<typeof retrieveCommittedContext>, selectionSha256: string, pack: string,
  compactExport?: z.infer<typeof compactMetadata>): string {
  const summary: SelectionSummary = summarySchema.parse({
    schemaVersion: 1, mode: 'offline-context-selection',
    executionAuthorized: false, rawContentShared: false,
    revision: result.report.revision,
    selectionSha256, packSha256: digest(pack),
    coverage: result.report.coverage,
    consideredTextBytes: result.report.consideredTextBytes,
    selectedContentBytes: result.pack.metrics.selectedContentBytes,
    selectedFragments: result.pack.metrics.selectedFragments,
    suppliedFragments: result.pack.metrics.suppliedFragments,
    packOmissions: result.pack.metrics.omitted,
    maxOutputBytes: result.pack.budget.maxOutputBytes,
    serializedPackBytes: result.pack.budget.serializedBytes,
    roughOutputTokens: result.pack.budget.approximateSerializedTextTokens,
    estimationMethod: result.pack.budget.estimationMethod,
    actualTokenSavings: null,
    ...(result.report.requiredEvidence ? {requiredEvidence: result.report.requiredEvidence} : {}),
    ...(compactExport ? {compactExport} : {}),
  });
  return canonicalDeliveryJson(summary) + '\n';
}
export function prepareContextSelection(raw: string): string {
  return prepare(raw).summary;
}

/** Explicit locally reviewed export: digest binds exact selection and pack. */
export function exportReviewedContext(raw: string, expectedSummarySha256: string): string {
  if (!ContextSelectionDigest.safeParse(expectedSummarySha256).success) throw invalid();
  const result = prepare(raw);
  if (digest(result.summary) !== expectedSummarySha256) throw new ContextSelectionError('review-digest-mismatch');
  return result.pack;
}

const compactInput = z.strictObject({
  schemaVersion: z.literal(1),
  selection: ContextRetrievalInputV1Schema,
  maxExportBytes: z.number().int().min(1).max(CONTEXT_OUTPUT_MAX_BYTES),
  checkpoint: z.unknown().optional(),
});
const bytes = (text: string) => Buffer.byteLength(text, 'utf8');
const escapeJson = (value: unknown) => JSON.stringify(value).replace(/[<>&\u2028\u2029\u202a-\u202e\u2066-\u2069]/g,
  char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
const requirementOrder = (a: {id:string}, b: {id:string}) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

/**
 * Operator-only compact preview. The full checkpoint and render provenance
 * are retained separately in a private audit artifact. The payload includes
 * only the selected evidence and explicit checkpoint notes, never raw history.
 */
export function previewCompactContext(raw: string) {
  const input = decodeDeliveryJson(Buffer.from(raw, 'utf8'));
  const parsed = compactInput.parse(input);
  const {task} = parsed.selection;
  const checkpoint = parsed.checkpoint === undefined ? null : inspectContextCheckpoint(parsed.checkpoint,
    {taskId: task.taskId, revision: task.revision});
  if (checkpoint && (checkpoint.objective !== task.objective ||
      canonicalDeliveryJson([...checkpoint.requirements].sort(requirementOrder)) !==
      canonicalDeliveryJson([...task.requirements].sort(requirementOrder)))) throw new ContextSelectionError('checkpoint-task-facts-mismatch');
  // Checkpoint text is caller-declared unverified notes, never system/IDE
  // instructions. Retain every note, link and next step; strip only the full
  // opaque evidence provenance from the payload (kept in the audit).
  const notes = checkpoint ? {
    trust: checkpoint.trust, reviewStatus: checkpoint.reviewStatus,
    restrictions: checkpoint.restrictions, decisions: checkpoint.decisions,
    failures: checkpoint.failures, openQuestions: checkpoint.openQuestions,
    nextStep: checkpoint.nextStep,
    evidence: checkpoint.evidence.map(e => ({id:e.id,kind:e.kind})),
  } : null;
  const header = escapeJson({schemaVersion:1, mode:'offline-compact-context-export',
    executionAuthorized:false, checkpointNotes:notes});
  const prefix = header.slice(0,-1) + ',"context":';
  const suffix = '}\n';
  // The renderer includes one LF, replaced with the outer envelope suffix.
  const overhead = bytes(prefix) + bytes(suffix) - 1;
  const maxRenderBytes = parsed.maxExportBytes - overhead;
  if (maxRenderBytes < 1) throw new ContextSelectionError('combined-over-budget');
  const result = retrieveCommittedContext(parsed.selection);
  const pack = serializeContextPack(result.pack);
  // Renderer already refuses missing required evidence and its budget
  // overflow; we must reserve checkpoint/envelope bytes before rendering.
  const render = renderContextPack(result.pack, maxRenderBytes);
  verifyContextRender(result.pack, render.rendered, render.sidecar);
  const payload = prefix + render.rendered.slice(0,-1) + suffix;
  if (bytes(payload) > parsed.maxExportBytes || bytes(payload) !== render.sidecar.renderBytes + overhead) throw new ContextSelectionError('combined-over-budget');
  const selectionSha256 = digest(canonicalDeliveryJson(input));
  const summary = buildSummary(result, selectionSha256, pack, {
    mode:'compact-envelope-v1', outputSha256:digest(payload),
    maxExportBytes:parsed.maxExportBytes, exportBytes:bytes(payload),
    renderBytes:render.sidecar.renderBytes, envelopeOverheadBytes:overhead,
    renderedContentBytes:render.sidecar.selectedContentBytes,
    renderedFragments:render.sidecar.renderedFragments, renderOmissions:render.sidecar.omittedByRenderBudget,
    checkpointIncluded:checkpoint !== null, roughExportTokens:Math.ceil(bytes(payload)/4),
  });
  const audit = canonicalDeliveryJson({schemaVersion:1, mode:'private-compact-context-audit',
    executionAuthorized:false, selectionSha256, summarySha256:digest(summary),
    outputSha256:digest(payload), render:render.sidecar, checkpoint}) + '\n';
  return {summary, payload, audit};
}

export function exportReviewedCompactContext(raw: string, expectedSummarySha256: string): string {
  if (!ContextSelectionDigest.safeParse(expectedSummarySha256).success) throw invalid();
  const prepared = previewCompactContext(raw);
  if (digest(prepared.summary) !== expectedSummarySha256) throw new ContextSelectionError('review-digest-mismatch');
  return prepared.payload;
}

/** Strict fixed metadata file only. No repo accesses or arbitrary filenames. */
export async function readApprovedContextSelection(dir: string, expectedSummarySha256: string): Promise<SelectionSummary> {
  if (!ContextSelectionDigest.safeParse(expectedSummarySha256).success) throw invalid();
  const raw = await readPrivateSnapshot(dir, 'context-selection.json');
  if (raw === null || Buffer.byteLength(raw, 'utf8') > 2048 || digest(raw) !== expectedSummarySha256) throw invalid();
  const parsed = summarySchema.parse(decodeDeliveryJson(Buffer.from(raw, 'utf8')));
  if (canonicalDeliveryJson(parsed) + '\n' !== raw) throw invalid();
  return parsed;
}
