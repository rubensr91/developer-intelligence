import { randomBytes } from 'node:crypto';
import { ContextPathV1Schema } from './context-pack';
import { withinPrefix } from './policy-scope';
import { canonicalDeliveryJson } from './snapshots';
import {
  BLOCKED_REASONS, CONTEXT_GATEWAY_LIMITS, ContextGatewayError, UNAVAILABLE_REASONS,
  sealContextGatewayResponse, splitContextGatewayLines,
  type ContextGatewayBlockedReason, type ContextGatewayReason, type ContextGatewayRequestV1,
  type ContextGatewayResponseV1, type ContextGatewaySnapshotFileV1,
} from './context-gateway';

type SearchRequest = Extract<ContextGatewayRequestV1, { operation: 'search' }>;
type SearchSealResponse = typeof sealContextGatewayResponse;
type Clock = { readonly now: () => number };

export const CONTEXT_GATEWAY_SEARCH_LIMITS = Object.freeze({
  maxFilesPerPage: 20,
  maxMatchesPerFile: 5,
  maxSnippetChars: 512,
  snippetContextBefore: 128,
  maxRegexPatternChars: 128,
  maxRegexStates: 192,
  maxRegexRepeat: 16,
  maxRegexGroupDepth: 8,
  maxRegexSteps: 2_000_000,
  cursorTtlMs: 60_000,
  maxCursorStates: 256,
});

const MAX_CURSOR_STATES = CONTEXT_GATEWAY_SEARCH_LIMITS.maxCursorStates;
const PREVIEW_CURSOR = `CUR-${'A'.repeat(32)}`;
const byteLength = (value: string) => Buffer.byteLength(value, 'utf8');
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const cursorTokenPattern = /^CUR-[A-Za-z0-9_-]{16,256}$/;

type SnapshotView = {
  readonly contextRef: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly revision: { readonly algorithm: string; readonly hash: string };
  readonly digest: string;
  readonly allowedPrefixes: readonly string[];
  readonly caps: {
    readonly maxSnapshotEntries: number; readonly maxFileBytes: number; readonly maxTotalReadBytes: number;
    readonly maxResponseBytes: number; readonly maxMetadataBytes: number; readonly maxSliceLines: number;
    readonly timeoutMs: number;
  };
  readonly files: readonly ContextGatewaySnapshotFileV1[];
  lookup(path: unknown): { readonly status: 'ok'; readonly file: ContextGatewaySnapshotFileV1 } | { readonly status: 'blocked' | 'unavailable'; readonly reason: ContextGatewayReason };
  read(path: unknown, startedAt?: number): { readonly status: 'ok'; readonly path: string; readonly bytes: Buffer; readonly text: string; readonly sha256: string; readonly size: number } | { readonly status: 'blocked' | 'unavailable'; readonly reason: ContextGatewayReason };
};

type SearchMatch = {
  line: number;
  column: number;
  offset: number;
  length: number;
  text: string;
  truncated: boolean;
};

type SearchFileResult = {
  path: string;
  fileDigest: string;
  fileIndex: number;
  matches: SearchMatch[];
  matchPositions: Array<{ lineIndex: number; charUnitStart: number }>;
};

type SearchContinuation = { fileIndex: number; lineIndex: number; charUnitStart: number };

export type ContextGatewaySearchCursorState = {
  readonly projectId: string;
  readonly sessionId: string;
  readonly contextRef: string;
  readonly snapshotDigest: string;
  readonly revision: { readonly algorithm: string; readonly hash: string };
  readonly scopeKey: string;
  readonly capsKey: string;
  readonly query: string;
  readonly mode: 'literal' | 'regex-safe';
  readonly pathFilter: string | null;
  readonly nextFileIndex: number;
  readonly nextLineIndex: number;
  readonly nextCharUnitIndex: number;
  readonly expiresAt: number;
};

export type ContextGatewaySearchState = {
  readonly cursors: Map<string, ContextGatewaySearchCursorState>;
  readonly activeScopes: Map<string, number>;
};

export function createContextGatewaySearchState(): ContextGatewaySearchState {
  return { cursors: new Map(), activeScopes: new Map() };
}

function sourceOf(snapshot: SnapshotView) {
  return { contextRef: snapshot.contextRef, revision: { ...snapshot.revision }, digest: snapshot.digest };
}

function searchFailure(
  snapshot: SnapshotView, status: 'blocked' | 'unavailable', reason: ContextGatewayReason,
  sourceBytes: number, maxResponseBytes: number, sealResponse: SearchSealResponse,
): Readonly<ContextGatewayResponseV1> {
  const budget = Math.min(maxResponseBytes, snapshot.caps.maxResponseBytes);
  const allowed = status === 'blocked' ? BLOCKED_REASONS : UNAVAILABLE_REASONS;
  if (!(allowed as readonly string[]).includes(reason)) throw new ContextGatewayError('invalid-input');
  const redactSource = status === 'unavailable' && reason === 'context-unavailable';
  return sealResponse({
    schemaVersion: 1,
    operation: 'search',
    status,
    source: redactSource ? null : sourceOf(snapshot),
    completeness: { complete: false, omittedCount: null, reason },
    data: { items: [] },
    metrics: { sourceBytes, estimatedInputTokensBefore: null, estimatedInputTokensAfter: null, tokenizer: null },
    executionAuthorized: false,
    networkAuthorized: false,
    nextCursor: null,
  } as Parameters<typeof sealContextGatewayResponse>[0], budget);
}

function searchPathFailure(path: unknown): 'invalid-path' | 'sensitive-path' | null {
  if (typeof path !== 'string' || !path || path.length > 240) return 'invalid-path';
  if (path.startsWith('/') || path.includes('\\') ||
      path.split('/').some(part => part === '' || part === '.' || part === '..') ||
      /[?*[\]{}]/.test(path)) return 'invalid-path';
  return ContextPathV1Schema.safeParse(path).success ? null : 'sensitive-path';
}

function stripLineTerminator(line: string): string {
  if (line.endsWith('\r\n')) return line.slice(0, -2);
  if (line.endsWith('\n') || line.endsWith('\u2028') || line.endsWith('\u2029')) return line.slice(0, -1);
  return line;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function snippetFor(line: string, start: number, end: number): { text: string; truncated: boolean } {
  const max = CONTEXT_GATEWAY_SEARCH_LIMITS.maxSnippetChars;
  if (line.length <= max) return { text: line, truncated: false };
  const before = CONTEXT_GATEWAY_SEARCH_LIMITS.snippetContextBefore;
  let snippetStart = Math.max(0, start - before);
  let snippetEnd = snippetStart + max;
  if (snippetEnd < end) {
    snippetStart = start;
    snippetEnd = Math.min(line.length, start + max);
  } else if (snippetEnd > line.length) {
    snippetEnd = line.length;
    snippetStart = Math.max(0, snippetEnd - max);
  }
  if (snippetStart > 0 && isLowSurrogate(line.charCodeAt(snippetStart))) snippetStart--;
  if (snippetEnd < line.length && isLowSurrogate(line.charCodeAt(snippetEnd))) snippetEnd--;
  return { text: line.slice(snippetStart, snippetEnd), truncated: true };
}

type AtomTest = { matches(cp: number): boolean };
type RegexNode =
  | { kind: 'empty' }
  | { kind: 'atom'; test: AtomTest }
  | { kind: 'anchor'; which: 'start' | 'end' }
  | { kind: 'seq'; items: RegexNode[] }
  | { kind: 'alt'; options: RegexNode[] }
  | { kind: 'star'; node: RegexNode }
  | { kind: 'repeat'; node: RegexNode; min: number; max: number | null };

class RegexParseError extends Error {}
function regexInvalid(): never { throw new RegexParseError('invalid-regex'); }

const regexWhitespace = (cp: number): boolean =>
  cp === 32 || cp === 9 || cp === 10 || cp === 11 || cp === 12 || cp === 13 || cp === 0xa0 ||
  cp === 0x1680 || (cp >= 0x2000 && cp <= 0x200a) || cp === 0x2028 || cp === 0x2029 ||
  cp === 0x202f || cp === 0x205f || cp === 0x3000 || cp === 0xfeff;
const regexWord = (cp: number): boolean =>
  (cp >= 48 && cp <= 57) || (cp >= 65 && cp <= 90) || (cp >= 97 && cp <= 122) || cp === 95;
const shorthandMatches = (which: string, cp: number): boolean => {
  switch (which) {
    case 'd': return cp >= 48 && cp <= 57;
    case 'D': return !(cp >= 48 && cp <= 57);
    case 'w': return regexWord(cp);
    case 'W': return !regexWord(cp);
    case 's': return regexWhitespace(cp);
    case 'S': return !regexWhitespace(cp);
    default: return false;
  }
};

type CharClass = { ranges: Array<[number, number]>; shorthands: string[]; negate: boolean };
function classTest(target: CharClass): AtomTest {
  return {
    matches(cp: number): boolean {
      let hit = false;
      if (target.shorthands.some(which => shorthandMatches(which, cp))) hit = true;
      if (!hit) {
        for (const [low, high] of target.ranges) {
          if (cp >= low && cp <= high) { hit = true; break; }
        }
      }
      return target.negate ? !hit : hit;
    },
  };
}

class SafeRegexParser {
  private index = 0;
  private groupDepth = 0;

  constructor(private readonly source: string) {}

  parse(): RegexNode {
    if (!this.source || this.source.length > CONTEXT_GATEWAY_SEARCH_LIMITS.maxRegexPatternChars) regexInvalid();
    const node = this.parseAlt();
    if (this.index !== this.source.length) regexInvalid();
    return node;
  }

  private peek(offset = 0): string { return this.source[this.index + offset] ?? ''; }

  private parseAlt(): RegexNode {
    const options: RegexNode[] = [this.parseSeq()];
    while (this.peek() === '|') {
      this.index++;
      options.push(this.parseSeq());
      if (options.length > 16) regexInvalid();
    }
    return options.length === 1 ? options[0]! : { kind: 'alt', options };
  }

  private parseSeq(): RegexNode {
    const items: RegexNode[] = [];
    while (this.index < this.source.length && this.peek() !== ')' && this.peek() !== '|') {
      items.push(this.parseQuantified());
    }
    if (items.length === 0) return { kind: 'empty' };
    return items.length === 1 ? items[0]! : { kind: 'seq', items };
  }

  private parseQuantified(): RegexNode {
    const atom = this.parseAtom();
    const quantifier = this.parseQuantifier();
    if (!quantifier) return atom;
    if (atom.kind === 'anchor' || atom.kind === 'empty' || containsRepeat(atom)) regexInvalid();
    return quantifier.kind === 'star'
      ? { kind: 'star', node: atom }
      : { kind: 'repeat', node: atom, min: quantifier.min, max: quantifier.max };
  }

  private parseQuantifier():
    | { kind: 'quantifier'; min: number; max: number | null }
    | { kind: 'star' }
    | null {
    const ch = this.peek();
    if (ch === '*') { this.index++; return { kind: 'quantifier', min: 0, max: null }; }
    if (ch === '+') { this.index++; return { kind: 'quantifier', min: 1, max: null }; }
    if (ch === '?') { this.index++; return { kind: 'quantifier', min: 0, max: 1 }; }
    if (ch !== '{') return null;
    this.index++;
    const readInt = (): number | null => {
      const start = this.index;
      while (this.index < this.source.length && /[0-9]/.test(this.source[this.index]!)) this.index++;
      if (this.index === start) return null;
      return Number(this.source.slice(start, this.index));
    };
    const minValue = readInt();
    if (minValue === null) return regexInvalid();
    const min: number = minValue;
    let max: number | null = min;
    if (this.peek() === ',') {
      this.index++;
      const second = readInt();
      max = second === null ? null : second;
    }
    if (this.peek() !== '}') regexInvalid();
    this.index++;
    const maxRepeat = CONTEXT_GATEWAY_SEARCH_LIMITS.maxRegexRepeat;
    if (min < 0 || min > maxRepeat || (max !== null && (max < min || max > maxRepeat))) regexInvalid();
    return { kind: 'quantifier', min, max };
  }

  private parseAtom(): RegexNode {
    const ch = this.peek();
    if (!ch) regexInvalid();
    if (ch === '(') {
      this.index++;
      if (this.peek() === '?') regexInvalid();
      this.groupDepth++;
      if (this.groupDepth > CONTEXT_GATEWAY_SEARCH_LIMITS.maxRegexGroupDepth) regexInvalid();
      const inner = this.parseAlt();
      if (this.peek() !== ')') regexInvalid();
      this.index++;
      this.groupDepth--;
      return inner;
    }
    if (ch === '[') return { kind: 'atom', test: this.parseClass() };
    if (ch === '.') {
      this.index++;
      return { kind: 'atom', test: { matches: cp => cp !== 10 && cp !== 13 && cp !== 0x2028 && cp !== 0x2029 } };
    }
    if (ch === '^') { this.index++; return { kind: 'anchor', which: 'start' }; }
    if (ch === '$') { this.index++; return { kind: 'anchor', which: 'end' }; }
    if (ch === '\\') {
      const escaped = this.parseEscape(false);
      if (typeof escaped === 'string') return regexInvalid();
      return { kind: 'atom', test: escaped.kind === 'shorthand'
        ? classTest({ ranges: [], shorthands: [escaped.which], negate: false })
        : classTest({ ranges: [[escaped.cp, escaped.cp]], shorthands: [], negate: false }) };
    }
    if ('*+?{}|)'.includes(ch)) regexInvalid();
    const cp = this.source.codePointAt(this.index)!;
    this.index += cp > 0xffff ? 2 : 1;
    return { kind: 'atom', test: { matches: value => value === cp } };
  }

  private parseEscape(
    inClass: boolean,
  ): { kind: 'shorthand'; which: string } | { kind: 'char'; cp: number } | string {
    this.index++;
    const ch = this.peek();
    if (!ch) return regexInvalid();
    this.index++;
    if ('dDwWsS'.includes(ch)) return { kind: 'shorthand', which: ch };
    if (ch === 't') return { kind: 'char', cp: 9 };
    if (inClass && '-]^\\'.includes(ch)) return ch;
    if (!inClass && '.*+?()[]{}|^$\\/-'.includes(ch)) return { kind: 'char', cp: ch.charCodeAt(0) };
    return regexInvalid();
  }

  private parseClass(): AtomTest {
    this.index++;
    let negate = false;
    if (this.peek() === '^') { negate = true; this.index++; }
    const ranges: Array<[number, number]> = [];
    const shorthands: string[] = [];
    let items = 0;
    for (;;) {
      if (this.index >= this.source.length) return regexInvalid();
      if (this.peek() === ']') { this.index++; break; }
      if (++items > 64) return regexInvalid();
      let left: number;
      if (this.peek() === '\\') {
        const escaped = this.parseEscape(true);
        if (typeof escaped === 'string') {
          const cp = escaped.codePointAt(0)!;
          left = cp;
        } else if (escaped.kind === 'shorthand') {
          shorthands.push(escaped.which);
          continue;
        } else {
          left = escaped.cp;
        }
      } else if (this.peek() === '[') {
        return regexInvalid();
      } else {
        const cp = this.source.codePointAt(this.index)!;
        this.index += cp > 0xffff ? 2 : 1;
        left = cp;
      }
      if (this.peek() === '-' && this.peek(1) !== ']' && this.peek(1) !== '') {
        this.index++;
        let right: number;
        if (this.peek() === '\\') {
          const escaped = this.parseEscape(true);
          if (typeof escaped === 'string') right = escaped.codePointAt(0)!;
          else if (escaped.kind === 'char') right = escaped.cp;
          else return regexInvalid();
        } else if (this.peek() === '[') {
          return regexInvalid();
        } else {
          const cp = this.source.codePointAt(this.index)!;
          this.index += cp > 0xffff ? 2 : 1;
          right = cp;
        }
        if (left > right) return regexInvalid();
        ranges.push([left, right]);
      } else {
        ranges.push([left, left]);
      }
    }
    if (!ranges.length && !shorthands.length) return regexInvalid();
    return classTest({ ranges, shorthands, negate });
  }
}

function containsRepeat(node: RegexNode): boolean {
  switch (node.kind) {
    case 'repeat': case 'star': return true;
    case 'seq': return node.items.some(containsRepeat);
    case 'alt': return node.options.some(containsRepeat);
    default: return false;
  }
}

type NfaState =
  | { readonly kind: 'eps'; readonly eps: number[] }
  | { readonly kind: 'char'; readonly test: AtomTest; readonly next: number }
  | { readonly kind: 'assert'; readonly which: 'start' | 'end'; readonly next: number }
  | { readonly kind: 'accept' };

type RegexProgram = { readonly states: readonly NfaState[]; readonly start: number; readonly accept: number };

function compileSafeRegex(pattern: string): RegexProgram | null {
  let root: RegexNode;
  try { root = new SafeRegexParser(pattern).parse(); } catch { return null; }
  const states: NfaState[] = [];
  const add = (state: NfaState): number => {
    if (states.length >= CONTEXT_GATEWAY_SEARCH_LIMITS.maxRegexStates) regexInvalid();
    states.push(state);
    return states.length - 1;
  };
  const epsState = () => add({ kind: 'eps', eps: [] });
  const epsOf = (id: number) => {
    const state = states[id]!;
    if (state.kind !== 'eps') return regexInvalid();
    return state.eps;
  };

  const compile = (node: RegexNode): { start: number; end: number } => {
    switch (node.kind) {
      case 'empty': {
        const id = epsState();
        return { start: id, end: id };
      }
      case 'atom': {
        const end = epsState();
        const start = add({ kind: 'char', test: node.test, next: end });
        return { start, end };
      }
      case 'anchor': {
        const end = epsState();
        const start = add({ kind: 'assert', which: node.which, next: end });
        return { start, end };
      }
      case 'seq': {
        if (!node.items.length) return compile({ kind: 'empty' });
        let current = compile(node.items[0]!);
        for (let index = 1; index < node.items.length; index++) {
          const next = compile(node.items[index]!);
          epsOf(current.end).push(next.start);
          current = { start: current.start, end: next.end };
        }
        return current;
      }
      case 'alt': {
        const start = epsState();
        const end = epsState();
        for (const option of node.options) {
          const compiled = compile(option);
          epsOf(start).push(compiled.start);
          epsOf(compiled.end).push(end);
        }
        return { start, end };
      }
      case 'star': {
        const compiled = compile(node.node);
        const start = epsState();
        const end = epsState();
        epsOf(start).push(compiled.start, end);
        epsOf(compiled.end).push(compiled.start, end);
        return { start, end };
      }
      case 'repeat': {
        const items: RegexNode[] = [];
        for (let index = 0; index < node.min; index++) items.push(node.node);
        if (node.max === null) {
          items.push({ kind: 'star', node: node.node });
        } else {
          for (let index = node.min; index < node.max; index++) {
            items.push({ kind: 'alt', options: [node.node, { kind: 'empty' }] });
          }
        }
        return compile(items.length === 1 ? items[0]! : { kind: 'seq', items });
      }
    }
  };

  try {
    const fragment = compile(root);
    const accept = add({ kind: 'accept' });
    epsOf(fragment.end).push(accept);
    return { states, start: fragment.start, accept };
  } catch {
    return null;
  }
}

type RegexContext = { steps: number; maxSteps: number; timedOut: () => boolean };

function epsilonClosure(
  program: RegexProgram, seeds: readonly number[], position: number, length: number, ctx: RegexContext,
): Set<number> | null {
  const seen = new Set<number>();
  const stack = [...seeds];
  while (stack.length) {
    const id = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    ctx.steps++;
    if (ctx.steps > ctx.maxSteps) return null;
    if ((ctx.steps & 4095) === 0 && ctx.timedOut()) return null;
    const state = program.states[id]!;
    if (state.kind === 'eps') {
      for (const target of state.eps) stack.push(target);
    } else if (state.kind === 'assert') {
      if ((state.which === 'start' && position === 0) || (state.which === 'end' && position === length)) {
        stack.push(state.next);
      }
    }
  }
  return seen;
}

function matchAt(
  program: RegexProgram, chars: readonly string[], start: number, ctx: RegexContext,
): number | null | 'limit' {
  let current = epsilonClosure(program, [program.start], start, chars.length, ctx);
  if (!current) return 'limit';
  let lastAccept: number | null = current.has(program.accept) ? start : null;
  for (let position = start; position < chars.length; position++) {
    const cp = chars[position]!.codePointAt(0)!;
    const next: number[] = [];
    for (const id of current) {
      const state = program.states[id]!;
      if (state.kind === 'char' && state.test.matches(cp)) next.push(state.next);
    }
    ctx.steps++;
    if (ctx.steps > ctx.maxSteps) return 'limit';
    if ((ctx.steps & 4095) === 0 && ctx.timedOut()) return 'limit';
    if (!next.length) return lastAccept;
    current = epsilonClosure(program, next, position + 1, chars.length, ctx);
    if (!current) return 'limit';
    if (current.has(program.accept)) lastAccept = position + 1;
  }
  return lastAccept;
}

type RegexLineMatch = { startChar: number; endChar: number };

function findRegexMatch(
  program: RegexProgram, chars: readonly string[], fromChar: number, ctx: RegexContext,
): RegexLineMatch | null | 'limit' {
  for (let start = fromChar; start < chars.length; start++) {
    const end = matchAt(program, chars, start, ctx);
    if (end === 'limit') return 'limit';
    if (end !== null && end > start) return { startChar: start, endChar: end };
  }
  return null;
}

type LineMatcher =
  | { readonly kind: 'literal'; readonly query: string }
  | { readonly kind: 'regex'; readonly program: RegexProgram };

type LineMatch = { startUnit: number; endUnit: number };

function nextLineMatch(
  matcher: LineMatcher, lineText: string, fromUnit: number, ctx: RegexContext,
): LineMatch | null | 'limit' {
  if (matcher.kind === 'literal') {
    const index = lineText.indexOf(matcher.query, fromUnit);
    if (index < 0) return null;
    return { startUnit: index, endUnit: index + matcher.query.length };
  }
  const chars = Array.from(lineText);
  const unitStarts: number[] = [0];
  let units = 0;
  for (const ch of chars) { units += ch.length; unitStarts.push(units); }
  let fromChar = 0;
  while (fromChar < chars.length && unitStarts[fromChar]! < fromUnit) fromChar++;
  const match = findRegexMatch(matcher.program, chars, fromChar, ctx);
  if (match === null || match === 'limit') return match;
  return { startUnit: unitStarts[match.startChar]!, endUnit: unitStarts[match.endChar]! };
}

type CursorResult =
  | { readonly ok: true; readonly state: ContextGatewaySearchCursorState }
  | { readonly ok: false; readonly reason: ContextGatewayBlockedReason };

function cursorBase(snapshot: SnapshotView, request: SearchRequest) {
  return {
    projectId: snapshot.projectId,
    sessionId: snapshot.sessionId,
    contextRef: snapshot.contextRef,
    snapshotDigest: snapshot.digest,
    revision: { algorithm: snapshot.revision.algorithm, hash: snapshot.revision.hash },
    scopeKey: canonicalDeliveryJson(snapshot.allowedPrefixes),
    capsKey: canonicalDeliveryJson(snapshot.caps),
    query: request.query,
    mode: request.mode ?? 'literal' as const,
    pathFilter: request.pathFilter ?? null,
  };
}

function newCursorToken(states: ReadonlyMap<string, unknown>): string {
  let cursorValue = `CUR-${randomBytes(24).toString('base64url')}`;
  while (states.has(cursorValue)) cursorValue = `CUR-${randomBytes(24).toString('base64url')}`;
  return cursorValue;
}

function rememberCursor(
  state: ContextGatewaySearchState, cursorValue: string, snapshot: SnapshotView, request: SearchRequest,
  continuation: SearchContinuation, now: number,
): void {
  if (state.cursors.size >= MAX_CURSOR_STATES) {
    const oldest = state.cursors.keys().next().value;
    if (oldest !== undefined) state.cursors.delete(oldest);
  }
  state.cursors.set(cursorValue, Object.freeze({
    ...cursorBase(snapshot, request),
    nextFileIndex: continuation.fileIndex,
    nextLineIndex: continuation.lineIndex,
    nextCharUnitIndex: continuation.charUnitStart,
    expiresAt: now + CONTEXT_GATEWAY_SEARCH_LIMITS.cursorTtlMs,
  }));
}

function consumeCursor(
  state: ContextGatewaySearchState, cursorValue: string, snapshot: SnapshotView, request: SearchRequest, now: number,
): CursorResult {
  if (!cursorTokenPattern.test(cursorValue)) return { ok: false, reason: 'cursor-invalid' };
  const stored = state.cursors.get(cursorValue);
  if (!stored) return { ok: false, reason: 'cursor-invalid' };
  const expected = cursorBase(snapshot, request);
  if (stored.projectId !== expected.projectId || stored.sessionId !== expected.sessionId ||
      stored.contextRef !== expected.contextRef || stored.snapshotDigest !== expected.snapshotDigest ||
      stored.revision.algorithm !== expected.revision.algorithm || stored.revision.hash !== expected.revision.hash ||
      stored.scopeKey !== expected.scopeKey || stored.capsKey !== expected.capsKey ||
      stored.query !== expected.query || stored.mode !== expected.mode ||
      stored.pathFilter !== expected.pathFilter || now > stored.expiresAt)
    return { ok: false, reason: 'cursor-stale' };
  if (!Number.isSafeInteger(stored.nextFileIndex) || stored.nextFileIndex < 0 ||
      !Number.isSafeInteger(stored.nextLineIndex) || stored.nextLineIndex < 0 ||
      !Number.isSafeInteger(stored.nextCharUnitIndex) || stored.nextCharUnitIndex < 0)
    return { ok: false, reason: 'cursor-invalid' };
  return { ok: true, state: stored };
}

function searchResponseDraft(
  snapshot: SnapshotView, items: readonly unknown[], status: 'ok' | 'partial',
  reason: ContextGatewayReason | null, nextCursor: string | null, sourceBytes: number,
): Parameters<typeof sealContextGatewayResponse>[0] {
  const completeness = status === 'ok'
    ? { complete: true as const, omittedCount: 0 as const, reason: null }
    : { complete: false as const, omittedCount: null, reason };
  return {
    schemaVersion: 1,
    operation: 'search',
    status,
    source: sourceOf(snapshot),
    completeness,
    data: { items },
    metrics: { sourceBytes, estimatedInputTokensBefore: null, estimatedInputTokensAfter: null, tokenizer: null },
    executionAuthorized: false,
    networkAuthorized: false,
    nextCursor,
  } as Parameters<typeof sealContextGatewayResponse>[0];
}

function matchesLineBreak(text: string): boolean {
  return text.includes('\n') || text.includes('\r') || text.includes('\u2028') || text.includes('\u2029');
}

export function searchRequest(
  snapshot: SnapshotView, request: SearchRequest, startedAt: number,
  state: ContextGatewaySearchState, clock: Clock, sealResponse: SearchSealResponse,
): Readonly<ContextGatewayResponseV1> {
  const budget = Math.min(request.budget.maxResponseBytes, snapshot.caps.maxResponseBytes);
  const fail = (status: 'blocked' | 'unavailable', reason: ContextGatewayReason, sourceBytes = 0) =>
    searchFailure(snapshot, status, reason, sourceBytes, budget, sealResponse);
  const timedOut = () => clock.now() - startedAt > snapshot.caps.timeoutMs;
  if (timedOut()) return fail('blocked', 'limit-exceeded');

  const mode = request.mode ?? 'literal';
  if (matchesLineBreak(request.query)) return fail('blocked', 'invalid-request');
  let matcher: LineMatcher;
  if (mode === 'literal') {
    matcher = { kind: 'literal', query: request.query };
  } else {
    const program = compileSafeRegex(request.query);
    if (!program) return fail('blocked', 'invalid-request');
    matcher = { kind: 'regex', program };
  }

  if (request.pathFilter !== undefined) {
    const invalid = searchPathFailure(request.pathFilter);
    if (invalid) return fail('blocked', invalid);
    if (!snapshot.allowedPrefixes.some(prefix => withinPrefix(request.pathFilter!, prefix)))
      return fail('blocked', 'path-not-allowed');
  }

  const scopeKey = canonicalDeliveryJson({
    projectId: snapshot.projectId, sessionId: snapshot.sessionId,
    contextRef: snapshot.contextRef, scopeKey: canonicalDeliveryJson(snapshot.allowedPrefixes),
  });
  const active = state.activeScopes.get(scopeKey) ?? 0;
  if (active >= CONTEXT_GATEWAY_LIMITS.maxConcurrencyPerScope) return fail('unavailable', 'busy');
  state.activeScopes.set(scopeKey, active + 1);
  try {
    return runSearch(snapshot, request, mode, matcher, budget, state, clock, sealResponse, startedAt);
  } finally {
    const current = state.activeScopes.get(scopeKey) ?? 0;
    if (current <= 1) state.activeScopes.delete(scopeKey); else state.activeScopes.set(scopeKey, current - 1);
  }
}

function runSearch(
  snapshot: SnapshotView, request: SearchRequest, mode: 'literal' | 'regex-safe', matcher: LineMatcher,
  budget: number, state: ContextGatewaySearchState, clock: Clock, sealResponse: SearchSealResponse,
  startedAt: number,
): Readonly<ContextGatewayResponseV1> {
  const fail = (status: 'blocked' | 'unavailable', reason: ContextGatewayReason, sourceBytes = 0) =>
    searchFailure(snapshot, status, reason, sourceBytes, budget, sealResponse);
  const timedOut = () => clock.now() - startedAt > snapshot.caps.timeoutMs;
  const filter = request.pathFilter;
  const candidates = snapshot.files
    .filter(file => snapshot.allowedPrefixes.some(prefix => withinPrefix(file.path, prefix)))
    .filter(file => filter === undefined || withinPrefix(file.path, filter))
    .map(file => ({ file, required: filter !== undefined, pathRelevant: filter === undefined && file.path.includes(request.query) }))
    .sort((a, b) =>
      Number(b.required) - Number(a.required) || Number(b.pathRelevant) - Number(a.pathRelevant) ||
      compare(a.file.path, b.file.path));
  const requiredMode = filter !== undefined;
  if (filter !== undefined && candidates.length === 0) return fail('unavailable', 'path-not-found');

  let startFileIndex = 0;
  let startLineIndex = 0;
  let startCharUnit = 0;
  const nowAtStart = clock.now();
  if (request.cursor !== undefined) {
    const cursor = consumeCursor(state, request.cursor, snapshot, request, nowAtStart);
    if (!cursor.ok) return fail('blocked', cursor.reason);
    if (cursor.state.nextFileIndex >= candidates.length) return fail('blocked', 'cursor-invalid');
    startFileIndex = cursor.state.nextFileIndex;
    startLineIndex = cursor.state.nextLineIndex;
    startCharUnit = cursor.state.nextCharUnitIndex;
  }

  const results: SearchFileResult[] = [];
  const flat: Array<{ result: SearchFileResult; match: SearchMatch; lineIndex: number; charUnitStart: number; fileIndex: number }> = [];
  let stopReason: 'result-limit' | 'file-limit' | 'scan-limit' | null = null;
  let continuation: SearchContinuation | null = null;
  let totalReadBytes = 0;
  let anyTruncated = false;
  let scanComplete = false;
  const regexCtx: RegexContext = { steps: 0, maxSteps: CONTEXT_GATEWAY_SEARCH_LIMITS.maxRegexSteps, timedOut };
  let matchLimitHit = false;

  for (let fileIndex = startFileIndex; fileIndex < candidates.length; fileIndex++) {
    if (timedOut()) return fail('blocked', 'limit-exceeded', totalReadBytes);
    if (results.length >= CONTEXT_GATEWAY_SEARCH_LIMITS.maxFilesPerPage) {
      stopReason = 'file-limit';
      continuation = { fileIndex, lineIndex: 0, charUnitStart: 0 };
      break;
    }
    const entry = candidates[fileIndex]!.file;
    if (totalReadBytes + entry.size > snapshot.caps.maxTotalReadBytes) {
      stopReason = 'scan-limit';
      continuation = { fileIndex, lineIndex: 0, charUnitStart: 0 };
      break;
    }
    const fromLine = fileIndex === startFileIndex ? startLineIndex : 0;
    const fromChar = fileIndex === startFileIndex ? startCharUnit : 0;
    const read = snapshot.read(entry.path, startedAt);
    if (read.status !== 'ok') return fail(read.status, read.reason, totalReadBytes);
    totalReadBytes += read.size;
    if (timedOut()) return fail('blocked', 'limit-exceeded', totalReadBytes);
    const fullLines = splitContextGatewayLines(read.text);
    const byteStarts: number[] = [];
    let runningBytes = 0;
    for (const line of fullLines) { byteStarts.push(runningBytes); runningBytes += byteLength(line); }
    if (fromLine > fullLines.length) return fail('blocked', 'cursor-invalid', totalReadBytes);
    const matches: SearchMatch[] = [];
    const matchPositions: Array<{ lineIndex: number; charUnitStart: number }> = [];
    let fileOverflow: SearchContinuation | null = null;
    for (let lineIndex = fromLine; lineIndex < fullLines.length; lineIndex++) {
      if (timedOut()) return fail('blocked', 'limit-exceeded', totalReadBytes);
      const lineText = stripLineTerminator(fullLines[lineIndex]!);
      let searchFrom = lineIndex === fromLine ? fromChar : 0;
      if (searchFrom > lineText.length) {
        if (lineIndex === fromLine) searchFrom = lineText.length;
      }
      for (;;) {
        if (timedOut()) return fail('blocked', 'limit-exceeded', totalReadBytes);
        const found = nextLineMatch(matcher, lineText, searchFrom, regexCtx);
        if (found === 'limit') return fail('blocked', 'limit-exceeded', totalReadBytes);
        if (!found) break;
        if (matches.length >= CONTEXT_GATEWAY_SEARCH_LIMITS.maxMatchesPerFile) {
          fileOverflow = { fileIndex, lineIndex, charUnitStart: found.startUnit };
          matchLimitHit = true;
          break;
        }
        const prefix = lineText.slice(0, found.startUnit);
        const matched = lineText.slice(found.startUnit, found.endUnit);
        const offset = byteStarts[lineIndex]! + byteLength(prefix);
        const columnPrefix = lineIndex === 0 && prefix.startsWith('\uFEFF') ? prefix.slice(1) : prefix;
        const column = Array.from(columnPrefix).length + 1;
        const length = byteLength(matched);
        const snippet = snippetFor(lineText, found.startUnit, found.endUnit);
        if (snippet.truncated) anyTruncated = true;
        const match: SearchMatch = {
          line: lineIndex + 1, column, offset, length, text: snippet.text, truncated: snippet.truncated,
        };
        matches.push(match);
        matchPositions.push({ lineIndex, charUnitStart: found.startUnit });
        searchFrom = found.endUnit > found.startUnit ? found.endUnit : found.startUnit + 1;
        if (searchFrom > lineText.length) break;
      }
      if (fileOverflow) break;
    }
    if (matches.length) {
      const result: SearchFileResult = {
        path: entry.path,
        fileDigest: entry.sha256,
        fileIndex,
        matches,
        matchPositions,
      };
      results.push(result);
      for (let index = 0; index < matches.length; index++) {
        flat.push({
          result, match: matches[index]!, lineIndex: matchPositions[index]!.lineIndex,
          charUnitStart: matchPositions[index]!.charUnitStart, fileIndex,
        });
      }
    }
    if (fileOverflow) {
      stopReason = 'result-limit';
      continuation = fileOverflow;
      break;
    }
  }
  if (stopReason === null && !matchLimitHit) scanComplete = true;
  if (timedOut()) return fail('blocked', 'limit-exceeded', totalReadBytes);

  if (requiredMode && (stopReason !== null || anyTruncated))
    return fail('blocked', 'limit-exceeded', totalReadBytes);

  const itemsFor = (count: number): unknown[] => {
    const items: Array<{ path: string; fileDigest: string; matches: SearchMatch[]; trust: 'untrusted-data' }> = [];
    let used = 0;
    for (const result of results) {
      if (used >= count) break;
      const take = Math.min(result.matches.length, count - used);
      if (take <= 0) break;
      items.push({
        path: result.path, fileDigest: result.fileDigest,
        matches: result.matches.slice(0, take), trust: 'untrusted-data',
      });
      used += take;
    }
    return items;
  };

  const nextPositionFor = (count: number): SearchContinuation | null => {
    if (count < flat.length) {
      const next = flat[count]!;
      return { fileIndex: next.fileIndex, lineIndex: next.lineIndex, charUnitStart: next.charUnitStart };
    }
    if (stopReason !== null && continuation !== null) return continuation;
    return null;
  };

  const draftFor = (count: number, final: boolean, cursorValue: string | null): Parameters<typeof sealContextGatewayResponse>[0] => {
    const complete = final && scanComplete && stopReason === null && !anyTruncated && count === flat.length;
    if (complete) {
      return searchResponseDraft(snapshot, itemsFor(count), 'ok', null, null, totalReadBytes);
    }
    let reason: ContextGatewayReason;
    if (stopReason === 'result-limit') reason = 'result-limit';
    else if (stopReason === 'file-limit') reason = 'file-limit';
    else if (stopReason === 'scan-limit') reason = 'scan-limit';
    else if (count < flat.length) reason = 'budget';
    else if (anyTruncated) reason = 'range-limit';
    else reason = 'result-limit';
    const position = nextPositionFor(count);
    const nextCursor = position ? (final ? cursorValue : PREVIEW_CURSOR) : null;
    return searchResponseDraft(snapshot, itemsFor(count), 'partial', reason, nextCursor, totalReadBytes);
  };

  const fits = (count: number, final: boolean): boolean => {
    try {
      sealResponse(draftFor(count, final, null), budget);
      return true;
    } catch (error) {
      if (error instanceof ContextGatewayError && error.code === 'over-budget') return false;
      throw error;
    }
  };

  // Try the complete ok response first when there are no known omissions.
  const completeCandidate = scanComplete && stopReason === null && !anyTruncated;
  if (completeCandidate) {
    if (fits(flat.length, true)) {
      const final = sealResponse(draftFor(flat.length, true, null), budget);
      if (timedOut()) return fail('blocked', 'limit-exceeded', totalReadBytes);
      return final;
    }
  }
  // If required evidence does not fit, fail closed rather than returning a
  // partial result that drops mandatory matches.
  let low = 0;
  let high = completeCandidate && flat.length > 0 ? flat.length - 1 : flat.length;
  while (low < high) {
    if (timedOut()) return fail('blocked', 'limit-exceeded', totalReadBytes);
    const middle = Math.floor((low + high + 1) / 2);
    if (fits(middle, false)) low = middle; else high = middle - 1;
  }
  if (low === 0 && flat.length > 0) {
    return fail('blocked', 'budget-too-small', totalReadBytes);
  }
  if (requiredMode && (low < flat.length || stopReason !== null)) {
    return fail('blocked', stopReason !== null ? 'limit-exceeded' : 'budget-too-small', totalReadBytes);
  }
  if (low === 0 && flat.length === 0) {
    if (!fits(0, false)) return fail('blocked', 'budget-too-small', totalReadBytes);
  }
  const needsCursor = nextPositionFor(low) !== null;
  const cursorValue = needsCursor ? newCursorToken(state.cursors) : null;
  let final: Readonly<ContextGatewayResponseV1>;
  try {
    final = sealResponse(draftFor(low, true, cursorValue), budget);
  } catch (error) {
    if (error instanceof ContextGatewayError && error.code === 'over-budget')
      return fail('blocked', 'budget-too-small', totalReadBytes);
    throw error;
  }
  if (timedOut()) return fail('blocked', 'limit-exceeded', totalReadBytes);
  if (needsCursor && cursorValue) {
    const position = nextPositionFor(low);
    if (position) rememberCursor(state, cursorValue, snapshot, request, position, clock.now());
  }
  return final;
}
