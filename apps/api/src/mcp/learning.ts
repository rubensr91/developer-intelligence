import { SKILL_TAXONOMY, SKILL_TAXONOMY_VERSION, isAiEngineeringSkill, type SkillId } from '../skill-taxonomy';
import { normalizePublishedAt } from '../radar-metadata';

const invalid = () => new Error('Invalid learning plan snapshot');
type Recommendation = { id: SkillId; jobCount: number; recommendation: 'review' | 'maintain' };
type LearningPlan = {
  version: 1; taxonomyVersion: 1 | typeof SKILL_TAXONOMY_VERSION; status: 'ok' | 'partial' | 'unavailable' | 'not-configured';
  checkedAt: string | null; totalJobs: number; jobsWithRequirements: number; jobsWithRecognizedSkills: number; items: Recommendation[];
};
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
}
function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 1500) throw invalid();
  return value;
}
function exact(value: Record<string, unknown>, keys: string[]) {
  if (Object.keys(value).length !== keys.length || keys.some(k => !Object.hasOwn(value, k))) throw invalid();
}
const order = (a: Recommendation, b: Recommendation) =>
  (a.recommendation === b.recommendation ? 0 : a.recommendation === 'review' ? -1 : 1) || b.jobCount - a.jobCount || a.id.localeCompare(b.id);

// Snapshot accepts only catalog skill IDs and numbers, never arbitrary profile text, evidence or prompts.
export function decodeLearningPlan(raw: unknown): LearningPlan {
  const value = object(raw);
  exact(value, ['version','taxonomyVersion','status','checkedAt','totalJobs','jobsWithRequirements','jobsWithRecognizedSkills','items']);
  if (value.version !== 1 || (value.taxonomyVersion !== 1 && value.taxonomyVersion !== SKILL_TAXONOMY_VERSION) ||
    (value.status !== 'ok' && value.status !== 'partial' && value.status !== 'unavailable' && value.status !== 'not-configured')) throw invalid();
  const checkedAt = value.checkedAt;
  if (value.status === 'not-configured' ? checkedAt !== null : typeof checkedAt !== 'string' || normalizePublishedAt(checkedAt) !== checkedAt) throw invalid();
  const totalJobs = count(value.totalJobs), jobsWithRequirements = count(value.jobsWithRequirements), jobsWithRecognizedSkills = count(value.jobsWithRecognizedSkills);
  if (jobsWithRecognizedSkills > jobsWithRequirements || jobsWithRequirements > totalJobs || !Array.isArray(value.items) || value.items.length > SKILL_TAXONOMY.length) throw invalid();
  if ((value.status === 'unavailable' || value.status === 'not-configured') && (totalJobs !== 0 || value.items.length !== 0)) throw invalid();
  const seen = new Set<string>();
  const items = value.items.map((row: unknown): Recommendation => {
    const entry = object(row);
    exact(entry, ['id','jobCount','recommendation']);
    const skill = SKILL_TAXONOMY.find(s => s.id === entry.id);
    const jobCount = count(entry.jobCount);
    if (!skill || (value.taxonomyVersion===1&&isAiEngineeringSkill(skill.id)) || seen.has(skill.id) || !jobCount || jobCount > jobsWithRecognizedSkills || (entry.recommendation !== 'review' && entry.recommendation !== 'maintain')) throw invalid();
    seen.add(skill.id);
    return { id: skill.id, jobCount, recommendation: entry.recommendation };
  }).sort(order);
  if ((jobsWithRecognizedSkills === 0) !== (items.length === 0) || items.reduce((sum, item) => sum + item.jobCount, 0) < jobsWithRecognizedSkills) throw invalid();
  return { version: 1, taxonomyVersion: value.taxonomyVersion, status: value.status, checkedAt: checkedAt as string | null, totalJobs, jobsWithRequirements, jobsWithRecognizedSkills, items };
}

// Explicit offline projection of the #6 /api/skills response from stdin. No profile or job loading.
export function prepareLearningPlan(raw: unknown): LearningPlan {
  const value = object(raw);
  if (!Array.isArray(value.items) || value.items.length > SKILL_TAXONOMY.length) throw invalid();
  if (value.status === 'not-configured') {
    if (value.items.length) throw invalid();
    return decodeLearningPlan({ version: 1, taxonomyVersion: SKILL_TAXONOMY_VERSION, status: value.status, checkedAt: null, totalJobs: 0, jobsWithRequirements: 0, jobsWithRecognizedSkills: 0, items: [] });
  }
  return decodeLearningPlan({ version: 1, taxonomyVersion: value.taxonomyVersion, status: value.status, checkedAt: value.checkedAt,
    totalJobs: value.totalJobs, jobsWithRequirements: value.jobsWithRequirements, jobsWithRecognizedSkills: value.jobsWithRecognizedSkills,
    items: value.items.map((raw: unknown) => {
      const row = object(raw);
      if (typeof row.inProfile !== 'boolean' || row.recommendation !== (row.inProfile ? 'maintain' : 'review')) throw invalid();
      return { id: row.id, jobCount: row.jobCount, recommendation: row.recommendation };
    }),
  });
}

export function learningPlanView(plan: LearningPlan, limit: number) {
  return {
    ...plan, recommendationCount: plan.items.length,
    items: plan.items.slice(0, limit).map(item => ({
      ...item, label: SKILL_TAXONOMY.find(s => s.id === item.id)!.label,
      frequency: item.jobCount / plan.jobsWithRequirements,
      suggestedSteps: item.recommendation === 'review'
        ? ['Review the official documentation', 'Complete one small practical exercise', 'Validate it with tests and record what you learned']
        : ['Revisit an existing example', 'Check current best practices and regression tests'],
    })),
    note: 'Historical skill-gap snapshot. Review means not in the supplied profile, not verified lack of skill. Frequencies are mentions among jobs with requirements, not market prevalence. No exercise is created or executed.',
  };
}
