import { z } from 'zod/v4';

// A client supplies the model names it actually knows. MCP cannot attest which
// model authored a turn; this formatter never derives a name from session state.
export const commitModelInstructions = 'For AI-authored Git commits, append only the known effective model name in an AI-Model trailer (AI-Model: <model name>). If multiple models contributed, repeat only for distinct known names. Omit unknown models and human-only commits; never guess from selected/default models, change Git authors, rewrite history or include prompts, session identifiers or other metadata.';

// Plain bounded display names, not provider-qualified IDs, URLs or free-form metadata.
const name = z.string().min(1).max(80).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*(?: [A-Za-z0-9][A-Za-z0-9._-]*)*(?![\s\S])/)
  .refine(value => !/^(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-|AIza|AKIA|ASIA)/i.test(value) &&
    !/^(?:unknown|desconocido|default|auto|human|none|null|undefined)$/i.test(value));
const inputSchema = z.strictObject({ models: z.array(name).max(8) });

export function formatCommitModelTrailers(input: unknown): string {
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) throw new Error('Invalid declared model names');
  const names = [...new Set(parsed.data.models)];
  return names.map(model => `AI-Model: ${model}\n`).join('');
}
