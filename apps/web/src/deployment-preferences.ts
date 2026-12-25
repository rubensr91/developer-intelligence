export type PublicConfig = {
  version: 1;
  preferences: { role: string; technologies: string[]; languages: string[]; regions: string[] };
  radarSourceIds: string[];
};
export const DEFAULT_REGIONS = ['ES', 'EU'] as const;
export const DEFAULT_RADAR_SOURCES = ['angular-releases', 'typescript-releases', 'mcp-releases', 'openai-releases', 'python-blog', 'cloudflare-blog'] as const;
const displayRegions = new Intl.DisplayNames(['es'], { type: 'region', fallback: 'code' });
const displayLanguages = new Intl.DisplayNames(['es'], { type: 'language', fallback: 'code' });
const roleLabels: Record<string, string> = {
  general: 'General', frontend: 'Frontend', backend: 'Backend', 'full-stack': 'Full stack',
  mobile: 'Móvil', data: 'Datos', platform: 'Plataforma', devops: 'DevOps', qa: 'QA', security: 'Seguridad', 'ai-engineering': 'AI Engineering', other: 'Otro',
};
export const regionLabel = (code: string) => displayRegions.of(code) ?? code;
export const languageLabel = (code: string) => displayLanguages.of(code) ?? code;
export const roleLabel = (code: string) => roleLabels[code] ?? 'General';
export function defaultPublicConfig(): PublicConfig {
  return { version: 1, preferences: { role: 'general', technologies: [], languages: [], regions: [...DEFAULT_REGIONS] }, radarSourceIds: [...DEFAULT_RADAR_SOURCES] };
}
function isStringList(value: unknown, max: number, pattern: RegExp): value is string[] {
  return Array.isArray(value) && value.length <= max && value.every(item => typeof item === 'string' && pattern.test(item));
}
export function validPublicConfig(value: unknown): value is PublicConfig {
  if (!value || typeof value !== 'object') return false;
  const config = value as Partial<PublicConfig>;
  const pref = config.preferences;
  return config.version === 1 && !!pref && typeof pref.role === 'string' && Object.hasOwn(roleLabels, pref.role) &&
    isStringList(pref.technologies, 20, /^[\p{L}\p{N}][\p{L}\p{N} .+#_-]{0,39}$/u) &&
    isStringList(pref.languages, 10, /^[a-z]{2}$/) &&
    isStringList(pref.regions, 20, /^[A-Z]{2}$/) &&
    isStringList(config.radarSourceIds, 32, /^[a-z0-9-]{1,50}$/);
}
