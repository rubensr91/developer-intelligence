import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { record, validateReport, type Evidence } from './ai/report';
import { sanitizePublicUrl } from './radar-metadata';
import { RADAR_SOURCE_CATALOG } from './radar-sources';

const MAX_INPUT_BYTES = 64 * 1024;
const MAX_NOTE_BYTES = 64 * 1024;
const FOLDER = 'AI Radar';
const MARKER = '<!-- developer-intelligence:ai-radar:v1 -->';
type ExportResult = { status: 'not-configured' | 'preview' | 'created' | 'unchanged'; note?: string };
const invalid = () => new Error('Invalid or unsupported AI radar report');
function boundedText(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= limit &&
    ![...value].some(char => { const code = char.codePointAt(0)!; return code < 32 || (code >= 127 && code <= 159) || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069); });
}
function natural(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
// Untrusted strings cannot create Obsidian embeds, wikilinks, tags, HTML or Markdown syntax.
function plain(value: string): string {
  return value.replace(/[^\p{L}\p{M}\p{N} ]/gu, char => `&#${char.codePointAt(0)};`);
}

export function renderRadarNote(input: unknown): { name: string; content: string } {
  const root = record(input);
  if (!root || root.status !== 'ok' || typeof root.checkedAt !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(root.checkedAt) ||
      !Number.isFinite(Date.parse(root.checkedAt)) || (root.radarStatus !== 'ok' && root.radarStatus !== 'partial') ||
      (root.provider !== 'openai' && root.provider !== 'anthropic') ||
      typeof root.model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(root.model) ||
      !Array.isArray(root.evidence) || !root.evidence.length || root.evidence.length > 5) throw invalid();

  const evidence: Evidence[] = [];
  for (const raw of root.evidence) {
    const item = record(raw);
    if (!item || typeof item.id !== 'string' || !/^e[1-5]$/.test(item.id) ||
        evidence.some(value => value.id === item.id) || !boundedText(item.title, 300) ||
        !Array.isArray(item.categories) || item.categories.length > 5 ||
        !item.categories.every((value: unknown) => boundedText(value, 64))) throw invalid();
    const source = RADAR_SOURCE_CATALOG.find(value => value.source === item.source);
    const url = source && sanitizePublicUrl(item.url, source.publicationHosts);
    if (!source || !url) throw invalid();
    const publication = new URL(url);
    if (source.kind === 'github' && !publication.pathname.startsWith(`/${source.source}/releases/tag/`)) throw invalid();
    // Never preserve URL query parameters, fragments, credentials or arbitrary hosts.
    publication.search = '';
    evidence.push({ id: item.id, title: item.title, source: source.source, url: publication.href, categories: item.categories });
  }
  const report = validateReport(JSON.stringify(root.report ?? null), evidence);
  if (!report || report.items.length !== evidence.length ||
      !report.items.every(item => boundedText(item.summary, 240) && boundedText(item.nextStep, 240))) throw invalid();
  const usage = record(root.usage);
  if (!usage || !natural(usage.inputTokens) || !natural(usage.outputTokens) ||
      typeof root.estimatedCostUsd !== 'number' || !Number.isFinite(root.estimatedCostUsd) ||
      root.estimatedCostUsd < 0 || root.estimatedCostUsd > 10) throw invalid();
  const date = new Date(root.checkedAt).toISOString();
  const lines = [
    MARKER, '# AI Radar — informe tecnológico', '', `- Consulta UTC: ${date}`,
    `- Modelo: ${plain(root.provider)} / ${plain(root.model)}`,
    `- Fuentes: ${root.radarStatus === 'partial' ? 'resultado parcial; algunas fuentes fallaron' : 'consulta correcta'}`,
    `- Tokens de entrada: ${usage.inputTokens}`, `- Tokens de salida: ${usage.outputTokens}`,
    `- Coste estimado: ${root.estimatedCostUsd.toFixed(6)} USD (no es factura)`, '',
    '> Resúmenes y prioridades orientativos generados por IA. Verifica las fuentes antes de actuar.', '',
  ];
  for (const item of report.items) {
    const ref = evidence.find(value => value.id === item.evidenceId)!;
    lines.push(`## ${plain(ref.title)}`, '', `- Fuente: ${plain(ref.source)}`,
      `- [Publicación original](<${ref.url}>)`,
      ...(ref.categories.length ? [`- Categorías: ${ref.categories.map(plain).join(', ')}`] : []),
      `- Prioridad: ${item.priority}`, `- Resumen: ${plain(item.summary)}`,
      `- Siguiente paso: ${plain(item.nextStep)}`, '');
  }
  const content = lines.join('\n');
  if (Buffer.byteLength(content) > MAX_NOTE_BYTES) throw invalid();
  const digest = createHash('sha256').update(content).digest('hex');
  return { name: `di-radar-${date.slice(0, 10)}-${digest}.md`, content };
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}
function isExists(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'EEXIST';
}
async function canonicalDirectory(path: string): Promise<void> {
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink() || await realpath(path) !== path) throw new Error('Unsafe vault directory');
}
function inside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}

async function existingNote(path: string, expected: string): Promise<boolean> {
  let info;
  try { info = await lstat(path); } catch (error) { if (isMissing(error)) return false; throw error; }
  if (!info.isFile() || info.isSymbolicLink() || info.size !== Buffer.byteLength(expected)) throw new Error('Existing note conflict');
  // O_NONBLOCK prevents waiting on a FIFO swapped between lstat and open.
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size !== info.size || stat.ino !== info.ino || stat.dev !== info.dev) throw new Error('Existing note conflict');
    const bytes = Buffer.alloc(info.size + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== info.size || !bytes.subarray(0, bytesRead).equals(Buffer.from(expected))) throw new Error('Existing note conflict');
    return true;
  } finally { await handle.close(); }
}

export async function exportRadarNote(vault: string, input: unknown): Promise<ExportResult> {
  if (!isAbsolute(vault) || vault.split(/[\\/]/).includes('..') || vault.includes('\0')) throw new Error('Unsafe vault path');
  const root = resolve(vault);
  const repo = resolve(__dirname, '../../..');
  if (root === resolve(root, '..') || inside(repo, root) || inside(root, repo)) throw new Error('Choose a vault outside the project');
  await canonicalDirectory(root);
  const { name, content } = renderRadarNote(input);
  const folder = join(root, FOLDER);
  try { await mkdir(folder, { mode: 0o700 }); } catch (error) { if (!isExists(error)) throw error; }
  await canonicalDirectory(folder);
  const target = join(folder, name);
  const note = `${FOLDER}/${name}`;
  if (await existingNote(target, content)) return { status: 'unchanged', note };
  const temp = join(folder, `.di-${randomUUID()}.tmp`);
  const handle = await open(temp, 'wx', 0o600);
  try {
    try { await handle.writeFile(content, 'utf8'); await handle.sync(); } finally { await handle.close(); }
    await canonicalDirectory(root);
    await canonicalDirectory(folder);
    try {
      // Atomic publish without replacement, even with concurrent exporters.
      await link(temp, target);
      return { status: 'created', note };
    } catch (error) {
      if (isExists(error) && await existingNote(target, content)) return { status: 'unchanged', note };
      throw error;
    }
  } finally { await unlink(temp); }
}

export async function runObsidianExport(args: string[], env: NodeJS.ProcessEnv, input: AsyncIterable<Buffer | string>): Promise<ExportResult> {
  if (args.length > 1 || (args[0] !== undefined && args[0] !== '--execute')) throw new Error('Invalid command');
  const vault = env.OBSIDIAN_VAULT_PATH;
  if (!vault) return { status: 'not-configured' };
  if (args[0] !== '--execute') return { status: 'preview' };
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of input) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > MAX_INPUT_BYTES) throw invalid();
    chunks.push(bytes);
  }
  return exportRadarNote(vault, JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))));
}
