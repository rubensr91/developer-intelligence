import { SKILL_TAXONOMY, canonicalSkill, detectSkills, type SkillId } from './skill-taxonomy';

export const CV_ROLES = ['frontend','backend','full-stack','software','mobile','data','platform','devops','qa','security','ai-engineering'] as const;
export const CV_EDUCATION = ['degree','master','vocational','certificate'] as const;
export type CvRole = typeof CV_ROLES[number];
export type CvEducation = typeof CV_EDUCATION[number];
export type CvProfile = { version: 1; skills: SkillId[]; notSkills: SkillId[]; roles: CvRole[]; education: CvEducation[]; experienceYears: number | null };
export type CvStoreState = { status: 'disabled' | 'unavailable' } | { status: 'ready'; revision: string | null; profile: CvProfile | null };
export const CV_MAX_TEXT = 100_000;
export const emptyCvProfile = (): CvProfile => ({ version: 1, skills: [], notSkills: [], roles: [], education: [], experienceYears: null });
const invalid = () => new Error('Invalid professional profile');
function enumList<T extends string>(value: unknown, options: readonly T[]): T[] {
  if (!Array.isArray(value) || value.length > options.length || value.some(entry => typeof entry !== 'string' || !options.includes(entry as T))) throw invalid();
  if (new Set(value).size !== value.length) throw invalid();
  return [...value].sort() as T[];
}
const skillIds = SKILL_TAXONOMY.map(skill => skill.id);
/** Closed projection: reject names, contacts, free text, credentials, PDF data and unknown fields. */
export function parseCvProfile(value: unknown): CvProfile {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  const raw = value as Record<string, unknown>;
  if (Object.keys(raw).sort().join(',') !== 'education,experienceYears,notSkills,roles,skills,version' || raw.version !== 1) throw invalid();
  const skills = enumList(raw.skills, skillIds), notSkills = enumList(raw.notSkills, skillIds);
  if (skills.some(skill => notSkills.includes(skill))) throw invalid();
  if (raw.experienceYears !== null && (typeof raw.experienceYears !== 'number' || !Number.isInteger(raw.experienceYears) || raw.experienceYears < 0 || raw.experienceYears > 60)) throw invalid();
  return { version: 1, skills, notSkills, roles: enumList(raw.roles, CV_ROLES), education: enumList(raw.education, CV_EDUCATION), experienceYears: raw.experienceYears as number | null };
}

const rolePatterns: [CvRole, RegExp][] = [
  ['frontend', /\b(?:front[- ]?end (?:developer|engineer)|desarrollador(?:a)? front[- ]?end)\b/i],
  ['backend', /\b(?:back[- ]?end (?:developer|engineer)|desarrollador(?:a)? back[- ]?end)\b/i],
  ['full-stack', /\bfull[- ]stack\b/i],
  ['software', /\b(?:software engineer|ingenier[oa] de software|software developer)\b/i],
  ['mobile', /\b(?:mobile (?:developer|engineer)|desarrollador(?:a)? de aplicaciones móviles)\b/i],
  ['data', /\b(?:data engineer|data scientist|ingenier[oa] de datos)\b/i],
  ['platform', /\bplatform engineer\b/i],
  ['devops', /\bdevops(?: engineer)?\b/i],
  ['qa', /\b(?:qa engineer|quality assurance engineer|tester)\b/i],
  ['security', /\b(?:security engineer|ingenier[oa] de seguridad)\b/i],
  ['ai-engineering', /\b(?:ai engineer|ai engineering|artificial intelligence engineer|ingenier[oa] de (?:ia|inteligencia artificial)|ingenier[ií]a de (?:ia|inteligencia artificial))\b/i],
];
const educationPatterns: [CvEducation, RegExp][] = [
  ['degree', /\b(?:bachelor(?:'s)? degree|grado universitario|licenciatura)\b/i],
  ['master', /\b(?:master(?:'s)? degree|máster|maestría)\b/i],
  ['vocational', /\b(?:formación profesional|vocational training)\b/i],
  ['certificate', /\b(?:certificaci[oó]n|certification)\b/i],
];
/** Unconfirmed hints only. No raw excerpt, employer, identity, salary, dates or contact is returned.
 * A mention does not establish experience, skill level or completion of a qualification.
 */
export function extractCvDraft(text: string): CvProfile {
  if (typeof text !== 'string' || text.length > CV_MAX_TEXT || !/[\p{L}\p{N}]/u.test(text)) throw invalid();
  const normalized = text.normalize('NFKC').replace(/\s+/gu, ' ');
  const mentions = new Set<number>();
  let ambiguousYears = false;
  for (const match of normalized.matchAll(/\b(\d{1,2})\s*(?:\+\s*)?(?:years? (?:of )?(?:professional )?experience|años? de experiencia)\b/giu)) {
    const years = Number(match[1]);
    // A lower bound (e.g. 5+) is not exact, and conflicting mentions remain unknown.
    if (!match[0].includes('+') && years <= 60) mentions.add(years);
    else ambiguousYears = true;
  }
  return parseCvProfile({ ...emptyCvProfile(), skills: [...detectSkills(normalized)], roles: rolePatterns.filter(([, p]) => p.test(normalized)).map(([r]) => r), education: educationPatterns.filter(([, p]) => p.test(normalized)).map(([e]) => e), experienceYears: !ambiguousYears && mentions.size === 1 ? [...mentions][0] : null });
}

/** Existing analyzer's supported projection, suitable for explicit local use only. */
export function cvSkillsProjection(profile: CvProfile): { skills: SkillId[] } {
  const validated = parseCvProfile(profile);
  return { skills: validated.skills.map(skill => canonicalSkill(skill)!) };
}
