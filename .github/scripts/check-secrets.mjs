import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_FILE_BYTES = 2_000_000;
const MAX_GIT_OUTPUT_BYTES = 64_000_000;
const GITLEAKS_VERSION = '8.30.1';
const ZERO = '0'.repeat(40);
const shaPattern = /^[a-f0-9]{40}$/;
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

function findRoot(start) {
  let current = start;
  while (true) {
    if (existsSync(join(current, 'pnpm-workspace.yaml'))) return realpathSync(current);
    const parent = dirname(current);
    if (parent === current) throw new Error('root');
    current = parent;
  }
}

function options(args) {
  if (!args.length) return { mode: 'tree' };
  if (args[0] !== '--range' || !shaPattern.test(args[1] ?? '') || !shaPattern.test(args[2] ?? '') ||
      args[2] === ZERO || ![3, 5].includes(args.length)) throw new Error('arguments');
  if (args.length === 5 && (args[3] !== '--gitleaks' || !isAbsolute(args[4]))) throw new Error('detector');
  return { mode: 'range', base: args[1], head: args[2], detector: args[4] };
}

function git(root, args, maxBuffer = MAX_GIT_OUTPUT_BYTES) {
  return execFileSync('git', args, {
    cwd: root, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer, timeout: 120_000,
    env: { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' },
  });
}

function walk(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!ignoredDirs.has(entry.name)) files.push(...walk(join(directory, entry.name)));
    } else if (entry.isFile()) files.push(join(directory, entry.name));
  }
  return files;
}

function treeFiles(root) {
  if (!existsSync(join(root, '.git'))) return walk(root);
  return git(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z'])
    .toString('utf8').split('\0').filter(Boolean).map(file => join(root, file));
}

function pathId(path) {
  // Names may themselves contain credentials or control characters; never log raw paths.
  return createHash('sha256').update(path).digest('hex').slice(0, 16);
}

function decode(bytes) {
  if (bytes.includes(0)) return null;
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return null; }
}

function scanText(value, location, findings) {
  value.split(/\r?\n/).forEach((line, index) => {
    for (const rule of rules) {
      const match = line.match(rule.pattern);
      if (match && !rule.allow?.(match)) findings.push(`${location} line=${index + 1} rule=${rule.name}`);
    }
  });
}

function scanTree(root, findings) {
  let scanned = 0, skipped = 0;
  for (const file of new Set(treeFiles(root))) {
    const rel = relative(root, file);
    if (rel.split(sep).some(part => ignoredDirs.has(part)) || ignoredExtensions.has(extname(file).toLowerCase())) {
      skipped++; continue;
    }
    let stats;
    try { stats = lstatSync(file); } catch (error) {
      if (error?.code === 'ENOENT') { skipped++; continue; }
      throw error;
    }
    if (!stats.isFile() || stats.size > MAX_FILE_BYTES || realpathSync(file) !== file) { skipped++; continue; }
    const value = decode(readFileSync(file));
    if (value === null) { skipped++; continue; }
    scanned++;
    scanText(value, `file-id=${pathId(rel)}`, findings);
  }
  return { scanned, skipped };
}

function makeDetector(binary) {
  if (!binary) return null;
  const version = execFileSync(binary, ['version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000 }).trim();
  if (version !== GITLEAKS_VERSION) throw new Error('version');
  const dir = mkdtempSync(join(tmpdir(), 'di-secret-detector-'));
  const config = join(dir, 'config.toml');
  const ignore = join(dir, '.gitleaksignore');
  try {
    // Always use the pinned built-in rules; a PR cannot silence findings via repo config.
    writeFileSync(config, '[extend]\nuseDefault = true\n', { mode: 0o600 });
    writeFileSync(ignore, '', { mode: 0o600 });
  } catch (error) { rmSync(dir, { recursive: true, force: true }); throw error; }
  return {
    scan(bytes) {
      // No reports/artifacts, no output ever inherited. Exit 42 means a finding.
      const child = spawnSync(binary, [
        'stdin', '--config', config, '--gitleaks-ignore-path', ignore,
        '--ignore-gitleaks-allow', '--redact=100', '--no-banner', '--no-color', '--exit-code', '42',
        '--timeout', '30',
      ], { cwd: dir, input: bytes, stdio: ['pipe', 'ignore', 'ignore'], timeout: 35_000 });
      if (child.error || child.signal || ![0, 42].includes(child.status)) throw new Error('detector scan');
      return child.status === 42;
    },
    close() { rmSync(dir, { recursive: true, force: true }); },
  };
}

function scanRange(root, config, findings) {
  if (git(root, ['rev-parse', '--is-shallow-repository']).toString().trim() !== 'false') throw new Error('shallow');
  for (const sha of [config.base, config.head]) {
    if (sha !== ZERO && git(root, ['cat-file', '-t', sha]).toString().trim() !== 'commit') throw new Error('commit');
  }
  const range = config.base === ZERO ? config.head : `${config.base}..${config.head}`;
  const commits = git(root, ['rev-list', range]).toString().trim().split('\n').filter(Boolean);
  if (!commits.every(sha => shaPattern.test(sha))) throw new Error('range');
  const detector = makeDetector(config.detector);
  const seen = new Set();
  let scanned = 0, skipped = 0;
  try {
    for (const commit of commits) {
      // -m compares a merge with EACH parent, including merge-only resolutions.
      // --no-renames is deliberate: a renamed/copied blob is considered introduced.
      const records = git(root, ['diff-tree', '--root', '-r', '-m', '--raw', '-z', '--no-renames',
        '--no-commit-id', '--no-abbrev', commit]).toString('utf8').split('\0');
      if (records.pop() !== '' || records.length % 2 !== 0) throw new Error('diff');
      for (let i = 0; i < records.length; i += 2) {
        const match = /^:([0-7]{6}) ([0-7]{6}) ([a-f0-9]{40}) ([a-f0-9]{40}) ([AMDT])$/.exec(records[i]);
        if (!match || !records[i + 1]) throw new Error('diff record');
        const [, , mode, , oid, change] = match;
        const path = records[i + 1];
        if (change === 'D') continue;
        if (!['100644', '100755', '120000'].includes(mode)) { skipped++; continue; }
        // Check full changed content, not only patch lines. Unique blob IDs deduplicate
        // repeated contents without relying on filename/extensions or the working tree.
        if (seen.has(oid)) continue;
        seen.add(oid);
        const size = Number(git(root, ['cat-file', '-s', oid]).toString().trim());
        if (!Number.isSafeInteger(size) || size < 0) throw new Error('size');
        if (size > MAX_FILE_BYTES) { skipped++; continue; }
        const bytes = git(root, ['cat-file', 'blob', oid], MAX_FILE_BYTES + 1);
        if (bytes.length !== size) throw new Error('blob');
        const value = decode(bytes);
        if (value === null) { skipped++; continue; }
        scanned++;
        const location = `commit=${commit} file-id=${pathId(path)} blob=${oid}`;
        scanText(value, location, findings);
        if (detector?.scan(bytes)) findings.push(`${location} rule=maintained-detector`);
      }
    }
    return { scanned, skipped, commits: commits.length, detector: Boolean(detector) };
  } finally { detector?.close(); }
}

try {
  const root = findRoot(dirname(fileURLToPath(import.meta.url)));
  const config = options(process.argv.slice(2));
  const findings = [];
  const result = config.mode === 'tree' ? scanTree(root, findings) : scanRange(root, config, findings);
  const scope = config.mode === 'tree' ? 'tree' :
    `range commits=${result.commits} detector=${result.detector ? GITLEAKS_VERSION : 'builtin-only'}`;
  if (findings.length) {
    console.error(`Secret scan failed (${scope}, findings=${findings.length}, scanned=${result.scanned}, skipped=${result.skipped}):`);
    for (const finding of findings) console.error(`- ${finding}`);
    process.exitCode = 1;
  } else console.log(`Secret scan OK (${scope}, scanned=${result.scanned}, skipped=${result.skipped}).`);
} catch {
  // External errors can contain credential-bearing paths, Git content or command output.
  console.error('Secret scan error: invalid arguments, incomplete Git history, unreadable content or detector failure. No successful scan recorded.');
  process.exitCode = 2;
}
