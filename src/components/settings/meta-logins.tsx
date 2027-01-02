'use client';

// The Facebook logins of a workspace that may have several (META_ADS_MULTI_LOGIN_ENABLED), in Settings > Ads and in the Setup
// view of the Ads page: connect another, reconnect or disconnect one, its ad accounts, and its Pages with the country of the
// phone numbers in their leads. The state and every request are in use-meta-connection.ts.

import { useId, useState } from 'react';
import { AlertTriangle, Loader2, LogIn, Plus, RefreshCw, Trash2, Unplug } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { GroupedListRow } from '@/components/ui/grouped-list';
import { Input } from '@/components/ui/input';
import { OptionSelect } from '@/components/ui/option-select';
import { PageLoading } from '@/components/ui/page-loading';
import type { LinkedPage } from '@/lib/meta-ads/pages';
import { MetaAdAccounts } from './meta-ad-accounts';
import { MetaConnectionNotes, nameWithId } from './meta-ads-card';
import { SETTINGS_ROW_HAIRLINE, SettingsBlock, SettingsGroup, SettingsMoreMenu, SettingsRow } from './settings-row';
import { loginName, META_ADS_FEATURES, type MetaAdsLogin, type useMetaConnection } from './use-meta-connection';

type Meta = ReturnType<typeof useMetaConnection>;

export function MetaLogins({ meta, canEdit, onAccountsChanged }: { meta: Meta; canEdit: boolean; onAccountsChanged?: () => void }) {
  const t = useTranslations('Settings.metaAds');
  const { status, logins, multi, pending, busy } = meta;
  if (!status?.enabled || !logins) return null;
  return (
    <div className="space-y-8" data-testid="meta-logins">
      <SettingsGroup icon={LogIn} title={t('logins.title')} footer={t('logins.description')}
        action={canEdit && multi && !pending ? (
          <Button type="button" size="sm" variant="outline" className="min-h-11 sm:min-h-8" disabled={busy} onClick={() => void meta.connect()}>
            {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Plus className="size-3.5" />} {t('logins.connectAnother')}
          </Button>
        ) : undefined} />
      {logins.map((login) => (
        <section key={login.id} aria-label={loginName(login, t)} className="space-y-4" data-testid="meta-login">
          <LoginGroup meta={meta} login={login} canEdit={canEdit} />
          {login.status !== 'pending' && (
            <>
              {/* Read again when a login comes or goes: the main ad account of the workspace can move. */}
              <MetaAdAccounts key={logins.length} login={login} canEdit={canEdit && login.status === 'active'} onChanged={onAccountsChanged} />
              <LoginPages meta={meta} login={login} pages={(status.pages ?? []).filter((p) => p.connectionId === login.id)} canEdit={canEdit} />
            </>
          )}
        </section>
      ))}
    </div>
  );
}

/** The login itself: how it stands, what it lacks, and for a new one the choice of its ad account and Page. */
function LoginGroup({ meta, login, canEdit }: { meta: Meta; login: MetaAdsLogin; canEdit: boolean }) {
  const t = useTranslations('Settings.metaAds');
  const tp = useTranslations('Ads.setup.page');
  const ts = useTranslations('Ads.setup.steps');
  const { status, logins, multi, busy, choices, choicesFailed } = meta;
  const name = loginName(login, t);
  const pages = status?.enabled ? status.pages ?? [] : [];
  // What another login of this workspace has already cannot be chosen again.
  const used = new Set([...pages.map((p) => p.pageId), ...(logins ?? []).map((l) => l.adAccountId)]);
  const options = (list: { id: string; name: string | null }[]) => list.map((x) => ({ value: x.id, label: nameWithId(x), disabled: used.has(x.id) }));
  const noManage = status?.enabled && !!status.manageEnabled && !!login.missingScopes.manage?.length;
  const lacks = noManage || META_ADS_FEATURES.some((f) => login.missingScopes[f].length > 0);
  return (
    <SettingsGroup>
      <GroupedListRow
        title={<span className="font-medium">{name}</span>}
        subtitle={login.pageName ? <>{t('page')}: {login.pageName}</> : undefined}
        trailing={<span className="flex items-center gap-1">
          {login.status === 'active' ? <Badge variant="secondary">{t('statusActive')}</Badge>
            : login.status === 'token_invalid' ? <Badge variant="destructive">{t('logins.expired')}</Badge> : null}
          <SettingsMoreMenu className="-me-2" label={`${t('title')}: ${name}`} actions={[
            { label: t('reconnect'), icon: RefreshCw, disabled: busy, hidden: !canEdit || !multi || login.status === 'pending', onSelect: () => void meta.reconnect(login) },
            { label: t('disconnect'), icon: Unplug, destructive: true, disabled: busy, hidden: !canEdit, onSelect: () => void meta.disconnect(login) },
          ]} />
        </span>}
        className="[&_.truncate]:whitespace-normal"
      />
      {login.status === 'pending' && (!canEdit ? (
        <SettingsBlock><p className="text-sm text-muted-foreground">{t('statusPending')}</p></SettingsBlock>
      ) : !choices ? <SettingsBlock><PageLoading rows={2} /></SettingsBlock> : (
        <>
          <SettingsRow label={t('adAccount')} htmlFor="meta-ad-account">
            <div className="flex flex-col gap-1">
              <OptionSelect id="meta-ad-account" placeholder={t('chooseAdAccount')} value={meta.adAccountId} onValueChange={meta.setAdAccountId}
                disabled={busy} options={options(choices.adAccounts)} />
              {!choicesFailed && choices.adAccounts.length === 0 && <p className="text-xs text-muted-foreground">{tp('noAccounts')}</p>}
            </div>
          </SettingsRow>
          <SettingsRow label={t('page')} htmlFor="meta-page">
            <div className="flex flex-col gap-2">
              <OptionSelect id="meta-page" placeholder={t('choosePage')} value={meta.pageId} onValueChange={meta.setPageId}
                disabled={busy} options={options(choices.pages)} />
              {!choicesFailed && choices.pages.length === 0 && <p className="text-xs text-muted-foreground">{tp('noPages')}</p>}
              <div className="flex flex-wrap gap-2">
                <Button type="button" size="sm" className="min-h-11 sm:min-h-8" onClick={() => void meta.finish()} disabled={busy || !meta.adAccountId || !meta.pageId}>
                  {busy && <Loader2 className="size-3.5 animate-spin" />} {t('finish')}
                </Button>
                <Button type="button" size="sm" variant="ghost" className="min-h-11 sm:min-h-8" disabled={busy} onClick={meta.refreshChoices}>
                  <RefreshCw className="size-3.5" aria-hidden /> {tp('refresh')}
                </Button>
              </div>
            </div>
          </SettingsRow>
        </>
      ))}
      {login.status !== 'pending' && (lacks || login.lastErrorCode || login.status === 'token_invalid') && (
        <SettingsBlock className="space-y-2">
          {login.status === 'token_invalid' && <p className="text-xs text-destructive">{tp('expired')}</p>}
          <MetaConnectionNotes status={status?.enabled ? { ...status, connection: login, missingScopes: login.missingScopes } : status} />
          {noManage && <p className="text-xs text-amber-700 dark:text-amber-400">{ts('permissions.hint')}</p>}
          {canEdit && multi && (lacks || login.status === 'token_invalid') && <ReconnectButton meta={meta} login={login} />}
        </SettingsBlock>
      )}
    </SettingsGroup>
  );
}

const ReconnectButton = ({ meta, login }: { meta: Meta; login: MetaAdsLogin }) => {
  const t = useTranslations('Settings.metaAds');
  return (
    <Button type="button" size="sm" variant="outline" className="min-h-11 w-fit sm:min-h-8" disabled={meta.busy} onClick={() => void meta.reconnect(login)}>
      <RefreshCw className="size-3.5" aria-hidden /> {t('reconnect')}
    </Button>
  );
};

/** The Pages whose leads reach this workspace through this login. */
function LoginPages({ meta, login, pages, canEdit }: { meta: Meta; login: MetaAdsLogin; pages: LinkedPage[]; canEdit: boolean }) {
  const t = useTranslations('Settings.metaAds');
  const ta = useTranslations('Ads.accounts');
  const confirm = useConfirm();
  const [available, setAvailable] = useState<{ id: string; name: string | null }[] | null>(null);
  const [choice, setChoice] = useState('');
  const { multi, busy } = meta;

  const find = async () => {
    const found = await meta.findPages(login.id);
    setAvailable(found);
    setChoice(found?.[0]?.id ?? '');
  };
  const add = async () => {
    if (await meta.changePage({ action: 'add', pageId: choice, connectionId: login.id })) setAvailable(null);
  };
  const remove = async (page: LinkedPage) => {
    if (await confirm({ title: ta('removeConfirm', { name: page.name ?? page.pageId }), body: t('logins.removePageBody'), confirmLabel: ta('removeAction'), destructive: true }))
      await meta.changePage({ action: 'remove', pageId: page.pageId });
  };

  const action = !canEdit || !multi || login.status !== 'active' ? undefined : available === null ? (
    <Button type="button" size="sm" variant="outline" className="min-h-11 sm:min-h-8" disabled={busy} onClick={() => void find()}>
      {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Plus className="size-3.5" />} {t('logins.addPage')}
    </Button>
  ) : (
    <>
      <Button type="button" size="sm" variant="outline" className="min-h-11 sm:min-h-8" onClick={() => setAvailable(null)}>{ta('cancel')}</Button>
      {available.length > 0 && (
        <Button type="button" size="sm" className="min-h-11 sm:min-h-8" disabled={busy || !choice} onClick={() => void add()}>
          {busy && <Loader2 className="size-3.5 animate-spin" />} {ta('addThis')}
        </Button>
      )}
    </>
  );

  return (
    <SettingsGroup testId="meta-login-pages" title={t('logins.pages')} footer={t('logins.pagesDescription')} action={action}>
      {pages.map((page) => (
        <PageRow key={`${page.pageId}:${page.countryCode ?? ''}`} meta={meta} login={login} page={page} canEdit={canEdit} onRemove={() => void remove(page)} />
      ))}
      {available !== null && (available.length === 0 ? (
        <GroupedListRow title={<span className="text-muted-foreground">{t('logins.noMorePages')}</span>} className="[&_.truncate]:whitespace-normal" />
      ) : (
        <SettingsRow label={t('choosePage')}>
          <OptionSelect aria-label={t('choosePage')} value={choice} onValueChange={setChoice} disabled={busy}
            options={available.map((p) => ({ value: p.id, label: nameWithId(p) }))} />
        </SettingsRow>
      ))}
    </SettingsGroup>
  );
}

/** One Page. Its leads come at once, or are late: then Reconnect asks Meta again for all Pages of the login. */
function PageRow({ meta, login, page, canEdit, onRemove }: { meta: Meta; login: MetaAdsLogin; page: LinkedPage; canEdit: boolean; onRemove: () => void }) {
  const t = useTranslations('Settings.metaAds');
  const tc = useTranslations('Ads.accounts');
  const ts = useTranslations('SettingsRedesign.saveBar');
  const id = useId();
  const [code, setCode] = useState(page.countryCode ?? '');
  const { multi, busy } = meta;
  const name = page.name ?? page.pageId;
  // An expired login, or one without the permission for leads, says so itself. Reconnecting needs the switch.
  const late = multi && login.status === 'active' && !page.subscribed && login.missingScopes.leads.length === 0;
  const valid = code === '' || (multi && /^[1-9]\d{0,2}$/.test(code));
  return (
    <div data-testid="meta-login-page" className={SETTINGS_ROW_HAIRLINE}>
      <SettingsRow
        label={<span className="font-medium">{name}</span>}
        hint={<>{page.isFirst ? t('logins.firstPage') : page.pageId}{!page.isFirst && page.lastErrorCode && <span className="block">{t('lastError', { code: page.lastErrorCode })}</span>}</>}
      >
        <div className="flex items-end gap-2">
          {canEdit && (multi || page.countryCode) ? (
            <form className="min-w-0 flex-1 space-y-1" onSubmit={(e) => {
              e.preventDefault();
              if (valid && !busy) void meta.changePage({ action: 'country', pageId: page.pageId, countryCode: code || null });
            }}>
              <label htmlFor={id} className="block text-xs text-muted-foreground">{t('logins.countryCode')}</label>
              <span className="flex items-center gap-2">
                <span aria-hidden className="text-sm text-muted-foreground">+</span>
                <Input id={id} value={code} inputMode="numeric" autoComplete="off" className="min-h-11 w-20 border-input sm:min-h-9"
                  aria-label={`${t('logins.countryCode')}: ${name}`} onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 3))} />
                {code !== (page.countryCode ?? '') && (
                  <Button type="submit" variant="outline" className="min-h-11 sm:min-h-9" disabled={busy || !valid}>{ts('save')}</Button>
                )}
              </span>
            </form>
          ) : <span className="min-w-0 flex-1 text-sm text-muted-foreground">{page.countryCode ? `${t('logins.countryCode')}: +${page.countryCode}` : ''}</span>}
          {canEdit && !page.isFirst && (
            <SettingsMoreMenu label={tc('moreFor', { name })} actions={[
              { label: tc('remove', { name }), icon: Trash2, destructive: true, disabled: busy, onSelect: onRemove },
            ]} />
          )}
        </div>
      </SettingsRow>
      {late && (
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 pb-3" data-testid="meta-page-late">
          <p className="flex min-w-0 flex-1 basis-48 items-start gap-1.5 text-xs text-amber-700 dark:text-amber-400">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden /> {t('logins.late')}
          </p>
          {canEdit && multi && <ReconnectButton meta={meta} login={login} />}
        </div>
      )}
    </div>
  );
}
