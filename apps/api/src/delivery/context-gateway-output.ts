import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { sha256 } from './contracts';
import {
  CONTEXT_GATEWAY_LIMITS, ContextGatewayError, isContextGatewayFragmentAllowed,
  type ContextGatewayErrorCode,
} from './context-gateway';
import { canonicalDeliveryJson, decodeDeliveryJson, deliveryDigest } from './snapshots';

export const CONTEXT_GATEWAY_OUTPUT_LIMITS = Object.freeze({
  maxCaptureStreamBytes: CONTEXT_GATEWAY_LIMITS.maxFileBytes,
  maxStructuredBytes: CONTEXT_GATEWAY_LIMITS.maxFileBytes,
  maxResponseBytes: CONTEXT_GATEWAY_LIMITS.maxResponseBytes,
  minResponseBytes: CONTEXT_GATEWAY_LIMITS.minResponseBytes,
  maxLineChars: 256,
  maxFieldChars: 512,
  maxNameChars: 256,
  maxLocationChars: 256,
  maxStreamLines: 50_000,
  maxFragmentGroupsPerStream: 3,
  maxCaptures: 32,
  maxCursorStates: 128,
  cursorTtlMs: 60_000,
});

export const OUTPUT_PARTIAL_REASONS = ['budget', 'result-limit', 'view-truncated', 'source-truncated'] as const;
export const OUTPUT_BLOCKED_REASONS = [
  'invalid-request', 'invalid-capture', 'unsafe-content', 'limit-exceeded',
  'budget-too-small', 'cursor-invalid', 'cursor-stale',
] as const;
export const OUTPUT_UNAVAILABLE_REASONS = [
  'context-unavailable', 'capture-unavailable', 'original-unavailable', 'operation-unavailable',
] as const;
export type OutputPartialReason = typeof OUTPUT_PARTIAL_REASONS[number];
export type OutputBlockedReason = typeof OUTPUT_BLOCKED_REASONS[number];
export type OutputUnavailableReason = typeof OUTPUT_UNAVAILABLE_REASONS[number];

const OUTPUT_KINDS = ['test', 'build', 'lint', 'git', 'generic'] as const;
const OUTPUT_FORMATS = ['junit', 'tap', 'json-runner', 'gate', 'generic'] as const;
const OUTPUT_STREAMS = ['stdout', 'stderr'] as const;
const fail = (code: ContextGatewayErrorCode): never => { throw new ContextGatewayError(code); };
const byteLength = (text: string) => Buffer.byteLength(text, 'utf8');
function codePointLength(text: string): number {
  let count = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const low = text.charCodeAt(index + 1);
      if (low >= 0xdc00 && low <= 0xdfff) index++;
    }
    count++;
  }
  return count;
}
const textSha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const opaque = (prefix: string) => z.string().regex(new RegExp(`^${prefix}-[A-Z0-9][A-Z0-9_-]{0,62}$`));
const contextRefSchema = opaque('CTX');
const outputRefSchema = opaque('OUT');
const scopeIdSchema = opaque('SCOPE');
const cursorSchema = z.string().regex(/^CUR-[A-Za-z0-9_-]{16,256}$/);
const lineNumber = z.number().int().min(1).max(1_000_000);
const byteCount = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const int32 = z.number().int().min(-2147483648).max(2147483647);
const signalSchema = z.string().min(1).max(64).refine(value => /^[A-Z0-9_+-]+$/.test(value));
const kindSchema = z.enum(OUTPUT_KINDS);
const streamSchema = z.enum(OUTPUT_STREAMS);
const utcSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  .refine(value => Number.isFinite(Date.parse(value)) && new Date(Date.parse(value)).toISOString() === value);
const boundedInputText = (maxChars: number) => z.string().min(1).max(maxChars);
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const budgetSchema = z.strictObject({
  maxResponseBytes: z.number().int()
    .min(CONTEXT_GATEWAY_OUTPUT_LIMITS.minResponseBytes)
    .max(CONTEXT_GATEWAY_OUTPUT_LIMITS.maxResponseBytes),
});

export const ContextGatewayOutputRequestV1Schema = z.strictObject({
  schemaVersion: z.literal(1),
  contextRef: contextRefSchema,
  operation: z.literal('output'),
  outputRef: outputRefSchema,
  kind: kindSchema,
  budget: budgetSchema,
  cursor: cursorSchema.optional(),
});
export type ContextGatewayOutputRequestV1 = z.infer<typeof ContextGatewayOutputRequestV1Schema>;

const summaryInputSchema = z.strictObject({
  total: byteCount,
  passed: byteCount,
  failed: byteCount,
  skipped: byteCount,
  warnings: byteCount.optional(),
  durationMs: byteCount.optional(),
}).refine(summary => summary.passed + summary.failed + summary.skipped <= summary.total);

const failureInputSchema = z.strictObject({
  name: boundedInputText(4096),
  location: boundedInputText(4096).optional(),
  expected: boundedInputText(4096).optional(),
  actual: boundedInputText(4096).optional(),
  message: boundedInputText(4096).optional(),
  stream: streamSchema.optional(),
  line: lineNumber.optional(),
}).refine(failure => (failure.stream === undefined) === (failure.line === undefined));

const gateInputSchema = z.strictObject({
  name: boundedInputText(1024),
  status: z.enum(['pass', 'fail', 'unknown']),
  detail: boundedInputText(4096).optional(),
});

const structuredInputSchema = z.strictObject({
  format: z.enum(OUTPUT_FORMATS),
  summary: summaryInputSchema.optional(),
  failures: z.array(failureInputSchema).max(256).optional(),
  warnings: z.array(boundedInputText(4096)).max(64).optional(),
  gates: z.array(gateInputSchema).max(64).optional(),
});

const originalInputSchema = z.discriminatedUnion('retained', [
  z.strictObject({ retained: z.literal(false) }),
  z.strictObject({
    retained: z.literal(true),
    contextRef: contextRefSchema,
    outputRef: outputRefSchema,
    scopeId: scopeIdSchema,
    digest: sha256,
    expiresAt: utcSchema,
  }),
]);

export const ContextGatewayOutputCaptureV1Schema = z.strictObject({
  contextRef: contextRefSchema,
  outputRef: outputRefSchema,
  kind: kindSchema,
  exitCode: int32.nullable(),
  signal: signalSchema.nullable(),
  timedOut: z.boolean(),
  cancelled: z.boolean(),
  resultUnknown: z.boolean(),
  stdout: z.string().max(CONTEXT_GATEWAY_OUTPUT_LIMITS.maxCaptureStreamBytes),
  stderr: z.string().max(CONTEXT_GATEWAY_OUTPUT_LIMITS.maxCaptureStreamBytes),
  truncated: z.strictObject({ stdout: z.boolean(), stderr: z.boolean() }),
  structured: structuredInputSchema.optional(),
  original: originalInputSchema,
});
export type ContextGatewayOutputCaptureV1 = z.infer<typeof ContextGatewayOutputCaptureV1Schema>;

export function contextGatewayOutputCaptureDigest(capture: ContextGatewayOutputCaptureV1): string {
  const structured = capture.structured ?? null;
  const structuredCanonical = structured === null ? null : canonicalDeliveryJson(structured);
  return deliveryDigest('evidence', {
    contextGatewayOutputCapture: {
      contextRef: capture.contextRef,
      outputRef: capture.outputRef,
      kind: capture.kind,
      exitCode: capture.exitCode,
      signal: capture.signal,
      timedOut: capture.timedOut,
      cancelled: capture.cancelled,
      resultUnknown: capture.resultUnknown,
      stdoutSha256: textSha256(capture.stdout),
      stdoutBytes: byteLength(capture.stdout),
      stderrSha256: textSha256(capture.stderr),
      stderrBytes: byteLength(capture.stderr),
      truncated: { stdout: capture.truncated.stdout, stderr: capture.truncated.stderr },
      structuredSha256: structuredCanonical === null ? null : textSha256(structuredCanonical),
    },
  });
}

const MAX_VIEW_TEXT = CONTEXT_GATEWAY_OUTPUT_LIMITS.maxFieldChars + 32;
const MAX_LINE_VIEW = CONTEXT_GATEWAY_OUTPUT_LIMITS.maxLineChars + 32;
const displayText = (limit: number, minChars = 0) => z.string().min(minChars).refine(value =>
  codePointLength(value) <= limit &&
  byteLength(value) <= CONTEXT_GATEWAY_LIMITS.maxFileBytes &&
  isContextGatewayFragmentAllowed(value, CONTEXT_GATEWAY_LIMITS.maxFileBytes));
const displayName = displayText(MAX_VIEW_TEXT, 1);

const outputSummarySchema = z.strictObject({
  total: byteCount,
  passed: byteCount,
  failed: byteCount,
  skipped: byteCount,
  warnings: byteCount.nullable(),
  durationMs: byteCount.nullable(),
});
const outputVerdictSchema = z.strictObject({
  status: z.enum(['pass', 'fail', 'unknown']),
  exitCode: int32.nullable(),
  signal: signalSchema.nullable(),
  timedOut: z.boolean(),
  cancelled: z.boolean(),
  resultUnknown: z.boolean(),
  reasons: z.array(z.string().regex(/^[a-z0-9-]{1,64}$/)).max(16)
    .refine(reasons => new Set(reasons).size === reasons.length),
});
const outputFailureSchema = z.strictObject({
  name: displayName,
  location: displayText(MAX_VIEW_TEXT).nullable(),
  expected: displayText(MAX_VIEW_TEXT).nullable(),
  actual: displayText(MAX_VIEW_TEXT).nullable(),
  message: displayText(MAX_VIEW_TEXT).nullable(),
  stream: streamSchema.nullable(),
  line: lineNumber.nullable(),
  truncated: z.boolean(),
}).refine(failure => (failure.stream === null) === (failure.line === null));
const outputWarningSchema = z.strictObject({
  text: displayText(MAX_VIEW_TEXT),
  truncated: z.boolean(),
});
const outputGateSchema = z.strictObject({
  name: displayName,
  status: z.enum(['pass', 'fail', 'unknown']),
  detail: displayText(MAX_VIEW_TEXT).nullable(),
  truncated: z.boolean(),
});
const outputEvidenceSchema = z.strictObject({
  stream: streamSchema,
  startLine: lineNumber,
  endLine: lineNumber,
  count: lineNumber,
  text: displayText(MAX_LINE_VIEW, 1),
  truncated: z.boolean(),
  role: z.enum(['failure-line', 'tap-not-ok', 'first-fragment', 'last-fragment']),
  required: z.boolean(),
}).refine(evidence => evidence.endLine >= evidence.startLine &&
  evidence.count === evidence.endLine - evidence.startLine + 1);
const outputTruncationSchema = z.strictObject({
  sourceTruncated: z.strictObject({ stdout: z.boolean(), stderr: z.boolean() }),
  stdoutLines: byteCount,
  stderrLines: byteCount,
  stdoutBytes: byteCount,
  stderrBytes: byteCount,
  viewOmittedGroups: byteCount,
  viewOmittedLines: byteCount,
  lineLimitChars: z.literal(CONTEXT_GATEWAY_OUTPUT_LIMITS.maxLineChars),
  fragmentLimitPerStream: z.literal(CONTEXT_GATEWAY_OUTPUT_LIMITS.maxFragmentGroupsPerStream),
});
const outputRunnerSchema = z.strictObject({
  format: z.enum(OUTPUT_FORMATS),
  summary: outputSummarySchema.nullable(),
});
const outputItemSchema = z.strictObject({
  outputRef: outputRefSchema,
  kind: kindSchema,
  verdict: outputVerdictSchema,
  summary: displayText(MAX_VIEW_TEXT, 1),
  truncation: outputTruncationSchema,
  runner: outputRunnerSchema.nullable(),
  failures: z.array(outputFailureSchema).max(256),
  warnings: z.array(outputWarningSchema).max(64),
  gates: z.array(outputGateSchema).max(64),
  evidence: z.array(outputEvidenceSchema).max(512),
  trust: z.literal('untrusted-data'),
});
export type ContextGatewayOutputFailure = z.infer<typeof outputFailureSchema>;
export type ContextGatewayOutputWarning = z.infer<typeof outputWarningSchema>;
export type ContextGatewayOutputGate = z.infer<typeof outputGateSchema>;
export type ContextGatewayOutputEvidence = z.infer<typeof outputEvidenceSchema>;
export type ContextGatewayOutputItem = z.infer<typeof outputItemSchema>;

export const ContextGatewayOutputOriginalSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('available'),
    originalRef: opaque('ORIG'),
    digest: sha256,
    scopeId: scopeIdSchema,
  }),
  z.strictObject({ status: z.literal('original-unavailable') }),
]);
export type ContextGatewayOutputOriginal = z.infer<typeof ContextGatewayOutputOriginalSchema>;

const outputSourceSchema = z.strictObject({
  contextRef: contextRefSchema,
  outputRef: outputRefSchema,
  kind: kindSchema,
  captureDigest: sha256.nullable(),
});
type OutputSource = z.infer<typeof outputSourceSchema>;

const outputMetricsSchema = z.strictObject({
  sourceBytes: byteCount,
  structuredBytes: byteCount,
  compactedBytes: byteCount,
  responseBytes: z.number().int().min(1).max(CONTEXT_GATEWAY_OUTPUT_LIMITS.maxResponseBytes),
  estimatedInputTokensBefore: byteCount,
  estimatedInputTokensAfter: byteCount,
  estimationMethod: z.literal('heuristic-utf8-bytes-div-4-v1'),
  realSavingsClaimed: z.literal(false),
});

const okCompletenessSchema = z.strictObject({
  complete: z.literal(true),
  omittedCount: z.literal(0),
  reason: z.null(),
});
const partialCompletenessSchema = z.strictObject({
  complete: z.literal(false),
  omittedCount: byteCount.nullable(),
  reason: z.enum(OUTPUT_PARTIAL_REASONS),
});
const blockedCompletenessSchema = z.strictObject({
  complete: z.literal(false),
  omittedCount: z.null(),
  reason: z.enum(OUTPUT_BLOCKED_REASONS),
});
const unavailableCompletenessSchema = z.strictObject({
  complete: z.literal(false),
  omittedCount: z.null(),
  reason: z.enum(OUTPUT_UNAVAILABLE_REASONS),
});
const responseDataSchema = z.strictObject({ items: z.tuple([outputItemSchema]) });
const emptyDataSchema = z.strictObject({ items: z.tuple([]) });
const responseCommon = {
  schemaVersion: z.literal(1),
  operation: z.literal('output'),
  metrics: outputMetricsSchema,
  executionAuthorized: z.literal(false),
  networkAuthorized: z.literal(false),
};
function responseVariants() {
  const ok = z.strictObject({
    ...responseCommon,
    status: z.literal('ok'),
    source: outputSourceSchema,
    completeness: okCompletenessSchema,
    data: responseDataSchema,
    original: ContextGatewayOutputOriginalSchema,
    nextCursor: z.null(),
  });
  const partial = z.strictObject({
    ...responseCommon,
    status: z.literal('partial'),
    source: outputSourceSchema,
    completeness: partialCompletenessSchema,
    data: responseDataSchema,
    original: ContextGatewayOutputOriginalSchema,
    nextCursor: cursorSchema.nullable(),
  }).refine(response => response.completeness.omittedCount === null
    ? (response.completeness.reason === 'source-truncated' ||
       response.completeness.reason === 'view-truncated') && response.nextCursor === null
    : response.nextCursor !== null);
  const blocked = z.strictObject({
    ...responseCommon,
    status: z.literal('blocked'),
    source: outputSourceSchema.nullable(),
    completeness: blockedCompletenessSchema,
    data: emptyDataSchema,
    original: ContextGatewayOutputOriginalSchema.nullable(),
    nextCursor: z.null(),
  });
  const unavailable = z.strictObject({
    ...responseCommon,
    status: z.literal('unavailable'),
    source: outputSourceSchema.nullable(),
    completeness: unavailableCompletenessSchema,
    data: emptyDataSchema,
    original: ContextGatewayOutputOriginalSchema.nullable(),
    nextCursor: z.null(),
  }).refine(response => response.completeness.reason !== 'context-unavailable' ||
    (response.source === null && response.original === null));
  return z.discriminatedUnion('status', [ok, partial, blocked, unavailable]);
}
export const ContextGatewayOutputCompactionResponseV1Schema = responseVariants();
export type ContextGatewayOutputCompactionResponseV1 = z.infer<typeof ContextGatewayOutputCompactionResponseV1Schema>;

type OutputResponseDraft = {
  schemaVersion: 1;
  operation: 'output';
  status: 'ok' | 'partial' | 'blocked' | 'unavailable';
  source: OutputSource | null;
  completeness: { complete: boolean; omittedCount: number | null; reason: string | null };
  data: { items: ContextGatewayOutputItem[] };
  original: ContextGatewayOutputOriginal | null;
  metrics: { sourceBytes: number; structuredBytes: number };
  executionAuthorized: false;
  networkAuthorized: false;
  nextCursor: string | null;
};

function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

function safeCopy(value: unknown, code: ContextGatewayErrorCode): unknown {
  try {
    return decodeDeliveryJson(Buffer.from(canonicalDeliveryJson(value), 'utf8'));
  } catch {
    return fail(code);
  }
}

/** Seal an output response with exact canonical accounting and hard budget.
 * Token fields are explicitly labelled heuristic estimates, not billed tokens
 * and not a measured savings claim. */
export function sealContextGatewayOutputResponse(
  draft: OutputResponseDraft, maxAllowedBytes?: number,
): Readonly<ContextGatewayOutputCompactionResponseV1> {
  const limit = maxAllowedBytes ?? CONTEXT_GATEWAY_OUTPUT_LIMITS.maxResponseBytes;
  if (!Number.isSafeInteger(limit) ||
      limit < CONTEXT_GATEWAY_OUTPUT_LIMITS.minResponseBytes ||
      limit > CONTEXT_GATEWAY_OUTPUT_LIMITS.maxResponseBytes) return fail('over-budget');
  const copied = safeCopy(draft, 'invalid-response');
  if (!isObject(copied) || !isObject(copied.metrics)) return fail('invalid-response');
  const sourceBytes = copied.metrics.sourceBytes;
  const structuredBytes = copied.metrics.structuredBytes;
  if (typeof sourceBytes !== 'number' || !Number.isSafeInteger(sourceBytes) || sourceBytes < 0 ||
      typeof structuredBytes !== 'number' || !Number.isSafeInteger(structuredBytes) || structuredBytes < 0)
    return fail('invalid-response');
  const data = copied.data;
  let compactedBytes: number;
  try { compactedBytes = byteLength(canonicalDeliveryJson(data)); }
  catch { return fail('invalid-response'); }
  if (!Number.isSafeInteger(compactedBytes) || compactedBytes < 0) return fail('invalid-response');
  const estimatedInputTokensBefore = Math.ceil((sourceBytes + structuredBytes) / 4);
  const estimatedInputTokensAfter = Math.ceil(compactedBytes / 4);
  let responseBytes = limit;
  for (let attempt = 0; attempt < 10; attempt++) {
    if (responseBytes < 1 || responseBytes > CONTEXT_GATEWAY_OUTPUT_LIMITS.maxResponseBytes)
      return fail('over-budget');
    const candidate = {
      ...copied,
      metrics: {
        sourceBytes,
        structuredBytes,
        compactedBytes,
        responseBytes,
        estimatedInputTokensBefore,
        estimatedInputTokensAfter,
        estimationMethod: 'heuristic-utf8-bytes-div-4-v1',
        realSavingsClaimed: false,
      },
    };
    const checked = ContextGatewayOutputCompactionResponseV1Schema.safeParse(candidate);
    if (!checked.success) return fail('invalid-response');
    let text: string;
    try { text = canonicalDeliveryJson(checked.data) + '\n'; }
    catch { return fail('invalid-response'); }
    const size = byteLength(text);
    if (size > limit || size > CONTEXT_GATEWAY_OUTPUT_LIMITS.maxResponseBytes) return fail('over-budget');
    if (size === responseBytes) {
      const final = ContextGatewayOutputCompactionResponseV1Schema.safeParse({
        ...checked.data,
        metrics: { ...checked.data.metrics, responseBytes: size },
      });
      if (!final.success) return fail('invalid-response');
      return freeze(final.data);
    }
    responseBytes = size;
  }
  return fail('invalid-response');
}

export function serializeContextGatewayOutputResponse(input: unknown, maxBytes?: number): string {
  const copied = safeCopy(input, 'invalid-response');
  const parsed = ContextGatewayOutputCompactionResponseV1Schema.safeParse(copied);
  if (!parsed.success) return fail('invalid-response');
  const response = parsed.data;
  let compactedBytes: number;
  try { compactedBytes = byteLength(canonicalDeliveryJson(response.data)); }
  catch { return fail('invalid-response'); }
  if (compactedBytes !== response.metrics.compactedBytes ||
      response.metrics.estimatedInputTokensBefore !==
        Math.ceil((response.metrics.sourceBytes + response.metrics.structuredBytes) / 4) ||
      response.metrics.estimatedInputTokensAfter !== Math.ceil(compactedBytes / 4))
    return fail('invalid-response');
  let text: string;
  try { text = canonicalDeliveryJson(response) + '\n'; }
  catch { return fail('invalid-response'); }
  const size = byteLength(text);
  if (size !== response.metrics.responseBytes ||
      size > CONTEXT_GATEWAY_OUTPUT_LIMITS.maxResponseBytes ||
      (maxBytes !== undefined && size > maxBytes)) return fail('over-budget');
  return text;
}

export function contextGatewayOutputResponseDigest(response: unknown): string {
  const text = serializeContextGatewayOutputResponse(response);
  return deliveryDigest('evidence', { contextGatewayOutputResponse: text });
}

export function parseContextGatewayOutputRequestFromJson(bytes: Uint8Array): ContextGatewayOutputRequestV1 {
  let decoded: unknown;
  try { decoded = decodeDeliveryJson(bytes); } catch { return fail('invalid-input'); }
  const parsed = ContextGatewayOutputRequestV1Schema.safeParse(decoded);
  if (!parsed.success) return fail('invalid-input');
  return parsed.data;
}

function stripAnsi(input: string): string {
  if (input.indexOf('\u001b') < 0) return input;
  const chunks: string[] = [];
  let runStart = 0;
  let index = 0;
  const flush = (end: number) => {
    if (end > runStart) chunks.push(input.slice(runStart, end));
  };
  while (index < input.length) {
    if (input.charCodeAt(index) !== 0x1b) { index++; continue; }
    flush(index);
    const next = input.charCodeAt(index + 1);
    if (next === 0x5b) {
      index += 2;
      while (index < input.length) {
        const code = input.charCodeAt(index);
        index++;
        if (code >= 0x40 && code <= 0x7e) break;
      }
    } else if (next === 0x5d || next === 0x50 || next === 0x5f || next === 0x5e || next === 0x58) {
      index += 2;
      while (index < input.length) {
        const code = input.charCodeAt(index);
        if (code === 0x07) { index++; break; }
        if (code === 0x1b && input.charCodeAt(index + 1) === 0x5c) { index += 2; break; }
        index++;
      }
    } else if (next >= 0x40 && next <= 0x7e) {
      index += 2;
    } else {
      index += 1;
    }
    runStart = index;
  }
  flush(input.length);
  return chunks.join('');
}

function normalizeLineBreaks(text: string): string {
  return text.indexOf('\r') < 0 ? text : text.replace(/\r\n?/g, '\n');
}

function splitLogLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines: string[] = [];
  let start = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code === 13) {
      lines.push(text.slice(start, index));
      if (text.charCodeAt(index + 1) === 10) index++;
      start = index + 1;
    } else if (code === 10) {
      lines.push(text.slice(start, index));
      start = index + 1;
    }
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

function truncateByCodePoints(text: string, maxCodePoints: number): { text: string; truncated: boolean } {
  if (text.length <= maxCodePoints) return { text, truncated: false };
  let count = 0;
  let index = 0;
  while (index < text.length) {
    const code = text.charCodeAt(index);
    const wide = code >= 0xd800 && code <= 0xdbff &&
      index + 1 < text.length && text.charCodeAt(index + 1) >= 0xdc00 && text.charCodeAt(index + 1) <= 0xdfff;
    index += wide ? 2 : 1;
    count++;
    if (count === maxCodePoints) break;
  }
  if (index >= text.length) return { text, truncated: false };
  return { text: `${text.slice(0, index)} [truncated]`, truncated: true };
}

function displayField(raw: string, maxChars: number): { text: string; truncated: boolean } {
  const sanitized = normalizeLineBreaks(stripAnsi(raw));
  return truncateByCodePoints(sanitized, maxChars);
}

function safeStructuredText(raw: string): boolean {
  if (byteLength(raw) > CONTEXT_GATEWAY_LIMITS.maxFileBytes) return false;
  const sanitized = normalizeLineBreaks(stripAnsi(raw));
  return byteLength(sanitized) <= CONTEXT_GATEWAY_LIMITS.maxFileBytes &&
    isContextGatewayFragmentAllowed(sanitized, CONTEXT_GATEWAY_LIMITS.maxFileBytes);
}

function scanStructuredInput(structured: ContextGatewayOutputCaptureV1['structured']): boolean {
  if (!structured) return true;
  for (const failure of structured.failures ?? []) {
    for (const value of [failure.name, failure.location, failure.expected, failure.actual, failure.message]) {
      if (value !== undefined && !safeStructuredText(value)) return false;
    }
  }
  for (const warning of structured.warnings ?? []) {
    if (!safeStructuredText(warning)) return false;
  }
  for (const gate of structured.gates ?? []) {
    if (!safeStructuredText(gate.name) || (gate.detail !== undefined && !safeStructuredText(gate.detail)))
      return false;
  }
  return true;
}

type LineGroup = {
  stream: 'stdout' | 'stderr';
  startLine: number;
  endLine: number;
  count: number;
  raw: string;
  text: string;
  lineTruncated: boolean;
  tapNotOk: boolean;
  role: 'failure-line' | 'tap-not-ok' | null;
};
type PreparedStream = {
  stream: 'stdout' | 'stderr';
  bytes: number;
  lines: readonly string[];
  groups: LineGroup[];
  sourceTruncated: boolean;
};
function prepareStream(
  stream: 'stdout' | 'stderr', raw: string, sanitized: string, sourceTruncated: boolean,
): PreparedStream | null {
  const rawLines = splitLogLines(sanitized);
  if (rawLines.length > CONTEXT_GATEWAY_OUTPUT_LIMITS.maxStreamLines) return null;
  const groups: LineGroup[] = [];
  for (let index = 0; index < rawLines.length; index++) {
    const rawLine = rawLines[index];
    if (rawLine.length === 0) continue;
    const lineNo = index + 1;
    const tapNotOk = /^\s*not ok\b/.test(rawLine);
    const view = truncateByCodePoints(rawLine, CONTEXT_GATEWAY_OUTPUT_LIMITS.maxLineChars);
    const previous = groups[groups.length - 1];
    if (previous && previous.endLine === lineNo - 1 && previous.raw === rawLine &&
        previous.text === view.text && previous.lineTruncated === view.truncated) {
      previous.endLine = lineNo;
      previous.count++;
      if (tapNotOk) previous.tapNotOk = true;
    } else {
      groups.push({
        stream, startLine: lineNo, endLine: lineNo, count: 1, raw: rawLine, text: view.text,
        lineTruncated: view.truncated, tapNotOk, role: null,
      });
    }
  }
  return { stream, bytes: byteLength(raw), lines: rawLines, groups, sourceTruncated };
}

/** Prioritize the diagnostic cause next to an observed flat Node TAP failure.
 * This is a bounded evidence selection, not YAML parsing or a verified runner
 * summary. Unclosed/nested stanzas and oversized field blocks fall back to
 * existing partial log selection. All lines already passed the source scanner.
 */
function flatTapFailureStanza(lines: readonly string[], i: number): { end: number; chosen: number[] } | null {
  const match = /^not ok [1-9]\d{0,6} - (.+)$/.exec(lines[i]);
  if (!match || lines[i - 1] !== `# Subtest: ${match[1]}` || lines[i + 1] !== '  ---') return null;
  const limit = Math.min(lines.length, i + 2 + 64);
  let end = i + 2;
  while (end < limit && lines[end] !== '  ...' && /^ {2}/.test(lines[end])) end++;
  if (end === limit || lines[end] !== '  ...' || !lines.slice(i + 2, end).includes("  type: 'test'")) return null;
  const chosen: number[] = [];
  let active = false;
  for (let j = i + 2; j < end; j++) {
    const field = /^ {2}(error|expected|actual|code|name|operator|failureType):(?: |$)/.exec(lines[j]);
    if (field) { active = true; chosen.push(j + 1); }
    else if (active && /^ {4}/.test(lines[j])) chosen.push(j + 1);
    else active = false;
    if (chosen.length > 24) return null;
  }
  return { end, chosen };
}
function prioritizeFlatTapFailureDiagnostics(stream: PreparedStream): void {
  const lines = stream.lines;
  if (stream.stream !== 'stdout' || lines[0] !== 'TAP version 13') return;
  const required = new Set<number>();
  const maxRequiredLines = 128;
  for (let i = 2; i < lines.length && required.size < maxRequiredLines; i++) {
    const stanza = flatTapFailureStanza(lines, i);
    if (!stanza || required.size + stanza.chosen.length > maxRequiredLines) continue;
    for (const line of stanza.chosen) required.add(line);
    i = stanza.end;
  }
  // Groups contain identical adjacent source lines, retaining their original
  // line ranges; mark only groups that include a selected diagnostic line.
  for (const group of stream.groups) {
    if (group.role !== null) continue;
    for (const line of required) {
      if (group.startLine <= line && line <= group.endLine) { group.role = 'failure-line'; break; }
    }
  }
}

const validTapDuration = (line: string, prefix: string) => {
  if (!line.startsWith(prefix)) return false;
  const number = line.slice(prefix.length);
  return /^(?:0|[1-9]\d{0,8})(?:\.\d{1,9})?$/.test(number) && Number.isFinite(Number(number));
};

/** Native, deterministic projection of one explicitly supplied flat Node TAP
 * stream. Unlike a running test capture, this cannot observe a process exit
 * code, stderr or truncation upstream. A matching plan reports counts, never
 * acceptance. Unknown shape/unsafe/oversize abstains without echoing input. */
export function nativeTapSummary(input: Uint8Array) {
  const common = { schemaVersion: 1 as const, mode: 'native-tap-summary' as const,
    trust: 'caller-supplied-unverified' as const, processExitCode: null,
    executionAuthorized: false, networkAuthorized: false, modelCalls: 0,
    actualTokens: null, actualCost: null, taskAcceptance: null };
  const unavailable = (reason: 'unsupported-tap' | 'unsafe-content' | 'limit-exceeded') =>
    ({ ...common, status: 'unavailable' as const, reason, summary: null, failures: [] });
  if (input.byteLength > CONTEXT_GATEWAY_OUTPUT_LIMITS.maxCaptureStreamBytes) return unavailable('limit-exceeded');
  let raw: string;
  try { raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(input); }
  catch { return unavailable('unsafe-content'); }
  if (!isContextGatewayFragmentAllowed(raw, CONTEXT_GATEWAY_OUTPUT_LIMITS.maxCaptureStreamBytes)) return unavailable('unsafe-content');
  if (!raw.endsWith('\n') || /\r(?!\n)/.test(raw)) return unavailable('unsupported-tap');
  const lines = splitLogLines(normalizeLineBreaks(raw));
  if (lines[0] !== 'TAP version 13' || lines.length < 16 || lines.length > CONTEXT_GATEWAY_OUTPUT_LIMITS.maxStreamLines) return unavailable('unsupported-tap');
  const footer = lines.slice(-9);
  const countText = /^1\.\.([1-9]\d{0,3})$/.exec(footer[0]);
  if (!countText) return unavailable('unsupported-tap');
  const count = Number(countText[1]);
  if (count > 4096) return unavailable('limit-exceeded');
  const failures: { line: number; name: string; diagnostic: [number, string][] }[] = [];
  let at = 1, selected = 0;
  for (let n = 1; n <= count; n++) {
    if (at + 5 >= lines.length - 9 || !lines[at].startsWith('# Subtest: ')) return unavailable('unsupported-tap');
    const name = lines[at].slice(11);
    if (!name || codePointLength(name) > 256 || /#\s*(?:skip|todo)\b/i.test(name) ||
      lines[at + 2] !== '  ---' || !validTapDuration(lines[at + 3], '  duration_ms: ') || lines[at + 4] !== "  type: 'test'") return unavailable('unsupported-tap');
    if (lines[at + 1] === `ok ${n} - ${name}` && lines[at + 5] === '  ...') { at += 6; continue; }
    if (lines[at + 1] !== `not ok ${n} - ${name}`) return unavailable('unsupported-tap');
    const stanza = flatTapFailureStanza(lines, at + 1);
    if (!stanza || stanza.end >= lines.length - 9) return unavailable('unsupported-tap');
    const keys = new Set<string>();
    for (let j = at + 3; j < stanza.end; j++) {
      const field = /^ {2}(duration_ms|type|location|failureType|error|code|name|expected|actual|operator|stack):(?: |$)/.exec(lines[j]);
      if (field) { if (keys.has(field[1])) return unavailable('unsupported-tap'); keys.add(field[1]); }
      else if (!keys.size || !/^ {4}/.test(lines[j])) return unavailable('unsupported-tap');
    }
    if (!keys.has('error') || !keys.has('failureType')) return unavailable('unsupported-tap');
    const diagnostic: [number, string][] = stanza.chosen.map(line => [line, lines[line - 1]]);
    const errorIndex = diagnostic.findIndex(([, text]) => /^ {2}error: .+/.test(text));
    if (errorIndex < 0) return unavailable('unsupported-tap');
    const [errorLine, errorText] = diagnostic[errorIndex];
    if (/^ {2}error: [|>][-+]?$/u.test(errorText) &&
        (!diagnostic[errorIndex + 1] || diagnostic[errorIndex + 1][0] !== errorLine + 1 ||
          !/^ {4}\S/.test(diagnostic[errorIndex + 1][1]))) return unavailable('unsupported-tap');
    if (diagnostic.some(([, text]) => codePointLength(text) > 256)) return unavailable('limit-exceeded');
    selected += diagnostic.length;
    if (selected > 128 || failures.length >= 32) return unavailable('limit-exceeded');
    failures.push({ line: at + 2, name, diagnostic });
    at = stanza.end + 1;
  }
  if (at !== lines.length - 9 || footer[1] !== `# tests ${count}` || footer[2] !== '# suites 0' ||
      footer[3] !== `# pass ${count - failures.length}` || footer[4] !== `# fail ${failures.length}` ||
      footer[5] !== '# cancelled 0' || footer[6] !== '# skipped 0' || footer[7] !== '# todo 0' ||
      !validTapDuration(footer[8], '# duration_ms ')) return unavailable('unsupported-tap');
  const result = { ...common, status: failures.length ? 'reported-fail' as const : 'reported-pass' as const,
    summary: { total: count, passed: count - failures.length, failed: failures.length }, failures,
    sourceBytes: input.byteLength, sourceDigest: createHash('sha256').update(input).digest('hex'),
    outputIsSelection: true };
  if (Buffer.byteLength(JSON.stringify(result), 'utf8') > CONTEXT_GATEWAY_OUTPUT_LIMITS.maxResponseBytes) return unavailable('limit-exceeded');
  return result;
}

type OutputUnit =
  | { section: 'failures'; value: ContextGatewayOutputFailure }
  | { section: 'warnings'; value: ContextGatewayOutputWarning }
  | { section: 'gates'; value: ContextGatewayOutputGate }
  | { section: 'evidence'; value: ContextGatewayOutputEvidence };

type OutputVerdict = z.infer<typeof outputVerdictSchema>;
type OutputBaseItem = Omit<ContextGatewayOutputItem, 'failures' | 'warnings' | 'gates' | 'evidence'>;

type PreparedOutput = {
  captureDigest: string;
  sourceBytes: number;
  structuredBytes: number;
  source: OutputSource;
  baseItem: OutputBaseItem;
  units: OutputUnit[];
  original: ContextGatewayOutputOriginal;
};

function hasTapNotOk(raw: string): boolean {
  const sanitized = normalizeLineBreaks(stripAnsi(raw));
  return splitLogLines(sanitized).some(line => /^\s*not ok\b/.test(line));
}

/** Narrow adapter for the native Node test flat TAP reporter. Do not infer
 * counts from a trailer alone: every numbered passing record and its
 * bounded diagnostic stanza must match the complete final plan. Ambiguous
 * streams (nested, skip/todo, stderr, failed or truncated) use the old path.
 * It is still reported, untrusted output, not proof of task acceptance. */
function reportedFlatNodeTap(capture: ContextGatewayOutputCaptureV1): ContextGatewayOutputCaptureV1['structured'] {
  if (capture.structured !== undefined || capture.kind !== 'test' || capture.exitCode !== 0 || capture.signal !== null ||
      capture.timedOut || capture.cancelled || capture.resultUnknown || capture.truncated.stdout || capture.truncated.stderr ||
      capture.stderr !== '' || !capture.stdout.endsWith('\n') || /\r(?!\n)/.test(capture.stdout)) return undefined;
  const lines = splitLogLines(normalizeLineBreaks(capture.stdout));
  // Fixed shape: header, six lines per successful test, nine-line footer.
  const payloadLines = lines.length - 10;
  if (lines[0] !== 'TAP version 13' || payloadLines < 6 || payloadLines % 6 !== 0) return undefined;
  const count = payloadLines / 6;
  if (count > 4096) return undefined;
  for (let n = 1; n <= count; n++) {
    const i = 1 + (n - 1) * 6;
    if (!lines[i].startsWith('# Subtest: ')) return undefined;
    const name = lines[i].slice('# Subtest: '.length);
    if (name.length === 0 || name.length > 2048 || /#\s*(?:skip|todo)\b/i.test(name) ||
        lines[i + 1] !== `ok ${n} - ${name}` || lines[i + 2] !== '  ---' ||
        !validTapDuration(lines[i + 3], '  duration_ms: ') || lines[i + 4] !== "  type: 'test'" || lines[i + 5] !== '  ...') return undefined;
  }
  const footer = lines.slice(1 + count * 6);
  if (footer.length !== 9 || footer[0] !== `1..${count}` || footer[1] !== `# tests ${count}` ||
      footer[2] !== '# suites 0' || footer[3] !== `# pass ${count}` || footer[4] !== '# fail 0' ||
      footer[5] !== '# cancelled 0' || footer[6] !== '# skipped 0' || footer[7] !== '# todo 0' || !validTapDuration(footer[8], '# duration_ms ')) return undefined;
  return { format: 'tap', summary: { total: count, passed: count, failed: 0, skipped: 0 } };
}

function hasConclusiveStructuredEvidence(
  structured: ContextGatewayOutputCaptureV1['structured'],
): boolean {
  return structured?.summary !== undefined;
}

function computeVerdict(
  capture: ContextGatewayOutputCaptureV1,
  evidence: { viewTruncated: boolean; sourceTruncated: boolean },
): OutputVerdict {
  const structured = capture.structured;
  const reasons: string[] = [];
  let failed = false;
  let unknown = false;
  if (capture.exitCode !== null && capture.exitCode !== 0) { reasons.push('exit-code-nonzero'); failed = true; }
  if (capture.signal !== null) { reasons.push('signal'); failed = true; }
  if (capture.timedOut) { reasons.push('timed-out'); failed = true; }
  if (capture.cancelled) { reasons.push('cancelled'); unknown = true; }
  if (capture.resultUnknown) { reasons.push('result-unknown'); unknown = true; }
  if (capture.exitCode === null && capture.signal === null && !capture.timedOut && !capture.cancelled) {
    reasons.push('missing-exit-code');
    unknown = true;
  }
  if ((structured?.failures?.length ?? 0) > 0) { reasons.push('failures-reported'); failed = true; }
  if (structured?.summary && structured.summary.failed > 0) { reasons.push('tests-failed'); failed = true; }
  if (hasTapNotOk(capture.stdout) || hasTapNotOk(capture.stderr)) { reasons.push('tap-failure'); failed = true; }
  if (structured?.gates?.some(gate => gate.status === 'fail')) { reasons.push('gate-failed'); failed = true; }
  if (structured?.gates?.some(gate => gate.status === 'unknown')) { reasons.push('gate-unknown'); unknown = true; }
  if (!hasConclusiveStructuredEvidence(structured) &&
      (evidence.viewTruncated || evidence.sourceTruncated)) {
    reasons.push('incomplete-evidence');
    unknown = true;
  }
  const status = failed ? 'fail' : unknown ? 'unknown' : 'pass';
  return {
    status,
    exitCode: capture.exitCode,
    signal: capture.signal,
    timedOut: capture.timedOut,
    cancelled: capture.cancelled,
    resultUnknown: capture.resultUnknown,
    reasons,
  };
}

function buildSummary(verdict: OutputVerdict, capture: ContextGatewayOutputCaptureV1): string {
  const parts = [`status=${verdict.status}`, `exitCode=${verdict.exitCode === null ? 'null' : String(verdict.exitCode)}`];
  if (verdict.signal !== null) parts.push(`signal=${verdict.signal}`);
  if (verdict.timedOut) parts.push('timedOut=true');
  if (verdict.cancelled) parts.push('cancelled=true');
  if (verdict.resultUnknown) parts.push('resultUnknown=true');
  const structured = capture.structured;
  if (structured?.summary) {
    parts.push(`tests=${structured.summary.passed}/${structured.summary.total}`);
    parts.push(`failed=${structured.summary.failed}`);
    parts.push(`skipped=${structured.summary.skipped}`);
  }
  parts.push(`failures=${structured?.failures?.length ?? 0}`);
  parts.push(`warnings=${structured?.warnings?.length ?? 0}`);
  parts.push(`gates=${structured?.gates?.length ?? 0}`);
  return truncateByCodePoints(parts.join(' '), CONTEXT_GATEWAY_OUTPUT_LIMITS.maxFieldChars).text;
}

function resolveOriginal(
  original: ContextGatewayOutputCaptureV1['original'], captureDigest: string,
  contextRef: string, outputRef: string, scopeId: string, nowMs: number,
): ContextGatewayOutputOriginal {
  if (!original.retained) return { status: 'original-unavailable' };
  if (original.contextRef !== contextRef || original.outputRef !== outputRef ||
      original.scopeId !== scopeId || original.digest !== captureDigest)
    return { status: 'original-unavailable' };
  if (nowMs >= Date.parse(original.expiresAt))
    return { status: 'original-unavailable' };
  return {
    status: 'available',
    originalRef: `ORIG-${captureDigest.slice(0, 32).toUpperCase()}`,
    digest: captureDigest,
    scopeId,
  };
}

function prepareCapture(
  capture: ContextGatewayOutputCaptureV1, contextRef: string, scopeId: string, nowMs: number,
): { ok: true; value: PreparedOutput } | { ok: false; reason: OutputBlockedReason } {
  if (byteLength(capture.stdout) > CONTEXT_GATEWAY_OUTPUT_LIMITS.maxCaptureStreamBytes ||
      byteLength(capture.stderr) > CONTEXT_GATEWAY_OUTPUT_LIMITS.maxCaptureStreamBytes)
    return { ok: false, reason: 'limit-exceeded' };
  let structuredBytes = 0;
  if (capture.structured) {
    let canonical: string;
    try { canonical = canonicalDeliveryJson(capture.structured); }
    catch { return { ok: false, reason: 'limit-exceeded' }; }
    structuredBytes = byteLength(canonical);
    if (structuredBytes > CONTEXT_GATEWAY_OUTPUT_LIMITS.maxStructuredBytes)
      return { ok: false, reason: 'limit-exceeded' };
  }
  const stdoutSanitized = normalizeLineBreaks(stripAnsi(capture.stdout));
  const stderrSanitized = normalizeLineBreaks(stripAnsi(capture.stderr));
  for (const sanitized of [stdoutSanitized, stderrSanitized]) {
    if (byteLength(sanitized) > CONTEXT_GATEWAY_LIMITS.maxFileBytes ||
        !isContextGatewayFragmentAllowed(sanitized, CONTEXT_GATEWAY_LIMITS.maxFileBytes))
      return { ok: false, reason: 'unsafe-content' };
  }
  if (!scanStructuredInput(capture.structured)) return { ok: false, reason: 'unsafe-content' };
  let captureDigest: string;
  try { captureDigest = contextGatewayOutputCaptureDigest(capture); }
  catch { return { ok: false, reason: 'limit-exceeded' }; }

  const stdout = prepareStream('stdout', capture.stdout, stdoutSanitized, capture.truncated.stdout);
  const stderr = prepareStream('stderr', capture.stderr, stderrSanitized, capture.truncated.stderr);
  if (!stdout || !stderr) return { ok: false, reason: 'limit-exceeded' };

  const derived = reportedFlatNodeTap(capture);
  const structured = capture.structured ?? derived;
  const effective = derived === undefined ? capture : { ...capture, structured: derived };
  const outputFailures: ContextGatewayOutputFailure[] = [];
  for (const failure of structured?.failures ?? []) {
    const name = displayField(failure.name, CONTEXT_GATEWAY_OUTPUT_LIMITS.maxNameChars);
    const location = failure.location === undefined
      ? null : displayField(failure.location, CONTEXT_GATEWAY_OUTPUT_LIMITS.maxLocationChars);
    const expected = failure.expected === undefined
      ? null : displayField(failure.expected, CONTEXT_GATEWAY_OUTPUT_LIMITS.maxFieldChars);
    const actual = failure.actual === undefined
      ? null : displayField(failure.actual, CONTEXT_GATEWAY_OUTPUT_LIMITS.maxFieldChars);
    const message = failure.message === undefined
      ? null : displayField(failure.message, CONTEXT_GATEWAY_OUTPUT_LIMITS.maxFieldChars);
    outputFailures.push({
      name: name.text,
      location: location?.text ?? null,
      expected: expected?.text ?? null,
      actual: actual?.text ?? null,
      message: message?.text ?? null,
      stream: failure.stream ?? null,
      line: failure.line ?? null,
      truncated: Boolean(name.truncated || location?.truncated || expected?.truncated ||
        actual?.truncated || message?.truncated),
    });
    if (failure.stream !== undefined && failure.line !== undefined) {
      const target = failure.stream === 'stdout' ? stdout : stderr;
      if (failure.line <= target.lines.length) {
        const group = target.groups.find(item => item.startLine <= failure.line! && failure.line! <= item.endLine);
        if (group) group.role = 'failure-line';
      }
    }
  }
  if (capture.kind === 'test' && capture.exitCode === 1 && capture.signal === null && !capture.timedOut &&
      !capture.cancelled && !capture.resultUnknown && !capture.truncated.stdout && capture.stderr === '') {
    prioritizeFlatTapFailureDiagnostics(stdout);
  }
  for (const stream of [stdout, stderr]) {
    for (const group of stream.groups) {
      if (group.role === null && group.tapNotOk) group.role = 'tap-not-ok';
    }
  }
  const outputWarnings: ContextGatewayOutputWarning[] = (structured?.warnings ?? []).map(warning => {
    const prepared = displayField(warning, CONTEXT_GATEWAY_OUTPUT_LIMITS.maxFieldChars);
    return { text: prepared.text, truncated: prepared.truncated };
  });
  const outputGates: ContextGatewayOutputGate[] = (structured?.gates ?? []).map(gate => {
    const preparedName = displayField(gate.name, CONTEXT_GATEWAY_OUTPUT_LIMITS.maxNameChars);
    const preparedDetail = gate.detail === undefined
      ? null : displayField(gate.detail, CONTEXT_GATEWAY_OUTPUT_LIMITS.maxFieldChars);
    return {
      name: preparedName.text,
      status: gate.status,
      detail: preparedDetail?.text ?? null,
      truncated: Boolean(preparedName.truncated || preparedDetail?.truncated),
    };
  });
  const runner = structured === undefined ? null : {
    format: structured.format,
    summary: structured.summary === undefined ? null : {
      total: structured.summary.total,
      passed: structured.summary.passed,
      failed: structured.summary.failed,
      skipped: structured.summary.skipped,
      warnings: structured.summary.warnings ?? null,
      durationMs: structured.summary.durationMs ?? null,
    },
  };
  const units: OutputUnit[] = [];
  for (const failure of outputFailures) units.push({ section: 'failures', value: failure });
  for (const warning of outputWarnings) units.push({ section: 'warnings', value: warning });
  for (const gate of outputGates) units.push({ section: 'gates', value: gate });
  const allGroups = [...stdout.groups, ...stderr.groups];
  const requiredGroups = allGroups.filter(group => group.role !== null)
    .sort((a, b) => (a.stream === b.stream ? a.startLine - b.startLine : a.stream === 'stdout' ? -1 : 1));
  const selected = new Set<string>();
  for (const group of requiredGroups) {
    selected.add(`${group.stream}:${group.startLine}`);
    units.push({
      section: 'evidence',
      value: {
        stream: group.stream,
        startLine: group.startLine,
        endLine: group.endLine,
        count: group.count,
        text: group.text,
        truncated: group.lineTruncated,
        role: group.role as 'failure-line' | 'tap-not-ok',
        required: true,
      },
    });
  }
  for (const stream of [stdout, stderr]) {
    let added = 0;
    for (const group of stream.groups) {
      const key = `${group.stream}:${group.startLine}`;
      if (selected.has(key)) continue;
      if (added >= CONTEXT_GATEWAY_OUTPUT_LIMITS.maxFragmentGroupsPerStream) break;
      selected.add(key);
      added++;
      units.push({
        section: 'evidence',
        value: {
          stream: group.stream, startLine: group.startLine, endLine: group.endLine, count: group.count,
          text: group.text, truncated: group.lineTruncated, role: 'first-fragment', required: false,
        },
      });
    }
    const lastGroups = stream.groups.slice(-CONTEXT_GATEWAY_OUTPUT_LIMITS.maxFragmentGroupsPerStream);
    for (const group of lastGroups) {
      const key = `${group.stream}:${group.startLine}`;
      if (selected.has(key)) continue;
      selected.add(key);
      units.push({
        section: 'evidence',
        value: {
          stream: group.stream, startLine: group.startLine, endLine: group.endLine, count: group.count,
          text: group.text, truncated: group.lineTruncated, role: 'last-fragment', required: false,
        },
      });
    }
  }
  const selectedGroups = allGroups.filter(group => selected.has(`${group.stream}:${group.startLine}`));
  const totalGroupLines = allGroups.reduce((sum, group) => sum + group.count, 0);
  const selectedGroupLines = selectedGroups.reduce((sum, group) => sum + group.count, 0);
  const truncation = {
    sourceTruncated: { stdout: capture.truncated.stdout, stderr: capture.truncated.stderr },
    stdoutLines: stdout.lines.length,
    stderrLines: stderr.lines.length,
    stdoutBytes: stdout.bytes,
    stderrBytes: stderr.bytes,
    viewOmittedGroups: allGroups.length - selectedGroups.length,
    viewOmittedLines: totalGroupLines - selectedGroupLines,
    lineLimitChars: CONTEXT_GATEWAY_OUTPUT_LIMITS.maxLineChars,
    fragmentLimitPerStream: CONTEXT_GATEWAY_OUTPUT_LIMITS.maxFragmentGroupsPerStream,
  };
  const verdict = computeVerdict(effective, {
    viewTruncated: truncation.viewOmittedGroups > 0,
    sourceTruncated: truncation.sourceTruncated.stdout || truncation.sourceTruncated.stderr,
  });
  const baseItem: OutputBaseItem = {
    outputRef: capture.outputRef,
    kind: capture.kind,
    verdict,
    summary: buildSummary(verdict, effective) + (derived === undefined ? '' : ' summarySource=validated-node-tap'),
    truncation,
    runner,
    trust: 'untrusted-data',
  };
  const original = resolveOriginal(
    capture.original, captureDigest, contextRef, capture.outputRef, scopeId, nowMs,
  );
  const source: OutputSource = { contextRef, outputRef: capture.outputRef, kind: capture.kind, captureDigest };
  return {
    ok: true,
    value: {
      captureDigest,
      sourceBytes: stdout.bytes + stderr.bytes,
      structuredBytes,
      source,
      baseItem,
      units,
      original,
    },
  };
}

type CursorState = {
  contextRef: string;
  scopeId: string;
  outputRef: string;
  kind: ContextGatewayOutputCaptureV1['kind'];
  captureDigest: string;
  unitCount: number;
  nextIndex: number;
  expiresAt: number;
};

const PLACEHOLDER_CURSOR = `CUR-${'A'.repeat(32)}`;

function buildDraft(
  status: OutputResponseDraft['status'], source: OutputSource | null,
  completeness: OutputResponseDraft['completeness'], items: ContextGatewayOutputItem[],
  original: ContextGatewayOutputOriginal | null, metrics: OutputResponseDraft['metrics'],
  nextCursor: string | null,
): OutputResponseDraft {
  return {
    schemaVersion: 1,
    operation: 'output',
    status,
    source,
    completeness,
    data: { items },
    original,
    metrics,
    executionAuthorized: false,
    networkAuthorized: false,
    nextCursor,
  };
}

function sealedBlock(
  reason: OutputBlockedReason, limit: number, source: OutputSource | null = null,
  original: ContextGatewayOutputOriginal | null = null,
  metrics: { sourceBytes: number; structuredBytes: number } = { sourceBytes: 0, structuredBytes: 0 },
): Readonly<ContextGatewayOutputCompactionResponseV1> {
  return sealContextGatewayOutputResponse(
    buildDraft('blocked', source, { complete: false, omittedCount: null, reason }, [], original, metrics, null),
    limit,
  );
}

function sealedUnavailable(
  reason: OutputUnavailableReason, limit: number, source: OutputSource | null = null,
  original: ContextGatewayOutputOriginal | null = null,
): Readonly<ContextGatewayOutputCompactionResponseV1> {
  return sealContextGatewayOutputResponse(
    buildDraft('unavailable', source, { complete: false, omittedCount: null, reason }, [], original,
      { sourceBytes: 0, structuredBytes: 0 }, null),
    limit,
  );
}

function addUnitToItem(
  base: OutputBaseItem, units: readonly OutputUnit[],
): ContextGatewayOutputItem {
  const failures: ContextGatewayOutputFailure[] = [];
  const warnings: ContextGatewayOutputWarning[] = [];
  const gates: ContextGatewayOutputGate[] = [];
  const evidence: ContextGatewayOutputEvidence[] = [];
  for (const unit of units) {
    if (unit.section === 'failures') failures.push(unit.value);
    else if (unit.section === 'warnings') warnings.push(unit.value);
    else if (unit.section === 'gates') gates.push(unit.value);
    else evidence.push(unit.value);
  }
  return { ...base, failures, warnings, gates, evidence };
}

function trySealOutput(
  draft: OutputResponseDraft, limit: number,
): Readonly<ContextGatewayOutputCompactionResponseV1> | null {
  try {
    return sealContextGatewayOutputResponse(draft, limit);
  } catch (error) {
    if (error instanceof ContextGatewayError && error.code === 'over-budget') return null;
    throw error;
  }
}

function packPrepared(
  prepared: PreparedOutput, startIndex: number, limit: number, cursorStates: Map<string, CursorState>,
  bounds: { contextRef: string; scopeId: string }, nowMs: number,
): Readonly<ContextGatewayOutputCompactionResponseV1> {
  const metrics = { sourceBytes: prepared.sourceBytes, structuredBytes: prepared.structuredBytes };
  const units = prepared.units;
  const sourceTruncated = prepared.baseItem.truncation.sourceTruncated.stdout ||
    prepared.baseItem.truncation.sourceTruncated.stderr;
  const viewTruncated = prepared.baseItem.truncation.viewOmittedGroups > 0;
  const selected: OutputUnit[] = [];
  let end = startIndex;
  if (startIndex < units.length) {
    for (let index = startIndex; index < units.length; index++) {
      const unit = units[index];
      selected.push(unit);
      const remaining = units.length - (index + 1);
      const item = addUnitToItem(prepared.baseItem, selected);
      const trial = buildDraft(
        'partial', prepared.source,
        { complete: false, omittedCount: remaining, reason: 'budget' },
        [item], prepared.original, metrics, PLACEHOLDER_CURSOR,
      );
      if (trySealOutput(trial, limit) === null) {
        selected.pop();
        break;
      }
      end = index + 1;
    }
  }
  if (end === startIndex && startIndex < units.length) {
    return sealedBlock('budget-too-small', limit, prepared.source, prepared.original, metrics);
  }
  const item = addUnitToItem(prepared.baseItem, selected);
  if (end === units.length) {
    if (sourceTruncated || viewTruncated) {
      const reason = viewTruncated ? 'view-truncated' : 'source-truncated';
      const draft = buildDraft(
        'partial', prepared.source,
        { complete: false, omittedCount: null, reason },
        [item], prepared.original, metrics, null,
      );
      const sealed = trySealOutput(draft, limit);
      if (sealed !== null) return sealed;
      return sealedBlock('budget-too-small', limit, prepared.source, prepared.original, metrics);
    }
    const draft = buildDraft(
      'ok', prepared.source, { complete: true, omittedCount: 0, reason: null },
      [item], prepared.original, metrics, null,
    );
    const sealed = trySealOutput(draft, limit);
    if (sealed !== null) return sealed;
    return sealedBlock('budget-too-small', limit, prepared.source, prepared.original, metrics);
  }
  const token = `CUR-${randomBytes(24).toString('base64url')}`;
  const omittedCount = units.length - end;
  const draft = buildDraft(
    'partial', prepared.source,
    { complete: false, omittedCount, reason: 'budget' },
    [item], prepared.original, metrics, token,
  );
  const sealed = trySealOutput(draft, limit);
  if (sealed === null)
    return sealedBlock('budget-too-small', limit, prepared.source, prepared.original, metrics);
  if (cursorStates.size >= CONTEXT_GATEWAY_OUTPUT_LIMITS.maxCursorStates) {
    const oldest = cursorStates.keys().next().value;
    if (typeof oldest === 'string') cursorStates.delete(oldest);
  }
  cursorStates.set(token, {
    contextRef: bounds.contextRef,
    scopeId: bounds.scopeId,
    outputRef: prepared.source.outputRef,
    kind: prepared.source.kind,
    captureDigest: prepared.captureDigest,
    unitCount: units.length,
    nextIndex: end,
    expiresAt: nowMs + CONTEXT_GATEWAY_OUTPUT_LIMITS.cursorTtlMs,
  });
  return sealed;
}

export type ContextGatewayOutputClock = { readonly now: () => number };

export type ContextGatewayOutputReaderOptions = {
  contextRef: string;
  scopeId: string;
  captures: readonly unknown[];
  clock?: ContextGatewayOutputClock;
  maxResponseBytes?: number;
};

export interface ContextGatewayOutputReader {
  readonly contextRef: string;
  readonly scopeId: string;
  readonly caps: { readonly maxResponseBytes: number };
  execute(request: unknown): Readonly<ContextGatewayOutputCompactionResponseV1>;
}

function readRequestBudget(decoded: unknown): number | null {
  if (!isObject(decoded) || !isObject(decoded.budget)) return null;
  const value = decoded.budget.maxResponseBytes;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) ||
      value < CONTEXT_GATEWAY_OUTPUT_LIMITS.minResponseBytes ||
      value > CONTEXT_GATEWAY_OUTPUT_LIMITS.maxResponseBytes) return null;
  return value;
}

export function createContextGatewayOutputReader(options: ContextGatewayOutputReaderOptions): ContextGatewayOutputReader {
  if (!isObject(options)) return fail('invalid-config');
  const contextRefParsed = contextRefSchema.safeParse(options.contextRef);
  if (!contextRefParsed.success) return fail('invalid-config');
  const scopeIdParsed = scopeIdSchema.safeParse(options.scopeId);
  if (!scopeIdParsed.success) return fail('invalid-config');
  const operatorCap = options.maxResponseBytes ?? CONTEXT_GATEWAY_OUTPUT_LIMITS.maxResponseBytes;
  if (!Number.isSafeInteger(operatorCap) ||
      operatorCap < CONTEXT_GATEWAY_OUTPUT_LIMITS.minResponseBytes ||
      operatorCap > CONTEXT_GATEWAY_OUTPUT_LIMITS.maxResponseBytes) return fail('invalid-config');
  if (!Array.isArray(options.captures) || options.captures.length > CONTEXT_GATEWAY_OUTPUT_LIMITS.maxCaptures)
    return fail('invalid-config');
  const captures = new Map<string, ContextGatewayOutputCaptureV1>();
  for (const rawCapture of options.captures) {
    const parsed = ContextGatewayOutputCaptureV1Schema.safeParse(rawCapture);
    if (!parsed.success) return fail('invalid-config');
    const capture = parsed.data;
    if (capture.contextRef !== contextRefParsed.data || captures.has(capture.outputRef))
      return fail('invalid-config');
    captures.set(capture.outputRef, capture);
  }
  const clock = options.clock ?? { now: () => Date.now() };
  const cursorStates = new Map<string, CursorState>();
  const contextRef = contextRefParsed.data;
  const scopeId = scopeIdParsed.data;

  const execute = (rawRequest: unknown): Readonly<ContextGatewayOutputCompactionResponseV1> => {
    let decoded: unknown;
    try { decoded = decodeDeliveryJson(Buffer.from(canonicalDeliveryJson(rawRequest), 'utf8')); }
    catch { return fail('invalid-input'); }
    const parsed = ContextGatewayOutputRequestV1Schema.safeParse(decoded);
    if (!parsed.success) {
      const rawBudget = readRequestBudget(decoded);
      if (rawBudget === null) return fail('invalid-input');
      if (!isObject(decoded) || decoded.operation !== 'output') return fail('invalid-input');
      const limit = Math.min(rawBudget, operatorCap);
      const rawContextRef = decoded.contextRef;
      if (typeof rawContextRef !== 'string' || rawContextRef !== contextRef)
        return sealedUnavailable('context-unavailable', limit);
      return sealedBlock('invalid-request', limit);
    }
    const request = parsed.data;
    const limit = Math.min(request.budget.maxResponseBytes, operatorCap);
    if (request.contextRef !== contextRef) return sealedUnavailable('context-unavailable', limit);
    const capture = captures.get(request.outputRef);
    if (!capture) {
      return sealedUnavailable('capture-unavailable', limit, {
        contextRef, outputRef: request.outputRef, kind: request.kind, captureDigest: null,
      });
    }
    if (capture.kind !== request.kind) {
      return sealedBlock('invalid-request', limit, {
        contextRef, outputRef: request.outputRef, kind: request.kind, captureDigest: null,
      });
    }
    const rawNow = clock.now();
    if (typeof rawNow !== 'number' || !Number.isFinite(rawNow)) return fail('invalid-config');
    const nowMs = rawNow;
    const prepared = prepareCapture(capture, contextRef, scopeId, nowMs);
    if (!prepared.ok) {
      return sealedBlock(prepared.reason, limit, {
        contextRef, outputRef: request.outputRef, kind: request.kind, captureDigest: null,
      });
    }
    const value = prepared.value;
    if (request.cursor !== undefined) {
      const state = cursorStates.get(request.cursor);
      if (!state) return sealedBlock('cursor-invalid', limit, value.source, value.original);
      if (nowMs >= state.expiresAt ||
          state.contextRef !== contextRef || state.scopeId !== scopeId ||
          state.outputRef !== capture.outputRef || state.kind !== capture.kind ||
          state.captureDigest !== value.captureDigest || state.unitCount !== value.units.length ||
          state.nextIndex < 0 || state.nextIndex > value.units.length) {
        return sealedBlock('cursor-stale', limit, value.source, value.original);
      }
      return packPrepared(value, state.nextIndex, limit, cursorStates, { contextRef, scopeId }, nowMs);
    }
    return packPrepared(value, 0, limit, cursorStates, { contextRef, scopeId }, nowMs);
  };
  return Object.freeze({
    contextRef,
    scopeId,
    caps: Object.freeze({ maxResponseBytes: operatorCap }),
    execute,
  });
}

const fixtureSchema = z.strictObject({
  schemaVersion: z.literal(1),
  contextRef: contextRefSchema,
  scopeId: scopeIdSchema,
  now: utcSchema.optional(),
  capture: z.unknown(),
  request: z.unknown(),
});

/** Offline fixture entry: bounded textual capture supplied by the operator
 * fixture; never executes commands and never accepts command/cwd fields. */
export function executeContextGatewayOutputFixture(rawInput: unknown): Readonly<ContextGatewayOutputCompactionResponseV1> {
  const parsed = fixtureSchema.safeParse(rawInput);
  if (!parsed.success) return fail('invalid-input');
  const input = parsed.data;
  const rawBudget = readRequestBudget(input.request);
  if (rawBudget === null) return fail('invalid-input');
  const requestContext = isObject(input.request) ? input.request.contextRef : undefined;
  if (isObject(input.request) && input.request.operation !== 'output') return fail('invalid-input');
  const operatorCap = CONTEXT_GATEWAY_OUTPUT_LIMITS.maxResponseBytes;
  const limit = Math.min(rawBudget, operatorCap);
  if (typeof requestContext !== 'string' || requestContext !== input.contextRef)
    return sealedUnavailable('context-unavailable', limit);
  const captureParsed = ContextGatewayOutputCaptureV1Schema.safeParse(input.capture);
  if (!captureParsed.success || captureParsed.data.contextRef !== input.contextRef) {
    return sealedBlock('invalid-capture', limit);
  }
  const nowMs = input.now === undefined ? Date.now() : Date.parse(input.now);
  const reader = createContextGatewayOutputReader({
    contextRef: input.contextRef,
    scopeId: input.scopeId,
    captures: [captureParsed.data],
    clock: { now: () => nowMs },
  });
  return reader.execute(input.request);
}
