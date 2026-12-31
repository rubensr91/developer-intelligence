import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import scopePaths from '../../apps/api/src/delivery/dogfood-scope-path.js';
const { isScopeNamespace, isScopePath, validScopeChange } = scopePaths;

// Keep release evidence backwards-compatible: the existing supervisor only
// accepts full, exact push CI. Only ordinary pull requests can be lighter.
const sha = /^[a-f0-9]{40}$/;
const compatibilityRuntimes = new Set(['22.22.3', '24.24.0']);
const safePath = /^[A-Za-z0-9_.@/-]+$/;
// UI controls and configuration which change authorization, private data or
// remote delivery are not ordinary presentation changes.
const protectedWeb = /^(?:agent-(?:control-panel|question-inbox|console|quota-overview)|cv-(?:pdf|session|profile)|deployment-preferences|relay-history|main\.|index\.)/;
const ordinary = path => path === 'README.md' || /^docs\/[A-Za-z0-9_.@/-]+\.md$/.test(path) ||
  (/^apps\/web\/src\/[A-Za-z0-9_.@/-]+\.(?:ts|html|css|scss|svg)$/.test(path) &&
    !protectedWeb.test(path.slice('apps/web/src/'.length))) ||
  /^apps\/web\/e2e\/(?:jobs|job-intelligence|skill-gap|learning-intelligence|dashboard)\.spec\.ts$/.test(path) ||
  /^apps\/api\/src\/(?:domain|jobs(?:-filters|-service)?|job-sources|lever-sources|radar(?:-filters|-metadata|-rss|-service|-sources)?|skill-taxonomy|skills-(?:profile|service))(?:\.test)?\.ts$/.test(path);

// The context family has runtime-sensitive file IO and parser/MCP contracts.
// Run its ENTIRE fixed suite on compatibility runtimes, rather than repeating
// unrelated database, release, relay and browser suites. No wildcard or
// transitive/shared admission: a new or cross-cutting path defaults to full.
export const contextCompatibilityTests = Object.freeze([
  'src/delivery-context-gateway.test.ts',
  'src/delivery-context-gateway-security.test.ts',
  'src/delivery-context-gateway-ast.test.ts',
  'src/delivery-context-gateway-search.test.ts',
  'src/delivery-context-gateway-output.test.ts',
  'src/delivery-context-gateway-cache.test.ts',
  'src/mcp-context-gateway.test.ts',
]);
const contextPaths = new Set([
  ...contextCompatibilityTests.map(path => 'apps/api/' + path),
  ...['context-gateway.ts', 'context-gateway-reader.ts', 'context-gateway-ast.ts',
    'context-gateway-search.ts', 'context-gateway-output.ts', 'context-gateway-cache.ts']
    .map(path => 'apps/api/src/delivery/' + path),
  'apps/api/src/context-gateway-cli.ts',
  'apps/api/src/context-gateway-output-cli.ts',
  'apps/api/src/mcp/context-gateway.ts',
]);

// A second closed family for quota readers/cache. Keep security/scope/lint
// gates even on secondary Node runtimes because these modules handle local
// credential boundaries and SQLite. Shared CLI/MCP/API/UI and new paths are
// deliberately excluded; quota + unrelated code is full as well.
export const quotaCompatibilityTests=Object.freeze([
  'src/delivery-quota-observation.test.ts',
  'src/delivery-go-quota-reader.test.ts',
  'src/delivery-go-quota-watch.test.ts',
  'src/delivery-codex-quota-reader.test.ts',
  'src/delivery-codex-quota-watch.test.ts',
  'src/delivery-quota-cache.test.ts',
  'src/delivery-quota-dashboard.test.ts',
  'src/mcp-quota-cache.test.ts',
]);
const quotaPaths=new Set([
  ...quotaCompatibilityTests.filter(p=>p!=='src/delivery-quota-dashboard.test.ts').map(p=>'apps/api/'+p),
  ...['quota-observation.ts','go-quota-reader.ts','go-quota-watch.ts','codex-quota-reader.ts',
    'codex-quota-session.ts','codex-quota-watch.ts','quota-cache.ts'].map(p=>'apps/api/src/delivery/'+p),
  'apps/api/src/mcp/quota-cache.ts',
]);
const quotaDocs=new Set(['docs/delivery-cli.md','docs/mcp.md']);
export const validQuotaPathChange=(path,status)=>!quotaPaths.has(path)||status==='M';

export function classifyCiPaths(paths) {
  if (!Array.isArray(paths) || !paths.length || paths.length > 10000 ||
      paths.some(p => typeof p !== 'string' || p.length > 4096 || !safePath.test(p) ||
      p.split('/').some(part => !part || part === '.' || part === '..'))) return 'full';
  const declarations=paths.filter(isScopeNamespace);
  if(declarations.length>1||declarations.some(p=>!isScopePath(p)))return 'full';
  const substantive = paths.filter(path => !isScopeNamespace(path));
  if(substantive.some(path=>quotaPaths.has(path)))return substantive.every(path=>quotaPaths.has(path)||quotaDocs.has(path))?'quota':'full';
  if (!substantive.length || !substantive.every(path => ordinary(path) || contextPaths.has(path))) return 'full';
  return substantive.some(path => contextPaths.has(path)) ? 'context' : 'compatibility';
}

export function selectCiProfile({ event, runtime, sameRepo, base, candidate, readPaths = readChangedPaths }) {
  if (event !== 'pull_request' || !compatibilityRuntimes.has(runtime) || sameRepo !== 'true' ||
      typeof base !== 'string' || !sha.test(base) || typeof candidate !== 'string' || !sha.test(candidate)) return 'full';
  try { return classifyCiPaths(readPaths(base, candidate)); }
  catch { return 'full'; }
}

function git(args, options = {}) {
  const result = spawnSync('git', args, { timeout: 10000, maxBuffer: 8 * 1024 * 1024, ...options });
  if (result.error || result.status !== 0) throw new Error('Unverified Git candidate');
  return result.stdout;
}

export function readChangedPaths(base, candidate) {
  if (!sha.test(base) || !sha.test(candidate)) throw new Error('Invalid revision');
  if (git(['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() !== candidate) throw new Error('Unverified HEAD');
  git(['merge-base', '--is-ancestor', base, candidate]);
  // --no-renames includes both old and new names, so moving a sensitive file
  // into an ordinary directory never qualifies for the reduced profile.
  const raw = git(['diff', '--no-ext-diff', '--no-renames', '--name-status', '-z', base, candidate, '--']);
  if (!Buffer.isBuffer(raw) || !raw.length || raw.at(-1) !== 0) throw new Error('Unverified diff');
  const entries=new TextDecoder('utf-8',{fatal:true}).decode(raw).slice(0,-1).split('\0');
  if(entries.length%2!==0)throw new Error('Unverified diff');
  const paths=[];
  for(let i=0;i<entries.length;i+=2){
    const status=entries[i],path=entries[i+1];
    if(!['A','M','D','T'].includes(status)||isScopeNamespace(path)&&!validScopeChange(path,status)||!validQuotaPathChange(path,status))
      throw new Error('Unverified change scope');
    paths.push(path);
  }
  return paths;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const env = process.env;
  console.log(selectCiProfile({ event: env.DI_CI_EVENT, runtime: env.EXPECTED_NODE,
    sameRepo: env.DI_CI_SAME_REPO, base: env.DI_CI_BASE, candidate: env.DI_CI_CANDIDATE }));
}
