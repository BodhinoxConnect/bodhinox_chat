'use client';

// AI help in the template editor (v3.1-e): rewrite the body, suggest a category, list what Meta is likely to
// reject. Everything lands in the form only; the user still presses Submit. Shown only when the server says
// the deployment switch is on.

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useLocale, useTranslations } from 'next-intl';
import { Loader2, Sparkles } from 'lucide-react';
import { toast } from 'sonner';
import { authFetch } from '@/lib/auth/client';
import { Button } from '@/components/ui/button';
import {
  TEMPLATE_TOOL_ACTIONS,
  type TemplateRewriteRequest,
  type TemplateStructureIssue,
  type TemplateToolAction,
} from '@/lib/whatsapp/template-ai';
import type { MessageTemplate } from '@/types';

const TOOLS_URL = '/api/whatsapp/templates/ai-tools';

/** Whether the AI help is on; any failure counts as off. */
export function useTemplateAiTools(open: boolean): boolean {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    authFetch(TOOLS_URL)
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { enabled?: unknown } | null) => {
        if (!cancelled) setEnabled(data?.enabled === true);
      })
      .catch(() => {
        if (!cancelled) setEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);
  return enabled;
}

/** One POST; shows its own error and returns null when it failed. */
function useToolCall() {
  const t = useTranslations('Settings.templates');
  const tAi = useTranslations('Templates.studio.ai');
  return async function call<T>(body: Record<string, unknown>): Promise<T | null> {
    try {
      const res = await authFetch(TOOLS_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
      if (res.ok) return data as T;
      if (res.status === 409 && data.code === 'ai_not_configured') {
        toast.error(tAi('notConfiguredTitle'), {
          description: (
            <>
              {tAi('notConfiguredHint')}{' '}
              <Link href="/settings?tab=ai-setup" className="underline">
                {tAi('openAgentSetup')}
              </Link>
            </>
          ),
        });
      } else {
        toast.error(data.error || t('aiTools.failed'));
      }
    } catch {
      toast.error(t('aiTools.failed'));
    }
    return null;
  };
}

/** Rewrite, Shorter and Longer under the body text, with Undo. */
export function TemplateRewriteBar({
  text,
  language,
  kind,
  disabled,
  busy,
  onBusy,
  onRewritten,
  onUndo,
}: {
  text: string;
  language: string;
  kind: TemplateRewriteRequest['kind'];
  disabled: boolean;
  /** Held by the editor, which keeps the body read-only while a call runs. */
  busy: TemplateToolAction | null;
  onBusy: (action: TemplateToolAction | null) => void;
  onRewritten: (text: string) => void;
  /** Absent when there is nothing to undo. */
  onUndo?: () => void;
}) {
  const t = useTranslations('Settings.templates');
  const call = useToolCall();
  const label: Record<TemplateToolAction, string> = {
    rewrite: t('aiTools.rewrite'),
    shorter: t('aiTools.shorter'),
    longer: t('aiTools.longer'),
  };

  const run = async (action: TemplateToolAction) => {
    onBusy(action);
    const data = await call<{ text: string }>({ tool: 'rewrite', action, text, language, kind });
    onBusy(null);
    if (data?.text) onRewritten(data.text);
  };

  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-1.5">
        {TEMPLATE_TOOL_ACTIONS.map((action) => (
          <Button
            key={action}
            type="button"
            size="sm"
            variant="outline"
            className="h-7 text-xs"
            disabled={disabled || busy !== null || !text.trim()}
            aria-busy={busy === action || undefined}
            onClick={() => void run(action)}
          >
            {busy === action ? (
              <Loader2 className="size-3 animate-spin" aria-hidden />
            ) : (
              <Sparkles className="size-3" aria-hidden />
            )}
            {label[action]}
          </Button>
        ))}
        {onUndo && (
          <Button type="button" size="sm" variant="ghost" className="h-7 text-xs" disabled={busy !== null} onClick={onUndo}>
            {t('aiTools.undo')}
          </Button>
        )}
        <span role="status" className="sr-only">
          {busy ? t('aiTools.working') : ''}
        </span>
      </div>
      <p className="text-[11px] text-muted-foreground">{t('aiTools.rewriteHint')}</p>
    </div>
  );
}

type Suggestion = { category: 'Marketing' | 'Utility' | 'Authentication'; reason: string };

/** "Suggest category" under the category Select: advice with a reason; the Select stays the user's. */
export function TemplateCategoryHint({
  body,
  category,
  categories,
  categoryLabel,
  disabled,
  onUse,
}: {
  /** What the suggestion is based on. A suggestion made for other text is not shown. */
  body: { body_text: string; header_text?: string; footer_text?: string; buttons: string[] };
  category: MessageTemplate['category'];
  categories: readonly MessageTemplate['category'][];
  categoryLabel: (category: string) => string;
  disabled: boolean;
  onUse: (category: MessageTemplate['category']) => void;
}) {
  const t = useTranslations('Settings.templates');
  const locale = useLocale();
  const call = useToolCall();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<(Suggestion & { key: string }) | null>(null);
  if (!body.body_text.trim()) return null;
  const key = JSON.stringify(body);
  const shown = result?.key === key ? result : null;

  const suggest = async () => {
    setBusy(true);
    const data = await call<Suggestion>({ tool: 'category', ...body, locale });
    setBusy(false);
    if (data) setResult({ ...data, key });
  };

  return (
    <div className="space-y-1">
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="h-7 text-xs"
        disabled={disabled || busy}
        aria-busy={busy || undefined}
        onClick={() => void suggest()}
      >
        {busy ? <Loader2 className="size-3 animate-spin" aria-hidden /> : <Sparkles className="size-3" aria-hidden />}
        {t('aiTools.suggestCategory')}
      </Button>
      <div role="status" className="space-y-1 text-[11px] text-muted-foreground">
        {shown && (
          <>
            <p>{t('aiTools.suggested', { category: categoryLabel(shown.category), reason: shown.reason })}</p>
            {shown.category === 'Authentication' && <p>{t('aiTools.authNote')}</p>}
          </>
        )}
      </div>
      {shown && shown.category !== category && categories.includes(shown.category) && (
        <Button type="button" size="sm" variant="ghost" className="h-7 text-xs" onClick={() => onUse(shown.category)}>
          {t('aiTools.useCategory')}
        </Button>
      )}
    </div>
  );
}

/** One sentence per issue; `plain` is the same list inside the question before Submit. */
export function TemplateStructureList({ issues, plain = false }: { issues: readonly TemplateStructureIssue[]; plain?: boolean }) {
  const t = useTranslations('Settings.templates');
  if (issues.length === 0) return null;
  const sentence = (issue: TemplateStructureIssue) => {
    const values = { first: '{{1}}', var: `{{${issue.n ?? 1}}}` };
    if (issue.code === 'missing_sample' && issue.where === 'header') return t('aiTools.issues.missing_header_sample', values);
    const text = {
      variable_at_start: () => t('aiTools.issues.variable_at_start'),
      variable_at_end: () => t('aiTools.issues.variable_at_end'),
      variables_not_in_order: () => t('aiTools.issues.variables_not_in_order', values),
      missing_sample: () => t('aiTools.issues.missing_sample', values),
      too_many_variables: () => t('aiTools.issues.too_many_variables'),
    }[issue.code]();
    return typeof issue.where === 'object' ? t('aiTools.issues.card', { card: issue.where.card, text }) : text;
  };
  const list = (
    <ul className="list-disc space-y-0.5 ps-4">
      {issues.map((issue) => (
        <li key={`${issue.code}-${JSON.stringify(issue.where)}-${issue.n ?? ''}`}>{sentence(issue)}</li>
      ))}
    </ul>
  );
  if (plain) return list;
  return (
    <div className="space-y-1 rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-xs text-amber-800 dark:text-amber-200">
      <p className="font-medium">{t('aiTools.structureTitle')}</p>
      {list}
    </div>
  );
}
