import { createHash } from 'node:crypto';
import { z } from 'zod';
import { DELIVERY_MAX_BYTES, GitRevisionV1Schema, RelativePrefixV1Schema } from './contracts';
import { canonicalDeliveryJson, decodeDeliveryJson } from './snapshots';

export const CONTEXT_INPUT_MAX_BYTES = DELIVERY_MAX_BYTES;
export const CONTEXT_OUTPUT_MAX_BYTES = 64 * 1024;
const contextOutputBudget = z.number().int().min(256).max(CONTEXT_OUTPUT_MAX_BYTES);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const byteLength = (text: string) => Buffer.byteLength(text, 'utf8');
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

export class ContextPackError extends Error {
  constructor(readonly code: 'invalid-input' | 'stale-revision' | 'invalid-provenance' | 'conflicting-source' | 'mandatory-over-budget' | 'required-evidence-unavailable' | 'required-evidence-over-budget' | 'invalid-output') {
    super(code);
    this.name = 'ContextPackError';
  }
}
function fail(code: ContextPackError['code']): never {
  throw new ContextPackError(code);
}

// Closed local-input policy; no claims about complete secret detection. Reject
// common sensitive/generated locations and binary suffixes before ranking.
const blockedSegments = new Set([
  '.git', '.ssh', '.aws', '.gnupg', '.kube', '.docker', '.config', '.cache',
  '.angular', '.next', '.codex', '.opencode', '.claude', '.local', 'node_modules',
  'vendor', 'dist', 'build', 'coverage', 'target', 'secrets',
  'credentials', 'keys',
]);
const unsafeFilename = /^(?:\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc|id_rsa(?:\.pub)?|id_ed25519(?:\.pub)?|credentials?(?:\..*)?|secrets?(?:\..*)?)$/i;
const unsafeSuffix = /\.(?:pem|key|pfx|p12|jks|keystore|kdbx|der|crt|cer|gpg|pgp|jpg|jpeg|png|gif|webp|ico|pdf|zip|gz|tgz|rar|7z|tar|jar|war|class|exe|dll|so|wasm|bin|db|sqlite|sqlite3|mp3|mp4|wav|woff2?|ttf|otf)$/i;
export const ContextPathV1Schema = RelativePrefixV1Schema.refine(path => {
  const segments = path.toLowerCase().split('/');
  return segments.every(segment => !blockedSegments.has(segment) && !unsafeFilename.test(segment)) &&
    !unsafeSuffix.test(segments[segments.length - 1]);
});
const privateKeyMarker = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----/i;
const credentialAssignment = /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|client[_-]?secret)\s*[:=]\s*(['"])[^"'\r\n]{8,}\1/i;
const credentialLine = /^\s*(?:password|passwd|secret|api[_-]?key|access[_-]?token|client[_-]?secret)\s*=\s*[A-Za-z0-9_.+/=-]{8,}\s*$/im;
const safeText = (limit: number) => z.string().min(1).max(limit).refine(s =>
  s.trim().length > 0 && byteLength(s) <= limit &&
  Buffer.from(s, 'utf8').toString('utf8') === s &&
  [...s].every(c => c === '\n' || c === '\r' || c === '\t' || c.codePointAt(0)! >= 32 && !(/^[\u007f-\u009f]$/u.test(c))) &&
  !/\r(?!\n)/.test(s) && !privateKeyMarker.test(s) && !credentialAssignment.test(s) && !credentialLine.test(s));

// Shared read-only admission guard for committed-blob retrieval. It is not a
// secret scanner; the caller must still authorize scope and redact content.
export function isContextTextAllowed(text: unknown, limit: number): text is string {
  return Number.isSafeInteger(limit) && limit >= 1 && limit <= 32 * 1024 && safeText(limit).safeParse(text).success;
}
const requirementSchema = z.strictObject({
  id: z.string().regex(/^REQ-[A-Z0-9][A-Z0-9_-]{0,62}$/),
  text: safeText(2048),
});
const sourceSchema = z.strictObject({
  path: ContextPathV1Schema,
  revision: GitRevisionV1Schema,
  startLine: z.number().int().min(1).max(1_000_000),
  endLine: z.number().int().min(1).max(1_000_000),
  contentSha256: sha256,
}).refine(source => source.startLine <= source.endLine);
const taskSchema = z.strictObject({
  taskId: z.string().regex(/^TASK-[A-Z0-9][A-Z0-9_-]{0,62}$/),
  revision: GitRevisionV1Schema,
  objective: safeText(4096),
  requirements: z.array(requirementSchema).min(1).max(24).refine(rows => new Set(rows.map(r => r.id)).size === rows.length),
  focusPaths: z.array(ContextPathV1Schema).max(24).refine(rows => new Set(rows).size === rows.length),
  requiredEvidence: z.array(sourceSchema).min(1).max(24).refine(rows =>
    new Set(rows.map(r => JSON.stringify([r.path, r.startLine, r.endLine]))).size === rows.length).optional(),
});
const prioritySchema = z.enum(['high', 'normal', 'low']);
const fragmentFields = {
  source: sourceSchema,
  priority: prioritySchema,
  kind: z.enum(['code', 'document', 'test', 'configuration', 'other']),
  content: safeText(8192),
};
const fragmentSchema = z.strictObject(fragmentFields);
const selectedFragmentSchema = z.strictObject({
  ...fragmentFields,
  trust: z.literal('untrusted-data'),
});
export const ContextPackInputV1Schema = z.strictObject({
  schemaVersion: z.literal(1),
  task: taskSchema,
  maxOutputBytes: contextOutputBudget,
  fragments: z.array(fragmentSchema).max(64),
});
export type ContextPackInputV1 = z.infer<typeof ContextPackInputV1Schema>;
type Fragment = z.infer<typeof fragmentSchema>;
type ContextTask = z.infer<typeof taskSchema>;
type SelectedFragment = z.infer<typeof selectedFragmentSchema>;
const count = z.number().int().min(0).max(64);
const boundedBytes = z.number().int().min(0).max(CONTEXT_INPUT_MAX_BYTES);

export const ContextPackV1Schema = z.strictObject({
  schemaVersion: z.literal(1),
  mode: z.literal('offline-context-pack'),
  taskAuthority: z.literal('caller-declared-unverified'),
  executionAuthorized: z.literal(false),
  task: taskSchema,
  fragments: z.array(selectedFragmentSchema).max(64),
  metrics: z.strictObject({
    suppliedFragments: count,
    selectedFragments: count,
    omitted: z.strictObject({ duplicate: count, budget: count }),
    suppliedContentBytes: boundedBytes,
    selectedContentBytes: boundedBytes,
  }),
  budget: z.strictObject({
    maxOutputBytes: contextOutputBudget,
    serializedBytes: z.number().int().min(1).max(CONTEXT_OUTPUT_MAX_BYTES),
    approximateSerializedTextTokens: z.number().int().min(1).max(CONTEXT_OUTPUT_MAX_BYTES),
    estimationMethod: z.literal('rough-utf8-bytes-divided-by-4'),
    serialization: z.literal('canonical-json-lf'),
  }),
}).refine(pack => pack.metrics.selectedFragments === pack.fragments.length &&
  pack.metrics.suppliedFragments === pack.metrics.selectedFragments + pack.metrics.omitted.duplicate + pack.metrics.omitted.budget &&
  pack.metrics.selectedContentBytes === pack.fragments.reduce((sum, fragment) => sum + byteLength(fragment.content), 0) &&
  pack.metrics.selectedContentBytes <= pack.metrics.suppliedContentBytes &&
  pack.budget.serializedBytes <= pack.budget.maxOutputBytes &&
  Math.ceil(pack.budget.serializedBytes / 4) === pack.budget.approximateSerializedTextTokens);
export type ContextPackV1 = z.infer<typeof ContextPackV1Schema>;

function validateInput(input: unknown): ContextPackInputV1 {
  // Existing strict bounded JSON round-trip rejects non-JSON prototypes,
  // getters, duplicate-key bytes (CLI), non-integer numbers and lone surrogates.
  let decoded: unknown;
  try {
    decoded = decodeDeliveryJson(Buffer.from(canonicalDeliveryJson(input), 'utf8'));
  } catch {
    return fail('invalid-input');
  }
  const parsed = ContextPackInputV1Schema.safeParse(decoded);
  if (!parsed.success) return fail('invalid-input');
  return parsed.data;
}
function contentLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  return lines;
}
type RequiredRange = {path: string; startLine: number; endLine: number};
function rangeOrder(a: RequiredRange, b: RequiredRange): number {
  return compare(a.path, b.path) || a.startLine - b.startLine || a.endLine - b.endLine;
}
export function requiredEvidenceRanges(task: ContextTask): RequiredRange[] {
  const ranges: RequiredRange[] = [];
  for (const declaration of [...(task.requiredEvidence ?? [])].sort(rangeOrder)) {
    if (declaration.revision.algorithm !== task.revision.algorithm || declaration.revision.hash !== task.revision.hash)
      return fail('stale-revision');
    const previous = ranges.at(-1);
    if (previous?.path === declaration.path && declaration.startLine <= previous.endLine) {
      previous.endLine = Math.max(previous.endLine, declaration.endLine);
    } else {
      ranges.push({path: declaration.path, startLine: declaration.startLine, endLine: declaration.endLine});
    }
  }
  return ranges;
}
const sameRange = (a: RequiredRange, b: RequiredRange) =>
  a.path === b.path && a.startLine === b.startLine && a.endLine === b.endLine;
const overlaps = (a: RequiredRange, b: RequiredRange) =>
  a.path === b.path && a.startLine <= b.endLine && a.endLine >= b.startLine;

/** Exact required-union snippets, including original line terminators. */
export function requiredEvidenceFragments(task: ContextTask, fragments: readonly Fragment[]): Set<Fragment> {
  const ranges = requiredEvidenceRanges(task);
  const required = new Set<Fragment>();
  for (const range of ranges) {
    const fragment = fragments.find(f => sameRange(f.source, range));
    if (!fragment) return fail('required-evidence-unavailable');
    const lines = fragment.content.match(/[^\n]*\n|[^\n]+$/g) ?? [];
    for (const declaration of task.requiredEvidence ?? []) {
      if (!overlaps(declaration, range)) continue;
      const selected = lines.slice(declaration.startLine - range.startLine, declaration.endLine - range.startLine + 1).join('');
      if (createHash('sha256').update(selected, 'utf8').digest('hex') !== declaration.contentSha256)
        return fail('required-evidence-unavailable');
    }
    // Duplicate exact-range records are handled by selectUnique. Mark all
    // such records required so ranking is independent of request order.
    for (const f of fragments) if (sameRange(f.source, range)) required.add(f);
  }
  return required;
}
const priorityOrder = { high: 0, normal: 1, low: 2 } as const;

function selectUnique(task: ContextTask, fragments: Fragment[]): Fragment[] {
  const sourceRecords = new Map<string, string>();
  const pathLines = new Map<string, Map<number, string>>();
  for (const fragment of fragments) {
    const { source, content } = fragment;
    if (source.revision.algorithm !== task.revision.algorithm || source.revision.hash !== task.revision.hash)
      return fail('stale-revision');
    const lines = contentLines(content);
    if (lines.length !== source.endLine - source.startLine + 1 ||
        createHash('sha256').update(content, 'utf8').digest('hex') !== source.contentSha256)
      return fail('invalid-provenance');
    const sourceKey = canonicalDeliveryJson(source);
    // Exact path and range cannot disagree on data or caller priority/kind.
    const refKey = canonicalDeliveryJson([source.path, source.startLine, source.endLine]);
    const record = canonicalDeliveryJson([sourceKey, fragment.priority, fragment.kind, content]);
    const previous = sourceRecords.get(refKey);
    if (previous !== undefined && previous !== record) return fail('conflicting-source');
    sourceRecords.set(refKey, record);
    const knownLines = pathLines.get(source.path) ?? new Map<number, string>();
    for (let i = 0; i < lines.length; i++) {
      const n = source.startLine + i;
      const previousLine = knownLines.get(n);
      if (previousLine !== undefined && previousLine !== lines[i]) return fail('conflicting-source');
      knownLines.set(n, lines[i]);
    }
    pathLines.set(source.path, knownLines);
  }
  const required = requiredEvidenceFragments(task, fragments);
  const requiredRanges = requiredEvidenceRanges(task);
  const focus = new Set(task.focusPaths);
  const ranked = [...fragments].sort((a, b) =>
    Number(required.has(b)) - Number(required.has(a)) ||
    Number(focus.has(b.source.path)) - Number(focus.has(a.source.path)) ||
    priorityOrder[a.priority] - priorityOrder[b.priority] ||
    compare(a.source.path, b.source.path) || a.source.startLine - b.source.startLine ||
    a.source.endLine - b.source.endLine || compare(a.source.contentSha256, b.source.contentSha256));
  // Identical content receives one deterministic representative, even across
  // paths. No text is merged, rewritten or silently split into new provenance.
  const seen = new Set<string>();
  const seenRequired = new Set<string>();
  return ranked.filter(fragment => {
    const key = fragment.source.contentSha256;
    if (required.has(fragment)) {
      // Equal content at distinct explicitly required paths/ranges is still
      // distinct mandatory provenance, never deduplicated across sources.
      const sourceKey = canonicalDeliveryJson(fragment.source);
      if (seenRequired.has(sourceKey)) return false;
      seenRequired.add(sourceKey);
      seen.add(key);
      return true;
    }
    // Required interval unions already preserve exact overlapping evidence.
    // Optional snippets overlapping required spans are omitted, not repeated.
    if (seen.has(key) || requiredRanges.some(range => overlaps(range, fragment.source))) return false;
    seen.add(key);
    return true;
  });
}
function materialize(task: ContextTask, selected: SelectedFragment[], supplied: Fragment[], duplicate: number, budgetOmitted: number, maxOutputBytes: number): ContextPackV1 {
  const pack: ContextPackV1 = {
    schemaVersion: 1,
    mode: 'offline-context-pack',
    taskAuthority: 'caller-declared-unverified',
    executionAuthorized: false,
    task,
    fragments: [...selected],
    metrics: {
      suppliedFragments: supplied.length,
      selectedFragments: selected.length,
      omitted: { duplicate, budget: budgetOmitted },
      suppliedContentBytes: supplied.reduce((sum, f) => sum + byteLength(f.content), 0),
      selectedContentBytes: selected.reduce((sum, f) => sum + byteLength(f.content), 0),
    },
    budget: {
      maxOutputBytes, serializedBytes: 0, approximateSerializedTextTokens: 0,
      estimationMethod: 'rough-utf8-bytes-divided-by-4', serialization: 'canonical-json-lf',
    },
  };
  // Integer fields include their own printed digits. Iterate until fixed so
  // budget accounts for the complete canonical JSON *and* CLI trailing LF.
  for (let i = 0; i < 10; i++) {
    const bytes = byteLength(canonicalDeliveryJson(pack) + '\n');
    const estimate = Math.ceil(bytes / 4);
    if (pack.budget.serializedBytes === bytes && pack.budget.approximateSerializedTextTokens === estimate) return pack;
    pack.budget.serializedBytes = bytes;
    pack.budget.approximateSerializedTextTokens = estimate;
  }
  return fail('invalid-output');
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

/** Pure preview over explicitly supplied snippets. No repository reads or model requests. */
export function buildContextPack(input: unknown): Readonly<ContextPackV1> {
  const parsed = validateInput(input);
  const task: ContextTask = {
    ...parsed.task,
    requirements: [...parsed.task.requirements].sort((a, b) => compare(a.id, b.id)),
    focusPaths: [...parsed.task.focusPaths].sort(compare),
    ...(parsed.task.requiredEvidence ? {requiredEvidence: [...parsed.task.requiredEvidence].sort(rangeOrder)} : {}),
  };
  const ranked = selectUnique(task, parsed.fragments);
  const required = requiredEvidenceFragments(task, ranked);
  const duplicate = parsed.fragments.length - ranked.length;
  const selected: SelectedFragment[] = [];
  let omitted = ranked.length;
  let pack = materialize(task, selected, parsed.fragments, duplicate, omitted, parsed.maxOutputBytes);
  if (pack.budget.serializedBytes > parsed.maxOutputBytes) return fail('mandatory-over-budget');
  for (const fragment of ranked) {
    const next: SelectedFragment = { ...fragment, trust: 'untrusted-data' };
    const candidate = materialize(task, [...selected, next], parsed.fragments, duplicate, omitted - 1, parsed.maxOutputBytes);
    if (candidate.budget.serializedBytes <= parsed.maxOutputBytes) {
      selected.push(next);
      omitted--;
      pack = candidate;
    } else if (required.has(fragment)) {
      return fail('required-evidence-over-budget');
    }
  }
  if (!ContextPackV1Schema.safeParse(pack).success) return fail('invalid-output');
  return freeze(pack);
}
/** Strict JSON input entry point for stdin, including duplicate-key and invalid UTF-8 rejection. */
export function buildContextPackFromJson(bytes: Uint8Array): Readonly<ContextPackV1> {
  let input: unknown;
  try {
    input = decodeDeliveryJson(bytes);
  } catch {
    return fail('invalid-input');
  }
  return buildContextPack(input);
}
export function serializeContextPack(pack: Readonly<ContextPackV1>): string {
  let result: string;
  try {
    result = canonicalDeliveryJson(pack) + '\n';
    const parsed = ContextPackV1Schema.safeParse(decodeDeliveryJson(Buffer.from(result, 'utf8')));
    if (!parsed.success) return fail('invalid-output');
    const ranked = selectUnique(parsed.data.task, parsed.data.fragments);
    if (ranked.length !== parsed.data.fragments.length || ranked.some((f, index) => f !== parsed.data.fragments[index]))
      return fail('invalid-output');
  } catch {
    return fail('invalid-output');
  }
  const bytes = byteLength(result);
  if (bytes !== pack.budget.serializedBytes || bytes > pack.budget.maxOutputBytes ||
      Math.ceil(bytes / 4) !== pack.budget.approximateSerializedTextTokens)
    return fail('invalid-output');
  return result;
}
