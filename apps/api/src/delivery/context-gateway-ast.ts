import ts from 'typescript';
import {
  CONTEXT_GATEWAY_LIMITS, contextGatewayLineStarts, isContextGatewayFragmentAllowed,
  type ContextGatewaySkeletonSymbol,
} from './context-gateway';

const MAX_SIGNATURE_CHARS = 2048;
const MAX_NAME_CHARS = 256;
const MAX_EXTRACTED_SYMBOLS = 2048;
const MAX_AST_TOKENS = 100_000;
const MAX_AST_PROJECTION_DEPTH = 64;
const MAX_AST_PROJECTION_NODES = 20_000;
const MAX_NAME_CHAIN_DEPTH = 32;
const MAX_ROUTE_DEPTH = 4;
const MAX_COMPLEX_SCAN_NODES = 512;
const MAX_COMPLEX_SCAN_DEPTH = 16;
const SUPPORTED_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts'] as const;
const ROUTE_KEYS = new Set([
  'path', 'component', 'redirectTo', 'pathMatch', 'canActivate', 'canActivateChild', 'canDeactivate',
  'canLoad', 'canMatch', 'children', 'loadComponent', 'loadChildren', 'data', 'resolve', 'title', 'outlet',
]);
const ANGULAR_CORE_IMPORTS = new Set(['input', 'output', 'model', 'inject']);
const ANGULAR_ROUTER_IMPORTS = new Set(['Routes', 'Route']);
const ANGULAR_SAFE_CALLS = new Set(['input', 'input.required', 'output', 'model', 'model.required', 'inject']);
const STRUCTURAL_FALLBACK_KEYWORDS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.IfKeyword, ts.SyntaxKind.ForKeyword, ts.SyntaxKind.WhileKeyword, ts.SyntaxKind.DoKeyword,
  ts.SyntaxKind.SwitchKeyword, ts.SyntaxKind.TryKeyword, ts.SyntaxKind.WithKeyword, ts.SyntaxKind.ThrowKeyword,
  ts.SyntaxKind.ReturnKeyword, ts.SyntaxKind.BreakKeyword, ts.SyntaxKind.ContinueKeyword,
  ts.SyntaxKind.DebuggerKeyword, ts.SyntaxKind.UsingKeyword, ts.SyntaxKind.AwaitKeyword,
  ts.SyntaxKind.YieldKeyword, ts.SyntaxKind.ImportKeyword, ts.SyntaxKind.ExportKeyword,
]);

class ExtractionAbort {
  constructor(readonly reason: 'limit-exceeded' | 'unsafe-content') {}
}

export type SkeletonExtraction =
  | {
    readonly ok: true;
    readonly symbols: readonly ContextGatewaySkeletonSymbol[];
    readonly overflow: boolean;
    readonly truncatedSignatures: number;
  }
  | { readonly ok: false; readonly status: 'blocked'; readonly reason: 'parse-error' | 'limit-exceeded' | 'unsafe-content' }
  | { readonly ok: false; readonly status: 'unavailable'; readonly reason: 'unsupported-language' };

function pathExtension(path: string): string | null {
  const slash = path.lastIndexOf('/');
  const base = slash >= 0 ? path.slice(slash + 1) : path;
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return null;
  return base.slice(dot).toLowerCase();
}

export function isTypeScriptSkeletonPath(path: string): boolean {
  const extension = pathExtension(path);
  return extension !== null && (SUPPORTED_EXTENSIONS as readonly string[]).includes(extension);
}

function boundedText(value: string, maxChars: number): { text: string; truncated: boolean } {
  if (value.length <= maxChars) return { text: value, truncated: false };
  let end = maxChars;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return { text: value.slice(0, end), truncated: true };
}

function nameText(value: string): string {
  const bounded = boundedText(value, MAX_NAME_CHARS).text;
  const filtered = [...bounded].filter(char => {
    const code = char.codePointAt(0)!;
    return code >= 32 && !(code >= 0x7f && code <= 0x9f);
  }).join('');
  return filtered.length > 0 ? filtered : 'symbol';
}

function rawText(node: ts.Node, sourceFile: ts.SourceFile, sourceText: string): string {
  const start = Math.min(Math.max(0, node.getStart(sourceFile)), sourceText.length);
  const end = Math.min(Math.max(start, node.end), sourceText.length);
  return sourceText.slice(start, end);
}

function rawLiteralName(node: ts.StringLiteralLike, sourceFile: ts.SourceFile, sourceText: string): string {
  const raw = rawText(node, sourceFile, sourceText);
  if (raw.length >= 2) {
    const first = raw[0];
    const last = raw[raw.length - 1];
    if ((first === '"' || first === "'" || first === '`') && first === last) return raw.slice(1, -1);
  }
  return raw;
}

function nodeNameText(node: ts.Node, sourceFile: ts.SourceFile, sourceText: string): string {
  if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) return rawText(node, sourceFile, sourceText);
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return rawLiteralName(node, sourceFile, sourceText);
  }
  return boundedText(rawText(node, sourceFile, sourceText), MAX_NAME_CHARS).text;
}

type PositionMap = {
  readonly lineOf: (position: number) => number;
  readonly byteOffset: (position: number) => number;
};

function createPositionMap(sourceText: string): PositionMap {
  const lineStarts = contextGatewayLineStarts(sourceText);
  const byteOffsets = new Uint32Array(sourceText.length + 1);
  let bytes = 0;
  for (let index = 0; index < sourceText.length;) {
    const codePoint = sourceText.codePointAt(index)!;
    const units = codePoint > 0xffff ? 2 : 1;
    byteOffsets[index] = bytes;
    if (units === 2) byteOffsets[index + 1] = bytes;
    bytes += codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
    index += units;
  }
  byteOffsets[sourceText.length] = bytes;
  const lineOf = (position: number): number => {
    const bounded = Math.min(Math.max(0, position), sourceText.length);
    let low = 0;
    let high = lineStarts.length - 1;
    while (low < high) {
      const middle = Math.floor((low + high + 1) / 2);
      if (lineStarts[middle] <= bounded) low = middle;
      else high = middle - 1;
    }
    return low + 1;
  };
  return {
    lineOf,
    byteOffset: position => byteOffsets[Math.min(Math.max(0, position), sourceText.length)] ?? bytes,
  };
}

function decoratorsOf(node: ts.Node): readonly ts.Decorator[] {
  if (!ts.canHaveDecorators(node)) return [];
  return ts.getDecorators(node) ?? [];
}

function declarationStart(node: ts.Node, sourceFile: ts.SourceFile): number {
  const modifiers = ts.canHaveModifiers(node) ? ts.getModifiers(node) ?? [] : [];
  const firstModifier = modifiers[0];
  if (firstModifier) return firstModifier.getStart(sourceFile);
  const decorators = decoratorsOf(node);
  if (decorators.length) {
    const after = decorators[decorators.length - 1].end;
    let cursor = after;
    while (cursor < sourceFile.text.length) {
      const code = sourceFile.text.charCodeAt(cursor);
      if (code === 32 || code === 9 || code === 10 || code === 13 || code === 11 || code === 12) cursor++;
      else break;
    }
    return cursor;
  }
  return node.getStart(sourceFile);
}

function openBraceOf(node: ts.Node, sourceFile: ts.SourceFile): number {
  for (const child of node.getChildren(sourceFile)) {
    if (child.kind === ts.SyntaxKind.OpenBraceToken) return child.getStart(sourceFile);
  }
  return -1;
}

function expressionName(node: ts.Expression, sourceFile: ts.SourceFile, sourceText: string): string {
  const parts: string[] = [];
  let current: ts.Expression = node;
  for (let depth = 0; depth < MAX_NAME_CHAIN_DEPTH; depth++) {
    if (ts.isIdentifier(current) || ts.isPrivateIdentifier(current)) {
      parts.push(rawText(current, sourceFile, sourceText));
      return parts.reverse().join('.');
    }
    if (ts.isPropertyAccessExpression(current)) {
      parts.push(rawText(current.name, sourceFile, sourceText));
      current = current.expression;
      continue;
    }
    break;
  }
  const raw = rawText(node, sourceFile, sourceText);
  return boundedText(raw, MAX_NAME_CHARS).text || 'symbol';
}

function declarationName(node: ts.Node, sourceFile: ts.SourceFile, sourceText: string): string {
  if (ts.isConstructorDeclaration(node) || ts.isConstructorTypeNode(node)) return 'constructor';
  if (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) ||
      ts.isClassDeclaration(node) || ts.isClassExpression(node) ||
      ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) ||
      ts.isTypeParameterDeclaration(node) || ts.isEnumDeclaration(node)) {
    return node.name ? nodeNameText(node.name, sourceFile, sourceText) : '<anonymous>';
  }
  if (ts.isMethodDeclaration(node) || ts.isMethodSignature(node) ||
      ts.isPropertyDeclaration(node) || ts.isPropertySignature(node) ||
      ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node) ||
      ts.isVariableDeclaration(node)) {
    return node.name ? nodeNameText(node.name, sourceFile, sourceText) : '<anonymous>';
  }
  if (ts.isModuleDeclaration(node)) return nodeNameText(node.name, sourceFile, sourceText);
  if (ts.isExportAssignment(node)) return node.isExportEquals ? 'export=' : 'default';
  if (ts.isImportDeclaration(node)) {
    const specifier = node.moduleSpecifier;
    return ts.isStringLiteral(specifier) ? rawLiteralName(specifier, sourceFile, sourceText) : 'import';
  }
  if (ts.isImportEqualsDeclaration(node)) return nodeNameText(node.name, sourceFile, sourceText);
  if (ts.isExportDeclaration(node)) {
    const specifier = node.moduleSpecifier;
    if (specifier && ts.isStringLiteral(specifier)) return rawLiteralName(specifier, sourceFile, sourceText);
    if (node.exportClause) {
      if (ts.isNamedExports(node.exportClause)) {
        const first = node.exportClause.elements[0];
        return first ? nodeNameText(first.name, sourceFile, sourceText) : 'export';
      }
      if (ts.isNamespaceExport(node.exportClause)) {
        return nodeNameText(node.exportClause.name, sourceFile, sourceText);
      }
    }
    return 'export';
  }
  const named = node as ts.Node & { name?: ts.Node };
  if (named.name) return nodeNameText(named.name, sourceFile, sourceText);
  return ts.SyntaxKind[node.kind];
}

type AngularImportBindings = {
  readonly named: ReadonlyMap<string, string>;
  readonly namespaces: ReadonlyMap<string, string>;
};

function collectAngularImports(
  sourceFile: ts.SourceFile, sourceText: string,
): AngularImportBindings {
  const named = new Map<string, string>();
  const namespaces = new Map<string, string>();
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const specifier = statement.moduleSpecifier;
    if (!ts.isStringLiteral(specifier)) continue;
    const moduleName = rawLiteralName(specifier, sourceFile, sourceText);
    if (moduleName !== '@angular/core' && moduleName !== '@angular/router') continue;
    const clause = statement.importClause;
    const bindings = clause?.namedBindings;
    if (!bindings) continue;
    if (ts.isNamespaceImport(bindings)) {
      namespaces.set(rawText(bindings.name, sourceFile, sourceText), moduleName);
      continue;
    }
    for (const element of bindings.elements) {
      const imported = element.propertyName
        ? rawText(element.propertyName, sourceFile, sourceText)
        : rawText(element.name, sourceFile, sourceText);
      const local = rawText(element.name, sourceFile, sourceText);
      if (moduleName === '@angular/core' && ANGULAR_CORE_IMPORTS.has(imported)) {
        named.set(local, imported);
      } else if (moduleName === '@angular/router' && ANGULAR_ROUTER_IMPORTS.has(imported)) {
        named.set(local, imported);
      }
    }
  }
  return { named, namespaces };
}

function resolveAngularName(name: string, imports: AngularImportBindings): string | null {
  const parts = name.split('.');
  const first = parts[0];
  if (!first) return null;
  const imported = imports.named.get(first);
  if (imported !== undefined) return [imported, ...parts.slice(1)].join('.');
  const namespaceModule = imports.namespaces.get(first);
  if (namespaceModule !== undefined && parts.length >= 2) {
    const member = parts[1];
    if (namespaceModule === '@angular/core' && ANGULAR_CORE_IMPORTS.has(member)) {
      return [member, ...parts.slice(2)].join('.');
    }
    if (namespaceModule === '@angular/router' && ANGULAR_ROUTER_IMPORTS.has(member)) {
      return [member, ...parts.slice(2)].join('.');
    }
  }
  return null;
}

function preadmit(
  sourceText: string, scriptKind: ts.ScriptKind, deadline?: () => boolean,
): 'parse-error' | 'limit-exceeded' | null {
  try {
    // Lexeme-count bound only: the scanner is not a parser and cannot infer
    // regex/JSX/generic syntax safely. Real AST depth is validated iteratively
    // after parsing by projectionTreeWithinBounds.
    const scanner = ts.createScanner(
      ts.ScriptTarget.Latest,
      false,
      scriptKind === ts.ScriptKind.TSX ? ts.LanguageVariant.JSX : ts.LanguageVariant.Standard,
      sourceText,
    );
    let lexemeCount = 0;
    while (true) {
      if (lexemeCount % 1024 === 0 && deadline?.()) return 'limit-exceeded';
      const syntaxKind = scanner.scan();
      if (syntaxKind === ts.SyntaxKind.EndOfFileToken) break;
      lexemeCount++;
      if (lexemeCount > MAX_AST_TOKENS) return 'limit-exceeded';
    }
    if (deadline?.()) return 'limit-exceeded';
    return null;
  } catch {
    return 'parse-error';
  }
}

function projectionTreeWithinBounds(sourceFile: ts.SourceFile, deadline?: () => boolean): boolean {
  const stack: Array<{ node: ts.Node; depth: number }> = [{ node: sourceFile, depth: 0 }];
  let nodes = 0;
  while (stack.length > 0) {
    if (nodes % 1024 === 0 && deadline?.()) return false;
    const item = stack.pop()!;
    if (item.depth > MAX_AST_PROJECTION_DEPTH) return false;
    nodes++;
    if (nodes > MAX_AST_PROJECTION_NODES) return false;
    ts.forEachChild(item.node, child => {
      stack.push({ node: child, depth: item.depth + 1 });
    });
  }
  return true;
}

function firstSyntaxNode(root: ts.Node, sourceFile: ts.SourceFile): ts.Node | null {
  const stack: Array<{ node: ts.Node; depth: number }> = [{ node: root, depth: 0 }];
  let seen = 0;
  while (stack.length > 0) {
    const item = stack.pop()!;
    seen++;
    if (seen > 1024 || item.depth > MAX_AST_PROJECTION_DEPTH) return null;
    const children = item.node.getChildren(sourceFile);
    if (children.length === 0) return item.node;
    for (let index = children.length - 1; index >= 0; index--) {
      stack.push({ node: children[index], depth: item.depth + 1 });
    }
  }
  return null;
}

function unwrapExpression(node: ts.Expression): ts.Expression {
  let current = node;
  for (let depth = 0; depth < 16; depth++) {
    if (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) ||
        ts.isSatisfiesExpression(current) || ts.isTypeAssertionExpression(current) ||
        ts.isNonNullExpression(current)) {
      current = current.expression;
      continue;
    }
    break;
  }
  return current;
}

function routeTypeReference(
  name: ts.EntityName, sourceFile: ts.SourceFile, sourceText: string, imports: AngularImportBindings,
): boolean {
  const raw = rawText(name, sourceFile, sourceText);
  const canonical = resolveAngularName(raw, imports);
  return canonical === 'Routes' || canonical === 'Route';
}

function isRouteTypeNode(
  type: ts.TypeNode | undefined, sourceFile: ts.SourceFile, sourceText: string,
  imports: AngularImportBindings, depth = 0,
): boolean {
  if (!type || depth > 16) return false;
  let current: ts.TypeNode = type;
  for (let steps = 0; steps < 16; steps++) {
    if (ts.isParenthesizedTypeNode(current)) { current = current.type; continue; }
    if (ts.isTypeOperatorNode(current) && current.operator === ts.SyntaxKind.ReadonlyKeyword) {
      current = current.type;
      continue;
    }
    break;
  }
  if (ts.isArrayTypeNode(current)) return isRouteTypeNode(current.elementType, sourceFile, sourceText, imports, depth + 1);
  if (!ts.isTypeReferenceNode(current)) return false;
  if (routeTypeReference(current.typeName, sourceFile, sourceText, imports)) return true;
  const name = rawText(current.typeName, sourceFile, sourceText);
  if ((name === 'Array' || name === 'ReadonlyArray') && current.typeArguments?.length === 1) {
    return isRouteTypeNode(current.typeArguments[0], sourceFile, sourceText, imports, depth + 1);
  }
  return false;
}

function routeArrayOfDeclaration(
  declaration: ts.VariableDeclaration, sourceFile: ts.SourceFile, sourceText: string,
  imports: AngularImportBindings,
): ts.ArrayLiteralExpression | null {
  if (!declaration.initializer) return null;
  let typeIsRoute = isRouteTypeNode(declaration.type, sourceFile, sourceText, imports);
  let wrapped: ts.Expression = declaration.initializer;
  for (let depth = 0; depth < 16; depth++) {
    if (ts.isAsExpression(wrapped) || ts.isSatisfiesExpression(wrapped)) {
      if (isRouteTypeNode(wrapped.type, sourceFile, sourceText, imports)) typeIsRoute = true;
      wrapped = wrapped.expression;
      continue;
    }
    if (ts.isParenthesizedExpression(wrapped) || ts.isNonNullExpression(wrapped) ||
        ts.isTypeAssertionExpression(wrapped)) {
      wrapped = wrapped.expression;
      continue;
    }
    break;
  }
  return typeIsRoute && ts.isArrayLiteralExpression(wrapped) ? wrapped : null;
}

function propertyKeyName(name: ts.PropertyName, sourceFile: ts.SourceFile, sourceText: string): string {
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name)) return rawText(name, sourceFile, sourceText);
  if (ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) {
    return rawLiteralName(name, sourceFile, sourceText);
  }
  if (ts.isComputedPropertyName(name)) return rawText(name.expression, sourceFile, sourceText);
  return rawText(name, sourceFile, sourceText);
}

function containsFunctionLike(root: ts.Node, sourceFile: ts.SourceFile): boolean {
  const stack: Array<{ node: ts.Node; depth: number }> = [{ node: root, depth: 0 }];
  let seen = 0;
  while (stack.length > 0) {
    const item = stack.pop()!;
    seen++;
    if (seen > MAX_COMPLEX_SCAN_NODES || item.depth > MAX_COMPLEX_SCAN_DEPTH) return true;
    if (ts.isArrowFunction(item.node) || ts.isFunctionExpression(item.node) ||
        ts.isFunctionDeclaration(item.node) || ts.isMethodDeclaration(item.node)) return true;
    for (const child of item.node.getChildren(sourceFile)) {
      stack.push({ node: child, depth: item.depth + 1 });
    }
  }
  return false;
}

function isSimpleRouteValue(root: ts.Node): boolean {
  const stack: Array<{ node: ts.Node; depth: number }> = [{ node: root, depth: 0 }];
  let seen = 0;
  while (stack.length > 0) {
    const item = stack.pop()!;
    seen++;
    if (seen > MAX_COMPLEX_SCAN_NODES || item.depth > MAX_COMPLEX_SCAN_DEPTH) return false;
    const node = item.node;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isNumericLiteral(node) || ts.isIdentifier(node)) {
      continue;
    }
    if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword ||
        node.kind === ts.SyntaxKind.NullKeyword) {
      continue;
    }
    if (ts.isPropertyAccessExpression(node)) {
      let current: ts.Expression = node;
      let depth = 0;
      let valid = true;
      while (ts.isPropertyAccessExpression(current)) {
        depth++;
        if (depth > MAX_NAME_CHAIN_DEPTH) { valid = false; break; }
        current = current.expression;
      }
      if (valid && ts.isIdentifier(current)) continue;
      return false;
    }
    if (ts.isArrayLiteralExpression(node)) {
      for (const element of node.elements) {
        if (ts.isSpreadElement(element) || ts.isOmittedExpression(element)) return false;
        stack.push({ node: element, depth: item.depth + 1 });
      }
      continue;
    }
    return false;
  }
  return true;
}

function isSafeDefaultReference(expression: ts.Expression): boolean {
  const unwrapped = unwrapExpression(expression);
  if (ts.isIdentifier(unwrapped)) return true;
  if (ts.isStringLiteral(unwrapped) || ts.isNumericLiteral(unwrapped) ||
      ts.isNoSubstitutionTemplateLiteral(unwrapped)) return true;
  if (unwrapped.kind === ts.SyntaxKind.TrueKeyword || unwrapped.kind === ts.SyntaxKind.FalseKeyword ||
      unwrapped.kind === ts.SyntaxKind.NullKeyword) return true;
  if (!ts.isPropertyAccessExpression(unwrapped)) return false;
  let current: ts.Expression = unwrapped;
  for (let depth = 0; depth < MAX_NAME_CHAIN_DEPTH; depth++) {
    if (ts.isPropertyAccessExpression(current)) {
      current = current.expression;
      continue;
    }
    return ts.isIdentifier(current);
  }
  return false;
}

export function extractTypeScriptSkeleton(
  path: string,
  sourceText: string,
  includeDocs = false,
  deadline?: () => boolean,
): SkeletonExtraction {
  if (!isTypeScriptSkeletonPath(path)) {
    return { ok: false, status: 'unavailable', reason: 'unsupported-language' };
  }
  const scriptKind = path.toLowerCase().endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  try {
    const preadmission = preadmit(sourceText, scriptKind, deadline);
    if (preadmission) {
      return preadmission === 'limit-exceeded'
        ? { ok: false, status: 'blocked', reason: 'limit-exceeded' }
        : { ok: false, status: 'blocked', reason: 'parse-error' };
    }
    if (deadline?.()) return { ok: false, status: 'blocked', reason: 'limit-exceeded' };

    // Syntactic parse only: no Program, module resolution, host callbacks or
    // execution of repository code/configurations. Parser exceptions are
    // contained and reported with a safe code without details.
    let sourceFile: ts.SourceFile;
    try {
      sourceFile = ts.createSourceFile(path, sourceText, ts.ScriptTarget.Latest, true, scriptKind);
    } catch {
      return { ok: false, status: 'blocked', reason: 'parse-error' };
    }
    const diagnostics = (sourceFile as unknown as { parseDiagnostics?: readonly unknown[] }).parseDiagnostics ?? [];
    if (diagnostics.length > 0) {
      return { ok: false, status: 'blocked', reason: 'parse-error' };
    }
    if (!projectionTreeWithinBounds(sourceFile, deadline)) {
      return { ok: false, status: 'blocked', reason: 'limit-exceeded' };
    }
    const angularImports = collectAngularImports(sourceFile, sourceText);
    const angularCallAllowed = (expression: ts.Expression): boolean => {
      const unwrapped = unwrapExpression(expression);
      if (!ts.isCallExpression(unwrapped)) return false;
      const canonical = resolveAngularName(expressionName(unwrapped.expression, sourceFile, sourceText), angularImports);
      return canonical !== null && ANGULAR_SAFE_CALLS.has(canonical) &&
        !containsFunctionLike(unwrapped, sourceFile);
    };
    const checkpoint = (): void => {
      if (deadline?.()) throw new ExtractionAbort('limit-exceeded');
    };
    const positions = createPositionMap(sourceText);
    const symbols: ContextGatewaySkeletonSymbol[] = [];
    let overflow = false;
    let truncatedSignatures = 0;

    const docsStart = (node: ts.Node): number => {
      if (!includeDocs) return declarationStart(node, sourceFile);
      const ranges = ts.getLeadingCommentRanges(sourceText, node.getFullStart()) ?? [];
      if (!ranges.length) return declarationStart(node, sourceFile);
      return Math.min(ranges[0].pos, declarationStart(node, sourceFile));
    };

    const safeProjectedText = (value: string): boolean =>
      isContextGatewayFragmentAllowed(value, CONTEXT_GATEWAY_LIMITS.maxFileBytes);

    const pushSymbol = (
      kind: ContextGatewaySkeletonSymbol['kind'],
      rawName: string,
      start: number,
      end: number,
      signatureStart: number,
      signatureEnd: number,
      bodyOmitted: boolean,
    ): void => {
      checkpoint();
      if (symbols.length >= MAX_EXTRACTED_SYMBOLS) {
        overflow = true;
        return;
      }
      const bounded = boundedText(
        sourceText.slice(Math.max(0, signatureStart), Math.max(signatureStart, signatureEnd)),
        MAX_SIGNATURE_CHARS,
      );
      if (bounded.text.length === 0) {
        overflow = true;
        return;
      }
      const truncated = bounded.truncated;
      if (truncated) truncatedSignatures++;
      const projectedName = nameText(rawName.length > 0 ? rawName : 'symbol');
      if (!safeProjectedText(projectedName) || !safeProjectedText(bounded.text)) {
        throw new ExtractionAbort('unsafe-content');
      }
      const rangeEnd = end > start ? end - 1 : end;
      const symbol: ContextGatewaySkeletonSymbol = {
        name: projectedName,
        kind,
        startLine: positions.lineOf(start),
        endLine: positions.lineOf(rangeEnd),
        startOffset: positions.byteOffset(start),
        endOffset: positions.byteOffset(end),
        signature: bounded.text,
        omittedBody: bodyOmitted || truncated,
        ...(truncated ? { signatureTruncated: true } : {}),
      };
      symbols.push(symbol);
    };

    // These are syntax candidates, not a resolved dependency graph. Only
    // project the exact relative literal; never expose other call arguments,
    // descend into executable bodies or evaluate a path expression.
    const hasNamedModuleImport = (localName: string, moduleName?: string): boolean =>
      sourceFile.statements.some(statement => ts.isImportDeclaration(statement) &&
        ts.isStringLiteral(statement.moduleSpecifier) &&
        (moduleName === undefined || statement.moduleSpecifier.text === moduleName) &&
        statement.importClause !== undefined && !statement.importClause.isTypeOnly &&
        statement.importClause.namedBindings !== undefined &&
        ts.isNamedImports(statement.importClause.namedBindings) &&
        statement.importClause.namedBindings.elements.some(element => !element.isTypeOnly &&
          element.name.text === localName && (element.propertyName?.text ?? element.name.text) === localName));
    const createRequireImported = hasNamedModuleImport('createRequire', 'node:module');
    // Observe the named value import, not the implementation of the resolver.
    // The path literal is evidence of syntax only, even for custom resolvers.
    const resolveImported = hasNamedModuleImport('resolve');
    const isIdentifierNamed = (node: ts.Node, name: string): boolean => ts.isIdentifier(node) && node.text === name;
    const ordinaryCall = (node: ts.Expression): node is ts.CallExpression =>
      ts.isCallExpression(node) && node.questionDotToken === undefined;
    const relativeModuleLiteral = (initializer: ts.Expression): ts.StringLiteral | null => {
      const call = unwrapExpression(initializer);
      if (!ordinaryCall(call) || call.arguments.length !== 1) return null;
      let literal = call.arguments[0];
      if (call.expression.kind !== ts.SyntaxKind.ImportKeyword && !isIdentifierNamed(call.expression, 'require')) {
        if (!createRequireImported || !resolveImported || !ordinaryCall(call.expression) ||
            !isIdentifierNamed(call.expression.expression, 'createRequire') ||
            call.expression.arguments.length !== 1 || !isIdentifierNamed(call.expression.arguments[0], '__filename') ||
            !ordinaryCall(literal) || !isIdentifierNamed(literal.expression, 'resolve') ||
            literal.arguments.length !== 2 || !isIdentifierNamed(literal.arguments[0], '__dirname')) return null;
        literal = literal.arguments[1];
      }
      if (!ts.isStringLiteral(literal)) return null;
      const spelling = rawText(literal, sourceFile, sourceText);
      // Do not decode escapes or accept arbitrary strings as module paths.
      if (spelling.slice(1, -1) !== literal.text || literal.text.length > 240 ||
          !/^(?:\.\.?\/)+(?:[A-Za-z0-9._@-]+\/)*[A-Za-z0-9._@-]+$/.test(literal.text) ||
          literal.text.split('/').at(-1) === '.' || literal.text.split('/').at(-1) === '..') return null;
      return literal;
    };
    const emitModuleCandidate = (initializer: ts.Expression): void => {
      const literal = relativeModuleLiteral(initializer);
      if (!literal) return;
      const start = literal.getStart(sourceFile);
      pushSymbol('other', 'module-reference-candidate', start, literal.end, start, literal.end, false);
    };

    const pushDecorator = (decorator: ts.Decorator): void => {
      checkpoint();
      const expression = ts.isCallExpression(decorator.expression) ? decorator.expression.expression : decorator.expression;
      const name = '@' + expressionName(expression, sourceFile, sourceText);
      const start = decorator.getStart(sourceFile);
      const end = decorator.end;
      pushSymbol('decorator', name, start, end, start, end, false);
    };

    const emitDecorators = (node: ts.Node): void => {
      for (const decorator of decoratorsOf(node)) pushDecorator(decorator);
    };

    const extractRouteArray = (array: ts.ArrayLiteralExpression, prefix: string, depth: number): void => {
      checkpoint();
      if (depth > MAX_ROUTE_DEPTH) {
        overflow = true;
        return;
      }
      for (let index = 0; index < array.elements.length; index++) {
        checkpoint();
        const element = array.elements[index];
        if (!ts.isObjectLiteralExpression(unwrapExpression(element))) continue;
        const object = unwrapExpression(element) as ts.ObjectLiteralExpression;
        const routePrefix = `${prefix}[${index}]`;
        for (const property of object.properties) {
          checkpoint();
          if (ts.isShorthandPropertyAssignment(property)) {
            const key = propertyKeyName(property.name, sourceFile, sourceText);
            if (!ROUTE_KEYS.has(key)) continue;
            const start = property.getStart(sourceFile);
            pushSymbol('property', `${routePrefix}.${key}`, start, property.end, start, property.end, false);
            continue;
          }
          if (!ts.isPropertyAssignment(property)) continue;
          const key = propertyKeyName(property.name, sourceFile, sourceText);
          if (!ROUTE_KEYS.has(key)) continue;
          const start = property.getStart(sourceFile);
          const end = property.end;
          const symbolName = `${routePrefix}.${key}`;
          if (key === 'children') {
            const value = unwrapExpression(property.initializer);
            pushSymbol('property', symbolName, start, end, start, property.initializer.getStart(sourceFile), true);
            if (ts.isArrayLiteralExpression(value)) extractRouteArray(value, `${routePrefix}.children`, depth + 1);
            continue;
          }
          const value = unwrapExpression(property.initializer);
          if (isSimpleRouteValue(value)) {
            pushSymbol('property', symbolName, start, end, start, end, false);
          } else {
            pushSymbol('property', symbolName, start, end, start, property.initializer.getStart(sourceFile), true);
          }
        }
      }
    };

    const emitClassMember = (member: ts.ClassElement): void => {
      checkpoint();
      emitDecorators(member);
      if (ts.isConstructorDeclaration(member)) {
        for (const parameter of member.parameters) emitDecorators(parameter);
        const body = member.body;
        const start = declarationStart(member, sourceFile);
        const end = member.end;
        if (body) {
          const signatureEnd = body.getStart(sourceFile) + 1;
          pushSymbol('method', 'constructor', start, end, start, signatureEnd, true);
        } else {
          pushSymbol('method', 'constructor', start, end, start, end, false);
        }
        return;
      }
      if (ts.isMethodDeclaration(member) || ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member)) {
        for (const parameter of member.parameters) emitDecorators(parameter);
        const start = declarationStart(member, sourceFile);
        const end = member.end;
        const body = member.body;
        if (body) {
          const signatureEnd = body.getStart(sourceFile) + 1;
          pushSymbol('method', declarationName(member, sourceFile, sourceText), start, end, start, signatureEnd, true);
        } else {
          pushSymbol('method', declarationName(member, sourceFile, sourceText), start, end, start, end, false);
        }
        return;
      }
      if (ts.isPropertyDeclaration(member)) {
        const start = declarationStart(member, sourceFile);
        const end = member.end;
        const initializer = member.initializer;
        if (initializer) {
          if (angularCallAllowed(initializer)) {
            pushSymbol('property', declarationName(member, sourceFile, sourceText), start, end, start, end, false);
          } else {
            const signatureEnd = initializer.getStart(sourceFile);
            pushSymbol('property', declarationName(member, sourceFile, sourceText), start, end, start, signatureEnd, true);
          }
        } else {
          pushSymbol('property', declarationName(member, sourceFile, sourceText), start, end, start, end, false);
        }
        return;
      }
      if (ts.isIndexSignatureDeclaration(member)) {
        const start = declarationStart(member, sourceFile);
        pushSymbol('property', 'index', start, member.end, start, member.end, false);
        return;
      }
      if (ts.isClassStaticBlockDeclaration(member)) {
        const start = member.getStart(sourceFile);
        const signatureEnd = member.body.getStart(sourceFile) + 1;
        pushSymbol('other', 'static', start, member.end, start, signatureEnd, true);
      }
    };

    const emitStatement = (statement: ts.Statement): void => {
      checkpoint();
      if (ts.isImportDeclaration(statement)) {
        const start = statement.getStart(sourceFile);
        pushSymbol('import', declarationName(statement, sourceFile, sourceText), start, statement.end, start, statement.end, false);
        return;
      }
      if (ts.isImportEqualsDeclaration(statement)) {
        const start = statement.getStart(sourceFile);
        pushSymbol('import', declarationName(statement, sourceFile, sourceText), start, statement.end, start, statement.end, false);
        return;
      }
      if (ts.isExportDeclaration(statement)) {
        emitDecorators(statement);
        const start = statement.getStart(sourceFile);
        pushSymbol('export', declarationName(statement, sourceFile, sourceText), start, statement.end, start, statement.end, false);
        return;
      }
      if (ts.isExportAssignment(statement)) {
        emitDecorators(statement);
        const start = docsStart(statement);
        const unwrapped = unwrapExpression(statement.expression);
        if (ts.isArrowFunction(unwrapped) || ts.isFunctionExpression(unwrapped)) {
          const body = unwrapped.body;
          const bodyStart = body.getStart(sourceFile);
          const signatureEnd = ts.isBlock(body) ? bodyStart + 1 : bodyStart;
          pushSymbol('export', declarationName(statement, sourceFile, sourceText), start, statement.end,
            start, signatureEnd, true);
        } else if (isSafeDefaultReference(unwrapped)) {
          pushSymbol('export', declarationName(statement, sourceFile, sourceText), start, statement.end,
            start, statement.end, false);
        } else {
          const expressionStart = statement.expression.getStart(sourceFile);
          pushSymbol('export', declarationName(statement, sourceFile, sourceText), start, statement.end,
            start, expressionStart, true);
        }
        return;
      }
      emitDecorators(statement);
      const start = docsStart(statement);
      if (ts.isClassDeclaration(statement) || ts.isClassExpression(statement)) {
        const brace = openBraceOf(statement, sourceFile);
        const signatureEnd = brace >= 0 ? brace + 1 : statement.end;
        pushSymbol('class', declarationName(statement, sourceFile, sourceText), start, statement.end, start, signatureEnd, brace >= 0);
        for (const member of statement.members) emitClassMember(member);
        return;
      }
      if (ts.isInterfaceDeclaration(statement)) {
        const brace = openBraceOf(statement, sourceFile);
        const signatureEnd = brace >= 0 ? brace + 1 : statement.end;
        pushSymbol('interface', declarationName(statement, sourceFile, sourceText), start, statement.end, start, signatureEnd, statement.members.length > 0);
        for (const member of statement.members) {
          checkpoint();
          if (ts.isMethodSignature(member)) {
            const memberStart = declarationStart(member, sourceFile);
            pushSymbol('method', declarationName(member, sourceFile, sourceText), memberStart, member.end, memberStart, member.end, false);
          } else if (ts.isPropertySignature(member)) {
            const memberStart = declarationStart(member, sourceFile);
            pushSymbol('property', declarationName(member, sourceFile, sourceText), memberStart, member.end, memberStart, member.end, false);
          } else if (ts.isIndexSignatureDeclaration(member)) {
            const memberStart = declarationStart(member, sourceFile);
            pushSymbol('property', 'index', memberStart, member.end, memberStart, member.end, false);
          } else if (ts.isCallSignatureDeclaration(member)) {
            const memberStart = declarationStart(member, sourceFile);
            pushSymbol('method', 'call', memberStart, member.end, memberStart, member.end, false);
          } else if (ts.isConstructSignatureDeclaration(member)) {
            const memberStart = declarationStart(member, sourceFile);
            pushSymbol('method', 'construct', memberStart, member.end, memberStart, member.end, false);
          }
        }
        return;
      }
      if (ts.isTypeAliasDeclaration(statement)) {
        pushSymbol('type', declarationName(statement, sourceFile, sourceText), start, statement.end, start, statement.end, false);
        return;
      }
      if (ts.isEnumDeclaration(statement)) {
        const brace = openBraceOf(statement, sourceFile);
        const signatureEnd = brace >= 0 ? brace + 1 : statement.end;
        pushSymbol('type', declarationName(statement, sourceFile, sourceText), start, statement.end, start, signatureEnd, brace >= 0);
        return;
      }
      if (ts.isFunctionDeclaration(statement)) {
        const body = statement.body;
        if (body) {
          const signatureEnd = body.getStart(sourceFile) + 1;
          pushSymbol('function', declarationName(statement, sourceFile, sourceText), start, statement.end, start, signatureEnd, true);
        } else {
          pushSymbol('function', declarationName(statement, sourceFile, sourceText), start, statement.end, start, statement.end, false);
        }
        for (const parameter of statement.parameters) emitDecorators(parameter);
        return;
      }
      if (ts.isModuleDeclaration(statement)) {
        const brace = openBraceOf(statement, sourceFile);
        const signatureEnd = brace >= 0 ? brace + 1 : statement.end;
        pushSymbol('other', declarationName(statement, sourceFile, sourceText), start, statement.end, start, signatureEnd, brace >= 0);
        return;
      }
      if (ts.isVariableStatement(statement)) {
        for (let index = 0; index < statement.declarationList.declarations.length; index++) {
          checkpoint();
          const declaration = statement.declarationList.declarations[index];
          const initializer = declaration.initializer;
          const isFunction = initializer && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer));
          const symbolStart = index === 0 ? start : declaration.getStart(sourceFile);
          const signatureStart = index === 0 ? start : symbolStart;
          if (isFunction && initializer) {
            for (const parameter of initializer.parameters) emitDecorators(parameter);
            const bodyStart = initializer.body.getStart(sourceFile);
            if (ts.isBlock(initializer.body)) {
              pushSymbol('function', declarationName(declaration, sourceFile, sourceText), symbolStart, declaration.end,
                signatureStart, bodyStart + 1, true);
            } else {
              pushSymbol('function', declarationName(declaration, sourceFile, sourceText), symbolStart, declaration.end,
                signatureStart, bodyStart, true);
            }
          } else if (initializer) {
            if (angularCallAllowed(initializer)) {
              pushSymbol('property', declarationName(declaration, sourceFile, sourceText), symbolStart, declaration.end,
                signatureStart, declaration.end, false);
            } else {
              pushSymbol('property', declarationName(declaration, sourceFile, sourceText), symbolStart, declaration.end,
                signatureStart, initializer.getStart(sourceFile), true);
            }
          } else {
            pushSymbol('property', declarationName(declaration, sourceFile, sourceText), symbolStart, declaration.end,
              signatureStart, declaration.end, false);
          }
          if (initializer) emitModuleCandidate(initializer);
          const routeArray = routeArrayOfDeclaration(declaration, sourceFile, sourceText, angularImports);
          if (routeArray) extractRouteArray(routeArray, declarationName(declaration, sourceFile, sourceText), 0);
        }
        return;
      }
      const startOfStatement = start;
      const firstSyntax = firstSyntaxNode(statement, sourceFile);
      if (firstSyntax && STRUCTURAL_FALLBACK_KEYWORDS.has(firstSyntax.kind)) {
        const firstStart = firstSyntax.getStart(sourceFile);
        const signatureStart = Math.min(startOfStatement, firstStart);
        pushSymbol('other', declarationName(statement, sourceFile, sourceText), startOfStatement, statement.end,
          signatureStart, firstSyntax.end, true);
      } else {
        overflow = true;
      }
    };

    for (const statement of sourceFile.statements) emitStatement(statement);
    checkpoint();
    symbols.sort((a, b) => a.startOffset - b.startOffset || a.endOffset - b.endOffset || a.startLine - b.startLine);
    return { ok: true, symbols, overflow, truncatedSignatures };
  } catch (error) {
    if (error instanceof ExtractionAbort) {
      return { ok: false, status: 'blocked', reason: error.reason };
    }
    return { ok: false, status: 'blocked', reason: 'parse-error' };
  }
}
