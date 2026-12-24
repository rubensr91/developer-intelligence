export type LeverRegion = 'global' | 'eu';

export const LEVER_SOURCE_LIMITS = {
  maxSources: 5,
  maxPages: 3,
  pageSize: 100,
  maxItemsPerSource: 300,
} as const;

export const LEVER_REGION_HOSTS: Record<
  LeverRegion,
  { apiHost: string; hostedHost: string }
> = {
  global: { apiHost: 'api.lever.co', hostedHost: 'jobs.lever.co' },
  eu: { apiHost: 'api.eu.lever.co', hostedHost: 'jobs.eu.lever.co' },
};

export type LeverSourceDefinition = {
  id: string;
  kind: 'lever';
  site: string;
  region: LeverRegion;
  source: string;
  apiHost: string;
  hostedHost: string;
  apiUrl: string;
  maxPages: number;
  pageSize: number;
  maxItems: number;
};

const SITE_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const ENTRY_PATTERN = /^([a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)@(global|eu)$/;

export function isValidLeverSite(value: string): boolean {
  return SITE_PATTERN.test(value);
}

export function parseLeverSourceSelection(
  raw: string | undefined,
): LeverSourceDefinition[] {
  if (raw === undefined || raw.trim() === '') return [];
  const trimmed = raw.trim();
  if (trimmed.toLowerCase() === 'none') return [];
  const entries = trimmed.split(',').map((value) => value.trim());
  if (entries.some((entry) => entry === '')) {
    throw new Error('Invalid JOBS_LEVER_SOURCES configuration');
  }
  if (entries.length > LEVER_SOURCE_LIMITS.maxSources) {
    throw new Error(
      `Too many JOBS_LEVER_SOURCES entries (max ${LEVER_SOURCE_LIMITS.maxSources})`,
    );
  }
  const seen = new Set<string>();
  const definitions: LeverSourceDefinition[] = [];
  for (const entry of entries) {
    const match = ENTRY_PATTERN.exec(entry);
    if (!match) {
      throw new Error(
        'Invalid JOBS_LEVER_SOURCES entry: expected site@global or site@eu',
      );
    }
    const site = match[1];
    const region = match[2] as LeverRegion;
    const id = `${site}@${region}`;
    if (seen.has(id)) {
      throw new Error(`Duplicate JOBS_LEVER_SOURCES entry: ${id}`);
    }
    seen.add(id);
    const hosts = LEVER_REGION_HOSTS[region];
    definitions.push({
      id,
      kind: 'lever',
      site,
      region,
      source: `lever:${id}`,
      apiHost: hosts.apiHost,
      hostedHost: hosts.hostedHost,
      apiUrl: `https://${hosts.apiHost}/v0/postings/${site}`,
      maxPages: LEVER_SOURCE_LIMITS.maxPages,
      pageSize: LEVER_SOURCE_LIMITS.pageSize,
      maxItems: LEVER_SOURCE_LIMITS.maxItemsPerSource,
    });
  }
  return definitions;
}

export function findLeverSource(
  definitions: readonly LeverSourceDefinition[],
  identifier: string,
): LeverSourceDefinition | undefined {
  const normalized = identifier.trim().toLowerCase();
  return definitions.find(
    (definition) =>
      definition.id.toLowerCase() === normalized ||
      definition.source.toLowerCase() === normalized,
  );
}
