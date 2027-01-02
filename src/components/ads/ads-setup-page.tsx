'use client';

// The Setup view of the Ads page, and the whole page until ads can report: every step with what does it beside it,
// so nobody has to leave for Settings. Sign in with Facebook, choose the ad account and Page, accept Facebook's lead
// form terms, the WhatsApp number, whether ads can be made here, and the first ad. Settings > Integrations > Meta ads
// has the same connection (use-meta-connection.ts). Members who are not admins see how it stands. The Facebook
// code is loaded only when an admin presses Connect.

import { type ReactNode } from 'react';
import Link from 'next/link';
import { Check, ExternalLink, Loader2, Plus, RefreshCw } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { MetaAdAccounts } from '@/components/settings/meta-ad-accounts';
import { CapiOfLogins, CapiSettings, MetaConnectionNotes, nameWithId } from '@/components/settings/meta-ads-card';
import { MetaLogins } from '@/components/settings/meta-logins';
import { useWhatsAppNumbers } from '@/components/settings/numbers/use-whatsapp-numbers';
import { useMetaConnection } from '@/components/settings/use-meta-connection';
import { Button } from '@/components/ui/button';
import { InlineError } from '@/components/ui/inline-error';
import { OptionSelect } from '@/components/ui/option-select';
import { PageLoading } from '@/components/ui/page-loading';
import { channelSettingsPath } from '@/lib/channels/routes';
import type { SetupStep, SetupStepKey } from './ads-setup-checklist';
import { LEAD_TERMS } from './lead-form-dialog';

/** One step: what it is on the left, what does it on the right; under each other on a phone. */
export function SetupRow({ title, hint, note, children, testId }: { title: string; hint: string; note?: ReactNode; children: ReactNode; testId: string }) {
  return (
    <li data-testid={`ads-setup-${testId}`} className="flex flex-wrap items-center gap-x-8 gap-y-3 border-t border-separator px-4 py-5 first:border-t-0 sm:px-7 sm:py-6">
      <div className="min-w-0 flex-1 basis-64">
        <h3 className="text-[17px] font-medium tracking-tight text-foreground">{title}</h3>
        <p className="mt-0.5 max-w-prose text-[13px] text-pretty text-muted-foreground">{hint}</p>
        {note && <div className="mt-2 space-y-1">{note}</div>}
      </div>
      <div className="flex w-full min-w-0 flex-wrap items-center gap-2 sm:w-72">{children}</div>
    </li>
  );
}

/** What is chosen or in place, with the green tick. */
function Ready({ children }: { children: ReactNode }) {
  return (
    <span className="flex min-w-0 items-center gap-2 text-[15px] text-foreground">
      <span aria-hidden className="grid size-5 shrink-0 place-items-center rounded-full text-white" style={{ background: 'var(--tile-green)' }}>
        <Check className="size-3.5" strokeWidth={3} />
      </span>
      <span className="min-w-0 wrap-break-word">{children}</span>
    </span>
  );
}

const Waiting = ({ children }: { children: ReactNode }) => <span className="text-[13px] text-muted-foreground">{children}</span>;

export interface AdsSetupPageProps {
  steps: SetupStep[];
  canFix: boolean;
  /** Why ads are off on this deployment. */
  disabledReason?: 'flag_off' | 'not_configured';
  /** The connected WhatsApp numbers, as people read them. */
  numbers: string[];
  /** The connection or its ad accounts changed. */
  onChanged: () => void;
  /** Opens Add ad; left out until an ad can be made. */
  onCreateAd?: () => void;
  footer?: ReactNode;
}

export function AdsSetupPage({ steps, canFix, disabledReason, numbers, onChanged, onCreateAd, footer }: AdsSetupPageProps) {
  const t = useTranslations('Ads.setup');
  const tm = useTranslations('Settings.metaAds');
  const tAds = useTranslations('Ads');
  const meta = useMetaConnection({ canEdit: canFix, onChanged });
  const { status, connection, pending, busy, choices, choicesFailed } = meta;
  const step = (key: SetupStepKey) => steps.find((s) => s.key === key)!;
  // Counted as they are shown: "manage" and "permissions" are one row, and "enable" has one only while ads are off.
  const counted = steps.filter((s) => s.key !== 'manage' && (s.key !== 'enable' || !s.done));
  const done = counted.filter((s) => s.done).length;

  if (meta.loadFailed) return <InlineError message={tm('loadFailed')} onRetry={() => void meta.load()} />;
  if (!status) return <PageLoading />;

  const enabled = step('enable').done;
  const live = connection?.status === 'active' || connection?.status === 'token_invalid';
  const notYet = <Waiting>{canFix ? t('blocked') : t('askAdmin')}</Waiting>;
  // Several logins may be connected: the rows say what is there, the list under them changes it.
  const listed = live && meta.logins ? meta.logins.filter((l) => l.status !== 'pending') : null;
  const choosing = pending && canFix && !listed;
  const spin = busy && <Loader2 className="size-3.5 animate-spin" />;
  /** The list of a pending connection, or what was chosen. */
  const choice = (id: string, label: string, value: string, set: (v: string) => void, options: { id: string; name: string | null }[] | undefined) => (
    options ? (
      <OptionSelect id={id} aria-label={label} placeholder={label} value={value} onValueChange={set} disabled={busy}
        options={options.map((o) => ({ value: o.id, label: nameWithId(o) }))} />
    ) : <Waiting>{tAds('loading')}</Waiting>
  );
  /** Facebook's list came back empty: what to do about it, instead of an empty menu. */
  const none = (options: unknown[] | undefined, key: 'page.noAccounts' | 'page.noPages') =>
    options?.length === 0 && !choicesFailed && <p className="text-xs text-muted-foreground">{t(key)}</p>;
  /** What was chosen; without the green tick while the connection does not work. */
  const chosen = (name: string) => (connection?.status === 'active' ? <Ready>{name}</Ready> : <span className="text-[15px] text-foreground">{name}</span>);
  /** Of several logins: what each has, one under the other. */
  const all = (names: (string | null)[]) => {
    const lines = names.map((name, i) => <span key={i} className="block">{name}</span>);
    return listed?.some((l) => l.status === 'active') ? <Ready>{lines}</Ready> : <span className="text-[15px] text-foreground">{lines}</span>;
  };
  const reconnectButton = canFix && (!listed || meta.multi) && (
    <Button type="button" disabled={busy} onClick={() => void meta.reconnect()}>{spin} {tm('reconnect')}</Button>
  );
  const manage = step('manage').done;
  const permitted = step('permissions').done;

  return (
    <div data-support-area="ads.setup" className="space-y-6" data-testid="ads-setup">
      <section aria-labelledby="ads-setup-title" className="overflow-hidden rounded-group border border-separator bg-grouped-surface">
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-b border-separator px-4 py-4 sm:px-7">
          <h2 id="ads-setup-title" className="text-[15px] font-semibold text-foreground">{t(done === counted.length ? 'allDone' : 'title')}</h2>
          <div className="flex items-center gap-3">
            <div className="h-1 w-28 overflow-hidden rounded-full bg-muted" aria-hidden>
              <div className="h-full rounded-full bg-primary origin-left transition-transform rtl:origin-right motion-reduce:transition-none" style={{ transform: `scaleX(${done / counted.length})` }} />
            </div>
            <p className="text-[13px] text-muted-foreground tabular-nums">{t('progress', { done, total: counted.length })}</p>
          </div>
        </div>
        <ol>
          {!enabled && (
            <SetupRow testId="enable" title={t('steps.enable.title')} hint={t(disabledReason ? `steps.enable.${disabledReason}` : 'steps.enable.hint')}>
              <Waiting>{t('waiting')}</Waiting>
            </SetupRow>
          )}
          <SetupRow testId="connect" title={t('page.connect')} hint={t(listed ? 'page.loginsHint' : 'page.connectHint')} note={live && !listed && <MetaConnectionNotes status={status} />}>
            {!enabled ? notYet : !connection ? (
              canFix ? (
                <Button type="button" disabled={busy} onClick={() => void meta.connect()}>{spin} {busy ? tm('connecting') : tm('connect')}</Button>
              ) : notYet
            ) : listed ? (
              <>
                {listed.some((l) => l.status === 'active') && <Ready>{tm('statusActive')}</Ready>}
                {listed.some((l) => l.status === 'token_invalid') && <span className="w-full text-[13px] text-destructive">{t('page.expired')}</span>}
              </>
            ) : (
              <>
                {connection.status === 'active' && <Ready>{tm('statusActive')}</Ready>}
                {connection.status === 'token_invalid' && <span className="w-full text-[13px] text-destructive">{t('page.expired')}</span>}
                {pending && <Waiting>{tm('statusPending')}</Waiting>}
                {connection.status === 'token_invalid' && reconnectButton}
                {canFix && (
                  <Button type="button" variant="outline" className="text-destructive hover:text-destructive" disabled={busy} onClick={() => void meta.disconnect()}>
                    {tm('disconnect')}
                  </Button>
                )}
              </>
            )}
          </SetupRow>
          <SetupRow testId="adAccount" title={t('page.account')} hint={t(listed ? 'page.perAdHint' : 'page.accountHint')}>
            {choosing ? choice('ads-setup-account', tm('chooseAdAccount'), meta.adAccountId, meta.setAdAccountId, choices?.adAccounts)
              : listed ? all(listed.map((l) => l.adAccountName ?? l.adAccountId))
              : live && connection?.adAccountId ? chosen(connection.adAccountName ?? connection.adAccountId) : notYet}
            {choosing && none(choices?.adAccounts, 'page.noAccounts')}
          </SetupRow>
          <SetupRow testId="page" title={t('page.page')} hint={t(listed ? 'page.perAdHint' : live && canFix ? 'page.pageChange' : 'page.pageHint')}>
            {choosing ? (
              <>
                {choice('ads-setup-page', tm('choosePage'), meta.pageId, meta.setPageId, choices?.pages)}
                {none(choices?.pages, 'page.noPages')}
                <Button type="button" disabled={busy || !meta.adAccountId || !meta.pageId} onClick={() => void meta.finish()}>{spin} {tm('finish')}</Button>
                <Button type="button" variant="ghost" disabled={busy || !choices} onClick={meta.refreshChoices}><RefreshCw className="size-3.5" aria-hidden /> {t('page.refresh')}</Button>
              </>
            ) : listed ? all(listed.map((l) => l.pageName ?? l.pageId))
              : live && connection?.pageId ? chosen(connection.pageName ?? connection.pageId) : notYet}
          </SetupRow>
          <SetupRow testId="terms" title={t('page.terms')} hint={t('page.termsHint')}>
            {live && canFix ? (
              <Button variant="outline" nativeButton={false} render={<a href={LEAD_TERMS} target="_blank" rel="noopener noreferrer" />}>
                {t('page.termsAction')} <ExternalLink className="size-3.5" aria-hidden />
              </Button>
            ) : notYet}
          </SetupRow>
          <SetupRow testId="whatsapp" title={t('page.number')} hint={t('page.numberHint', { count: numbers.length })}>
            {step('whatsapp').done && <Ready>{numbers.map((n) => <span key={n} className="block tabular-nums">{n}</span>)}</Ready>}
            {canFix ? (
              <Button variant="outline" nativeButton={false} render={<Link href={channelSettingsPath('whatsapp')} />}>
                {t(step('whatsapp').done ? 'page.numberChange' : 'page.numberAction')}
              </Button>
            ) : !step('whatsapp').done && notYet}
          </SetupRow>
          <SetupRow testId="permissions" title={t('steps.permissions.title')} hint={t(!manage ? 'steps.manage.hint' : permitted ? 'page.allowedHint' : 'steps.permissions.hint')}>
            {permitted ? <Ready>{t('page.allowed')}</Ready> : !manage ? <Waiting>{t('waiting')}</Waiting> : connection?.status === 'active' && canFix ? reconnectButton : live ? <Waiting>{canFix ? t('todo') : t('askAdmin')}</Waiting> : notYet}
          </SetupRow>
          <SetupRow testId="create" title={t('page.create')} hint={t('page.createHint')}>
            {onCreateAd ? (
              <Button type="button" onClick={onCreateAd}><Plus className="size-4" aria-hidden /> {tAds('createAd')}</Button>
            ) : notYet}
          </SetupRow>
        </ol>
        {footer && <div className="border-t border-separator px-4 py-3 sm:px-7">{footer}</div>}
      </section>
      {listed ? <MetaLogins meta={meta} canEdit={canFix} onAccountsChanged={onChanged} />
        : live && <MetaAdAccounts canEdit={canFix && connection?.status === 'active'} onChanged={onChanged} />}
    </div>
  );
}

/** The Setup half of the Conversions view: which events are sent to Meta, and from which number. */
export function ConversionsSetup({ onChanged }: { onChanged: () => void }) {
  const tm = useTranslations('Settings.metaAds');
  const { numbers } = useWhatsAppNumbers();
  const { status, connection, logins, loadFailed, load, busy, saveCapi } = useMetaConnection({ canEdit: true, onChanged });
  if (loadFailed) return <InlineError message={tm('loadFailed')} onRetry={() => void load()} />;
  if (!status) return <PageLoading />;
  if (logins?.some((l) => l.status === 'active')) return (
    <>
      {logins.filter((l) => l.status === 'active').map((l) => <MetaConnectionNotes key={l.id} status={status.enabled ? { ...status, connection: l, missingScopes: l.missingScopes } : status} />)}
      <CapiOfLogins logins={logins} canEdit busy={busy} numbers={numbers} onSave={saveCapi} />
    </>
  );
  if (connection?.status !== 'active') return <p className="text-sm text-muted-foreground">{tm('errors.not_connected')}</p>;
  return (
    <>
      <MetaConnectionNotes status={status} />
      <CapiSettings key={connection.capiWhatsappConfigId ?? ''} connection={connection} canEdit busy={busy} numbers={numbers} onSave={saveCapi} />
    </>
  );
}
