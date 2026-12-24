// Versioned, generic vocabulary. Matching finds mentions, not verified requirements.
export const SKILL_TAXONOMY_VERSION = 1;
export const SKILL_TAXONOMY = [
  { id: 'angular', label: 'Angular', aliases: ['angular'] },
  { id: 'angularjs', label: 'AngularJS', aliases: ['angularjs', 'angular.js', 'angular js'] },
  { id: 'react', label: 'React', aliases: ['react', 'react.js', 'reactjs'] },
  { id: 'vue', label: 'Vue', aliases: ['vue.js', 'vuejs', 'vue'] },
  { id: 'typescript', label: 'TypeScript', aliases: ['typescript'] },
  { id: 'javascript', label: 'JavaScript', aliases: ['javascript', 'ecmascript'] },
  { id: 'rxjs', label: 'RxJS', aliases: ['rxjs', 'rx.js'] },
  { id: 'html', label: 'HTML', aliases: ['html', 'html5'] },
  { id: 'css', label: 'CSS', aliases: ['css', 'css3'] },
  { id: 'accessibility', label: 'Accesibilidad', aliases: ['accessibility', 'accesibilidad', 'wcag', 'a11y'] },
  { id: 'nodejs', label: 'Node.js', aliases: ['node.js', 'nodejs', 'node js'] },
  { id: 'nestjs', label: 'NestJS', aliases: ['nestjs', 'nest.js', 'nest js'] },
  { id: 'python', label: 'Python', aliases: ['python'] },
  { id: 'java', label: 'Java', aliases: ['java'] },
  { id: 'spring', label: 'Spring', aliases: ['spring boot', 'spring framework'] },
  { id: 'php', label: 'PHP', aliases: ['php'] },
  { id: 'elixir', label: 'Elixir', aliases: ['elixir'] },
  { id: 'go', label: 'Go', aliases: ['golang', 'go language', 'go programming'] },
  { id: 'csharp', label: 'C#', aliases: ['c#', 'c sharp', 'csharp'] },
  { id: 'cpp', label: 'C++', aliases: ['c++', 'cpp'] },
  { id: 'dotnet', label: '.NET', aliases: ['.net', 'dotnet', 'asp.net'] },
  { id: 'sql', label: 'SQL', aliases: ['sql'] },
  { id: 'postgresql', label: 'PostgreSQL', aliases: ['postgresql', 'postgres'] },
  { id: 'mysql', label: 'MySQL', aliases: ['mysql'] },
  { id: 'redis', label: 'Redis', aliases: ['redis'] },
  { id: 'git', label: 'Git', aliases: ['git'] },
  { id: 'docker', label: 'Docker', aliases: ['docker'] },
  { id: 'kubernetes', label: 'Kubernetes', aliases: ['kubernetes', 'k8s'] },
  { id: 'aws', label: 'AWS', aliases: ['aws', 'amazon web services'] },
  { id: 'azure', label: 'Azure', aliases: ['azure'] },
  { id: 'gcp', label: 'Google Cloud', aliases: ['google cloud', 'gcp'] },
  { id: 'cicd', label: 'CI/CD', aliases: ['ci/cd', 'ci-cd', 'continuous integration', 'integración continua', 'continuous delivery', 'continuous deployment'] },
  { id: 'terraform', label: 'Terraform', aliases: ['terraform'] },
  { id: 'playwright', label: 'Playwright', aliases: ['playwright'] },
  { id: 'jest', label: 'Jest', aliases: ['jest'] },
  { id: 'rest', label: 'REST', aliases: ['rest api', 'restful', 'apis rest', 'api rest'] },
  { id: 'graphql', label: 'GraphQL', aliases: ['graphql'] },
  { id: 'llm', label: 'LLM', aliases: ['llm', 'llms', 'large language model', 'large language models'] },
  { id: 'rag', label: 'RAG', aliases: ['rag', 'retrieval augmented generation', 'retrieval-augmented generation'] },
  { id: 'mcp', label: 'MCP', aliases: ['model context protocol', 'mcp'] },
] as const;

export type SkillId = typeof SKILL_TAXONOMY[number]['id'];
const normalize = (value: string) => value.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ');
const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Resolve longest match first to prevent e.g. Angular JS matching both Angular and AngularJS.
const candidates = SKILL_TAXONOMY.flatMap((skill) => skill.aliases.map((alias) => ({
  id: skill.id,
  alias: normalize(alias),
}))).sort((a, b) => b.alias.length - a.alias.length);
const aliasIds = new Map<string, SkillId>(candidates.map(({ alias, id }) => [alias, id]));
const profileIds = new Map<string, SkillId>(SKILL_TAXONOMY.flatMap(({ id, label }) => [[normalize(id), id], [normalize(label), id]]));
const mentions = new RegExp(
  `(?<![\\p{L}\\p{N}_])(?:${candidates.map(({ alias }) => escapeRegex(alias)).join('|')})(?![\\p{L}\\p{N}_])`,
  'gu',
);

export function canonicalSkill(value: string): SkillId | undefined {
  const key = normalize(value);
  return profileIds.get(key) ?? aliasIds.get(key);
}

export function detectSkills(value: string): Set<SkillId> {
  const result = new Set<SkillId>();
  for (const match of normalize(value).matchAll(mentions)) {
    const id = aliasIds.get(match[0]);
    if (id) result.add(id);
  }
  return result;
}
