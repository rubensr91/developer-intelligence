export const OBSERVED_TITLE_MAX_LENGTH = 160;

export function sanitizeObservedTitle(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  let cleaned = '';
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    const forbidden = code < 32 || (code >= 127 && code <= 159) || (code >= 0xd800 && code <= 0xdfff) ||
      code === 0x061c || (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
    if (forbidden) {
      if (code === 9 || code === 10 || code === 13) cleaned += ' ';
      continue;
    }
    cleaned += character;
  }
  cleaned = cleaned.normalize('NFC').replace(/\s+/g, ' ').trim();
  if (!cleaned) return undefined;
  const characters = Array.from(cleaned);
  if (characters.length > OBSERVED_TITLE_MAX_LENGTH) {
    cleaned = characters.slice(0, OBSERVED_TITLE_MAX_LENGTH - 1).join('').trimEnd() + '…';
    cleaned = cleaned.normalize('NFC').trim();
  }
  return cleaned;
}
