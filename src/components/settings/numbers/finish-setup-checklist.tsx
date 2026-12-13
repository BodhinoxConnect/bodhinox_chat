'use client';

/**
 * Settings → WhatsApp: what a number connected through Embedded Signup still
 * needs before it can send, shown until every step is done or an admin
 * dismisses it for that number. As a Tech Provider's customer, the business
 * owns its WhatsApp account and pays Meta directly, so the payment method is
 * added in WhatsApp Manager, not here.
 *
 * Real state where we have it: payment method, business verification and
 * account review from the health sync (whatsapp_config), the display-name
 * status, and `setup` from GET /api/whatsapp/numbers (an approved template,
 * a message accepted by Meta). Anything unknown reads as a manual step.
 * "Check again" refreshes the number's health now (POST /api/whatsapp/health,
 * admin); "Hide" is PATCH /api/whatsapp/numbers/[id] { dismiss_setup_checklist }.
 */

import { useState } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { CheckCircle2, Circle, Clock, ExternalLink, Loader2, RefreshCw, XCircle } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { authFetch } from '@/lib/auth/client';
import { cn } from '@/lib/utils';
import { SETTINGS_ROW_HAIRLINE, SettingsGroup } from '../settings-row';
import { numberLabel, type WhatsAppNumberDto } from './use-whatsapp-numbers';

export type SetupStepKey = 'payment' | 'displayName' | 'businessVerification' | 'template' | 'testMessage';
/** done: confirmed; todo: confirmed not done; pending: Meta is reviewing; rejected: Meta said no; unknown: we cannot tell. */
export type SetupStepState = 'done' | 'todo' | 'pending' | 'rejected' | 'unknown';

export const WHATSAPP_MANAGER_URL = 'https://business.facebook.com/wa/manage/home/';
export const PAYMENT_HELP_URL = 'https://www.facebook.com/business/help/488291839463771';

const APPROVED_NAMES = new Set(['APPROVED', 'AVAILABLE_WITHOUT_REVIEW']);
const REJECTED = new Set(['DECLINED', 'REJECTED', 'FAILED', 'REVOKED', 'EXPIRED', 'INELIGIBLE']);

type SetupFacts = Pick<WhatsAppNumberDto, 'payment_method_status' | 'name_status' | 'business_verification_status' | 'setup'>;

/** Each step's state from what we know about the number. */
export function setupSteps(n: SetupFacts): { key: SetupStepKey; state: SetupStepState }[] {
  const name = n.name_status?.toUpperCase() ?? null;
  const verification = n.business_verification_status?.toUpperCase() ?? null;
  return [
    { key: 'payment', state: n.payment_method_status === 'added' ? 'done' : n.payment_method_status === 'missing' ? 'todo' : 'unknown' },
    {
      key: 'displayName',
      state: !name ? 'unknown' : APPROVED_NAMES.has(name) ? 'done' : REJECTED.has(name) ? 'rejected' : name.startsWith('PENDING') ? 'pending' : 'todo',
    },
    {
      key: 'businessVerification',
      state: !verification ? 'unknown' : verification === 'VERIFIED' ? 'done' : REJECTED.has(verification) ? 'rejected'
        : verification.startsWith('PENDING') ? 'pending' : 'todo',
    },
    { key: 'template', state: n.setup?.approved_template ? 'done' : 'todo' },
    { key: 'testMessage', state: n.setup?.test_message_sent ? 'done' : 'todo' },
  ];
}

/** The checklist shows while the server sends `setup` (Embedded Signup number, not dismissed) and a step is left. */
export function showsSetupChecklist(n: SetupFacts & Pick<WhatsAppNumberDto, 'removed'>): boolean {
  return Boolean(n.setup) && !n.removed && setupSteps(n).some((step) => step.state !== 'done');
}

const LINKS: Record<SetupStepKey, { href: string; external: boolean }[]> = {
  payment: [{ href: WHATSAPP_MANAGER_URL, external: true }, { href: PAYMENT_HELP_URL, external: true }],
  displayName: [{ href: 'https://business.facebook.com/wa/manage/phone-numbers/', external: true }],
  businessVerification: [{ href: 'https://business.facebook.com/settings/security', external: true }],
  template: [{ href: '/templates', external: false }],
  testMessage: [{ href: '/inbox', external: false }],
};

const ICONS: Record<SetupStepState, typeof Circle> = { done: CheckCircle2, todo: Circle, unknown: Circle, pending: Clock, rejected: XCircle };
const ICON_CLASSES: Record<SetupStepState, string> = {
  done: 'text-emerald-600',
  todo: 'text-muted-foreground',
  unknown: 'text-muted-foreground',
  pending: 'text-amber-600 dark:text-amber-400',
  rejected: 'text-destructive',
};

export function FinishSetupChecklist({ number, canEdit, onChanged }: {
  number: WhatsAppNumberDto;
  canEdit: boolean;
  onChanged: () => Promise<unknown> | void;
}) {
  const t = useTranslations('whatsappNumbers');
  const [busy, setBusy] = useState<'check' | 'hide' | null>(null);
  const steps = setupSteps(number);
  const done = steps.filter((step) => step.state === 'done').length;

  async function run(kind: 'check' | 'hide') {
    setBusy(kind);
    try {
      const id = encodeURIComponent(number.id);
      const res = kind === 'check'
        ? await authFetch(`/api/whatsapp/health?number=${id}`, { method: 'POST' })
        : await authFetch(`/api/whatsapp/numbers/${id}`, {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dismiss_setup_checklist: true }),
        });
      const body = (await res.json().catch(() => ({}))) as { error?: unknown; message?: unknown };
      if (!res.ok) {
        toast.error(typeof body.message === 'string' ? body.message : typeof body.error === 'string' ? body.error : t('settings.actionFailed'));
        return;
      }
      toast.success(kind === 'check' ? t('setup.checked') : t('setup.hidden'));
      await onChanged();
    } catch {
      toast.error(t('settings.actionFailed'));
    } finally {
      setBusy(null);
    }
  }

  return (
    <SettingsGroup
      title={t('setup.title', { name: numberLabel(number, t) })}
      footer={t('setup.description', { done, total: steps.length })}
      action={canEdit ? (
        <div className="flex items-center gap-1">
          <Button variant="ghost" size="sm" onClick={() => void run('check')} disabled={busy !== null}>
            {busy === 'check' ? <Loader2 className="size-4 animate-spin" /> : <RefreshCw className="size-4" />}
            {t('setup.checkAgain')}
          </Button>
          <Button variant="ghost" size="sm" onClick={() => void run('hide')} disabled={busy !== null}>
            {t('setup.hide')}
          </Button>
        </div>
      ) : undefined}
    >
      <ol className="contents" data-testid="whatsapp-finish-setup">
        {steps.map(({ key, state }) => {
          const Icon = ICONS[state];
          return (
            <li key={key} data-step={key} data-state={state} className={cn(SETTINGS_ROW_HAIRLINE, 'flex min-h-11 gap-3 px-4 py-3')}>
              <Icon aria-hidden className={cn('mt-0.5 size-5 shrink-0', ICON_CLASSES[state])} />
              <div className="min-w-0 space-y-1">
                <p className="text-sm font-medium text-foreground">
                  {t(`setup.steps.${key}.title`)}
                  <span className="sr-only"> ({t(`setup.status.${state}`)})</span>
                </p>
                <p className={cn('text-sm', key === 'payment' && state === 'todo' ? 'text-red-600 dark:text-red-400' : 'text-muted-foreground')}>
                  {t(`setup.steps.${key}.${state}`)}
                </p>
                {state !== 'done' && (
                  <div className="flex flex-wrap gap-x-4">
                    {LINKS[key].map(({ href, external }, i) => {
                      const label = t(`setup.steps.${key}.link${i === 0 ? '' : String(i + 1)}`);
                      const className = 'inline-flex min-h-11 items-center gap-1 text-sm font-medium text-primary hover:underline sm:min-h-0';
                      return external ? (
                        <a key={href} href={href} target="_blank" rel="noopener noreferrer" className={className}>
                          {label}
                          <ExternalLink aria-hidden className="size-3.5" />
                          <span className="sr-only">{t('setup.opensInNewTab')}</span>
                        </a>
                      ) : (
                        <Link key={href} href={href} className={className}>{label}</Link>
                      );
                    })}
                  </div>
                )}
              </div>
            </li>
          );
        })}
      </ol>
    </SettingsGroup>
  );
}
