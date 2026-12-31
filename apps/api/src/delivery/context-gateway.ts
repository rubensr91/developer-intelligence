import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { GitRevisionV1Schema, sha256 } from './contracts';
import { CONTEXT_INPUT_MAX_BYTES, CONTEXT_OUTPUT_MAX_BYTES, ContextPathV1Schema } from './context-pack';
import { withinPrefix } from './policy-scope';
import { canonicalDeliveryJson, decodeDeliveryJson, deliveryDigest } from './snapshots';

export const CONTEXT_GATEWAY_INPUT_MAX_BYTES = CONTEXT_INPUT_MAX_BYTES;
export const CONTEXT_GATEWAY_OUTPUT_MAX_BYTES = Math.min(16 * 1024, CONTEXT_OUTPUT_MAX_BYTES);
export const CONTEXT_GATEWAY_LIMITS = Object.freeze({
  maxSnapshotEntries: 50,
  maxFileBytes: 256 * 1024,
  maxTotalReadBytes: 2 * 1024 * 1024,
  maxResponseBytes: CONTEXT_GATEWAY_OUTPUT_MAX_BYTES,
  minResponseBytes: 1024,
  maxMetadataBytes: 64 * 1024,
  maxSliceLines: 1000,
  timeoutMs: 2000,
  // Reserved for later GW phases; GW.1 does not expose or enforce batches/concurrency.
  maxOperationsPerBatch: 8,
  maxConcurrencyPerScope: 2,
});

export type ContextGatewayErrorCode =
  | 'invalid-config'
  | 'invalid-input'
  | 'invalid-response'
  | 'over-budget';

export class ContextGatewayError extends Error {
  constructor(readonly code: ContextGatewayErrorCode) {
    super(code);
    this.name = 'ContextGatewayError';
  }
}
const fail = (code: ContextGatewayErrorCode): never => { throw new ContextGatewayError(code); };

const byteLength = (text: string) => Buffer.byteLength(text, 'utf8');
/** Shared line model for AST/slice: CRLF, LF, and Unicode U+2028/U+2029 are
 * delimiters; bytes are never normalized and delimiter bytes stay in the
 * preceding line. Isolated CR is rejected by admission but treated as a break
 * if it reaches a direct caller. */
export function contextGatewayLineStarts(text: string): readonly number[] {
  const starts = [0];
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code === 13) {
      if (text.charCodeAt(index + 1) === 10) index++;
      if (index + 1 < text.length) starts.push(index + 1);
    } else if (code === 10 || code === 0x2028 || code === 0x2029) {
      if (index + 1 < text.length) starts.push(index + 1);
    }
  }
  return starts;
}
export function splitContextGatewayLines(text: string): readonly string[] {
  if (text.length === 0) return [];
  const starts = contextGatewayLineStarts(text);
  return starts.map((start, index) => text.slice(start, starts[index + 1] ?? text.length));
}
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const opaque = (prefix: string) => z.string().regex(new RegExp(`^${prefix}-[A-Z0-9][A-Z0-9_-]{0,62}$`));
const contextRefSchema = opaque('CTX');
const projectIdSchema = opaque('PROJECT');
const sessionIdSchema = opaque('SESSION');
const outputRefSchema = opaque('OUT');
const cursorSchema = z.string().regex(/^CUR-[A-Za-z0-9_-]{16,256}$/);
const lineNumber = z.number().int().min(1).max(1_000_000);
const byteCount = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const positiveByteCount = z.number().int().min(1).max(CONTEXT_GATEWAY_LIMITS.maxFileBytes);

export const ContextGatewayCapsV1Schema = z.strictObject({
  maxSnapshotEntries: z.number().int().min(1).max(CONTEXT_GATEWAY_LIMITS.maxSnapshotEntries).optional(),
  maxFileBytes: z.number().int().min(1).max(CONTEXT_GATEWAY_LIMITS.maxFileBytes).optional(),
  maxTotalReadBytes: z.number().int().min(1).max(CONTEXT_GATEWAY_LIMITS.maxTotalReadBytes).optional(),
  maxResponseBytes: z.number().int().min(CONTEXT_GATEWAY_LIMITS.minResponseBytes).max(CONTEXT_GATEWAY_LIMITS.maxResponseBytes).optional(),
  maxMetadataBytes: z.number().int().min(1).max(CONTEXT_GATEWAY_LIMITS.maxMetadataBytes).optional(),
  maxSliceLines: z.number().int().min(1).max(CONTEXT_GATEWAY_LIMITS.maxSliceLines).optional(),
  timeoutMs: z.number().int().min(1).max(CONTEXT_GATEWAY_LIMITS.timeoutMs).optional(),
}).refine(caps => (caps.maxFileBytes ?? CONTEXT_GATEWAY_LIMITS.maxFileBytes) <=
  (caps.maxTotalReadBytes ?? CONTEXT_GATEWAY_LIMITS.maxTotalReadBytes));
export type ContextGatewayCapsV1 = z.infer<typeof ContextGatewayCapsV1Schema>;

const safeConfigText = (limit: number) => z.string().min(1).max(limit).refine(value =>
  Buffer.from(value, 'utf8').toString('utf8') === value &&
  [...value].every(char => { const cp = char.codePointAt(0)!; return cp >= 32 && !(cp >= 0x7f && cp <= 0x9f); }));

export const ContextGatewaySnapshotFileV1Schema = z.strictObject({
  path: ContextPathV1Schema,
  size: positiveByteCount,
  sha256,
});
export type ContextGatewaySnapshotFileV1 = z.infer<typeof ContextGatewaySnapshotFileV1Schema>;

const snapshotFilesSchema = z.array(ContextGatewaySnapshotFileV1Schema).min(1)
  .max(CONTEXT_GATEWAY_LIMITS.maxSnapshotEntries)
  .refine(files => new Set(files.map(file => file.path)).size === files.length);

export const ContextGatewaySnapshotV1Schema = z.strictObject({
  root: safeConfigText(1024).refine(isAbsolute),
  revision: GitRevisionV1Schema,
  files: snapshotFilesSchema,
});
export type ContextGatewaySnapshotV1 = z.infer<typeof ContextGatewaySnapshotV1Schema>;

export const ContextGatewayConfigV1Schema = z.strictObject({
  schemaVersion: z.literal(1),
  projectId: projectIdSchema,
  sessionId: sessionIdSchema,
  contextRef: contextRefSchema,
  snapshot: ContextGatewaySnapshotV1Schema,
  scope: z.strictObject({
    allowedPrefixes: z.array(ContextPathV1Schema).min(1).max(24)
      .refine(prefixes => new Set(prefixes).size === prefixes.length),
  }),
  caps: ContextGatewayCapsV1Schema.optional(),
});
export type ContextGatewayConfigV1 = z.infer<typeof ContextGatewayConfigV1Schema>;

export type NormalizedContextGatewayConfig = {
  schemaVersion: 1;
  projectId: string;
  sessionId: string;
  contextRef: string;
  snapshot: {
    root: string;
    revision: ContextGatewayConfigV1['snapshot']['revision'];
    files: readonly ContextGatewaySnapshotFileV1[];
  };
  scope: { allowedPrefixes: readonly string[] };
  caps: Readonly<Required<ContextGatewayCapsV1>>;
  snapshotDigest: string;
};

export function contextSnapshotDigest(snapshot: {
  revision: ContextGatewaySnapshotV1['revision'];
  files: readonly ContextGatewaySnapshotFileV1[];
}): string {
  const files = [...snapshot.files]
    .map(file => ({ path: file.path, size: file.size, sha256: file.sha256 }))
    .sort((a, b) => compare(a.path, b.path));
  return deliveryDigest('evidence', { contextGatewaySnapshot: { revision: snapshot.revision, files } });
}

function safeCopy(value: unknown, code: ContextGatewayErrorCode): unknown {
  try {
    return decodeDeliveryJson(Buffer.from(canonicalDeliveryJson(value), 'utf8'));
  } catch {
    return fail(code);
  }
}

/** Pure validation of operator-local gateway configuration; no filesystem reads. */
export function validateContextGatewayConfig(input: unknown): NormalizedContextGatewayConfig {
  let decoded: unknown;
  try {
    decoded = decodeDeliveryJson(Buffer.from(canonicalDeliveryJson(input), 'utf8'));
  } catch {
    return fail('invalid-config');
  }
  const parsed = ContextGatewayConfigV1Schema.safeParse(decoded);
  if (!parsed.success) return fail('invalid-config');
  const config = parsed.data;
  const caps: Required<ContextGatewayCapsV1> = {
    maxSnapshotEntries: config.caps?.maxSnapshotEntries ?? CONTEXT_GATEWAY_LIMITS.maxSnapshotEntries,
    maxFileBytes: config.caps?.maxFileBytes ?? CONTEXT_GATEWAY_LIMITS.maxFileBytes,
    maxTotalReadBytes: config.caps?.maxTotalReadBytes ?? CONTEXT_GATEWAY_LIMITS.maxTotalReadBytes,
    maxResponseBytes: config.caps?.maxResponseBytes ?? CONTEXT_GATEWAY_LIMITS.maxResponseBytes,
    maxMetadataBytes: config.caps?.maxMetadataBytes ?? CONTEXT_GATEWAY_LIMITS.maxMetadataBytes,
    maxSliceLines: config.caps?.maxSliceLines ?? CONTEXT_GATEWAY_LIMITS.maxSliceLines,
    timeoutMs: config.caps?.timeoutMs ?? CONTEXT_GATEWAY_LIMITS.timeoutMs,
  };
  if (caps.maxFileBytes > caps.maxTotalReadBytes ||
      config.snapshot.files.length > caps.maxSnapshotEntries ||
      config.snapshot.files.some(file => file.size > caps.maxFileBytes) ||
      config.snapshot.files.some(file => !config.scope.allowedPrefixes.some(prefix => withinPrefix(file.path, prefix))))
    return fail('invalid-config');
  const files = [...config.snapshot.files]
    .map(file => ({ path: file.path, size: file.size, sha256: file.sha256 }))
    .sort((a, b) => compare(a.path, b.path));
  const metadata = { revision: config.snapshot.revision, files };
  if (byteLength(canonicalDeliveryJson(metadata)) > caps.maxMetadataBytes) return fail('invalid-config');
  const snapshotDigest = contextSnapshotDigest(metadata);
  const frozenCaps = Object.freeze(caps);
  return Object.freeze({
    schemaVersion: 1 as const,
    projectId: config.projectId,
    sessionId: config.sessionId,
    contextRef: config.contextRef,
    snapshot: Object.freeze({ root: config.snapshot.root, revision: Object.freeze({ ...config.snapshot.revision }), files: Object.freeze(files.map(file => Object.freeze(file))) }),
    scope: Object.freeze({ allowedPrefixes: Object.freeze([...config.scope.allowedPrefixes]) }),
    caps: frozenCaps,
    snapshotDigest,
  });
}

const budgetSchema = z.strictObject({
  maxResponseBytes: z.number().int().min(CONTEXT_GATEWAY_LIMITS.minResponseBytes).max(CONTEXT_GATEWAY_LIMITS.maxResponseBytes),
});
const commonRequest = {
  schemaVersion: z.literal(1),
  contextRef: contextRefSchema,
  budget: budgetSchema,
  cursor: cursorSchema.optional(),
};
const requestText = (limit: number) => z.string().min(1).max(limit).refine(value =>
  value.trim().length > 0 && Buffer.from(value, 'utf8').toString('utf8') === value &&
  !/\r(?!\n)/.test(value) &&
  [...value].every(char => { const cp = char.codePointAt(0)!; return cp === 10 || cp === 13 || cp === 9 || cp >= 32 && !(cp >= 0x7f && cp <= 0x9f); }));
const skeletonRequestSchema = z.strictObject({
  ...commonRequest,
  operation: z.literal('skeleton'),
  path: ContextPathV1Schema,
  includeDocs: z.boolean().optional(),
});
const sliceRequestSchema = z.strictObject({
  ...commonRequest,
  operation: z.literal('slice'),
  path: ContextPathV1Schema,
  sourceDigest: sha256.optional(),
  startLine: lineNumber.optional(),
  endLine: lineNumber.optional(),
  startOffset: byteCount.optional(),
  endOffset: byteCount.optional(),
}).refine(request => {
  const hasLine = request.startLine !== undefined || request.endLine !== undefined;
  const hasOffset = request.startOffset !== undefined || request.endOffset !== undefined;
  if (hasLine === hasOffset) return false;
  if (hasLine) {
    return request.startLine !== undefined && request.endLine !== undefined &&
      request.startLine <= request.endLine &&
      request.startOffset === undefined && request.endOffset === undefined;
  }
  return request.startOffset !== undefined && request.endOffset !== undefined &&
    request.startOffset < request.endOffset &&
    request.sourceDigest !== undefined &&
    request.startLine === undefined && request.endLine === undefined &&
    request.cursor === undefined;
});
const searchRequestSchema = z.strictObject({
  ...commonRequest,
  operation: z.literal('search'),
  query: requestText(256),
  mode: z.enum(['literal', 'regex-safe']).optional(),
  pathFilter: ContextPathV1Schema.optional(),
});
const outputRequestSchema = z.strictObject({
  ...commonRequest,
  operation: z.literal('output'),
  outputRef: outputRefSchema,
  kind: z.enum(['test', 'build', 'lint', 'git', 'generic']),
});
export const ContextGatewayRequestV1Schema = z.discriminatedUnion('operation', [
  skeletonRequestSchema, sliceRequestSchema, searchRequestSchema, outputRequestSchema,
]);
// Subsets of the SAME domain schemas for narrower MCP advertisement. Keep the
// complete request validator for execution; a tool schema is not authority.
export const ContextGatewaySourceRequestV1Schema = z.discriminatedUnion('operation', [
  skeletonRequestSchema, sliceRequestSchema, searchRequestSchema,
]);
export const ContextGatewayOutputRequestV1Schema = outputRequestSchema;

export type ContextGatewayRequestV1 = z.infer<typeof ContextGatewayRequestV1Schema>;

export const GATEWAY_OPERATIONS = ['skeleton', 'slice', 'search', 'output'] as const;
export type ContextGatewayOperation = typeof GATEWAY_OPERATIONS[number];
export const GATEWAY_STATUSES = ['ok', 'partial', 'blocked', 'unavailable'] as const;
export type ContextGatewayStatus = typeof GATEWAY_STATUSES[number];

export const PARTIAL_REASONS = ['budget', 'file-limit', 'result-limit', 'range-limit', 'scan-limit'] as const;
export const BLOCKED_REASONS = [
  'invalid-request', 'invalid-path', 'path-not-allowed', 'sensitive-path', 'invalid-range',
  'unsafe-content', 'file-too-large', 'limit-exceeded', 'metadata-over-budget',
  'budget-too-small', 'cursor-invalid', 'cursor-stale', 'unsupported-platform',
  'snapshot-mutable', 'parse-error',
] as const;
export const UNAVAILABLE_REASONS = [
  'context-unavailable', 'path-not-found', 'stale-source', 'snapshot-invalid',
  'operation-unavailable', 'busy', 'unsupported-language',
] as const;
export type ContextGatewayBlockedReason = typeof BLOCKED_REASONS[number];
export type ContextGatewayUnavailableReason = typeof UNAVAILABLE_REASONS[number];
export type ContextGatewayReason =
  | ContextGatewayBlockedReason | ContextGatewayUnavailableReason | typeof PARTIAL_REASONS[number];

const privateKeyMarker = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----/i;
const MAX_MARKER_LOOKAHEAD = 1024;
const textSha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const textLineCount = (text: string) => splitContextGatewayLines(text).length;

function scanAllowedText(text: string, limit: number): boolean {
  let bytes = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (index + 1 >= text.length) return false;
      const low = text.charCodeAt(index + 1);
      if (low < 0xdc00 || low > 0xdfff) return false;
      index++;
      bytes += 4;
      if (bytes > limit) return false;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return false;
    if (code === 10) { bytes += 1; if (bytes > limit) return false; continue; }
    if (code === 13) {
      if (text.charCodeAt(index + 1) !== 10) return false;
      bytes += 1;
      if (bytes > limit) return false;
      continue;
    }
    if (code === 9) { bytes += 1; if (bytes > limit) return false; continue; }
    if (code < 32 || (code >= 0x7f && code <= 0x9f) ||
        (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)) return false;
    bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : 3;
    if (bytes > limit) return false;
  }
  return bytes <= limit;
}
const isMarkerLineBreak = (code: number) => code === 10 || code === 13 || code === 0x2028 || code === 0x2029;
const isMarkerHorizontalWhitespace = (code: number) =>
  code === 9 || code === 11 || code === 12 || code === 32 || code === 0xa0 || code === 0x1680 ||
  (code >= 0x2000 && code <= 0x200a) || code === 0x202f || code === 0x205f || code === 0x3000 || code === 0xfeff;
const isMarkerWhitespace = (code: number) => isMarkerLineBreak(code) || isMarkerHorizontalWhitespace(code);
const isMarkerWordCode = (code: number) =>
  (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
const isMarkerValueCode = (code: number) =>
  (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) ||
  code === 46 || code === 95 || code === 43 || code === 47 || code === 61 || code === 45;
const lowerAscii = (code: number) => code >= 65 && code <= 90 ? code + 32 : code;
function matchKeywordLiteral(text: string, index: number, literal: string): number {
  if (index + literal.length > text.length) return 0;
  for (let offset = 0; offset < literal.length; offset++) {
    if (lowerAscii(text.charCodeAt(index + offset)) !== literal.charCodeAt(offset)) return 0;
  }
  return literal.length;
}
function matchKeywordAt(text: string, index: number): number {
  for (const literal of ['password', 'passwd', 'secret']) {
    const matched = matchKeywordLiteral(text, index, literal);
    if (matched) return matched;
  }
  for (const [prefix, suffix] of [['api', 'key'], ['access', 'token'], ['client', 'secret']] as const) {
    const head = matchKeywordLiteral(text, index, prefix);
    if (!head) continue;
    let cursor = index + head;
    const separator = cursor < text.length ? text[cursor] : '';
    if (separator === '_' || separator === '-') cursor++;
    const tail = matchKeywordLiteral(text, cursor, suffix);
    if (tail) return cursor + tail - index;
  }
  return 0;
}

// Bounded linear scan with constant per-character work and capped lookahead.
// Candidate syntax is fail-closed: exhausted lookahead, EOF while expecting a
// delimiter/value, or an unterminated quote rejects instead of admitting the
// text. Unicode whitespace from the prior \s policy is preserved; no regex
// backtracking is involved.
function hasCredentialAssignment(text: string, allowArtificialEof: boolean): boolean {
  let lineOnlyWhitespace = true;
  for (let index = 0; index < text.length;) {
    const code = text.charCodeAt(index);
    if (isMarkerLineBreak(code)) { lineOnlyWhitespace = true; index++; continue; }
    if (isMarkerHorizontalWhitespace(code)) { index++; continue; }
    if (!isMarkerWordCode(code)) { lineOnlyWhitespace = false; index++; continue; }
    const previousIsWord = index > 0 && isMarkerWordCode(text.charCodeAt(index - 1));
    const keywordLength = previousIsWord ? 0 : matchKeywordAt(text, index);
    if (!keywordLength) {
      while (index < text.length && isMarkerWordCode(text.charCodeAt(index))) index++;
      lineOnlyWhitespace = false;
      continue;
    }
    const atLineStart = lineOnlyWhitespace;
    lineOnlyWhitespace = false;
    let cursor = index + keywordLength;
    let budget = MAX_MARKER_LOOKAHEAD;
    while (cursor < text.length && isMarkerWhitespace(text.charCodeAt(cursor))) {
      if (budget <= 0) return true;
      cursor++; budget--;
    }
    if (budget <= 0) return true;
    if (cursor >= text.length) return !allowArtificialEof;
    if (text[cursor] !== ':' && text[cursor] !== '=') {
      index += keywordLength;
      continue;
    }
    cursor++; budget--;
    while (cursor < text.length && isMarkerWhitespace(text.charCodeAt(cursor))) {
      if (budget <= 0) return true;
      cursor++; budget--;
    }
    if (budget <= 0) return true;
    if (cursor >= text.length) return !allowArtificialEof;
    const quote = text[cursor];
    if (quote === "'" || quote === '"') {
      cursor++; budget--;
      let valueLength = 0;
      let closed = false;
      while (cursor < text.length) {
        if (budget <= 0) return true;
        const char = text[cursor];
        if (char === quote) { closed = true; break; }
        if (char === '\n' || char === '\r' || char === '"' || char === "'") break;
        valueLength++; cursor++; budget--;
      }
      if (!closed) return true;
      if (valueLength >= 8) return true;
      index += keywordLength;
      continue;
    }
    if (!atLineStart) { index += keywordLength; continue; }
    let valueLength = 0;
    while (cursor < text.length && isMarkerValueCode(text.charCodeAt(cursor))) {
      if (budget <= 0) return true;
      valueLength++; cursor++; budget--;
    }
    if (budget <= 0) return true;
    if (valueLength < 8) { index += keywordLength; continue; }
    let trailing = cursor;
    while (trailing < text.length && isMarkerHorizontalWhitespace(text.charCodeAt(trailing))) {
      if (budget <= 0) return true;
      trailing++; budget--;
    }
    if (budget <= 0) return true;
    if (trailing >= text.length || isMarkerLineBreak(text.charCodeAt(trailing))) return true;
    index += keywordLength;
  }
  return false;
}

/** Conservative full-file admission used before reading bytes. One linear
 * pass validates UTF-8 code points/bytes, CRLF and control/bidi characters;
 * bounded lookahead checks reject common credential markers and fail closed
 * on incomplete syntactic evidence. */
export function isContextGatewayTextAllowed(text: unknown, limit: number): text is string {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > CONTEXT_GATEWAY_LIMITS.maxFileBytes || typeof text !== 'string') return false;
  return scanAllowedText(text, limit) && !hasCredentialAssignment(text, false) && !privateKeyMarker.test(text);
}

/** Output-fragment policy for an already admitted exact file slice. It keeps
 * byte/text and complete-credential rejection, while tolerating only an
 * artificial EOF before an assignment delimiter/value (slice boundary); real
 * incomplete evidence, unclosed quotes and lookahead exhaustion still block.
 * It must not be used as full-file admission. */
export function isContextGatewayFragmentAllowed(text: unknown, limit: number): text is string {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > CONTEXT_GATEWAY_LIMITS.maxFileBytes || typeof text !== 'string') return false;
  return scanAllowedText(text, limit) && !hasCredentialAssignment(text, true) && !privateKeyMarker.test(text);
}

const trustSchema = z.literal('untrusted-data');
const outputText = (limit: number) => z.string().min(1).max(limit).refine(value =>
  Buffer.from(value, 'utf8').toString('utf8') === value &&
  [...value].every(char => { const cp = char.codePointAt(0)!; return cp === 10 || cp === 13 || cp === 9 || cp >= 32 && !(cp >= 0x7f && cp <= 0x9f); }));
const skeletonNameText = z.string().min(1).max(256).refine(value =>
  Buffer.from(value, 'utf8').toString('utf8') === value &&
  [...value].every(char => {
    const cp = char.codePointAt(0)!;
    return cp >= 32 && !(cp >= 0x7f && cp <= 0x9f);
  }) && isContextGatewayFragmentAllowed(value, CONTEXT_GATEWAY_LIMITS.maxFileBytes));
const skeletonSignatureText = outputText(2048).refine(value =>
  isContextGatewayFragmentAllowed(value, CONTEXT_GATEWAY_LIMITS.maxFileBytes));
const skeletonSymbolSchema = z.strictObject({
  name: skeletonNameText,
  kind: z.enum(['import', 'export', 'type', 'interface', 'class', 'property', 'method', 'function', 'decorator', 'other']),
  startLine: lineNumber,
  endLine: lineNumber,
  startOffset: byteCount,
  endOffset: byteCount,
  signature: skeletonSignatureText,
  omittedBody: z.boolean(),
  signatureTruncated: z.boolean().optional(),
}).refine(symbol => symbol.startLine <= symbol.endLine && symbol.startOffset <= symbol.endOffset);
export type ContextGatewaySkeletonSymbol = z.infer<typeof skeletonSymbolSchema>;
const skeletonItemSchema = z.strictObject({
  path: ContextPathV1Schema,
  fileDigest: sha256,
  symbols: z.array(skeletonSymbolSchema).max(256),
  trust: trustSchema,
});
const sliceItemSchema = z.strictObject({
  path: ContextPathV1Schema,
  fileDigest: sha256,
  contentSha256: sha256,
  startLine: lineNumber,
  endLine: lineNumber,
  startOffset: byteCount.optional(),
  endOffset: byteCount.optional(),
  content: z.string().min(1).max(CONTEXT_GATEWAY_LIMITS.maxFileBytes)
    .refine(content => isContextGatewayFragmentAllowed(content, CONTEXT_GATEWAY_LIMITS.maxFileBytes)),
  trust: trustSchema,
}).refine(item => {
  if (item.startLine > item.endLine || item.contentSha256 !== textSha256(item.content)) return false;
  if (item.startOffset !== undefined || item.endOffset !== undefined) {
    if (item.startOffset === undefined || item.endOffset === undefined) return false;
    return item.startOffset < item.endOffset &&
      byteLength(item.content) === item.endOffset - item.startOffset;
  }
  return textLineCount(item.content) === item.endLine - item.startLine + 1;
});
const searchMatchSchema = z.strictObject({
  line: lineNumber,
  column: lineNumber,
  offset: byteCount,
  length: z.number().int().min(1).max(CONTEXT_GATEWAY_LIMITS.maxFileBytes),
  text: outputText(2048),
  truncated: z.boolean(),
});
const searchItemSchema = z.strictObject({
  path: ContextPathV1Schema,
  fileDigest: sha256,
  matches: z.array(searchMatchSchema).min(1).max(5),
  trust: trustSchema,
});
const outputEvidenceSchema = z.strictObject({
  line: lineNumber,
  text: outputText(2048),
  offset: byteCount,
});
const outputItemSchema = z.strictObject({
  outputRef: outputRefSchema,
  kind: z.enum(['test', 'build', 'lint', 'git', 'generic']),
  exitCode: z.number().int().min(-2147483648).max(2147483647).nullable(),
  signal: z.string().min(1).max(64).refine(value => /^[A-Z0-9_+-]+$/.test(value)).nullable(),
  timedOut: z.boolean(),
  status: z.enum(['pass', 'fail', 'unknown']),
  summary: outputText(4096),
  evidence: z.array(outputEvidenceSchema).max(64),
  originalAvailable: z.boolean(),
  trust: trustSchema,
});
const skeletonDataSchema = z.strictObject({ items: z.array(skeletonItemSchema).max(50) });
const sliceDataSchema = z.strictObject({ items: z.array(sliceItemSchema).length(1) });
const searchDataSchema = z.strictObject({ items: z.array(searchItemSchema).max(20) });
const outputDataSchema = z.strictObject({ items: z.array(outputItemSchema).max(8) });
const emptyDataSchema = z.strictObject({ items: z.tuple([]) });
const sourceSchema = z.strictObject({
  contextRef: contextRefSchema,
  revision: GitRevisionV1Schema,
  digest: sha256,
});
const metricsSchema = z.strictObject({
  sourceBytes: byteCount,
  responseBytes: z.number().int().min(1).max(CONTEXT_GATEWAY_LIMITS.maxResponseBytes),
  estimatedInputTokensBefore: z.null(),
  estimatedInputTokensAfter: z.null(),
  tokenizer: z.null(),
});
const okCompletenessSchema = z.strictObject({
  complete: z.literal(true),
  omittedCount: z.literal(0),
  reason: z.null(),
});
const partialCompletenessSchema = z.strictObject({
  complete: z.literal(false),
  omittedCount: byteCount.nullable(),
  reason: z.enum(PARTIAL_REASONS),
});
const blockedCompletenessSchema = z.strictObject({
  complete: z.literal(false),
  omittedCount: z.null(),
  reason: z.enum(BLOCKED_REASONS),
});
const unavailableCompletenessSchema = z.strictObject({
  complete: z.literal(false),
  omittedCount: z.null(),
  reason: z.enum(UNAVAILABLE_REASONS),
});
const authorityFields = {
  schemaVersion: z.literal(1),
  metrics: metricsSchema,
  executionAuthorized: z.literal(false),
  networkAuthorized: z.literal(false),
};
function responseVariants<const O extends ContextGatewayOperation, D extends z.ZodType>(
  operation: O, data: D, requireCursorOnPartial = false,
) {
  const ok = z.strictObject({
    ...authorityFields,
    operation: z.literal(operation),
    status: z.literal('ok'),
    source: sourceSchema,
    completeness: okCompletenessSchema,
    data,
    nextCursor: z.null(),
  });
  const partial = z.strictObject({
    ...authorityFields,
    operation: z.literal(operation),
    status: z.literal('partial'),
    source: sourceSchema,
    completeness: partialCompletenessSchema,
    data,
    nextCursor: requireCursorOnPartial ? cursorSchema : cursorSchema.nullable(),
  });
  const blocked = z.strictObject({
    ...authorityFields,
    operation: z.literal(operation),
    status: z.literal('blocked'),
    source: sourceSchema,
    completeness: blockedCompletenessSchema,
    data: emptyDataSchema,
    nextCursor: z.null(),
  });
  const unavailable = z.strictObject({
    ...authorityFields,
    operation: z.literal(operation),
    status: z.literal('unavailable'),
    source: sourceSchema.nullable(),
    completeness: unavailableCompletenessSchema,
    data: emptyDataSchema,
    nextCursor: z.null(),
  }).refine(response => response.completeness.reason === 'context-unavailable'
    ? response.source === null : response.source !== null);
  return z.discriminatedUnion('status', [ok, partial, blocked, unavailable]);
}
export const ContextGatewaySkeletonResponseV1Schema = responseVariants('skeleton', skeletonDataSchema);
export const ContextGatewaySliceResponseV1Schema = responseVariants('slice', sliceDataSchema, true);
export const ContextGatewaySearchResponseV1Schema = responseVariants('search', searchDataSchema);
export const ContextGatewayOutputResponseV1Schema = responseVariants('output', outputDataSchema);
export const ContextGatewayResponseV1Schema = z.discriminatedUnion('operation', [
  ContextGatewaySkeletonResponseV1Schema,
  ContextGatewaySliceResponseV1Schema,
  ContextGatewaySearchResponseV1Schema,
  ContextGatewayOutputResponseV1Schema,
]);
export type ContextGatewayResponseV1 = z.infer<typeof ContextGatewayResponseV1Schema>;

type SealedDraft = Omit<ContextGatewayResponseV1, 'metrics'> & {
  metrics: Omit<ContextGatewayResponseV1['metrics'], 'responseBytes'>;
};

function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

function declaredContentExceedsBudget(draft: unknown, limit: number): boolean {
  try {
    if (!draft || typeof draft !== 'object') return false;
    const dataDesc = Object.getOwnPropertyDescriptor(draft, 'data');
    if (!dataDesc || !('value' in dataDesc) || !dataDesc.value || typeof dataDesc.value !== 'object') return false;
    const itemsDesc = Object.getOwnPropertyDescriptor(dataDesc.value, 'items');
    if (!itemsDesc || !('value' in itemsDesc) || !Array.isArray(itemsDesc.value)) return false;
    for (const item of itemsDesc.value) {
      if (!item || typeof item !== 'object') continue;
      const contentDesc = Object.getOwnPropertyDescriptor(item, 'content');
      if (contentDesc && 'value' in contentDesc && typeof contentDesc.value === 'string' &&
          byteLength(contentDesc.value) > limit) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/** Seal a response with exact canonical byte accounting and a hard budget. */
export function sealContextGatewayResponse(draft: SealedDraft, maxAllowedBytes?: number): Readonly<ContextGatewayResponseV1> {
  const limit = maxAllowedBytes ?? CONTEXT_GATEWAY_LIMITS.maxResponseBytes;
  if (!Number.isSafeInteger(limit) || limit < CONTEXT_GATEWAY_LIMITS.minResponseBytes || limit > CONTEXT_GATEWAY_LIMITS.maxResponseBytes)
    return fail('over-budget');
  if (declaredContentExceedsBudget(draft, limit)) return fail('over-budget');
  const copied = safeCopy(draft, 'invalid-response');
  const parsed = ContextGatewayResponseV1Schema.safeParse({ ...(copied as object), metrics: { ...(copied as { metrics: object }).metrics, responseBytes: limit } });
  if (!parsed.success) return fail('invalid-response');
  let responseBytes = limit;
  for (let attempt = 0; attempt < 10; attempt++) {
    const candidate = { ...parsed.data, metrics: { ...parsed.data.metrics, responseBytes } };
    const text = canonicalDeliveryJson(candidate) + '\n';
    const size = byteLength(text);
    if (size === responseBytes) {
      if (size > limit || size > CONTEXT_GATEWAY_LIMITS.maxResponseBytes) return fail('over-budget');
      const final = ContextGatewayResponseV1Schema.safeParse(candidate);
      if (!final.success) return fail('invalid-response');
      return freeze(final.data);
    }
    responseBytes = size;
  }
  return fail('invalid-response');
}

/** Strict serializer; rejects non-canonical metrics and over-budget responses. */
export function serializeContextGatewayResponse(input: unknown, maxBytes?: number): string {
  const copied = safeCopy(input, 'invalid-response');
  const parsed = ContextGatewayResponseV1Schema.safeParse(copied);
  if (!parsed.success) return fail('invalid-response');
  const response = parsed.data;
  const text = canonicalDeliveryJson(response) + '\n';
  const size = byteLength(text);
  if (size !== response.metrics.responseBytes || size > CONTEXT_GATEWAY_LIMITS.maxResponseBytes ||
      (maxBytes !== undefined && size > maxBytes)) return fail('over-budget');
  return text;
}

/** Deterministic digest for a validated response (metadata binding, not authority). */
export function contextGatewayResponseDigest(response: unknown): string {
  const text = serializeContextGatewayResponse(response);
  return deliveryDigest('evidence', { contextGatewayResponse: text });
}

export function parseContextGatewayRequestFromJson(bytes: Uint8Array): ContextGatewayRequestV1 {
  let decoded: unknown;
  try { decoded = decodeDeliveryJson(bytes); } catch { return fail('invalid-input'); }
  const parsed = ContextGatewayRequestV1Schema.safeParse(decoded);
  if (!parsed.success) return fail('invalid-input');
  return parsed.data;
}
