import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ContextPackInputV1Schema, ContextPathV1Schema, buildContextPack, ContextPackError, requiredEvidenceRanges, isContextTextAllowed, type ContextPackInputV1 } from './context-pack';
import { ContextRetrievalError, CONTEXT_RETRIEVAL_LIMITS, openCommittedContext, withinContextPrefix } from './context-git';
import { canonicalDeliveryJson, decodeDeliveryJson } from './snapshots';

const bytes = (text: string) => Buffer.byteLength(text, 'utf8');
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const stopwords = new Set([
  'the', 'and', 'for', 'with', 'from', 'this', 'that', 'into', 'when', 'should', 'must', 'not',
  'una', 'uno', 'para', 'con', 'por', 'que', 'los', 'las', 'del', 'sin', 'como', 'debe', 'este',
]);
const retrievalSchema = z.strictObject({
  schemaVersion: z.literal(1),
  checkout: z.string().min(1).max(1024).refine(path => [...path].every(c => c.codePointAt(0)! >= 32 && !(/^[\u007f-\u009f]$/u.test(c)))),
  allowedPrefixes: z.array(ContextPathV1Schema).min(1).max(24).refine(paths => new Set(paths).size === paths.length),
  task: ContextPackInputV1Schema.shape.task,
  maxOutputBytes: ContextPackInputV1Schema.shape.maxOutputBytes,
});
export const ContextRetrievalInputV1Schema = retrievalSchema;
export type ContextRetrievalInputV1 = z.infer<typeof retrievalSchema>;
type Fragment = ContextPackInputV1['fragments'][number];
type RankedFragment = { fragment: Fragment; score: number };

function input(value: unknown): ContextRetrievalInputV1 {
  let decoded: unknown;
  try { decoded = decodeDeliveryJson(Buffer.from(canonicalDeliveryJson(value), 'utf8')); }
  catch { throw new ContextRetrievalError('invalid-input'); }
  const parsed = retrievalSchema.safeParse(decoded);
  if (!parsed.success || [...parsed.data.task.focusPaths, ...(parsed.data.task.requiredEvidence ?? []).map(r => r.path)].some(path =>
    !parsed.data.allowedPrefixes.some(prefix => withinContextPrefix(path, prefix))))
    throw new ContextRetrievalError('invalid-input');
  return parsed.data;
}
function terms(value: string): string[] {
  return (value.normalize('NFKD').replace(/\p{M}/gu, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    .toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter(term => term.length >= 3 && !stopwords.has(term));
}
function queryTerms(task: ContextRetrievalInputV1['task']): Set<string> {
  // The focus basename contributes symbol terms, not generic directory
  // names like src or file suffixes shared by unrelated files.
  const values = [task.objective, ...task.requirements.map(r => r.text),
    ...task.focusPaths.map(path => path.split('/').at(-1)!.replace(/\.[^.]+$/, ''))];
  return new Set([...new Set(values.flatMap(terms))].sort(compare).slice(0, 64));
}
function matches(value: string, query: Set<string>): number {
  return new Set(terms(value).filter(term => query.has(term))).size;
}
function kind(path: string): Fragment['kind'] {
  const p = path.toLowerCase();
  if (/(?:^|\/)(?:test|tests|__tests__)\//.test(p) || /\.(?:test|spec)\./.test(p)) return 'test';
  if (/\.(?:md|rst|txt)$/.test(p)) return 'document';
  if (p.startsWith('.github/') || /\.(?:json|ya?ml|toml|ini|config|lock)$/.test(p)) return 'configuration';
  if (/\.(?:ts|tsx|js|jsx|mjs|cjs|html|css|scss|py|java|go|rs|rb|php|elixir|ex|exs|sh|cs|kt)$/.test(p)) return 'code';
  return 'other';
}
type Span = { start: number; end: number; content: string; score: number };
function spans(text: string, scores: number[], lines: string[], pathScore: number): Span[] {
  if (bytes(text) <= 8192) return [{start: 0, end: lines.length - 1, content: text, score: Math.max(...scores)}];
  const centers = scores.map((score, index) => ({score, index}))
    .sort((a, b) => b.score - a.score || a.index - b.index);
  const out: Span[] = [];
  for (const center of centers) {
    if (out.length === 2) break;
    if (center.score === 0 && (!pathScore || out.length)) break;
    if (out.some(span => center.index >= span.start && center.index <= span.end) ||
      bytes(lines[center.index]) > 8192) continue;
    let start = center.index, end = center.index, used = bytes(lines[center.index]);
    for (let distance = 1; distance <= 6; distance++) {
      if (start === center.index - distance + 1 && start > 0) {
        const size = bytes(lines[start - 1]);
        if (used + size <= 8192) { used += size; start--; }
      }
      if (end === center.index + distance - 1 && end + 1 < lines.length) {
        const size = bytes(lines[end + 1]);
        if (used + size <= 8192) { used += size; end++; }
      }
    }
    const content = lines.slice(start, end + 1).join('');
    if (out.some(span => start <= span.end && end >= span.start) || !isContextTextAllowed(content, 8192)) continue;
    out.push({start, end, content, score: center.score});
  }
  return out;
}

/**
 * Explicit offline retrieval from a standalone local committed Git snapshot.
 * This is not a model call, index of the worktree, or grant of authority.
 */
export function retrieveCommittedContext(raw: unknown) {
  const parsed = input(raw);
  const request = {schemaVersion: 1 as const, task: parsed.task, maxOutputBytes: parsed.maxOutputBytes, fragments: [] as Fragment[]};
  // Reject impossible mandatory requirements before touching the checkout.
  const {requiredEvidence, ...baseTask} = parsed.task;
  buildContextPack({...request, task: baseTask});
  const required = requiredEvidenceRanges(parsed.task);
  const requiredPaths = new Set(required.map(r => r.path));
  const unavailable = () => { throw new ContextPackError('required-evidence-unavailable'); };
  const snapshot = openCommittedContext(parsed.checkout, parsed.task.revision, parsed.allowedPrefixes);
  const query = queryTerms(parsed.task), focus = new Set(parsed.task.focusPaths);
  const candidates = snapshot.entries.map(entry => ({
    entry, required: requiredPaths.has(entry.path), focused: focus.has(entry.path), pathScore: matches(entry.path, query),
  })).sort((a, b) => Number(b.required) - Number(a.required) || Number(b.focused) - Number(a.focused) || b.pathScore - a.pathScore || compare(a.entry.path, b.entry.path));
  if ([...requiredPaths].some(path => !candidates.some(c => c.entry.path === path))) unavailable();
  const stats = {
    admittedRegularFiles: candidates.length, attemptedFiles: 0, readBlobFiles: 0, readBlobBytes: 0,
    consideredTextFiles: 0, consideredTextBytes: 0, relevantFiles: 0,
    skipped: { ...snapshot.skipped, oversized: 0, readLimit: 0, byteLimit: 0, unsafeText: 0, irrelevant: 0, noWindow: 0, candidateLimit: 0 },
  };
  const ranked: RankedFragment[] = [];
  for (const {entry, required: requiredFile, focused, pathScore} of candidates) {
    const read = snapshot.readBlob(entry);
    if (read.status !== 'read-limit') stats.attemptedFiles++;
    if (read.status !== 'read') {
      if (requiredFile) unavailable();
      if (read.status === 'oversized') stats.skipped.oversized++;
      else if (read.status === 'read-limit') stats.skipped.readLimit++;
      else stats.skipped.byteLimit++;
      continue;
    }
    stats.readBlobFiles++;
    stats.readBlobBytes += read.bytes.length;
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(read.bytes); }
    catch { if (requiredFile) unavailable(); stats.skipped.unsafeText++; continue; }
    if (!isContextTextAllowed(text, CONTEXT_RETRIEVAL_LIMITS.blobBytes) ||
        !Buffer.from(text, 'utf8').equals(read.bytes)) { if (requiredFile) unavailable(); stats.skipped.unsafeText++; continue; }
    stats.consideredTextFiles++;
    stats.consideredTextBytes += read.bytes.length;
    // Keep every original line terminator. CRLF and LF remain byte-exact;
    // no normalization of source content or inferred provenance.
    const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
    if (requiredFile) {
      // Read one verified regular blob under the existing hard limits.
      // Merge overlapping exact operator ranges, then verify each digest
      // against its own complete original lines (not normalized text).
      for (const declaration of requiredEvidence ?? []) {
        if (declaration.path !== entry.path) continue;
        if (declaration.endLine > lines.length ||
            createHash('sha256').update(lines.slice(declaration.startLine - 1, declaration.endLine).join(''), 'utf8').digest('hex') !== declaration.contentSha256)
          unavailable();
      }
      stats.relevantFiles++;
      for (const range of required.filter(r => r.path === entry.path)) {
        const content = lines.slice(range.startLine - 1, range.endLine).join('');
        if (!isContextTextAllowed(content, 8192)) unavailable();
        ranked.push({fragment: {
          source: {path: range.path, startLine: range.startLine, endLine: range.endLine,
            revision: {...parsed.task.revision}, contentSha256: createHash('sha256').update(content, 'utf8').digest('hex')},
          priority: 'high', kind: kind(entry.path), content,
        }, score: 100000});
      }
      // Never duplicate required intervals with lexical windows of the same
      // file. Unselected surrounding text stays optional and omitted.
      continue;
    }
    const scores = lines.map(line => matches(line, query));
    const contentScore = Math.min(20, scores.reduce((sum, score) => sum + score, 0));
    if (!focused && !pathScore && !contentScore) { stats.skipped.irrelevant++; continue; }
    stats.relevantFiles++;
    const windows = spans(text, scores, lines, pathScore || Number(focused));
    if (!windows.length) { stats.skipped.noWindow++; continue; }
    for (const window of windows) {
      const fragment: Fragment = {
        source: {
          path: entry.path, revision: {...parsed.task.revision},
          startLine: window.start + 1, endLine: window.end + 1,
          contentSha256: createHash('sha256').update(window.content, 'utf8').digest('hex'),
        },
        priority: focused || pathScore >= 2 ? 'high' : pathScore || contentScore > 1 ? 'normal' : 'low',
        kind: kind(entry.path), content: window.content,
      };
      ranked.push({fragment, score: Number(focused) * 1000 + pathScore * 30 + contentScore + window.score * 3});
    }
  }
  ranked.sort((a, b) => b.score - a.score || compare(a.fragment.source.path, b.fragment.source.path) ||
    a.fragment.source.startLine - b.fragment.source.startLine);
  for (const {fragment} of ranked) {
    // All candidates inherit the same exact revision but use independent
    // JSON objects. Bound the pack input separately from the pack output.
    if (request.fragments.length >= 64) { stats.skipped.candidateLimit++; continue; }
    try { canonicalDeliveryJson({...request, fragments: [...request.fragments, fragment]}); }
    catch { stats.skipped.candidateLimit++; continue; }
    request.fragments.push(fragment);
  }
  snapshot.assertUnchanged();
  const pack = buildContextPack(request);
  const partial = stats.skipped.oversized + stats.skipped.readLimit + stats.skipped.byteLimit + stats.skipped.candidateLimit > 0;
  return {
    pack,
    report: {
      schemaVersion: 1, mode: 'offline-committed-context', executionAuthorized: false,
      revision: parsed.task.revision, rootTree: snapshot.rootTree,
      coverage: partial ? 'bounded-partial' : 'admitted-scope-scanned',
      limits: CONTEXT_RETRIEVAL_LIMITS,
      ...stats,
      suppliedFragments: request.fragments.length, selectedFragments: pack.metrics.selectedFragments,
      ...(requiredEvidence ? {requiredEvidence: {status: 'complete' as const, declared: requiredEvidence.length, mergedRanges: required.length}} : {}),
      selectedContentBytes: pack.metrics.selectedContentBytes,
      selectedSerializedBytes: pack.budget.serializedBytes,
      // Relative to only the verified and admitted text actually considered,
      // not a whole repository, request token count, or observed saving.
      omittedConsideredTextBytes: stats.consideredTextBytes - pack.metrics.selectedContentBytes,
      baseline: 'considered-admitted-committed-text-bytes',
      estimatedOutputTextTokens: pack.budget.approximateSerializedTextTokens,
      tokenEstimationMethod: pack.budget.estimationMethod,
    },
  };
}
export function retrieveCommittedContextFromJson(raw: Uint8Array) {
  let value: unknown;
  try { value = decodeDeliveryJson(raw); }
  catch { throw new ContextRetrievalError('invalid-input'); }
  return retrieveCommittedContext(value);
}
