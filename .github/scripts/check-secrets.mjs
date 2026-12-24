import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

function findRoot(start) {
  let current = start;
  while (true) {
    if (existsSync(join(current, 'pnpm-workspace.yaml'))) return current;
    const parent = dirname(current);
    if (parent === current) throw new Error('No se encontró la raíz del monorepo');
    current = parent;
  }
}

const root = findRoot(dirname(fileURLToPath(import.meta.url)));
const ignoredDirs = new Set(['.git', 'node_modules', 'dist', '.angular', 'coverage']);
const ignoredExtensions = new Set(['.png', '.jpg', '.jpeg', '.gif', '.ico', '.webp', '.pdf', '.zip', '.gz', '.woff', '.woff2', '.ttf', '.eot', '.mp4']);
const placeholder = /(replace[-_ ]?with|example|placeholder|changeme|change[-_]?me|dummy|fake|not[-_]?a[-_]?secret|your[-_]|<[^>]+>)/i;

const rules = [
  { name: 'private key', pattern: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |)PRIVATE KEY-----/ },
  { name: 'GitHub token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { name: 'AWS access key', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: 'Google API key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: 'Slack token', pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: 'Stripe secret key', pattern: /\bsk_live_[0-9A-Za-z]{16,}\b/ },
  { name: 'OpenAI/Anthropic key', pattern: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/ },
  {
    name: 'credential literal',
    pattern: /[A-Za-z0-9_]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret)\s*[:=]\s*["']?([A-Za-z0-9._+=~-]{8,})["']?/i,
    allow: (match) => placeholder.test(match[1]) || /^(?:true|false|null|undefined|string|number|boolean)$/i.test(match[1]),
  },
];

function walk(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!ignoredDirs.has(entry.name)) files.push(...walk(join(directory, entry.name)));
    } else if (entry.isFile()) {
      files.push(join(directory, entry.name));
    }
  }
  return files;
}

function listFiles() {
  try {
    const output = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return output.split('\0').filter(Boolean).map((file) => join(root, file));
  } catch {
    return walk(root);
  }
}

const findings = [];
let scanned = 0;

for (const file of listFiles()) {
  const pathFromRoot = relative(root, file);
  if (pathFromRoot.split(/[\\/]/).some((part) => ignoredDirs.has(part))) continue;
  if (ignoredExtensions.has(extname(file).toLowerCase())) continue;
  let stats;
  try {
    stats = statSync(file);
  } catch {
    continue;
  }
  if (!stats.isFile() || stats.size > 2_000_000) continue;
  scanned += 1;
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);
  lines.forEach((line, index) => {
    for (const rule of rules) {
      const match = line.match(rule.pattern);
      if (!match) continue;
      if (rule.allow?.(match)) continue;
      findings.push(`${pathFromRoot}:${index + 1} ${rule.name}`);
    }
  });
}

if (findings.length > 0) {
  console.error(`Secret scan falló (${findings.length} hallazgos):`);
  for (const finding of findings) console.error(`- ${finding}`);
  process.exitCode = 1;
} else {
  console.log(`Secret scan OK (${scanned} archivos).`);
}
