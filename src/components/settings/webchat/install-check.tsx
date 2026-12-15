'use client';

/**
 * Settings › Website chat › Check the installation (v1.2-w4). "Check now" reads the newest visit that
 * opened the chat (no request to the customer's site). Each exact allowed domain gets a link that
 * opens the site with the chat open (#bodhinox-chat=open), so one click produces a visit to check.
 */
import { useState } from 'react';
import { ExternalLink, Loader2 } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { authFetch } from '@/lib/auth/client';
import type { InstallCheck as InstallCheckResult } from '@/lib/webchat/install-check';
import { SettingsBlock, SettingsGroup } from '../settings-row';
import { installCheckRequest, openableDomains } from './webchat-actions';

export function InstallCheckView({ result }: { result: InstallCheckResult | null }) {
  const t = useTranslations('Webchat.settings');
  const format = useFormatter();
  if (!result) return null;
  if (!result.enabled) return <p role="status" className="text-sm text-muted-foreground" data-testid="webchat-install-off">{t('installOff')}</p>;
  if (!result.has_domains) return <p role="status" className="text-sm text-amber-700 dark:text-amber-300" data-testid="webchat-install-no-domains">{t('installNoDomains')}</p>;
  if (result.seen && result.last_seen_at) {
    return (
      <div role="status" className="space-y-1" data-testid="webchat-install-seen">
        <p className="text-sm font-medium text-foreground">
          {t('installSeen', { host: result.host ?? '', time: format.relativeTime(new Date(result.last_seen_at), new Date()) })}
        </p>
        <p className="text-xs text-muted-foreground">{t('installSessions', { count: result.sessions_24h })}</p>
      </div>
    );
  }
  return (
    <div role="status" className="space-y-2" data-testid="webchat-install-never">
      <p className="text-sm text-foreground">{t('installNever')}</p>
      <ol className="list-decimal space-y-1 pl-5 text-sm text-muted-foreground">
        {(['installStep1', 'installStep2', 'installStep3', 'installStep4'] as const).map((key) => <li key={key}>{t(key)}</li>)}
      </ol>
    </div>
  );
}

export function InstallCheck({ widgetId, domains }: { widgetId: string; domains: string[] }) {
  const t = useTranslations('Webchat.settings');
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<InstallCheckResult | null>(null);
  const [failed, setFailed] = useState(false);
  const links = openableDomains(domains);

  const check = async () => {
    setChecking(true);
    setFailed(false);
    const response = await installCheckRequest(authFetch, widgetId);
    setChecking(false);
    if (response.ok) setResult(response.value);
    else setFailed(true);
  };

  return (
    <SettingsGroup title={t('installTitle')} footer={t('installHint')}
      action={<Button type="button" size="sm" variant="ghost" onClick={() => void check()} disabled={checking} data-testid="webchat-install-check">
        {checking && <Loader2 className="size-4 animate-spin" aria-hidden />}
        {checking ? t('installChecking') : t('installCheck')}
      </Button>}>
      <SettingsBlock className="space-y-3">
        <InstallCheckView result={result} />
        {failed && <p role="alert" className="text-sm text-destructive">{t('installFailed')}</p>}
        {links.length > 0 && (
          <ul className="space-y-1" data-testid="webchat-install-links">
            {links.map((domain) => (
              <li key={domain}>
                <a href={`https://${domain}/#bodhinox-chat=open`} target="_blank" rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-sm text-primary underline-offset-2 hover:underline">
                  {t('installOpenSite', { domain })}<ExternalLink className="size-3.5" aria-hidden />
                </a>
              </li>
            ))}
          </ul>
        )}
      </SettingsBlock>
    </SettingsGroup>
  );
}
