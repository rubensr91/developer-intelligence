export function skillGap(required: string[], known: string[]): string[] {
 const normalize = (s: string) => s.trim().toLowerCase();
 const existing = new Set(known.map(normalize));
 return [...new Set(required.map(normalize))].filter(s => s && !existing.has(s)).sort();
}
