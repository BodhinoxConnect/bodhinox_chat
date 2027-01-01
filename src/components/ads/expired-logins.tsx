'use client';

// Above the views of the Ads page, with several Facebook logins: each one whose access expired, by name, with Reconnect for
// admins. The others keep working, so nothing else on the page waits for it. Also the ad accounts something can be made in.

import { useTranslations } from 'next-intl';

import { loginName, useMetaConnection, type MetaAdsLogin } from '@/components/settings/use-meta-connection';
import { Button } from '@/components/ui/button';
import type { LinkedAdAccount } from '@/lib/meta-ads/accounts';

/** The ad accounts an ad or audience can be made in: with several logins those of a login that works and may manage ads. */
export const usableAccounts = (accounts: LinkedAdAccount[], logins: MetaAdsLogin[] | undefined) =>
  logins ? accounts.filter((a) => logins.some((l) => l.id === a.connectionId && l.status === 'active' && !l.missingScopes.manage?.length)) : accounts;

export function ExpiredLogins({ logins, isAdmin, onChanged, onSetup }: {
  logins: MetaAdsLogin[]; isAdmin: boolean; onChanged: () => void; onSetup: () => void;
}) {
  const t = useTranslations('Ads');
  const tm = useTranslations('Settings.metaAds');
  // The choices of a login still being connected are for Setup.
  const meta = useMetaConnection({ canEdit: false, onChanged });
  return logins.filter((login) => login.status === 'token_invalid').map((login) => (
    <div key={login.id} data-testid="ads-login-expired" className="flex flex-wrap items-center gap-3 rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-sm">
      <p className="min-w-0 flex-1 basis-60 wrap-break-word text-amber-800 dark:text-amber-200"><strong className="font-semibold">{loginName(login, tm)}</strong>: {t('tokenInvalid')}</p>
      {/* Without the switch a login is not renewed in place: Setup says how it stands. */}
      {isAdmin && (meta.multi ? (
        <Button type="button" size="sm" variant="outline" className="min-h-11 sm:min-h-8" disabled={meta.busy} onClick={() => void meta.reconnect(login)}>{tm('reconnect')}</Button>
      ) : meta.status && <Button type="button" variant="link" size="sm" onClick={onSetup}>{t('tabs.setup')}</Button>)}
    </div>
  ));
}
