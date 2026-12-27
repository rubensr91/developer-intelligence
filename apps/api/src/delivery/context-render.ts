import { createHash } from 'node:crypto';
import { CONTEXT_OUTPUT_MAX_BYTES, ContextPackV1Schema, serializeContextPack, requiredEvidenceFragments, type ContextPackV1 } from './context-pack';
import { canonicalDeliveryJson, decodeDeliveryJson } from './snapshots';

const bytes = (text: string) => Buffer.byteLength(text, 'utf8');
const digest = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
type Fragment = ContextPackV1['fragments'][number];
type Row = [ref: string, path: string, firstLine: number, lastLine: number, text: string];

export class ContextRenderError extends Error {
  constructor(readonly code: 'invalid-pack' | 'invalid-budget' | 'mandatory-over-budget' | 'required-evidence-over-budget' | 'invalid-artifact') {
    super(code);
    this.name = 'ContextRenderError';
  }
}

function validatedPack(raw: unknown) {
  // Decode the bounded canonical bytes before accessing caller data. The
  // existing serializer verifies schema, provenance, ranking and byte budget.
  try {
    const value = ContextPackV1Schema.parse(decodeDeliveryJson(Buffer.from(canonicalDeliveryJson(raw), 'utf8')));
    return {pack: value, serialized: serializeContextPack(value)};
  } catch {
    throw new ContextRenderError('invalid-pack');
  }
}
function freeze<T>(value: T): Readonly<T> {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

// JSON string quoting is reversible (including control characters). Escape
// HTML-significant characters and bidi controls too, so no snippet may close
// a structural envelope or hide it through those characters. This does not
// neutralize semantic prompt injection in natural-language text.
function envelope(value: unknown): string {
  return JSON.stringify(value).replace(/[<>&\u2028\u2029\u202a-\u202e\u2066-\u2069]/g,
    char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0')) + '\n';
}
const ref = (index: number) => 'F' + String(index + 1).padStart(2, '0');
function row(fragment: Fragment, index: number): Row {
  return [ref(index), fragment.source.path, fragment.source.startLine, fragment.source.endLine, fragment.content];
}

/**
 * Pure local preview of an already valid pack. Only complete snippets are
 * retained, in original ranked order. No I/O, model requests or authority.
 */
export function renderContextPack(rawPack: unknown, maxRenderBytes: number) {
  if (!Number.isSafeInteger(maxRenderBytes) || maxRenderBytes < 1 || maxRenderBytes > CONTEXT_OUTPUT_MAX_BYTES)
    throw new ContextRenderError('invalid-budget');
  const {pack, serialized} = validatedPack(rawPack);
  const rows: Row[] = [];
  const task = pack.task;
  const required = requiredEvidenceFragments(task, pack.fragments);
  const requiredRefs = pack.fragments.flatMap((f, index) => required.has(f) ? [ref(index)] : []);
  const render = (selected: Row[]) => envelope({
    v: 1,
    taskAuthority: 'caller-declared-unverified',
    executionAuthorized: false,
    task: task.taskId,
    objective: task.objective,
    requirements: task.requirements.map(r => [r.id, r.text]),
    focusPaths: task.focusPaths,
    ...(task.requiredEvidence ? {requiredEvidenceRefs: requiredRefs} : {}),
    omitted: {packDuplicate: pack.metrics.omitted.duplicate, packBudget: pack.metrics.omitted.budget,
      renderBudget: pack.fragments.length - selected.length},
    untrustedDataFormat: ['ref','path','firstLine','lastLine','text'],
    untrustedData: selected,
  });
  let rendered = render(rows);
  if (bytes(rendered) > maxRenderBytes) throw new ContextRenderError('mandatory-over-budget');
  for (const [index, fragment] of pack.fragments.entries()) {
    const next = row(fragment, index);
    const candidate = render([...rows, next]);
    if (bytes(candidate) <= maxRenderBytes) {
      rows.push(next);
      rendered = candidate;
    } else if (required.has(fragment)) {
      throw new ContextRenderError('required-evidence-over-budget');
    }
  }
  const included = new Set(rows.map(r => r[0]));
  const selectedContentBytes = rows.reduce((sum, r) => sum + bytes(r[4]), 0);
  const sidecar = {
    schemaVersion: 1,
    mode: 'offline-context-render-audit',
    executionAuthorized: false,
    taskId: task.taskId,
    revision: task.revision,
    inputPackSha256: digest(serialized),
    renderSha256: digest(rendered),
    inputPackMetrics: pack.metrics,
    maxRenderBytes,
    renderBytes: bytes(rendered),
    inputPackSerializedBytes: bytes(serialized),
    selectedContentBytes,
    renderOverheadBytes: bytes(rendered) - selectedContentBytes,
    renderedFragments: rows.length,
    omittedByRenderBudget: pack.fragments.length - rows.length,
    approximateRenderTextTokens: Math.ceil(bytes(rendered) / 4),
    estimationMethod: 'rough-utf8-bytes-divided-by-4',
    actualTokenSavings: null,
    ...(task.requiredEvidence ? {requiredEvidence: task.requiredEvidence, requiredEvidenceRefs: requiredRefs} : {}),
    references: pack.fragments.map((fragment, index) => ({
      ref: ref(index), source: fragment.source, kind: fragment.kind, priority: fragment.priority,
      trust: fragment.trust, included: included.has(ref(index)),
    })),
  } as const;
  return freeze({rendered, sidecar});
}

/**
 * Verify the exact render and its separate audit mapping against the original
 * validated pack, not caller-provided digest labels. Strict canonical
 * equality rejects missing/extra references, changed digests and metrics.
 * Integrity binding only, not a signature or grant of authority.
 */
export function verifyContextRender(rawPack: unknown, rendered: unknown, rawSidecar: unknown): true {
  try {
    if (typeof rendered !== 'string' || bytes(rendered) > CONTEXT_OUTPUT_MAX_BYTES) throw new Error();
    const canonical = canonicalDeliveryJson(rawSidecar);
    const parsed: unknown = decodeDeliveryJson(Buffer.from(canonical, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !('maxRenderBytes' in parsed) || typeof parsed.maxRenderBytes !== 'number')
      throw new Error();
    const expected = renderContextPack(rawPack, parsed.maxRenderBytes);
    if (expected.rendered !== rendered || canonicalDeliveryJson(expected.sidecar) !== canonical) throw new Error();
    return true;
  } catch {
    throw new ContextRenderError('invalid-artifact');
  }
}
