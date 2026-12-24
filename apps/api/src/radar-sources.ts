export type RadarSourceKind = 'github' | 'rss';

export type RadarSourceDefinition = {
  id: string;
  kind: RadarSourceKind;
  source: string;
  feedUrl: string;
  feedHosts: readonly string[];
  publicationHosts: readonly string[];
  maxItems: number;
};

export const RADAR_SOURCE_CATALOG: readonly RadarSourceDefinition[] = [
  {
    id: 'angular-releases',
    kind: 'github',
    source: 'angular/angular',
    feedUrl: 'https://api.github.com/repos/angular/angular/releases?per_page=5',
    feedHosts: ['api.github.com'],
    publicationHosts: ['github.com'],
    maxItems: 5,
  },
  {
    id: 'typescript-releases',
    kind: 'github',
    source: 'microsoft/TypeScript',
    feedUrl: 'https://api.github.com/repos/microsoft/TypeScript/releases?per_page=5',
    feedHosts: ['api.github.com'],
    publicationHosts: ['github.com'],
    maxItems: 5,
  },
  {
    id: 'mcp-releases',
    kind: 'github',
    source: 'modelcontextprotocol/modelcontextprotocol',
    feedUrl:
      'https://api.github.com/repos/modelcontextprotocol/modelcontextprotocol/releases?per_page=5',
    feedHosts: ['api.github.com'],
    publicationHosts: ['github.com'],
    maxItems: 5,
  },
  {
    id: 'openai-releases',
    kind: 'github',
    source: 'openai/openai-node',
    feedUrl: 'https://api.github.com/repos/openai/openai-node/releases?per_page=5',
    feedHosts: ['api.github.com'],
    publicationHosts: ['github.com'],
    maxItems: 5,
  },
  {
    id: 'python-blog',
    kind: 'rss',
    source: 'blog.python.org',
    feedUrl: 'https://blog.python.org/rss.xml',
    feedHosts: ['blog.python.org'],
    publicationHosts: ['blog.python.org'],
    maxItems: 10,
  },
  {
    id: 'cloudflare-blog',
    kind: 'rss',
    source: 'blog.cloudflare.com',
    feedUrl: 'https://blog.cloudflare.com/rss/',
    feedHosts: ['blog.cloudflare.com'],
    publicationHosts: ['blog.cloudflare.com'],
    maxItems: 10,
  },
];

export const sources: readonly string[] = RADAR_SOURCE_CATALOG.map(
  (definition) => definition.source,
);

export function parseRadarSourceSelection(
  raw: string | undefined,
): RadarSourceDefinition[] {
  if (raw === undefined || raw.trim() === '') return [...RADAR_SOURCE_CATALOG];
  const trimmed = raw.trim();
  if (trimmed.toLowerCase() === 'none') return [];
  const requested = trimmed.split(',').map((value) => value.trim());
  if (requested.some((value) => value === '')) {
    throw new Error('Invalid RADAR_SOURCES configuration');
  }
  const unique = new Set(requested);
  for (const id of unique) {
    if (!RADAR_SOURCE_CATALOG.some((definition) => definition.id === id)) {
      throw new Error(`Unknown RADAR_SOURCES id: ${id}`);
    }
  }
  return RADAR_SOURCE_CATALOG.filter((definition) => unique.has(definition.id));
}

export function findRadarSource(identifier: string): RadarSourceDefinition | undefined {
  const normalized = identifier.trim().toLowerCase();
  return RADAR_SOURCE_CATALOG.find(
    (definition) =>
      definition.id.toLowerCase() === normalized ||
      definition.source.toLowerCase() === normalized,
  );
}

export function sourceFeedUrl(identifier: string): string {
  const definition = RADAR_SOURCE_CATALOG.find(
    (candidate) => candidate.source === identifier || candidate.id === identifier,
  );
  if (!definition) throw new Error('Unknown radar source');
  return definition.feedUrl;
}
