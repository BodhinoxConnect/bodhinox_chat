/**
 * The two model calls behind the template editor's AI help (v3.1-e, server
 * only): rewrite the body text, and suggest a category. One call each, no
 * retry. The result is text for an editor: nothing here saves, submits or
 * sends, and neither the template text nor the model's reply is logged.
 *
 * The prompt asks the model to keep variables, links and numbers; the code
 * checks it. Links, addresses and long numbers go out as [[K1]] markers.
 */

import type { AiUsage, ChatMessage } from '@/lib/ai/types';
import { dropsTappable, maskKept, restoreKept, rewriteGuard } from '@/lib/ai/assist/rewrite';
import {
  buildTemplateCategoryPrompt,
  buildTemplateRewritePrompt,
  endsWithVariable,
  extractJsonObject,
  sameVariables,
  startsWithVariable,
  TEMPLATE_CATEGORY_REASON_MAX,
  templateBodyLimit,
  type TemplateCategoryRequest,
  type TemplateDraftGenerator,
  type TemplateRewriteRequest,
} from './template-ai';

export const TEMPLATE_META_CATEGORIES = ['Marketing', 'Utility', 'Authentication'] as const;
export type TemplateMetaCategory = (typeof TEMPLATE_META_CATEGORIES)[number];

/** Reasons are message keys under `Api.templates.aiTools`. */
export type TemplateRewriteResult =
  | { ok: true; text: string; usage: AiUsage | null }
  /** Refused before the model was called: nothing to charge. */
  | { ok: false; reason: 'invalid_text' }
  | {
      ok: false;
      reason: 'unreadable' | 'variables_changed' | 'facts_changed' | 'too_long';
      usage: AiUsage | null;
    };

export type TemplateCategoryResult =
  | { ok: true; category: TemplateMetaCategory; reason: string; usage: AiUsage | null }
  | { ok: false; reason: 'unreadable'; usage: AiUsage | null };

const userTurn = (content: string): ChatMessage[] => [{ role: 'user', content }];

export async function rewriteTemplateText(
  req: TemplateRewriteRequest,
  generate: TemplateDraftGenerator,
): Promise<TemplateRewriteResult> {
  const mask = maskKept(req.text);
  // A marker or a placeholder that is not {{n}} could never come back unchanged: refuse before a paid call.
  if (!mask || !sameVariables(mask.masked, mask.masked)) return { ok: false, reason: 'invalid_text' };

  const { systemPrompt, userMessage } = buildTemplateRewritePrompt(req, mask.masked);
  const { text: raw, usage } = await generate(systemPrompt, userTurn(userMessage));
  const value = extractJsonObject(raw)?.text;
  const output = typeof value === 'string' ? value.trim() : '';
  if (!output) return { ok: false, reason: 'unreadable', usage };

  // Variables first: rewriteGuard compares every digit, so it would call a dropped {{2}} a changed number.
  if (!sameVariables(mask.masked, output)) return { ok: false, reason: 'variables_changed', usage };
  if (rewriteGuard(mask.masked, mask.kept, output, []).length) return { ok: false, reason: 'facts_changed', usage };
  const text = restoreKept(output, mask.kept);
  // A bare domain (myclinic.in) or an @name has no marker, so the guard above cannot see one go missing.
  if (dropsTappable(req.text, text)) return { ok: false, reason: 'facts_changed', usage };
  if (text.length > templateBodyLimit(req.kind)) return { ok: false, reason: 'too_long', usage };
  if (
    (startsWithVariable(text) && !startsWithVariable(req.text)) ||
    (endsWithVariable(text) && !endsWithVariable(req.text))
  ) {
    return { ok: false, reason: 'variables_changed', usage };
  }
  return { ok: true, text, usage };
}

export async function suggestTemplateCategory(
  req: TemplateCategoryRequest,
  generate: TemplateDraftGenerator,
): Promise<TemplateCategoryResult> {
  const { systemPrompt, userMessage } = buildTemplateCategoryPrompt(req);
  const { text: raw, usage } = await generate(systemPrompt, userTurn(userMessage));
  const value = extractJsonObject(raw);
  const category = TEMPLATE_META_CATEGORIES.find((c) => c === value?.category);
  const reason = typeof value?.reason === 'string' ? value.reason.replace(/\s+/g, ' ').trim() : '';
  if (!category || !reason) return { ok: false, reason: 'unreadable', usage };
  return { ok: true, category, reason: reason.slice(0, TEMPLATE_CATEGORY_REASON_MAX).trimEnd(), usage };
}
