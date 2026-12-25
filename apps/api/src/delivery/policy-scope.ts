import { z } from 'zod';
import { RelativePrefixV1Schema, type TaskPlanV1 } from './contracts';

export const RelativePrefixListV1Schema = z.array(RelativePrefixV1Schema).max(256)
  .refine((p) => new Set(p).size === p.length);
const prefixes = RelativePrefixListV1Schema;
export const risks = ['ui', 'public-contract', 'persistence', 'security', 'privacy', 'dependencies', 'performance',
  'infrastructure', 'visual', 'documentation-only'] as const;
export type DeliveryRisk = typeof risks[number];
export const RiskListV1Schema = z.array(z.enum(risks)).max(risks.length)
  .refine((r) => new Set(r).size === r.length && (!r.includes('documentation-only') || r.length === 1));

// Path strings are literal POSIX prefixes, not glob/regex expressions. No
// access or resolution occurs here. Real snapshot checks must separately
// reject links, type changes, case/FS ambiguity and actual out-of-scope paths.
export function withinPrefix(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(prefix + '/');
}
export const PolicyScopeV1Schema = z.strictObject({
  allowedPrefixes: prefixes, excludedPrefixes: prefixes,
  sensitivePrefixes: prefixes, approvedSensitivePrefixes: prefixes,
}).superRefine((scope, ctx) => {
  for (const prefix of scope.approvedSensitivePrefixes) {
    if (!scope.sensitivePrefixes.includes(prefix) || !scope.allowedPrefixes.some((p) => withinPrefix(prefix, p)))
      ctx.addIssue({ code: 'custom', message: 'Sensitive scope needs an explicit matching policy grant' });
  }
});
export type PolicyScopeV1 = z.infer<typeof PolicyScopeV1Schema>;

// Project-independent hard stops; no broad prefix grants these. Other
// project-specific sensitive surfaces are declared in the trusted catalogue.
function hardDenied(path: string): boolean {
  return path.split('/').some((part) => {
    const p = part.toLowerCase();
    return p === '.git' || p === '.ssh' || p === '.aws' || p === '.gnupg'
      || p === '.env' || p.startsWith('.env.') || p === 'node_modules';
  });
}
export function assertScopeNarrowing(policy: PolicyScopeV1, scope: TaskPlanV1['scope']): void {
  if (scope.allowedPrefixes.some((p) => hardDenied(p) || !policy.allowedPrefixes.some((allowed) => withinPrefix(p, allowed))))
    throw new Error('Plan scope exceeds policy');
  // Explicit policy denials must be materialized in plan if they overlap an
  // allowed path. A narrower scope that cannot reach a denial need not repeat it.
  for (const denied of policy.excludedPrefixes) {
    if (scope.allowedPrefixes.some((p) => withinPrefix(p, denied) || withinPrefix(denied, p)) &&
        !scope.excludedPrefixes.some((p) => withinPrefix(denied, p))) throw new Error('Plan scope drops a denial');
  }
}
function commonSensitiveBoundaries(path: string): string[] {
  const parts = path.split('/');
  return parts.flatMap((part, i) => {
    const p = part.toLowerCase();
    const isSensitive = ['.github', '.gitlab-ci.yml', 'package.json', 'pnpm-lock.yaml', 'package-lock.json',
      'yarn.lock', 'bun.lock', 'bun.lockb', '.npmrc', 'dockerfile', 'compose.yml', 'compose.yaml',
      'docker-compose.yml', 'docker-compose.yaml', 'migrations', 'tests', '__tests__', 'test'].includes(p)
      || /\.(?:test|spec|config)\.[a-z0-9]+$/.test(p);
    return isSensitive ? [parts.slice(0, i + 1).join('/')] : [];
  });
}
export function candidatePathAllowed(policy: PolicyScopeV1, plan: TaskPlanV1['scope'], path: string): boolean {
  if (!RelativePrefixV1Schema.safeParse(path).success || hardDenied(path)) return false;
  const allowed = policy.allowedPrefixes.some((p) => withinPrefix(path, p)) &&
    plan.allowedPrefixes.some((p) => withinPrefix(path, p));
  if (!allowed || [...policy.excludedPrefixes, ...plan.excludedPrefixes].some((p) => withinPrefix(path, p))) return false;
  if (commonSensitiveBoundaries(path).some((boundary) => !policy.approvedSensitivePrefixes.includes(boundary))) return false;
  const sensitive = policy.sensitivePrefixes.filter((p) => withinPrefix(path, p));
  // All matched sensitive surfaces need approved exact grants, not parent
  // wildcard approval. More restrictive nested rules prevail.
  return sensitive.every((p) => policy.approvedSensitivePrefixes.includes(p));
}
