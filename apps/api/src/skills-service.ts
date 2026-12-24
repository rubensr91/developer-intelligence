import { dedupeJobItems, type JobItem } from './jobs';
import type { JobsService } from './jobs-service';
import type { JobsFilters } from './jobs-filters';
import { detectSkills, SKILL_TAXONOMY, SKILL_TAXONOMY_VERSION, type SkillId } from './skill-taxonomy';
import { loadSkillsProfile } from './skills-profile';

const MAX_EVIDENCE_PER_SKILL = 3;
type Evidence = Pick<JobItem, 'source' | 'id' | 'url' | 'title'>;
type SkillItem = {
  id: SkillId;
  label: string;
  inProfile: boolean;
  jobCount: number;
  frequency: number;
  recommendation: 'review' | 'maintain';
  evidence: Evidence[];
};

export function analyzeSkills(jobs: readonly JobItem[], profile: ReadonlySet<SkillId>) {
  const sample = dedupeJobItems(jobs);
  const counts = new Map<SkillId, { jobCount: number; evidence: Evidence[] }>();
  let jobsWithRequirements = 0;
  let jobsWithRecognizedSkills = 0;
  for (const job of sample) {
    const requirements = job.requirements?.filter((item) => item.trim()) ?? [];
    if (!requirements.length) continue;
    jobsWithRequirements++;
    const found = new Set(requirements.flatMap((requirement) => [...detectSkills(requirement)]));
    if (found.size > 0) jobsWithRecognizedSkills++;
    for (const id of found) {
      const entry = counts.get(id) ?? { jobCount: 0, evidence: [] };
      entry.jobCount++;
      if (entry.evidence.length < MAX_EVIDENCE_PER_SKILL) {
        entry.evidence.push({ id: job.id, title: job.title, url: job.url, source: job.source });
      }
      counts.set(id, entry);
    }
  }
  const items: SkillItem[] = SKILL_TAXONOMY.flatMap(({ id, label }) => {
    const entry = counts.get(id);
    if (!entry) return [];
    const inProfile = profile.has(id);
    return [{
      id, label, inProfile, ...entry,
      frequency: entry.jobCount / jobsWithRequirements,
      recommendation: inProfile ? 'maintain' as const : 'review' as const,
    }];
  }).sort((a, b) => b.jobCount - a.jobCount || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { taxonomyVersion: SKILL_TAXONOMY_VERSION, totalJobs: sample.length, jobsWithRequirements, jobsWithRecognizedSkills, items };
}

export class SkillsService {
  private readonly profile: ReadonlySet<SkillId> | null;

  constructor(private readonly jobsService: Pick<JobsService, 'getJobs'>, env: NodeJS.ProcessEnv = process.env) {
    this.profile = loadSkillsProfile(env.SKILLS_PROFILE_PATH);
  }

  async getSkills(filters: JobsFilters = {}) {
    if (this.profile === null) return { items: [], status: 'not-configured' as const };
    const jobs = await this.jobsService.getJobs(filters);
    if (jobs.status === 'not-configured') return { items: [], status: jobs.status };
    const metadata = { status: jobs.status, checkedAt: jobs.checkedAt, failedSources: jobs.failedSources };
    return {
      ...metadata,
      ...analyzeSkills(jobs.status === 'unavailable' ? [] : jobs.items, this.profile),
    };
  }
}
