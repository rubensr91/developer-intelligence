import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  ContextGatewayError, ContextGatewayResponseV1Schema, sealContextGatewayResponse,
  serializeContextGatewayResponse, splitContextGatewayLines,
} from './delivery/context-gateway';
import { extractTypeScriptSkeleton } from './delivery/context-gateway-ast';
import { createContextGatewayReader } from './delivery/context-gateway-reader';

const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const byteLength = (value: string) => Buffer.byteLength(value, 'utf8');
const revision = { algorithm: 'sha1' as const, hash: 'c'.repeat(40) };
type SymbolView = {
  name: string; kind: string; startLine: number; endLine: number; startOffset: number; endOffset: number;
  signature: string; omittedBody: boolean; signatureTruncated?: boolean;
};
type SkeletonItem = { path: string; fileDigest: string; symbols: SymbolView[]; trust: string };

function setTree(root: string, dirMode: number, fileMode: number): void {
  const visit = (dir: string) => {
    chmodSync(dir, 0o700);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const target = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) visit(target);
      else if (entry.isFile()) chmodSync(target, fileMode);
    }
    chmodSync(dir, dirMode);
  };
  visit(root);
}
function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'di-gateway-ast-')));
  const files: Record<string, string> = {};
  const seal = () => setTree(root, 0o500, 0o400);
  const unseal = () => setTree(root, 0o700, 0o600);
  t.after(() => {
    try { unseal(); } catch { /* cleanup best effort */ }
    rmSync(root, { recursive: true, force: true });
  });
  const write = (path: string, content: string) => {
    unseal();
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, content, { mode: 0o600 });
    files[path] = content;
    seal();
  };
  const manifest = () => Object.entries(files).map(([path, content]) => {
    const bytes = Buffer.from(content, 'utf8');
    return { path, size: bytes.length, sha256: sha256(bytes) };
  });
  const config = (overrides: Record<string, unknown> = {}) => ({
    schemaVersion: 1 as const,
    projectId: 'PROJECT-AST',
    sessionId: 'SESSION-AST',
    contextRef: 'CTX-AST',
    snapshot: { root, revision: { ...revision }, files: manifest() },
    scope: { allowedPrefixes: ['src'] },
    ...overrides,
  });
  const skeleton = (path: string, extra: Record<string, unknown> = {}) => ({
    schemaVersion: 1 as const,
    contextRef: 'CTX-AST',
    operation: 'skeleton' as const,
    path,
    budget: { maxResponseBytes: 16384 },
    ...extra,
  });
  const slice = (path: string, startLine: number, endLine: number, extra: Record<string, unknown> = {}) => ({
    schemaVersion: 1 as const,
    contextRef: 'CTX-AST',
    operation: 'slice' as const,
    path,
    startLine,
    endLine,
    budget: { maxResponseBytes: 16384 },
    ...extra,
  });
  return { root, files, write, config, skeleton, slice };
}

function skeletonItem(response: { data: { items: unknown[] } }): SkeletonItem {
  return response.data.items[0] as SkeletonItem;
}
function linesOf(source: string): readonly string[] {
  return splitContextGatewayLines(source);
}
function assertVerifiableRanges(source: string, symbols: readonly SymbolView[]): void {
  const sourceBytes = Buffer.from(source, 'utf8');
  const lines = linesOf(source);
  for (const symbol of symbols) {
    assert.ok(symbol.startLine >= 1 && symbol.endLine >= symbol.startLine, symbol.name);
    assert.ok(symbol.endLine <= lines.length, symbol.name);
    assert.ok(symbol.startOffset <= symbol.endOffset, symbol.name);
    const raw = sourceBytes.subarray(symbol.startOffset, symbol.endOffset).toString('utf8');
    assert.ok(raw.includes(symbol.signature), `signature within byte range for ${symbol.name}`);
    const rangedLines = lines.slice(symbol.startLine - 1, symbol.endLine).join('');
    assert.ok(rangedLines.includes(symbol.signature), `signature within line range for ${symbol.name}`);
  }
}

test('Angular/Nest/TypeScript AST skeleton extracts verifiable structural symbols without executing or reading external templates', t => {
  const f = fixture(t);
  const componentSource = [
    "import { Component, Input, Output, EventEmitter } from '@angular/core';",
    "import { HeroService } from './hero.service';",
    '',
    '/* invariant: preserve selector and template reference */',
    '@Component({',
    "  selector: 'app-hero',",
    '  standalone: true,',
    "  templateUrl: './hero.component.html',",
    '})',
    'export class HeroComponent {',
    "  @Input() name = 'Café 🙂';",
    '  @Output() selected = new EventEmitter<string>();',
    "  static readonly guard = (() => { throw new Error('must-not-execute'); })();",
    '',
    '  constructor(private readonly service: HeroService) {}',
    '',
    '  load(id: string): string {',
    '    // invariant: keep exact whitespace and Unicode 中文',
    '    const message = `Héroe ${id} 🙂`;',
    '    return message;',
    '  }',
    '}',
    '',
  ].join('\r\n');
  const templateSource = '<section>Café 🙂 中文</section>\r\n';
  const serviceSource = [
    "import { Injectable } from '@angular/core';",
    '',
    "@Injectable({ providedIn: 'root' })",
    'export class HeroService {',
    '  list(): readonly string[] {',
    "    return ['uno', 'dos'];",
    '  }',
    '}',
    '',
  ].join('\n');
  const controllerSource = [
    "import { Controller, Get, Param } from '@nestjs/common';",
    "import { HeroService } from './hero.service';",
    '',
    "@Controller('heroes')",
    'export class HeroController {',
    '  constructor(private readonly service: HeroService) {}',
    "  @Get(':id')",
    "  find(@Param('id') id: string): string {",
    '    return this.service.list().join(id);',
    '  }',
    '}',
    '',
  ].join('\n');
  const dtoSource = [
    'export type HeroId = string;',
    'export interface HeroDto {',
    '  readonly id: HeroId;',
    '  name: string;',
    '}',
    '',
  ].join('\n');
  const missingTemplateSource = [
    "import { Component } from '@angular/core';",
    "@Component({ selector: 'app-other', templateUrl: './absent.html' })",
    'export class OtherComponent {}',
    '',
  ].join('\n');
  f.write('src/hero.component.ts', componentSource);
  f.write('src/hero.component.html', templateSource);
  f.write('src/hero.service.ts', serviceSource);
  f.write('src/hero.controller.ts', controllerSource);
  f.write('src/hero.dto.ts', dtoSource);
  f.write('src/other.component.ts', missingTemplateSource);
  const reader = createContextGatewayReader(f.config());

  const response = reader.execute(f.skeleton('src/hero.component.ts'));
  assert.equal(response.status, 'ok');
  assert.equal(response.operation, 'skeleton');
  assert.equal(response.completeness.complete, true);
  assert.equal(response.completeness.omittedCount, 0);
  assert.deepEqual(response.source.revision, revision);
  assert.equal(ContextGatewayResponseV1Schema.safeParse(response).success, true);
  const item = skeletonItem(response);
  assert.equal(item.path, 'src/hero.component.ts');
  assert.equal(item.fileDigest, sha256(Buffer.from(componentSource, 'utf8')));
  assert.equal(item.trust, 'untrusted-data');
  const symbols = item.symbols;
  assertVerifiableRanges(componentSource, symbols);
  const byName = (name: string, kind?: string) => symbols.find(symbol =>
    symbol.name === name && (kind === undefined || symbol.kind === kind));
  assert.ok(byName('@angular/core', 'import'));
  assert.ok(byName('@angular/core', 'import')!.signature.includes("'@angular/core'"));
  const componentDecorator = byName('@Component', 'decorator');
  assert.ok(componentDecorator);
  assert.match(componentDecorator!.signature, /templateUrl: '\.\/hero\.component\.html'/);
  assert.ok(componentDecorator!.signature.startsWith('@Component('));
  const heroClass = byName('HeroComponent', 'class');
  assert.ok(heroClass);
  assert.equal(heroClass!.omittedBody, true);
  assert.ok(heroClass!.signature.startsWith('export class HeroComponent {'));
  assert.ok(byName('@Input', 'decorator'));
  assert.ok(byName('@Output', 'decorator'));
  assert.ok(byName('name', 'property'));
  assert.ok(byName('selected', 'property'));
  assert.ok(byName('guard', 'property'));
  assert.ok(byName('constructor', 'method'));
  const load = byName('load', 'method');
  assert.ok(load);
  assert.equal(load!.omittedBody, true);
  assert.ok(load!.signature.includes('load(id: string): string {'));

  const serialized = serializeContextGatewayResponse(response);
  assert.ok(!serialized.includes('Café'));
  assert.ok(!serialized.includes('<section>'));
  assert.ok(serialized.includes('./hero.component.html'));
  assert.ok(!serialized.includes(f.root));

  const templateSlice = reader.execute(f.slice('src/hero.component.html', 1, 1, {
    sourceDigest: sha256(Buffer.from(templateSource, 'utf8')),
  }));
  assert.equal(templateSlice.status, 'ok');
  const templateItem = templateSlice.data.items[0] as { content: string; contentSha256: string };
  assert.equal(templateItem.content, templateSource);
  assert.equal(templateItem.contentSha256, sha256(Buffer.from(templateSource, 'utf8')));

  const absent = reader.execute(f.skeleton('src/other.component.ts'));
  assert.equal(absent.status, 'ok');
  const absentItem = skeletonItem(absent);
  const absentDecorator = absentItem.symbols.find(symbol => symbol.kind === 'decorator');
  assert.ok(absentDecorator);
  assert.ok(absentDecorator!.signature.includes("'./absent.html'"));
  assert.equal(reader.execute(f.slice('src/absent.html', 1, 1)).status, 'unavailable');

  for (const [path, source, expectedKind, expectedName] of [
    ['src/hero.service.ts', serviceSource, 'decorator', '@Injectable'],
    ['src/hero.controller.ts', controllerSource, 'decorator', '@Controller'],
    ['src/hero.dto.ts', dtoSource, 'interface', 'HeroDto'],
  ] as const) {
    const result = reader.execute(f.skeleton(path));
    assert.equal(result.status, 'ok', path);
    const skeleton = skeletonItem(result);
    assertVerifiableRanges(source, skeleton.symbols);
    assert.ok(skeleton.symbols.some(symbol => symbol.kind === expectedKind && symbol.name === expectedName), path);
  }
  const controllerSymbols = skeletonItem(reader.execute(f.skeleton('src/hero.controller.ts'))).symbols;
  assert.ok(controllerSymbols.some(symbol => symbol.kind === 'decorator' && symbol.name === '@Get'));
  assert.ok(controllerSymbols.some(symbol => symbol.kind === 'decorator' && symbol.name === '@Param'));
  assert.ok(controllerSymbols.some(symbol => symbol.kind === 'method' && symbol.name === 'find' && symbol.omittedBody));

  const classSlice = reader.execute(f.slice('src/hero.component.ts', heroClass!.startLine, heroClass!.endLine, {
    sourceDigest: item.fileDigest,
  }));
  assert.equal(classSlice.status, 'ok');
  const classContent = (classSlice.data.items[0] as { content: string }).content;
  assert.equal(classContent, linesOf(componentSource).slice(heroClass!.startLine - 1, heroClass!.endLine).join(''));
  assert.ok(classContent.includes('Café 🙂'));
  assert.ok(classContent.includes('\r\n'));
  assert.ok(classContent.includes('must-not-execute'));
  const decoratorSlice = reader.execute(f.slice('src/hero.component.ts', componentDecorator!.startLine, componentDecorator!.endLine, {
    sourceDigest: item.fileDigest,
  }));
  assert.equal((decoratorSlice.data.items[0] as { content: string }).content,
    linesOf(componentSource).slice(componentDecorator!.startLine - 1, componentDecorator!.endLine).join(''));
});

test('TypeScript overloads, types, functions, strings and invariant comments keep exact evidence and bounded docs', t => {
  const f = fixture(t);
  const source = [
    '/* invariant: preserve textual evidence */',
    'export function parse(value: string): string;',
    'export function parse(value: number): number;',
    'export function parse(value: string | number): string | number {',
    '  // invariant: keep exact whitespace and Unicode 中文',
    '  const message = "Café 🙂 中文";',
    '  return message;',
    '}',
    'export const banner = `line one',
    'line two`;',
    'export const arrow = (x: number): number => x + 1;',
    'export type Pair<T> = [T, T];',
    'export interface Options {',
    '  readonly strict: boolean;',
    '  run(input: string): Promise<void>;',
    '}',
    'export enum Mode { Fast, Safe }',
    'export { parse as parseValue };',
    "export * from './other';",
    '',
  ].join('\n');
  f.write('src/syntax.ts', source);
  const reader = createContextGatewayReader(f.config());

  const withoutDocs = reader.execute(f.skeleton('src/syntax.ts'));
  assert.equal(withoutDocs.status, 'ok');
  const plain = skeletonItem(withoutDocs);
  assertVerifiableRanges(source, plain.symbols);
  const parses = plain.symbols.filter(symbol => symbol.name === 'parse' && symbol.kind === 'function');
  assert.equal(parses.length, 3);
  assert.equal(parses[0].omittedBody, false);
  assert.equal(parses[1].omittedBody, false);
  assert.equal(parses[2].omittedBody, true);
  assert.ok(!parses[0].signature.includes('invariant'));
  assert.ok(parses[0].signature.startsWith('export function parse(value: string): string;'));
  assert.ok(parses[2].signature.includes('export function parse(value: string | number): string | number {'));
  assert.ok(plain.symbols.some(symbol => symbol.name === 'Pair' && symbol.kind === 'type' && !symbol.omittedBody));
  assert.ok(plain.symbols.some(symbol => symbol.name === 'Options' && symbol.kind === 'interface' && symbol.omittedBody));
  assert.ok(plain.symbols.some(symbol => symbol.name === 'strict' && symbol.kind === 'property'));
  assert.ok(plain.symbols.some(symbol => symbol.name === 'run' && symbol.kind === 'method'));
  assert.ok(plain.symbols.some(symbol => symbol.name === 'Mode' && symbol.kind === 'type'));
  assert.ok(plain.symbols.some(symbol => symbol.kind === 'export' && symbol.name === 'parseValue'));
  assert.ok(plain.symbols.some(symbol => symbol.kind === 'export' && symbol.name === './other'));
  const arrow = plain.symbols.find(symbol => symbol.name === 'arrow' && symbol.kind === 'function');
  assert.ok(arrow);
  assert.equal(arrow!.omittedBody, true);
  assert.ok(arrow!.signature.includes('(x: number): number =>'));
  const banner = plain.symbols.find(symbol => symbol.name === 'banner' && symbol.kind === 'property');
  assert.ok(banner);
  assert.equal(banner!.omittedBody, true);
  assert.ok(!banner!.signature.includes('line one'));
  const bannerSlice = reader.execute(f.slice('src/syntax.ts', banner!.startLine, banner!.endLine, {
    sourceDigest: plain.fileDigest,
  }));
  assert.equal(bannerSlice.status, 'ok');
  const bannerContent = (bannerSlice.data.items[0] as { content: string }).content;
  assert.ok(bannerContent.includes('export const banner = `line one\nline two`;'));
  const bodySlice = reader.execute(f.slice('src/syntax.ts', parses[2].startLine, parses[2].endLine, {
    sourceDigest: plain.fileDigest,
  }));
  assert.equal(bodySlice.status, 'ok');
  const bodyContent = (bodySlice.data.items[0] as { content: string }).content;
  assert.ok(bodyContent.includes('// invariant: keep exact whitespace and Unicode 中文'));
  assert.ok(bodyContent.includes('"Café 🙂 中文"'));

  const withDocs = reader.execute(f.skeleton('src/syntax.ts', { includeDocs: true }));
  assert.equal(withDocs.status, 'ok');
  const documented = skeletonItem(withDocs);
  assertVerifiableRanges(source, documented.symbols);
  const documentedParse = documented.symbols.find(symbol => symbol.name === 'parse' && symbol.kind === 'function');
  assert.ok(documentedParse);
  assert.ok(documentedParse!.signature.startsWith('/* invariant: preserve textual evidence */\nexport function parse'));
});

test('parse errors, unsupported formats, sensitive paths and malformed skeleton requests fail closed', t => {
  const f = fixture(t);
  const broken = 'export const broken = ;\n';
  f.write('src/broken.ts', broken);
  f.write('src/template.html', '<div>untrusted template</div>\n');
  f.write('src/ok.ts', 'export const ok = true;\n');
  const reader = createContextGatewayReader(f.config());

  const parsedError = reader.execute(f.skeleton('src/broken.ts'));
  assert.equal(parsedError.status, 'blocked');
  assert.equal(parsedError.completeness.reason, 'parse-error');
  assert.deepEqual(parsedError.data.items, []);
  assert.equal(ContextGatewayResponseV1Schema.safeParse(parsedError).success, true);
  const errorText = serializeContextGatewayResponse(parsedError);
  assert.ok(!errorText.includes(f.root));
  assert.ok(!errorText.includes('broken'));

  const unsupported = reader.execute(f.skeleton('src/template.html'));
  assert.equal(unsupported.status, 'unavailable');
  assert.equal(unsupported.completeness.reason, 'unsupported-language');
  assert.deepEqual(unsupported.data.items, []);

  for (const [path, status, reason] of [
    ['../outside.ts', 'blocked', 'invalid-path'],
    ['/etc/passwd', 'blocked', 'invalid-path'],
    ['src/*.ts', 'blocked', 'invalid-path'],
    ['src/.env', 'blocked', 'sensitive-path'],
    ['other/ok.ts', 'blocked', 'path-not-allowed'],
    ['src/missing.ts', 'unavailable', 'path-not-found'],
  ] as const) {
    const response = reader.execute(f.skeleton(path));
    assert.equal(response.status, status, path);
    assert.equal(response.completeness.reason, reason, path);
    assert.deepEqual(response.data.items, []);
  }
  const wrongContext = reader.execute(f.skeleton('src/ok.ts', { contextRef: 'CTX-OTHER' }));
  assert.equal(wrongContext.status, 'unavailable');
  assert.equal(wrongContext.completeness.reason, 'context-unavailable');
  assert.equal(wrongContext.source, null);
  const extra = reader.execute(f.skeleton('src/ok.ts', { root: '/private/root' }));
  assert.equal(extra.status, 'blocked');
  assert.equal(extra.completeness.reason, 'invalid-request');
  assert.ok(!serializeContextGatewayResponse(extra).includes('/private/root'));
  assert.throws(() => reader.execute({
    schemaVersion: 1, contextRef: 'CTX-AST', operation: 'skeleton', path: 'src/ok.ts',
  }), (error: unknown) => error instanceof ContextGatewayError && error.code === 'invalid-input');
});

test('skeleton pagination, budget, cursor binding, truncation and stale source stay explicit', t => {
  const f = fixture(t);
  const functions = Array.from({ length: 30 }, (_, index) => {
    const id = String(index).padStart(2, '0');
    return `export function f${id}(value: string): string {\n  return value + "Café 🙂";\n}\n`;
  }).join('');
  f.write('src/many.ts', functions);
  const hugeSignature = `export function huge(${Array.from({ length: 120 }, (_, index) => `arg${index}: string`).join(', ')}): void {}\n`;
  f.write('src/huge.ts', hugeSignature);
  const hugeType = `export type VeryLong = ${Array.from({ length: 700 }, (_, index) => `'variant_${index}'`).join(' | ')};\n`;
  f.write('src/hugetype.ts', hugeType);
  const reader = createContextGatewayReader(f.config());

  const full = reader.execute(f.skeleton('src/many.ts', { budget: { maxResponseBytes: 16384 } }));
  assert.equal(full.status, 'ok');
  const fullNames = skeletonItem(full).symbols.map(symbol => symbol.name);
  assert.equal(fullNames.length, 30);

  let request: Record<string, unknown> = f.skeleton('src/many.ts', { budget: { maxResponseBytes: 1024 } });
  const pagedNames: string[] = [];
  let pages = 0;
  let firstCursor: string | null = null;
  for (;;) {
    const page = reader.execute(request);
    assert.equal(ContextGatewayResponseV1Schema.safeParse(page).success, true);
    assert.ok(page.metrics.responseBytes <= 1024);
    assert.equal(page.metrics.responseBytes, byteLength(serializeContextGatewayResponse(page)));
    const item = skeletonItem(page);
    pagedNames.push(...item.symbols.map(symbol => symbol.name));
    pages++;
    if (page.status === 'ok') {
      assert.equal(page.completeness.complete, true);
      assert.equal(page.completeness.omittedCount, 0);
      assert.equal(page.nextCursor, null);
      break;
    }
    assert.equal(page.status, 'partial');
    assert.equal(page.completeness.complete, false);
    assert.equal(page.completeness.reason, 'budget');
    // Pure budget pagination uses one stable unit: pending symbols.
    assert.equal(page.completeness.omittedCount, fullNames.length - pagedNames.length);
    assert.ok((page.completeness.omittedCount ?? 0) > 0);
    assert.ok(page.nextCursor);
    if (firstCursor === null) firstCursor = page.nextCursor;
    assert.ok(pages < 100);
    request = f.skeleton('src/many.ts', { budget: { maxResponseBytes: 1024 }, cursor: page.nextCursor });
  }
  assert.ok(pages > 1);
  assert.deepEqual(pagedNames, fullNames);

  const staleIncludeDocs = reader.execute(f.skeleton('src/many.ts', {
    budget: { maxResponseBytes: 1024 }, cursor: firstCursor, includeDocs: true,
  }));
  assert.equal(staleIncludeDocs.status, 'blocked');
  assert.equal(staleIncludeDocs.completeness.reason, 'cursor-stale');
  const unknownCursor = reader.execute(f.skeleton('src/many.ts', {
    budget: { maxResponseBytes: 1024 }, cursor: `CUR-${'B'.repeat(32)}`,
  }));
  assert.equal(unknownCursor.status, 'blocked');
  assert.equal(unknownCursor.completeness.reason, 'cursor-invalid');
  const newReader = createContextGatewayReader(f.config());
  const foreignCursor = newReader.execute(f.skeleton('src/many.ts', {
    budget: { maxResponseBytes: 1024 }, cursor: firstCursor,
  }));
  assert.equal(foreignCursor.status, 'blocked');
  assert.equal(foreignCursor.completeness.reason, 'cursor-invalid');

  const tooSmall = reader.execute(f.skeleton('src/huge.ts', { budget: { maxResponseBytes: 1024 } }));
  assert.equal(tooSmall.status, 'blocked');
  assert.equal(tooSmall.completeness.reason, 'budget-too-small');
  assert.deepEqual(tooSmall.data.items, []);

  const truncated = reader.execute(f.skeleton('src/hugetype.ts', { budget: { maxResponseBytes: 16384 } }));
  assert.equal(truncated.status, 'partial');
  assert.equal(truncated.completeness.complete, false);
  assert.equal(truncated.completeness.reason, 'result-limit');
  assert.equal(truncated.completeness.omittedCount, null);
  assert.equal(truncated.nextCursor, null);
  const truncatedItem = skeletonItem(truncated);
  const truncatedSymbol = truncatedItem.symbols[0];
  assert.equal(truncatedSymbol.signatureTruncated, true);
  assert.equal(truncatedSymbol.omittedBody, true);
  assert.ok(byteLength(truncatedSymbol.signature) <= 2048 * 4);
  const typeSlice = reader.execute(f.slice('src/hugetype.ts', truncatedSymbol.startLine, truncatedSymbol.endLine, {
    sourceDigest: truncatedItem.fileDigest,
  }));
  assert.equal(typeSlice.status, 'ok');
  assert.equal((typeSlice.data.items[0] as { content: string }).content, hugeType);

  const originalLength = f.files['src/many.ts'].length;
  f.write('src/many.ts', f.files['src/many.ts'].replace('f00', 'fXX'));
  assert.equal(f.files['src/many.ts'].length, originalLength);
  const stale = reader.execute(f.skeleton('src/many.ts'));
  assert.equal(stale.status, 'unavailable');
  assert.equal(stale.completeness.reason, 'stale-source');
  assert.deepEqual(stale.data.items, []);
});


test('review guard: raw lexemes, interface call/construct signatures, Angular routes and signal properties are observable without inference', t => {
  const f = fixture(t);
  const lexemes = [
    "import { value } from './\\u0041';",
    'export const \\u0061 = 1;',
    'export { value as \\u0062 };',
    '',
  ].join('\n');
  const callable = [
    'export interface Callable<T> {',
    '  (value: string): number;',
    '  new (value: string): Callable<T>;',
    '}',
    '',
  ].join('\n');
  const routes = [
    "import { Routes } from '@angular/router';",
    'export const routes: Routes = [',
    "  { path: 'heroes', component: HeroComponent, canActivate: [authGuard] },",
    '  {',
    "    path: 'detail',",
    "    loadComponent: () => import('./detail.component'),",
    '    children: [',
    "      { path: ':id', component: DetailComponent, data: { title: 'Café' } },",
    '    ],',
    '  },',
    '];',
    '',
  ].join('\n');
  const signals = [
    "import { input, output, model } from '@angular/core';",
    'export class Widget {',
    '  readonly name = input.required<string>();',
    '  readonly size = input(10);',
    '  readonly selected = output<string>();',
    '  readonly value = model(0);',
    '  readonly computedTransform = input(1, { transform: (v: number) => v * 2 });',
    '}',
    '',
  ].join('\n');
  f.write('src/lexemes.ts', lexemes);
  f.write('src/callable.ts', callable);
  f.write('src/routes.ts', routes);
  f.write('src/signals.ts', signals);
  const reader = createContextGatewayReader(f.config());

  const lexemeResponse = reader.execute(f.skeleton('src/lexemes.ts'));
  assert.equal(lexemeResponse.status, 'ok');
  const lexemeItem = skeletonItem(lexemeResponse);
  assertVerifiableRanges(lexemes, lexemeItem.symbols);
  const importSymbol = lexemeItem.symbols.find(symbol => symbol.kind === 'import');
  assert.ok(importSymbol);
  assert.equal(importSymbol!.name, './\\u0041');
  assert.ok(importSymbol!.signature.includes("'./\\u0041'"));
  const constSymbol = lexemeItem.symbols.find(symbol => symbol.kind === 'property');
  assert.ok(constSymbol);
  assert.equal(constSymbol!.name, '\\u0061');
  assert.ok(constSymbol!.signature.includes('export const \\u0061 ='));
  const exportSymbol = lexemeItem.symbols.find(symbol => symbol.kind === 'export');
  assert.equal(exportSymbol?.name, '\\u0062');

  const callableResponse = reader.execute(f.skeleton('src/callable.ts'));
  assert.equal(callableResponse.status, 'ok');
  const callableItem = skeletonItem(callableResponse);
  assertVerifiableRanges(callable, callableItem.symbols);
  assert.ok(callableItem.symbols.some(symbol => symbol.kind === 'method' && symbol.name === 'call' &&
    symbol.signature === '(value: string): number;' && !symbol.omittedBody));
  assert.ok(callableItem.symbols.some(symbol => symbol.kind === 'method' && symbol.name === 'construct' &&
    symbol.signature === 'new (value: string): Callable<T>;' && !symbol.omittedBody));

  const routesResponse = reader.execute(f.skeleton('src/routes.ts'));
  assert.equal(routesResponse.status, 'ok');
  const routesItem = skeletonItem(routesResponse);
  assertVerifiableRanges(routes, routesItem.symbols);
  assert.ok(routesItem.symbols.some(symbol => symbol.name === 'routes[0].path' &&
    symbol.signature === "path: 'heroes'" && !symbol.omittedBody));
  assert.ok(routesItem.symbols.some(symbol => symbol.name === 'routes[0].component' &&
    symbol.signature === 'component: HeroComponent'));
  assert.ok(routesItem.symbols.some(symbol => symbol.name === 'routes[0].canActivate' &&
    symbol.signature === 'canActivate: [authGuard]'));
  const lazy = routesItem.symbols.find(symbol => symbol.name === 'routes[1].loadComponent');
  assert.ok(lazy);
  assert.equal(lazy!.omittedBody, true);
  assert.ok(!lazy!.signature.includes('import('));
  assert.ok(routesItem.symbols.some(symbol => symbol.name === 'routes[1].children[0].path' &&
    symbol.signature === "path: ':id'"));
  assert.ok(routesItem.symbols.some(symbol => symbol.name === 'routes[1].children[0].component' &&
    symbol.signature === 'component: DetailComponent'));

  const signalsResponse = reader.execute(f.skeleton('src/signals.ts'));
  assert.equal(signalsResponse.status, 'ok');
  const signalsItem = skeletonItem(signalsResponse);
  assertVerifiableRanges(signals, signalsItem.symbols);
  for (const [name, expected] of [
    ['name', 'readonly name = input.required<string>();'],
    ['size', 'readonly size = input(10);'],
    ['selected', 'readonly selected = output<string>();'],
    ['value', 'readonly value = model(0);'],
  ] as const) {
    const signal = signalsItem.symbols.find(symbol => symbol.kind === 'property' && symbol.name === name);
    assert.ok(signal, name);
    assert.equal(signal!.signature, expected, name);
    assert.equal(signal!.omittedBody, false, name);
  }
  const complexSignal = signalsItem.symbols.find(symbol => symbol.kind === 'property' && symbol.name === 'computedTransform');
  assert.ok(complexSignal);
  assert.equal(complexSignal!.omittedBody, true);
  assert.ok(!complexSignal!.signature.includes('v * 2'));
});

test('review guard: export default, static blocks and fallback statements never emit bodies as signatures; bodies remain slice-recoverable', t => {
  const f = fixture(t);
  const defaultArrow = [
    'export default (value: string) => {',
    '  return `default-body-omitted-${value}`;',
    '};',
    '',
  ].join('\n');
  const conciseArrow = 'export default (x: number) => x + 41;\n';
  const staticBlock = [
    'export class WithStatic {',
    '  static {',
    "    const hidden = 'static-body-omitted';",
    '  }',
    '}',
    '',
  ].join('\n');
  const control = [
    'if (ready) {',
    "  run('fallback-body-omitted');",
    '}',
    '',
  ].join('\n');
  f.write('src/default.ts', defaultArrow);
  f.write('src/concise.ts', conciseArrow);
  f.write('src/static.ts', staticBlock);
  f.write('src/control.ts', control);
  const reader = createContextGatewayReader(f.config());

  for (const [path, source, forbidden] of [
    ['src/default.ts', defaultArrow, 'default-body-omitted'],
    ['src/concise.ts', conciseArrow, 'x + 41'],
    ['src/static.ts', staticBlock, 'static-body-omitted'],
    ['src/control.ts', control, 'fallback-body-omitted'],
  ] as const) {
    const response = reader.execute(f.skeleton(path));
    assert.equal(response.status, 'ok', path);
    const item = skeletonItem(response);
    assertVerifiableRanges(source, item.symbols);
    const serialized = serializeContextGatewayResponse(response);
    assert.ok(!serialized.includes(forbidden), path);
    const target = path === 'src/static.ts'
      ? item.symbols.find(symbol => symbol.name === 'static')
      : path === 'src/control.ts'
        ? item.symbols.find(symbol => symbol.kind === 'other')
        : item.symbols.find(symbol => symbol.kind === 'export');
    assert.ok(target, path);
    assert.equal(target!.omittedBody, true, path);
    const bodySlice = reader.execute(f.slice(path, target!.startLine, target!.endLine, {
      sourceDigest: item.fileDigest,
    }));
    assert.equal(bodySlice.status, 'ok', path);
    assert.equal((bodySlice.data.items[0] as { content: string }).content,
      linesOf(source).slice(target!.startLine - 1, target!.endLine).join(''), path);
    assert.ok((bodySlice.data.items[0] as { content: string }).content.includes(forbidden), path);
  }
});

test('review guard: parser limits, deadline checkpoints, exception containment and defensive projection policies fail closed', t => {
  const f = fixture(t);
  const deep = 'export const value = ' + '('.repeat(200) + '1' + ')'.repeat(200) + ';\n';
  f.write('src/deep.ts', deep);
  f.write('src/comment-only.ts', '// only a comment, no symbols\n');
  const reader = createContextGatewayReader(f.config());

  const tooDeep = reader.execute(f.skeleton('src/deep.ts'));
  assert.equal(tooDeep.status, 'blocked');
  assert.equal(tooDeep.completeness.reason, 'limit-exceeded');
  assert.deepEqual(tooDeep.data.items, []);

  assert.deepEqual(extractTypeScriptSkeleton('src/none.ts', deep), {
    ok: false, status: 'blocked', reason: 'limit-exceeded',
  });
  assert.deepEqual(extractTypeScriptSkeleton('src/none.ts', 'export const ok = 1;\n', false, () => true), {
    ok: false, status: 'blocked', reason: 'limit-exceeded',
  });
  assert.deepEqual(extractTypeScriptSkeleton('src/broken.ts', 'export const x = ;\n'), {
    ok: false, status: 'blocked', reason: 'parse-error',
  });

  const unsafeSource = "export interface Unsafe { password: 'placeholder-value'; }\n";
  assert.deepEqual(extractTypeScriptSkeleton('src/unsafe.ts', unsafeSource), {
    ok: false, status: 'blocked', reason: 'unsafe-content',
  });
  const unsafeDraft = {
    schemaVersion: 1 as const,
    operation: 'skeleton' as const,
    status: 'ok' as const,
    source: { contextRef: 'CTX-AST', revision, digest: 'a'.repeat(64) },
    completeness: { complete: true as const, omittedCount: 0 as const, reason: null },
    data: { items: [{
      path: 'src/unsafe.ts',
      fileDigest: 'b'.repeat(64),
      symbols: [{
        name: 'Unsafe',
        kind: 'interface' as const,
        startLine: 1,
        endLine: 1,
        startOffset: 0,
        endOffset: 10,
        signature: "password: 'placeholder-value';",
        omittedBody: false,
      }],
      trust: 'untrusted-data' as const,
    }] },
    metrics: { sourceBytes: 10, estimatedInputTokensBefore: null, estimatedInputTokensAfter: null, tokenizer: null },
    executionAuthorized: false as const,
    networkAuthorized: false as const,
    nextCursor: null,
  };
  assert.throws(() => sealContextGatewayResponse(unsafeDraft, 4096), (error: unknown) =>
    error instanceof ContextGatewayError && error.code === 'invalid-response');
  const unsafeNameDraft = structuredClone(unsafeDraft);
  unsafeNameDraft.data.items[0].symbols[0].name = "password: 'placeholder-value'";
  unsafeNameDraft.data.items[0].symbols[0].signature = 'export interface Unsafe {';
  assert.throws(() => sealContextGatewayResponse(unsafeNameDraft, 4096), (error: unknown) =>
    error instanceof ContextGatewayError && error.code === 'invalid-response');

  let now = 0;
  let sealCalls = 0;
  const clock = { now: () => now };
  const expiringSeal: typeof sealContextGatewayResponse = (draft, maxAllowedBytes) => {
    sealCalls++;
    if (sealCalls === 1) now = 10_000;
    return sealContextGatewayResponse(draft, maxAllowedBytes);
  };
  const expiringReader = createContextGatewayReader(f.config(), clock, expiringSeal);
  const expired = expiringReader.execute(f.skeleton('src/comment-only.ts'));
  assert.equal(expired.status, 'blocked');
  assert.equal(expired.completeness.reason, 'limit-exceeded');
  assert.deepEqual(expired.data.items, []);
  assert.ok(sealCalls >= 2);

  const overflowInput = 'debugger;\n'.repeat(2049);
  const overflow = extractTypeScriptSkeleton('src/overflow.ts', overflowInput);
  assert.equal(overflow.ok, true);
  if (overflow.ok) {
    assert.equal(overflow.overflow, true);
    assert.equal(overflow.symbols.length, 2048);
  }
});

test('review guard: U+2028/U+2029 line delimiters match slice byte-for-byte with CRLF, digests and sealer validation', t => {
  const f = fixture(t);
  const source = [
    'export const a = 1;\u2028',
    'export const b = 2;\u2029',
    'export const c = 3;\r\n',
    'export function d() {\r\n',
    '  return "Café 🙂";\r\n',
    '}\r\n',
  ].join('');
  f.write('src/unicode-lines.ts', source);
  const reader = createContextGatewayReader(f.config());
  const response = reader.execute(f.skeleton('src/unicode-lines.ts'));
  assert.equal(response.status, 'ok');
  const item = skeletonItem(response);
  assertVerifiableRanges(source, item.symbols);
  const expectedLines: Record<string, [number, number]> = {
    a: [1, 1], b: [2, 2], c: [3, 3], d: [4, 6],
  };
  for (const [name, [startLine, endLine]] of Object.entries(expectedLines)) {
    const symbol = item.symbols.find(candidate => candidate.name === name);
    assert.ok(symbol, name);
    assert.equal(symbol!.startLine, startLine, name);
    assert.equal(symbol!.endLine, endLine, name);
    const slice = reader.execute(f.slice('src/unicode-lines.ts', startLine, endLine, {
      sourceDigest: item.fileDigest,
    }));
    assert.equal(slice.status, 'ok', name);
    const sliceItem = slice.data.items[0] as { content: string; contentSha256: string; fileDigest: string };
    const expectedContent = linesOf(source).slice(startLine - 1, endLine).join('');
    assert.equal(sliceItem.content, expectedContent, name);
    assert.equal(sliceItem.contentSha256, sha256(Buffer.from(expectedContent, 'utf8')), name);
    assert.equal(sliceItem.fileDigest, item.fileDigest, name);
    if (name === 'a') assert.ok(sliceItem.content.endsWith('\u2028'));
    if (name === 'b') assert.ok(sliceItem.content.endsWith('\u2029'));
    if (name === 'c') assert.ok(sliceItem.content.endsWith('\r\n'));
  }
  const whole = reader.execute(f.slice('src/unicode-lines.ts', 1, 6, {
    sourceDigest: item.fileDigest,
  }));
  assert.equal(whole.status, 'ok');
  assert.equal((whole.data.items[0] as { content: string }).content, source);
  assert.equal(Buffer.from((whole.data.items[0] as { content: string }).content, 'utf8').toString('hex'),
    Buffer.from(source, 'utf8').toString('hex'));
});

test('review guard: offset slices recover long-line bodies exactly with UTF-8 boundaries, digest binding and budget checks', t => {
  const f = fixture(t);
  const body = 'A'.repeat(20_000);
  const source = `export function hugeBody(): string { return "${body}"; }\n`;
  f.write('src/longline.ts', source);
  f.write('src/utf8.ts', 'export const u = "Café";\n');
  const reader = createContextGatewayReader(f.config());

  const skeleton = reader.execute(f.skeleton('src/longline.ts'));
  assert.equal(skeleton.status, 'ok');
  const item = skeletonItem(skeleton);
  const symbol = item.symbols.find(candidate => candidate.name === 'hugeBody');
  assert.ok(symbol);
  const lineSlice = reader.execute(f.slice('src/longline.ts', 1, 1, {
    sourceDigest: item.fileDigest, budget: { maxResponseBytes: 16384 },
  }));
  assert.equal(lineSlice.status, 'blocked');
  assert.equal(lineSlice.completeness.reason, 'budget-too-small');

  const raw = Buffer.from(source, 'utf8');
  let offset = symbol!.startOffset;
  let recovered = '';
  while (offset < symbol!.endOffset) {
    const endOffset = Math.min(offset + 4096, symbol!.endOffset);
    const request = {
      schemaVersion: 1 as const,
      contextRef: 'CTX-AST',
      operation: 'slice' as const,
      path: 'src/longline.ts',
      sourceDigest: item.fileDigest,
      startOffset: offset,
      endOffset,
      budget: { maxResponseBytes: 16384 },
    };
    const response = reader.execute(request);
    assert.equal(response.status, 'ok');
    assert.equal(ContextGatewayResponseV1Schema.safeParse(response).success, true);
    const sliceItem = response.data.items[0] as {
      content: string; contentSha256: string; fileDigest: string;
      startOffset: number; endOffset: number; startLine: number; endLine: number;
    };
    const expectedBytes = raw.subarray(offset, endOffset);
    const expectedText = expectedBytes.toString('utf8');
    assert.equal(sliceItem.content, expectedText);
    assert.equal(sliceItem.contentSha256, sha256(expectedBytes));
    assert.equal(sliceItem.fileDigest, item.fileDigest);
    assert.equal(sliceItem.startOffset, offset);
    assert.equal(sliceItem.endOffset, endOffset);
    assert.equal(sliceItem.startLine, 1);
    assert.equal(sliceItem.endLine, 1);
    recovered += sliceItem.content;
    offset = endOffset;
  }
  assert.equal(recovered, source.slice(symbol!.startOffset, symbol!.endOffset));
  assert.ok(recovered.includes(body));
  const fullBytes = Buffer.from(source, 'utf8').subarray(symbol!.startOffset, symbol!.endOffset);
  assert.equal(sha256(Buffer.from(recovered, 'utf8')), sha256(fullBytes));

  const missingDigest = reader.execute({
    schemaVersion: 1, contextRef: 'CTX-AST', operation: 'slice', path: 'src/longline.ts',
    startOffset: 0, endOffset: 10, budget: { maxResponseBytes: 4096 },
  });
  assert.equal(missingDigest.status, 'blocked');
  assert.equal(missingDigest.completeness.reason, 'invalid-request');
  const stale = reader.execute({
    schemaVersion: 1, contextRef: 'CTX-AST', operation: 'slice', path: 'src/longline.ts',
    sourceDigest: 'd'.repeat(64), startOffset: 0, endOffset: 10, budget: { maxResponseBytes: 4096 },
  });
  assert.equal(stale.status, 'unavailable');
  assert.equal(stale.completeness.reason, 'stale-source');
  const tooBig = reader.execute({
    schemaVersion: 1, contextRef: 'CTX-AST', operation: 'slice', path: 'src/longline.ts',
    sourceDigest: item.fileDigest, startOffset: 0, endOffset: 4096, budget: { maxResponseBytes: 1024 },
  });
  assert.equal(tooBig.status, 'blocked');
  assert.equal(tooBig.completeness.reason, 'budget-too-small');
  const withCursor = reader.execute({
    schemaVersion: 1, contextRef: 'CTX-AST', operation: 'slice', path: 'src/longline.ts',
    sourceDigest: item.fileDigest, startOffset: 0, endOffset: 10,
    cursor: `CUR-${'A'.repeat(32)}`, budget: { maxResponseBytes: 4096 },
  });
  assert.equal(withCursor.status, 'blocked');
  assert.equal(withCursor.completeness.reason, 'invalid-request');

  const utf8Source = 'export const u = "Café";\n';
  const utf8Skeleton = reader.execute(f.skeleton('src/utf8.ts'));
  assert.equal(utf8Skeleton.status, 'ok');
  const utf8Item = skeletonItem(utf8Skeleton);
  const utf8Bytes = Buffer.from(utf8Source, 'utf8');
  const eAcuteStart = utf8Bytes.indexOf(Buffer.from('é', 'utf8'));
  assert.ok(eAcuteStart > 0);
  const splitMultibyte = reader.execute({
    schemaVersion: 1, contextRef: 'CTX-AST', operation: 'slice', path: 'src/utf8.ts',
    sourceDigest: utf8Item.fileDigest, startOffset: eAcuteStart + 1, endOffset: utf8Bytes.length,
    budget: { maxResponseBytes: 4096 },
  });
  assert.equal(splitMultibyte.status, 'blocked');
  assert.equal(splitMultibyte.completeness.reason, 'invalid-range');
  const pastEnd = reader.execute({
    schemaVersion: 1, contextRef: 'CTX-AST', operation: 'slice', path: 'src/utf8.ts',
    sourceDigest: utf8Item.fileDigest, startOffset: 0, endOffset: utf8Bytes.length + 1,
    budget: { maxResponseBytes: 4096 },
  });
  assert.equal(pastEnd.status, 'blocked');
  assert.equal(pastEnd.completeness.reason, 'invalid-range');
});


test('retrabajo 2 guards: ImportEquals, export default references/arrows/functions/decorators and fallback keywords only', t => {
  const f = fixture(t);
  const importEquals = [
    "import legacy = require('./legacy');",
    'import ns = pkg.namespace;',
    '',
  ].join('\n');
  const defaultReference = 'export default handler;\n';
  const defaultArrow = [
    'export default (value: string, count: number): string => {',
    '  return value.repeat(count);',
    '};',
    '',
  ].join('\n');
  const defaultConcise = 'export default (x: number): number => x + 41;\n';
  const defaultFunction = [
    'export default function namedDefault(value: string): string {',
    '  return `named-body-${value}`;',
    '}',
    '',
  ].join('\n');
  const defaultClass = [
    '@sealed',
    'export default class DecoratedDefault {',
    '  run(): void {}',
    '}',
    '',
  ].join('\n');
  const literalStatements = [
    'export const ok = 1;',
    '"not-a-header";',
    '42;',
    '',
  ].join('\n');
  f.write('src/import-equals.ts', importEquals);
  f.write('src/default-ref.ts', defaultReference);
  f.write('src/default-arrow.ts', defaultArrow);
  f.write('src/default-concise.ts', defaultConcise);
  f.write('src/default-function.ts', defaultFunction);
  f.write('src/default-class.ts', defaultClass);
  f.write('src/literal-statements.ts', literalStatements);
  const reader = createContextGatewayReader(f.config());

  const importResponse = reader.execute(f.skeleton('src/import-equals.ts'));
  assert.equal(importResponse.status, 'ok');
  const importItem = skeletonItem(importResponse);
  assertVerifiableRanges(importEquals, importItem.symbols);
  assert.ok(importItem.symbols.some(symbol => symbol.kind === 'import' && symbol.name === 'legacy' &&
    symbol.signature === "import legacy = require('./legacy');" && !symbol.omittedBody));
  assert.ok(importItem.symbols.some(symbol => symbol.kind === 'import' && symbol.name === 'ns' &&
    symbol.signature === 'import ns = pkg.namespace;' && !symbol.omittedBody));

  const referenceResponse = reader.execute(f.skeleton('src/default-ref.ts'));
  assert.equal(referenceResponse.status, 'ok');
  const referenceItem = skeletonItem(referenceResponse);
  const defaultSymbol = referenceItem.symbols.find(symbol => symbol.kind === 'export' && symbol.name === 'default');
  assert.ok(defaultSymbol);
  assert.equal(defaultSymbol!.signature, 'export default handler;');
  assert.equal(defaultSymbol!.omittedBody, false);

  for (const [path, source, forbidden, mustInclude] of [
    ['src/default-arrow.ts', defaultArrow, 'value.repeat', 'export default (value: string, count: number): string => {'],
    ['src/default-concise.ts', defaultConcise, 'x + 41', 'export default (x: number): number =>'],
    ['src/default-function.ts', defaultFunction, 'named-body', 'export default function namedDefault(value: string): string {'],
  ] as const) {
    const response = reader.execute(f.skeleton(path));
    assert.equal(response.status, 'ok', path);
    const item = skeletonItem(response);
    assertVerifiableRanges(source, item.symbols);
    const target = item.symbols.find(symbol => symbol.kind === 'export' || symbol.kind === 'function');
    assert.ok(target, path);
    assert.equal(target!.omittedBody, true, path);
    assert.ok(target!.signature.includes(mustInclude), path);
    assert.ok(!target!.signature.includes(forbidden), path);
    assert.ok(!serializeContextGatewayResponse(response).includes(forbidden), path);
    const body = reader.execute(f.slice(path, target!.startLine, target!.endLine, { sourceDigest: item.fileDigest }));
    assert.equal(body.status, 'ok', path);
    assert.ok((body.data.items[0] as { content: string }).content.includes(forbidden), path);
  }

  const classResponse = reader.execute(f.skeleton('src/default-class.ts'));
  assert.equal(classResponse.status, 'ok');
  const classItem = skeletonItem(classResponse);
  assertVerifiableRanges(defaultClass, classItem.symbols);
  assert.ok(classItem.symbols.some(symbol => symbol.kind === 'decorator' && symbol.name === '@sealed'));
  const decoratedClass = classItem.symbols.find(symbol => symbol.kind === 'class' && symbol.name === 'DecoratedDefault');
  assert.ok(decoratedClass);
  assert.equal(decoratedClass!.omittedBody, true);
  assert.ok(decoratedClass!.signature.includes('export default class DecoratedDefault {'));

  const literalResponse = reader.execute(f.skeleton('src/literal-statements.ts'));
  assert.equal(literalResponse.status, 'partial');
  assert.equal(literalResponse.completeness.reason, 'result-limit');
  assert.equal(literalResponse.completeness.omittedCount, null);
  assert.equal(literalResponse.nextCursor, null);
  const literalItem = skeletonItem(literalResponse);
  assert.ok(literalItem.symbols.some(symbol => symbol.name === 'ok'));
  assert.ok(!literalItem.symbols.some(symbol => symbol.signature.includes('not-a-header') || symbol.signature === '42'));
  const literalText = serializeContextGatewayResponse(literalResponse);
  assert.ok(!literalText.includes('not-a-header'));
  const literalExtraction = extractTypeScriptSkeleton('src/literal-statements.ts', literalStatements);
  assert.equal(literalExtraction.ok, true);
  if (literalExtraction.ok) {
    assert.equal(literalExtraction.overflow, true);
    assert.equal(literalExtraction.symbols.length, 1);
  }
});

test('retrabajo 2 guards: Angular import aliases and local homonyms are conservative; shorthand routes and inject stay syntactic', t => {
  const f = fixture(t);
  const source = [
    "import { Routes as AppRoutes, Route as AppRoute } from '@angular/router';",
    "import { input as signalInput, output as signalOutput, model as signalModel, inject as diInject } from '@angular/core';",
    "import * as ng from '@angular/core';",
    '',
    "const path = 'from-local';",
    'const routes: AppRoutes = [',
    "  { path, component: HomeComponent },",
    "  { path: 'detail', canActivate: [guard], children: [{ path: ':id', component: Detail }] },",
    '];',
    "const typedRoutes: Array<AppRoute> = [{ path: 'typed' }];",
    '',
    'const inject = (value: unknown) => value;',
    'const input = (value: number) => value;',
    '',
    'export class AliasedWidget {',
    '  readonly name = signalInput.required<string>();',
    '  readonly selected = signalOutput<string>();',
    '  readonly value = signalModel(0);',
    '  readonly service = diInject(HeroService);',
    '  readonly nsService = ng.inject(OtherService);',
    '  readonly localThing = inject(LocalThing);',
    '  readonly localSize = input(10);',
    '}',
    '',
  ].join('\n');
  f.write('src/angular-alias.ts', source);
  const reader = createContextGatewayReader(f.config());
  const response = reader.execute(f.skeleton('src/angular-alias.ts'));
  assert.equal(response.status, 'ok');
  const item = skeletonItem(response);
  assertVerifiableRanges(source, item.symbols);

  const shorthand = item.symbols.find(symbol => symbol.name === 'routes[0].path');
  assert.ok(shorthand);
  assert.equal(shorthand!.signature, 'path');
  assert.equal(shorthand!.omittedBody, false);
  assert.ok(item.symbols.some(symbol => symbol.name === 'routes[0].component' &&
    symbol.signature === 'component: HomeComponent'));
  assert.ok(item.symbols.some(symbol => symbol.name === 'routes[1].children[0].path' &&
    symbol.signature === "path: ':id'"));
  assert.ok(item.symbols.some(symbol => symbol.name === 'typedRoutes[0].path' &&
    symbol.signature === "path: 'typed'"));

  for (const [name, expected] of [
    ['name', 'readonly name = signalInput.required<string>();'],
    ['selected', 'readonly selected = signalOutput<string>();'],
    ['value', 'readonly value = signalModel(0);'],
    ['service', 'readonly service = diInject(HeroService);'],
    ['nsService', 'readonly nsService = ng.inject(OtherService);'],
  ] as const) {
    const symbol = item.symbols.find(candidate => candidate.kind === 'property' && candidate.name === name);
    assert.ok(symbol, name);
    assert.equal(symbol!.signature, expected, name);
    assert.equal(symbol!.omittedBody, false, name);
  }
  for (const name of ['localThing', 'localSize']) {
    const symbol = item.symbols.find(candidate => candidate.kind === 'property' && candidate.name === name);
    assert.ok(symbol, name);
    assert.equal(symbol!.omittedBody, true, name);
    assert.ok(!symbol!.signature.includes('inject(') && !symbol!.signature.includes('input('), name);
  }
});

test('retrabajo 2 guards: regex literal delimiters are not syntax depth; real AST tree bounds reject nested generics; fallback literals omitted', t => {
  const f = fixture(t);
  const pattern = '('.repeat(129) + 'abc' + ')'.repeat(129);
  const regexSource = `export class PatternHolder {\n  readonly pattern = /${pattern}/;\n}\n`;
  const nestedGenerics = `export type Nested = ${'Array<'.repeat(80)}string${'>'.repeat(80)};\n`;
  f.write('src/regex.ts', regexSource);
  f.write('src/generics.ts', nestedGenerics);
  const reader = createContextGatewayReader(f.config());

  const regexResponse = reader.execute(f.skeleton('src/regex.ts'));
  assert.equal(regexResponse.status, 'ok');
  const regexItem = skeletonItem(regexResponse);
  assertVerifiableRanges(regexSource, regexItem.symbols);
  assert.ok(regexItem.symbols.some(symbol => symbol.kind === 'class' && symbol.name === 'PatternHolder'));
  assert.ok(!serializeContextGatewayResponse(regexResponse).includes(pattern));

  const genericsResponse = reader.execute(f.skeleton('src/generics.ts'));
  assert.equal(genericsResponse.status, 'blocked');
  assert.equal(genericsResponse.completeness.reason, 'limit-exceeded');
  assert.deepEqual(genericsResponse.data.items, []);
  assert.deepEqual(extractTypeScriptSkeleton('src/generics.ts', nestedGenerics), {
    ok: false, status: 'blocked', reason: 'limit-exceeded',
  });
});

test('retrabajo 2 guards: offset slice respects caps.maxSliceLines with a large budget', t => {
  const f = fixture(t);
  const source = 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n';
  f.write('src/lines.ts', source);
  const reader = createContextGatewayReader(f.config({ caps: { maxSliceLines: 2, maxResponseBytes: 16384 } }));
  const skeleton = reader.execute(f.skeleton('src/lines.ts'));
  assert.equal(skeleton.status, 'ok');
  const item = skeletonItem(skeleton);
  const lines = linesOf(source);
  const twoLinesPrefix = Buffer.byteLength(lines[0] + lines[1], 'utf8');
  const twoLineRange = reader.execute({
    schemaVersion: 1, contextRef: 'CTX-AST', operation: 'slice', path: 'src/lines.ts',
    sourceDigest: item.fileDigest, startOffset: 0, endOffset: twoLinesPrefix,
    budget: { maxResponseBytes: 16384 },
  });
  assert.equal(twoLineRange.status, 'ok');
  assert.equal((twoLineRange.data.items[0] as { startLine: number }).startLine, 1);
  assert.equal((twoLineRange.data.items[0] as { endLine: number }).endLine, 2);
  const threeLineRange = reader.execute({
    schemaVersion: 1, contextRef: 'CTX-AST', operation: 'slice', path: 'src/lines.ts',
    sourceDigest: item.fileDigest, startOffset: 0, endOffset: Buffer.byteLength(source, 'utf8'),
    budget: { maxResponseBytes: 16384 },
  });
  assert.equal(threeLineRange.status, 'blocked');
  assert.equal(threeLineRange.completeness.reason, 'limit-exceeded');
  assert.deepEqual(threeLineRange.data.items, []);
});

test('literal module candidates preserve only exact bounded anchors and never infer computed paths', () => {
  const source = [
    "import { createRequire } from 'node:module';",
    "import { resolve } from 'node:path';",
    "const { parser } = createRequire(__filename)(resolve(__dirname, '../../../../packages/di-cli/lib/flat-tap.mjs')) as unknown;",
    "const lazy = import('./lazy');",
    "const legacy = require('../legacy.cjs');",
    "const computed = import(name);",
    "const configured = require(process.env.MODULE);",
    "const unrelated = other('./not-a-module');",
    "const absolute = require('/etc/hosts');",
    "const bare = require('external');",
    "const escaped = require('./\\u006dod');",
    "const extra = import('./extra', options);",
    "const invalid = createRequire(__filename)(resolve(other, './not-relative-here'));",
    "const fake = \"require('./inside-text')\";",
    "// require('./comment')",
    "function nested() { return require('./nested'); }",
  ].join('\n') + '\n';
  const result = extractTypeScriptSkeleton('src/example.ts', source);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const candidates = result.symbols.filter(symbol => symbol.name === 'module-reference-candidate');
  assert.deepEqual(candidates.map(symbol => [symbol.kind, symbol.startLine, symbol.signature]), [
    ['other', 3, "'../../../../packages/di-cli/lib/flat-tap.mjs'"],
    ['other', 4, "'./lazy'"], ['other', 5, "'../legacy.cjs'"],
  ]);
  for (const candidate of candidates) {
    assert.equal(Buffer.from(source).subarray(candidate.startOffset, candidate.endOffset).toString('utf8'), candidate.signature);
    assert.equal(candidate.omittedBody, false);
  }
  const unknown = extractTypeScriptSkeleton('src/unknown.ts', "const x = createRequire(__filename)(resolve(__dirname, './not-observed'));\n");
  assert.equal(unknown.ok, true);
  if (unknown.ok) assert.equal(unknown.symbols.some(symbol => symbol.name === 'module-reference-candidate'), false);
  const customResolver = extractTypeScriptSkeleton('src/custom.ts', [
    "import { createRequire } from 'node:module';",
    "import { resolve } from './custom-resolver';",
    "const mod = createRequire(__filename)(resolve(__dirname, './candidate'));",
  ].join('\n'));
  assert.equal(customResolver.ok, true);
  if (customResolver.ok) assert.deepEqual(customResolver.symbols.filter(symbol => symbol.name === 'module-reference-candidate')
    .map(symbol => symbol.signature), ["'./candidate'"]);
  const typeOnlyResolver = extractTypeScriptSkeleton('src/types.ts', [
    "import { createRequire } from 'node:module';",
    "import type { resolve } from './custom-resolver';",
    "const mod = createRequire(__filename)(resolve(__dirname, './not-observed'));",
  ].join('\n'));
  assert.equal(typeOnlyResolver.ok, true);
  if (typeOnlyResolver.ok) assert.equal(typeOnlyResolver.symbols.some(symbol => symbol.name === 'module-reference-candidate'), false);
});

test('sealed skeleton retains literal candidate without reading its target, exact digest and slice remain bound', t => {
  const f = fixture(t);
  const source = "// café 🙂\r\nconst mod = require('../not-in-snapshot.mjs');\r\n";
  f.write('src/source.ts', source);
  const reader = createContextGatewayReader(f.config());
  const response = reader.execute(f.skeleton('src/source.ts'));
  assert.equal(response.status, 'ok');
  const item = skeletonItem(response);
  assert.equal(item.fileDigest, sha256(source));
  const candidate = item.symbols.find(symbol => symbol.name === 'module-reference-candidate');
  assert.ok(candidate);
  assert.equal(candidate.signature, "'../not-in-snapshot.mjs'");
  assertVerifiableRanges(source, [candidate]);
  assert.equal(reader.execute(f.skeleton('not-in-snapshot.mjs')).status, 'blocked');
  const slice = reader.execute(f.slice('src/source.ts', candidate.startLine, candidate.endLine, {sourceDigest:item.fileDigest}));
  assert.equal(slice.status, 'ok');
  assert.equal((slice.data.items[0] as {content:string}).content, linesOf(source)[1]);
});
