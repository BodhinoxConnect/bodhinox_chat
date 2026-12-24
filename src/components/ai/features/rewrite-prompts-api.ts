// The Polish prompt routes, for the settings editor (rewrite-settings.tsx).

import { authFetch } from '@/lib/auth/client';
import type { RewritePromptInput } from '@/lib/ai/assist/rewrite-rules';

export interface SavedPrompt extends RewritePromptInput { id: string; position: number }
export type PromptFailure = 'invalid' | 'limit' | 'conflict' | 'not_found' | 'failed';

const BASE = '/api/ai/assist/rewrite/prompts';

async function call(url: string, method: string, body?: unknown): Promise<{ data: Record<string, unknown> } | { error: PromptFailure }> {
  try {
    const res = await authFetch(url, {
      method, cache: 'no-store', ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) return { data };
    const code = data?.code;
    return { error: code === 'invalid' || code === 'limit' || code === 'conflict' || code === 'not_found' ? code : 'failed' };
  } catch {
    return { error: 'failed' };
  }
}

export async function loadPrompts(): Promise<SavedPrompt[] | null> {
  const r = await call(BASE, 'GET');
  return 'data' in r && Array.isArray(r.data.prompts) ? (r.data.prompts as SavedPrompt[]) : null;
}

/** Adds a prompt (no id) or changes one. null: saved. */
export async function savePrompt(id: string | null, input: RewritePromptInput): Promise<PromptFailure | null> {
  const r = await call(id ? `${BASE}/${id}` : BASE, id ? 'PATCH' : 'POST', input);
  return 'error' in r ? r.error : null;
}

export async function removePrompt(id: string): Promise<PromptFailure | null> {
  const r = await call(`${BASE}/${id}`, 'DELETE');
  return 'error' in r ? r.error : null;
}
