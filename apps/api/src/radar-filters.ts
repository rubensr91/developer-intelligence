import type {
  RadarApiResponse,
  RadarItem,
  RadarResponse,
  StoredRadarResponse,
} from './radar';
import { findRadarSource } from './radar-sources';

export type RadarFilters = {
  source?: string;
  term?: string;
  category?: string;
  limit?: number;
};

export class RadarQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RadarQueryError';
  }
}

const ALLOWED_QUERY_KEYS = new Set(['source', 'q', 'category', 'limit']);
const MAX_TERM_LENGTH = 100;
const MAX_CATEGORY_LENGTH = 64;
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
    throw new RadarQueryError(`Invalid ${key} query parameter`);
  }
  return value;
}

export function parseRadarQuery(
  query: Record<string, unknown> | null | undefined,
): RadarFilters {
  if (query === null || query === undefined) return {};
  if (typeof query !== 'object' || Array.isArray(query)) {
    throw new RadarQueryError('Invalid radar query');
  }
  for (const key of Object.keys(query)) {
    if (!ALLOWED_QUERY_KEYS.has(key)) {
      throw new RadarQueryError('Unsupported query parameter');
    }
  }

  const filters: RadarFilters = {};

  const rawSource = readSingleQueryValue(query, 'source');
  if (rawSource !== undefined) {
    const trimmed = rawSource.trim();
    if (!trimmed || trimmed.length > 100 || hasControlCharacters(trimmed)) {
      throw new RadarQueryError('Invalid source query parameter');
    }
    const definition = findRadarSource(trimmed);
    if (!definition) throw new RadarQueryError('Unknown source query parameter');
    filters.source = definition.source;
  }

  const rawTerm = readSingleQueryValue(query, 'q');
  if (rawTerm !== undefined) {
    const trimmed = rawTerm.trim();
    if (!trimmed || trimmed.length > MAX_TERM_LENGTH || hasControlCharacters(trimmed)) {
      throw new RadarQueryError('Invalid q query parameter');
    }
    filters.term = trimmed;
  }

  const rawCategory = readSingleQueryValue(query, 'category');
  if (rawCategory !== undefined) {
    const trimmed = rawCategory.trim();
    if (
      !trimmed ||
      trimmed.length > MAX_CATEGORY_LENGTH ||
      hasControlCharacters(trimmed)
    ) {
      throw new RadarQueryError('Invalid category query parameter');
    }
    filters.category = trimmed;
  }

  const rawLimit = readSingleQueryValue(query, 'limit');
  if (rawLimit !== undefined) {
    const trimmed = rawLimit.trim();
    if (!/^[0-9]+$/.test(trimmed)) {
      throw new RadarQueryError('Invalid limit query parameter');
    }
    const limit = Number(trimmed);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      throw new RadarQueryError('Invalid limit query parameter');
    }
    filters.limit = limit;
  }

  return filters;
}

export function hasRadarFilters(filters: RadarFilters): boolean {
  return (
    filters.source !== undefined ||
    filters.term !== undefined ||
    filters.category !== undefined ||
    filters.limit !== undefined
  );
}

function normalizeMatch(value: string): string {
  return value.trim().toLowerCase();
}

export function matchesRadarFilters(item: RadarItem, filters: RadarFilters): boolean {
  if (filters.source !== undefined && item.source !== filters.source) return false;
  const categories = Array.isArray(item.categories) ? item.categories : [];
  if (filters.category !== undefined) {
    const wanted = normalizeMatch(filters.category);
    if (!categories.some((category) => normalizeMatch(category) === wanted)) return false;
  }
  if (filters.term !== undefined) {
    const needle = normalizeMatch(filters.term);
    const haystack = [item.title, item.source, ...categories]
      .map((value) => normalizeMatch(value))
      .join(' ');
    if (!haystack.includes(needle)) return false;
  }
  return true;
}

export function filterRadarItems(
  items: readonly RadarItem[],
  filters: RadarFilters,
): RadarItem[] {
  const filtered = items.filter((item) => matchesRadarFilters(item, filters));
  return filters.limit !== undefined ? filtered.slice(0, filters.limit) : filtered;
}

export function applyRadarFilters(
  response: RadarResponse,
  filters: RadarFilters,
): RadarResponse;
export function applyRadarFilters(
  response: StoredRadarResponse,
  filters: RadarFilters,
): StoredRadarResponse;
export function applyRadarFilters(
  response: RadarApiResponse,
  filters: RadarFilters,
): RadarApiResponse;
export function applyRadarFilters(
  response: RadarApiResponse,
  filters: RadarFilters,
): RadarApiResponse {
  if (!hasRadarFilters(filters)) return response;
  return { ...response, items: filterRadarItems(response.items, filters) };
}
