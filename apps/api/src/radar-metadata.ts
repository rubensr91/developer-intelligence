export class RadarSourceError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'RadarSourceError';
  }
}

export function sanitizePlainText(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '';
  let cleaned = '';
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code === 9 || code === 10 || code === 13 ||
        (code >= 32 && !(code >= 127 && code <= 159) &&
          !(code >= 0x202a && code <= 0x202e) && !(code >= 0x2066 && code <= 0x2069))) {
      cleaned += character;
    }
  }
  cleaned = cleaned.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  if (cleaned.length > maxLength) {
    cleaned = cleaned.slice(0, maxLength).trim();
  }
  return cleaned;
}

export function normalizePublishedAt(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 128) return null;
  const timestamp = Date.parse(trimmed);
  if (!Number.isFinite(timestamp)) return null;
  return new Date(timestamp).toISOString();
}

export function sanitizePublicUrl(
  value: unknown,
  allowedHosts: readonly string[],
): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
  if (parsed.port && parsed.port !== '443') return null;
  const hostname = parsed.hostname.toLowerCase();
  if (!allowedHosts.some((host) => host.toLowerCase() === hostname)) return null;
  parsed.hash = '';
  parsed.search = '';
  return parsed.toString();
}
