// Rules for Polish (v1.3-g). Pure and client-safe: the composer, the settings editor and the API share them.
//
// The brand tone and the saved prompts become one line of the model's instructions, so "{{" and "}}"
// (nothing fills them) and control characters other than a new line are refused.

export const REWRITE_ACTIONS = ['grammar', 'shorter', 'simpler', 'friendlier', 'formal', 'brand', 'custom'] as const;
export type RewriteAction = (typeof REWRITE_ACTIONS)[number];
/** The actions that need nothing from the workspace. */
export const BUILT_IN_ACTIONS = ['grammar', 'shorter', 'simpler', 'friendlier', 'formal'] as const satisfies readonly RewriteAction[];

/** Longest draft Polish takes (characters, after trimming). */
export const REWRITE_MAX_CHARS = 2000;
/** Saved prompts per workspace (DB: ai_rewrite_prompts.position 0..9, unique per workspace). */
export const REWRITE_PROMPT_LIMIT = 10;
/** DB CHECKs, in characters (code points). */
export const LABEL_MAX = 40;
export const INSTRUCTION_MAX = 300;
export const BRAND_TONE_MAX = 300;

// C0 controls except \n (tab and \r included), DEL and C1 controls.
const CONTROL = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/;

/** The trimmed text, or null when it is empty, too long or has characters that are refused. */
export function parseStyleText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\r\n/g, '\n').trim();
  if (!text || [...text].length > max || CONTROL.test(text) || text.includes('{{') || text.includes('}}')) return null;
  return text;
}

/** null or blank -> no brand tone. */
export function parseBrandTone(value: unknown): { ok: true; value: string | null } | { ok: false } {
  if (value === null || (typeof value === 'string' && !value.trim())) return { ok: true, value: null };
  const text = parseStyleText(value, BRAND_TONE_MAX);
  return text === null ? { ok: false } : { ok: true, value: text };
}

export interface RewritePromptInput { label: string; instruction: string }

export function parsePromptInput(body: unknown): RewritePromptInput | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const input = body as Record<string, unknown>;
  const label = parseStyleText(input.label, LABEL_MAX);
  const instruction = parseStyleText(input.instruction, INSTRUCTION_MAX);
  return label === null || label.includes('\n') || instruction === null ? null : { label, instruction };
}
