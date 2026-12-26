'use client';

// Help with a template Meta refused, archived, deleted or paused (backlog 70 a): what Meta's reason code means and what to change, Meta's
// own recommendation as plain text, a link to WhatsApp Manager, and "Unpause". The server says what is on
// (GET /api/whatsapp/templates/features); with both switches off nothing here renders.

import { useEffect, useState } from 'react';
import { AlertCircle, ExternalLink, Play } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { WHATSAPP_MANAGER_URL } from '@/components/settings/numbers/finish-setup-checklist';
import { Button, buttonVariants } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { authFetch } from '@/lib/auth/client';
import { templateStatusConfig } from '@/lib/template-status';
import { cn } from '@/lib/utils';
import type { MessageTemplate, MessageTemplateStatus } from '@/types';
import { splitTemplateReason, type TemplateStatusEvent } from './template-timeline';

type Advice = 'policy' | 'category' | 'format' | 'region' | 'archived' | 'deleted';
/** Meta's reason codes (webhooks/reference/message_template_status_update, read 26 December 2026) and our own ARCHIVED and DELETED. */
export const REASON_ADVICE: Readonly<Record<string, Advice>> = {
  ABUSIVE_CONTENT: 'policy',
  PROMOTIONAL: 'policy',
  SCAM: 'policy',
  INCORRECT_CATEGORY: 'category',
  TAG_CONTENT_MISMATCH: 'category',
  INVALID_FORMAT: 'format',
  CATEGORY_NOT_AVAILABLE: 'region',
  ARCHIVED: 'archived',
  DELETED: 'deleted',
};
const adviceFor = (code: string): Advice | null => (Object.hasOwn(REASON_ADVICE, code) ? REASON_ADVICE[code] : null);

/** A reason code in words; one we do not know is shown as Meta sent it. */
export function useReasonText(): (code: string) => string {
  const t = useTranslations('Settings.templates.help');
  return (code) => {
    const advice = adviceFor(code);
    return advice ? t(`reasons.${advice}.what`) : code;
  };
}

/** What Meta wrote about the current rejection with this code, from the history (newest first); null when it wrote nothing. */
export function latestMetaText(events: readonly TemplateStatusEvent[], currentCode: string): string | null {
  for (const event of events) {
    const { code, fromMeta } = splitTemplateReason(event.reason);
    if (event.status !== 'REJECTED') return null;
    if (code !== currentCode) {
      // A line with another reason code belongs to another rejection; any other word (LOCKED) is a report that changed nothing.
      if (!code || adviceFor(code)) return null;
      continue;
    }
    if (fromMeta) return fromMeta;
  }
  return null;
}

function useMetaText(template: MessageTemplate): string | null {
  const rejected = template.status === 'REJECTED';
  const code = template.rejection_reason ?? '';
  const key = `${template.id}:${code}`;
  const [read, setRead] = useState<{ key: string; text: string | null } | null>(null);
  useEffect(() => {
    if (!rejected) return;
    let cancelled = false;
    void (async () => {
      // An extra: without it the advice for the code is still there.
      const res = await authFetch(`/api/whatsapp/templates/${encodeURIComponent(template.id)}/events`).catch(() => null);
      const body = res?.ok ? await res.json().catch(() => null) : null;
      if (!cancelled && Array.isArray(body?.events)) setRead({ key, text: latestMetaText(body.events, code) });
    })();
    return () => {
      cancelled = true;
    };
  }, [template.id, rejected, key, code]);
  // Never another template's text while this one's is loading.
  return rejected && read?.key === key ? read.text : null;
}

/** A template there is something to say about: Meta gave a code, or refused it without one. */
export const hasAdvice = (template: MessageTemplate): boolean => Boolean(template.rejection_reason) || template.status === 'REJECTED';

/** Why Meta refused, archived or deleted the template and what to do. Shown instead of the bare code. */
export function TemplateAdvice({ template, canEdit }: { template: MessageTemplate; canEdit: boolean }) {
  const t = useTranslations('Settings.templates');
  const reasonText = useReasonText();
  const fromMeta = useMetaText(template);
  const code = template.rejection_reason ?? '';
  const advice = adviceFor(code);
  return (
    <div data-testid="template-advice" className="flex flex-col gap-2 rounded-xl bg-red-500/10 px-3 py-2.5 text-sm text-foreground [overflow-wrap:anywhere]">
      <p className="flex items-start gap-1.5 font-medium text-red-700 dark:text-red-300">
        <AlertCircle aria-hidden className="mt-0.5 size-4 shrink-0" />
        <span className="min-w-0">
          <span className="sr-only">{t('issueLabel')}: </span>
          {/* Meta may refuse a template without a code: the error kept from the submit, or else the status, says what there is to say. */}
          {code ? reasonText(code) : template.submission_error || templateStatusConfig[template.status ?? 'REJECTED'].label}
          {advice && template.status === 'REJECTED' && <span className="font-normal"> ({code})</span>}
        </span>
      </p>
      {advice && <p>{t(`help.reasons.${advice}.fix`)}</p>}
      {fromMeta && (
        <div>
          <p className="font-medium">{t('help.fromMeta')}</p>
          {/* Plain text on purpose: Meta wrote it, and it can quote the template. */}
          <p dir="auto" className="whitespace-pre-line">{fromMeta}</p>
        </div>
      )}
      {canEdit && (
        <a href={WHATSAPP_MANAGER_URL} target="_blank" rel="noopener noreferrer"
          className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'h-auto min-h-7 self-start py-1 whitespace-normal')}>
          <ExternalLink aria-hidden />
          {t(template.status === 'REJECTED' ? 'help.appeal' : 'help.openManager')}
        </a>
      )}
    </div>
  );
}

interface UnpauseAnswer { result: 'active' | 'paused' | 'refused' | 'changed' | 'unclear'; status: string; meta_message: string | null }
const RESULTS = ['active', 'paused', 'refused', 'changed', 'unclear'];

/** Asks first, then has the server ask Meta. `onChanged` reads the list again: the stored status is what counts. */
export function UnpauseTemplateButton({ template, onChanged }: { template: MessageTemplate; onChanged: () => Promise<unknown> }) {
  const t = useTranslations('Settings.templates.help');
  const [open, setOpen] = useState(false);

  async function unpause() {
    let body: (Partial<UnpauseAnswer> & { error?: unknown }) | null = null;
    let ok = false;
    try {
      const res = await authFetch(`/api/whatsapp/templates/${encodeURIComponent(template.id)}/unpause`, { method: 'POST' });
      ok = res.ok;
      body = await res.json().catch(() => null);
    } catch {
      // Our own server gave no answer, so nobody here knows what Meta did.
      ok = true;
    }
    // Long enough to read: these say what did not happen.
    const slow = { duration: 10_000 };
    if (!ok) toast.error(typeof body?.error === 'string' ? body.error : t('failed'));
    else {
      const result = body?.result && RESULTS.includes(body.result) ? body.result : 'unclear';
      if (result === 'active') toast.success(t('results.active'), slow);
      else if (result === 'refused')
        toast.error(t('results.refused'), { ...slow, ...(body?.meta_message ? { description: `${t('fromMeta')}: ${body.meta_message}` } : {}) });
      else if (result === 'changed') {
        const status = String(body?.status ?? '');
        toast.error(t('results.changed', { status: templateStatusConfig[status as MessageTemplateStatus]?.label ?? status }), slow);
      } else toast.warning(t(`results.${result}`), slow);
    }
    await onChanged();
  }

  return (
    <>
      <Button variant="outline" onClick={() => setOpen(true)}>
        <Play aria-hidden />
        {t('unpause')}
      </Button>
      <ConfirmDialog open={open} onOpenChange={setOpen} title={t('unpauseTitle')} body={t('unpauseBody')} confirmLabel={t('unpause')} focusCancel onConfirm={unpause} />
    </>
  );
}
