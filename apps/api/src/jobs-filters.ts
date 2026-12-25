import type {
  JobItem,
  JobsApiResponse,
  JobsResponse,
  JobWorkplaceType,
  StoredJobsResponse,
} from './jobs';
import type { JobSourceDefinition } from './job-sources';

export type JobsFilters = {
  source?: string;
  q?: string;
  country?: string;
  region?: 'EU';
  workplaceType?: JobWorkplaceType;
  limit?: number;
  eligibleFrom?: string;
};

export class JobsQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JobsQueryError';
  }
}

export const EU_COUNTRY_CODES: readonly string[] = [
  'AT',
  'BE',
  'BG',
  'HR',
  'CY',
  'CZ',
  'DK',
  'EE',
  'FI',
  'FR',
  'DE',
  'GR',
  'HU',
  'IE',
  'IT',
  'LV',
  'LT',
  'LU',
  'MT',
  'NL',
  'PL',
  'PT',
  'RO',
  'SK',
  'SI',
  'ES',
  'SE',
];

const EU_COUNTRY_SET = new Set(EU_COUNTRY_CODES);
const ALLOWED_QUERY_KEYS = new Set([
  'source',
  'q',
  'country',
  'region',
  'workplaceType',
  'limit',
  'eligibleFrom',
]);
const MAX_TERM_LENGTH = 100;
const MAX_LIMIT = 100;

function hasControlCharacters(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function readSingleQueryValue(
  query: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = query[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new JobsQueryError(`Invalid ${key} query parameter`);
  }
  return value;
}

export function parseJobsQuery(
  query: Record<string, unknown> | null | undefined,
  definitions: readonly JobSourceDefinition[] = [],
): JobsFilters {
  if (query === null || query === undefined) return {};
  if (typeof query !== 'object' || Array.isArray(query)) {
    throw new JobsQueryError('Invalid jobs query');
  }
  for (const key of Object.keys(query)) {
    if (!ALLOWED_QUERY_KEYS.has(key)) {
      throw new JobsQueryError('Unsupported query parameter');
    }
  }

  const filters: JobsFilters = {};

  const rawSource = readSingleQueryValue(query, 'source');
  if (rawSource !== undefined) {
    const trimmed = rawSource.trim();
    if (!trimmed || trimmed.length > 100 || hasControlCharacters(trimmed)) {
      throw new JobsQueryError('Invalid source query parameter');
    }
    const definition = definitions.find(d => d.id.toLowerCase() === trimmed.toLowerCase() || d.source.toLowerCase() === trimmed.toLowerCase());
    if (!definition) throw new JobsQueryError('Unknown source query parameter');
    filters.source = definition.source;
  }

  const rawTerm = readSingleQueryValue(query, 'q');
  if (rawTerm !== undefined) {
    const trimmed = rawTerm.trim();
    if (!trimmed || trimmed.length > MAX_TERM_LENGTH || hasControlCharacters(trimmed)) {
      throw new JobsQueryError('Invalid q query parameter');
    }
    filters.q = trimmed;
  }

  const rawCountry = readSingleQueryValue(query, 'country');
  if (rawCountry !== undefined) {
    const normalized = rawCountry.trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(normalized)) {
      throw new JobsQueryError('Invalid country query parameter');
    }
    filters.country = normalized;
  }

  const rawRegion = readSingleQueryValue(query, 'region');
  if (rawRegion !== undefined) {
    const normalized = rawRegion.trim().toUpperCase();
    if (normalized !== 'EU') {
      throw new JobsQueryError('Invalid region query parameter');
    }
    filters.region = 'EU';
  }

  if (filters.country !== undefined && filters.region !== undefined) {
    throw new JobsQueryError('Use country or region, not both');
  }

  const rawWorkplaceType = readSingleQueryValue(query, 'workplaceType');
  if (rawWorkplaceType !== undefined) {
    const normalized = rawWorkplaceType.trim().toLowerCase();
    if (
      normalized !== 'on-site' &&
      normalized !== 'remote' &&
      normalized !== 'hybrid'
    ) {
      throw new JobsQueryError('Invalid workplaceType query parameter');
    }
    filters.workplaceType = normalized;
  }

  const eligible = readSingleQueryValue(query, 'eligibleFrom');
  if (eligible !== undefined) {
    const code = eligible.trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(code)) throw new JobsQueryError('Invalid eligibleFrom query parameter');
    filters.eligibleFrom = code;
  }

  const rawLimit = readSingleQueryValue(query, 'limit');
  if (rawLimit !== undefined) {
    const trimmed = rawLimit.trim();
    if (!/^[0-9]+$/.test(trimmed)) {
      throw new JobsQueryError('Invalid limit query parameter');
    }
    const limit = Number(trimmed);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      throw new JobsQueryError('Invalid limit query parameter');
    }
    filters.limit = limit;
  }

  return filters;
}

export function hasJobsFilters(filters: JobsFilters): boolean {
  return (
    filters.source !== undefined ||
    filters.q !== undefined ||
    filters.country !== undefined ||
    filters.region !== undefined ||
    filters.workplaceType !== undefined ||
    filters.limit !== undefined || filters.eligibleFrom !== undefined
  );
}

export function matchesJobsFilters(item: JobItem, filters: JobsFilters): boolean {
  if (filters.source !== undefined && item.source !== filters.source) return false;
  if (filters.country !== undefined && item.country !== filters.country) return false;
  if (filters.region === 'EU') {
    if (!item.country || !EU_COUNTRY_SET.has(item.country)) return false;
  }
  if (
    filters.workplaceType !== undefined &&
    item.workplaceType !== filters.workplaceType
  ) {
    return false;
  }
  if (filters.eligibleFrom !== undefined) {
    const e = item.remoteEligibility;
    if (item.workplaceType !== 'remote' || !e || !(e.kind === 'worldwide' || (e.kind === 'eu' && EU_COUNTRY_SET.has(filters.eligibleFrom)) || (e.kind === 'countries' && e.countries?.includes(filters.eligibleFrom)))) return false;
  }
  if (filters.q !== undefined) {
    const needle = filters.q.trim().toLowerCase();
    const haystack = [item.title, ...(item.requirements ?? [])]
      .map((value) => value.toLowerCase())
      .join(' ');
    if (!haystack.includes(needle)) return false;
  }
  return true;
}

export function filterJobItems(
  items: readonly JobItem[],
  filters: JobsFilters,
): JobItem[] {
  const filtered = items.filter((item) => matchesJobsFilters(item, filters));
  return filters.limit !== undefined ? filtered.slice(0, filters.limit) : filtered;
}

export function applyJobsFilters(
  response: JobsResponse,
  filters: JobsFilters,
): JobsResponse;
export function applyJobsFilters(
  response: StoredJobsResponse,
  filters: JobsFilters,
): StoredJobsResponse;
export function applyJobsFilters(
  response: JobsApiResponse,
  filters: JobsFilters,
): JobsApiResponse;
export function applyJobsFilters(
  response: JobsApiResponse,
  filters: JobsFilters,
): JobsApiResponse {
  if (!hasJobsFilters(filters)) return response;
  return { ...response, items: filterJobItems(response.items, filters) };
}
