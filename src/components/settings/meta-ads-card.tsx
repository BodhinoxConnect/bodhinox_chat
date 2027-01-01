'use client';

/**
 * Settings > Ads: connect a Meta ad account and Facebook Page through Facebook
 * Login for Business, see which permissions each feature still needs, choose
 * the WhatsApp number and switches for the Conversions API, and disconnect.
 *
 * While Meta ads are off or not configured on this deployment the card only
 * says so: the Facebook SDK is loaded only after an admin clicks Connect, and
 * only when the status route says the feature is enabled, so a disabled
 * deployment never contacts Facebook from the browser. Members see the
 * connection read-only. Tokens never reach the browser.
 */

import { useState } from 'react';
import { AlertTriangle, Loader2, Unplug } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { GroupedListRow } from '@/components/ui/grouped-list';
import { InlineError } from '@/components/ui/inline-error';
import { PageLoading } from '@/components/ui/page-loading';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { useAuth } from '@/hooks/use-auth';
import type { MetaAdConnectionDto } from '@/lib/meta-ads/connection';
import { NumberSelect } from './numbers/number-select';
import { MetaAdAccounts } from './meta-ad-accounts';
import { MetaAdsSetup } from './meta-ads-setup';
import { MetaLogins } from './meta-logins';
import { useWhatsAppNumbers } from './numbers/use-whatsapp-numbers';
import { loginName, META_ADS_FEATURES, useMetaConnection, type MetaAdsStatus } from './use-meta-connection';
import { SettingsBlock, SettingsGroup, SettingsMoreMenu, SettingsRow, SettingsSwitchRow } from './settings-row';

export const nameWithId = (x: { id: string; name?: string | null }) => (x.name ? `${x.name} (${x.id})` : x.id);

/** What the connection still lacks: permissions a feature needs, the Page's lead feed, Meta's last error. */
function metaAdsNotes(status: MetaAdsStatus | null) {
  const connection = status?.enabled ? status.connection : null;
  const missing = connection && connection.status !== 'pending' ? META_ADS_FEATURES.filter((f) => (status?.missingScopes[f].length ?? 0) > 0) : [];
  // With several logins each Page says so itself (meta-logins.tsx).
  const leadsNote = !!connection && !(status?.enabled && status.connections) && connection.status === 'active' && status?.missingScopes.leads.length === 0 && !connection.pageSubscribedAt;
  const lastError = connection?.lastErrorCode ?? null;
  return { missing, leadsNote, lastError, any: missing.length > 0 || leadsNote || !!lastError };
}

export function MetaConnectionNotes({ status }: { status: MetaAdsStatus | null }) {
  const t = useTranslations('Settings.metaAds');
  const { missing, leadsNote, lastError } = metaAdsNotes(status);
  return (
    <>
      {missing.length > 0 && (
        <ul className="space-y-1 text-xs text-amber-700 dark:text-amber-400">
          {missing.map((f) => (
            <li key={f} className="flex items-start gap-1.5">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
              {t('missingScopes', { feature: t(`features.${f}`), scopes: status!.missingScopes[f].join(', ') })}
            </li>
          ))}
        </ul>
      )}
      {leadsNote && <p className="text-xs text-muted-foreground">{t('leadsNotSubscribed')}</p>}
      {lastError && <p className="text-xs text-muted-foreground">{t('lastError', { code: lastError })}</p>}
    </>
  );
}

export function MetaAdsCard() {
  const t = useTranslations('Settings.metaAds');
  const { canEditSettings: canEdit } = useAuth();
  const { numbers, loading: numbersLoading } = useWhatsAppNumbers();
  const [accountsChanged, setAccountsChanged] = useState(0);
  const meta = useMetaConnection({ canEdit });
  const { status, connection, logins, pending, load, loadFailed, busy, connect, finish, disconnect, saveCapi, choices, adAccountId, setAdAccountId, pageId, setPageId } = meta;
  const hasNotes = metaAdsNotes(status).any;

  const primary = !status?.enabled || !canEdit ? undefined
    : !connection ? (
      <Button type="button" size="sm" className="min-h-11 w-fit sm:min-h-8" onClick={() => void connect()} disabled={busy}>
        {busy && <Loader2 className="size-3.5 animate-spin" />} {busy ? t('connecting') : t('connect')}
      </Button>
    ) : pending && choices ? (
      <Button type="button" size="sm" className="min-h-11 w-fit sm:min-h-8" onClick={() => void finish()} disabled={busy || !adAccountId || !pageId}>
        {busy && <Loader2 className="size-3.5 animate-spin" />} {t('finish')}
      </Button>
    ) : undefined;

  // Several logins may be connected: each with its own ad accounts, Pages and conversions.
  if (logins?.length) {
    const shown = logins.find((l) => l.status === 'active') ?? logins[0];
    return (
      <div className="space-y-8">
        {loadFailed && <InlineError message={t('loadFailed')} onRetry={() => void load()} />}
        <MetaLogins meta={meta} canEdit={canEdit} onAccountsChanged={() => setAccountsChanged((n) => n + 1)} />
        <CapiOfLogins logins={logins} canEdit={canEdit} busy={busy} numbers={numbers} onSave={saveCapi} />
        {shown.status !== 'pending' && (
          <MetaAdsSetup key={shown.status} refreshKey={accountsChanged + logins.length} connection={shown} canEdit={canEdit}
            whatsappNumbers={numbersLoading ? null : numbers.filter((n) => !n.removed).length} />
        )}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <SettingsGroup
        footer={connection?.status === 'active' || (status?.enabled && !connection) ? undefined : t('description')}
      >
        {!status && !loadFailed && <SettingsBlock><PageLoading rows={2} /></SettingsBlock>}
        {loadFailed && <SettingsBlock><InlineError message={t('loadFailed')} onRetry={() => void load()} /></SettingsBlock>}
        {status && !status.enabled && <SettingsBlock><p className="text-sm text-muted-foreground">{t('notConfigured')}</p></SettingsBlock>}
        {status?.enabled && !connection && (
          // One row: title | status and the Connect button | description.
          <SettingsRow label={t('title')} hint={canEdit ? t('description') : <>{t('description')} {t('adminOnly')}</>}>
            <div className="flex flex-col gap-2">
              <Badge variant="outline" className="w-fit">{t('statusNotConnected')}</Badge>
              {primary}
            </div>
          </SettingsRow>
        )}

        {status?.enabled && connection && (
          <>
            <GroupedListRow
              title={connection.adAccountName ? <>{t('adAccount')}: <span className="font-medium">{connection.adAccountName}</span></> : t('title')}
              subtitle={connection.pageName ? <>{t('page')}: {connection.pageName}</> : undefined}
              trailing={<span className="flex items-center gap-1">{
                connection.status === 'active' ? <Badge variant="secondary">{t('statusActive')}</Badge>
                : connection.status === 'pending' ? <Badge variant="outline">{t('statusPending')}</Badge>
                : connection.status === 'token_invalid' ? <Badge variant="destructive">{t('statusTokenInvalid')}</Badge>
                : undefined
              }<SettingsMoreMenu className="-me-2" actions={[{ label: t('disconnect'), icon: Unplug, destructive: true, disabled: busy, hidden: !canEdit, onSelect: () => void disconnect() }]} /></span>}
              className="[&_.truncate]:whitespace-normal"
            />

            {pending && canEdit && (!choices ? (
              <SettingsBlock><PageLoading rows={2} /></SettingsBlock>
            ) : (
              <>
                <SettingsRow label={t('adAccount')} htmlFor="meta-ad-account">
                  <Select value={adAccountId || null} onValueChange={(v) => setAdAccountId(v ? String(v) : '')}>
                    <SelectTrigger id="meta-ad-account" className="min-h-11 w-full bg-card sm:min-h-9">
                      <SelectValue placeholder={t('chooseAdAccount')}>{(v: string | null) => {
                        const a = choices.adAccounts.find((x) => x.id === v);
                        return a ? nameWithId(a) : t('chooseAdAccount');
                      }}</SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      {choices.adAccounts.map((a) => (
                        <SelectItem key={a.id} value={a.id}>{nameWithId(a)}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </SettingsRow>
                <SettingsRow label={t('page')} htmlFor="meta-page">
                  {/* Finish sits under the last choice it submits. */}
                  <div className="flex flex-col gap-2">
                    <Select value={pageId || null} onValueChange={(v) => setPageId(v ? String(v) : '')}>
                      <SelectTrigger id="meta-page" className="min-h-11 w-full bg-card sm:min-h-9">
                        <SelectValue placeholder={t('choosePage')}>{(v: string | null) => {
                          const p = choices.pages.find((x) => x.id === v);
                          return p ? nameWithId(p) : t('choosePage');
                        }}</SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        {choices.pages.map((p) => (
                          <SelectItem key={p.id} value={p.id}>{nameWithId(p)}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    {primary}
                  </div>
                </SettingsRow>
              </>
            ))}

            {/* Permission gaps and the last error: an explanatory note, not a form. */}
            {hasNotes && <SettingsBlock className="space-y-1"><MetaConnectionNotes status={status} /></SettingsBlock>}
          </>
        )}
      </SettingsGroup>

      {status?.enabled && (connection?.status === 'active' || connection?.status === 'token_invalid') && (
        // The ad accounts are their own group under the connection.
        <MetaAdAccounts canEdit={canEdit && connection.status === 'active'} onChanged={() => setAccountsChanged((n) => n + 1)} />
      )}

      {status?.enabled && connection?.status === 'active' && (
        <CapiSettings key={connection.capiWhatsappConfigId ?? ''} connection={connection} canEdit={canEdit} busy={busy} numbers={numbers} onSave={saveCapi} />
      )}

      {status?.enabled && (connection?.status === 'active' || connection?.status === 'token_invalid') && (
        <MetaAdsSetup key={connection.status} refreshKey={accountsChanged} connection={connection} canEdit={canEdit}
          whatsappNumbers={numbersLoading ? null : numbers.filter((n) => !n.removed).length} />
      )}
    </div>
  );
}

/** The Conversions API choices of every connected login, each under its name when there are several. */
export function CapiOfLogins({ logins, onSave, ...rest }: {
  logins: MetaAdConnectionDto[];
  canEdit: boolean;
  busy: boolean;
  numbers: ReturnType<typeof useWhatsAppNumbers>['numbers'];
  onSave: (patch: Record<string, unknown>, loginId: string) => Promise<void>;
}) {
  const t = useTranslations('Settings.metaAds');
  const active = logins.filter((l) => l.status === 'active');
  return active.map((login) => (
    <CapiSettings key={`${login.id}:${login.capiWhatsappConfigId ?? ''}`} connection={login} name={active.length > 1 ? loginName(login, t) : undefined}
      {...rest} onSave={(patch) => onSave(patch, login.id)} />
  ));
}

export function CapiSettings({
  connection,
  name,
  canEdit,
  busy,
  numbers,
  onSave,
}: {
  connection: MetaAdConnectionDto;
  /** The login these are for, when there are several. */
  name?: string;
  canEdit: boolean;
  busy: boolean;
  numbers: ReturnType<typeof useWhatsAppNumbers>['numbers'];
  onSave: (patch: Record<string, unknown>) => Promise<void>;
}) {
  const t = useTranslations('Settings.metaAds.capi');
  // Keyed on the saved number by the parent, so a save resets this draft.
  const [numberId, setNumberId] = useState<string | null>(connection.capiWhatsappConfigId);
  const disabled = !canEdit || busy;
  const fieldId = name ? `meta-capi-number-${connection.id}` : 'meta-capi-number';

  return (
    <SettingsGroup
      title={name ? `${t('title')}: ${name}` : t('title')}
      footer={t('help')}
    >
      <SettingsRow
        label={t('number')}
        htmlFor={fieldId}
        hint={<>{t('numberHelp')}{connection.capiDatasetId && <span className="mt-0.5 block">{t('dataset', { id: connection.capiDatasetId })}</span>}</>}
      >
        {/* Save number sits under the number it saves. */}
        <div className="flex flex-col gap-2">
          <NumberSelect id={fieldId} numbers={numbers} value={numberId} onChange={setNumberId}
            emptyLabel={t('chooseNumber')} disabled={disabled} />
          {canEdit && numberId !== connection.capiWhatsappConfigId && (
            <Button type="button" variant="outline" className="min-h-11 w-fit sm:min-h-9" disabled={disabled}
              onClick={() => void onSave({ capiWhatsappConfigId: numberId })}>
              {t('saveNumber')}
            </Button>
          )}
        </div>
      </SettingsRow>
      <SettingsSwitchRow
        title={t('enable')}
        control={<Switch checked={connection.capiEnabled} disabled={disabled || (!connection.capiEnabled && !connection.capiWhatsappConfigId)}
          onCheckedChange={(v: boolean) => void onSave({ capiEnabled: v })} aria-label={t('enable')} />}
      />
      <SettingsSwitchRow
        title={t('autoPurchase')}
        control={<Switch checked={connection.capiAutoPurchase} disabled={disabled}
          onCheckedChange={(v: boolean) => void onSave({ capiAutoPurchase: v })} aria-label={t('autoPurchase')} />}
      />
      <SettingsSwitchRow
        title={t('autoLead')}
        control={<Switch checked={connection.capiAutoLead} disabled={disabled}
          onCheckedChange={(v: boolean) => void onSave({ capiAutoLead: v })} aria-label={t('autoLead')} />}
      />
      <SettingsSwitchRow
        title={t('dealEventsTitle')}
        description={t('dealEventsHint')}
        control={<Switch checked={connection.capiDealEvents} disabled={disabled}
          onCheckedChange={(v: boolean) => void onSave({ capiDealEvents: v })} aria-label={t('dealEventsTitle')} />}
      />
    </SettingsGroup>
  );
}
