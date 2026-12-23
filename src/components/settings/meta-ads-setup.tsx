'use client';

// Settings > Ads, once Meta is connected: the ads setup checklist and, for admins, the log of conversions
// sent to Meta, each as one line that opens. The Ads page shows either only while it needs someone.

import { useEffect, useState } from 'react';
import { Send, Settings2 } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { AdsSetupChecklist, setupSteps } from '@/components/ads/ads-setup-checklist';
import { AdsFold } from '@/components/ads/ads-ui';
import { ConversionsPanel } from '@/components/ads/conversions-panel';
import { InlineError } from '@/components/ui/inline-error';
import { authFetch } from '@/lib/auth/client';
import type { MetaAdConnectionDto } from '@/lib/meta-ads/connection';

interface Answers { adAccounts: number; manageEnabled: boolean; missingScopes: string[] }

export function MetaAdsSetup({ connection, whatsappNumbers, canEdit, refreshKey }: {
  connection: MetaAdConnectionDto;
  /** Null while they load. */
  whatsappNumbers: number | null;
  canEdit: boolean;
  /** Changes when an ad account is linked or removed: the steps are read again. */
  refreshKey: number;
}) {
  const t = useTranslations('Ads');
  const [answers, setAnswers] = useState<Answers | null>(null);
  const [failed, setFailed] = useState(false);
  const [tries, setTries] = useState(0);

  useEffect(() => {
    let live = true;
    const read = async (url: string) => {
      const res = await authFetch(url, { cache: 'no-store' });
      if (!res.ok) throw new Error();
      return res.json();
    };
    Promise.all([read('/api/meta-ads/accounts'), read('/api/meta-ads/manage')])
      .then(([accounts, manage]) => {
        if (!live) return;
        setAnswers({ adAccounts: accounts.accounts.length, manageEnabled: !!manage.manageEnabled, missingScopes: manage.createMissingScopes ?? [] });
        setFailed(false);
      })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [tries, refreshKey]);

  const steps = answers && whatsappNumbers !== null ? setupSteps({
    enabled: true, whatsappNumbers, connected: connection.status === 'active', pageId: connection.pageId, ...answers,
  // The ads steps are done in the card above, so their buttons go there.
  }).map((s) => (s.href === '/settings?tab=ads' ? { ...s, href: '#integration-meta-ads' } : s)) : null;
  const done = steps?.filter((s) => s.done).length ?? 0;

  return (
    <div className="space-y-3">
      {failed && <InlineError message={t('loadFailed')} onRetry={() => setTries((n) => n + 1)} />}
      {steps && (
        <AdsFold icon={Settings2} title={t(done === steps.length ? 'setup.allDone' : 'setup.title')} testId="settings-ads-setup" defaultOpen={done < steps.length}
          detail={t('setup.progress', { done, total: steps.length })}>
          <AdsSetupChecklist steps={steps} canFix={canEdit} dismissible={false} />
        </AdsFold>
      )}
      {canEdit && (
        <AdsFold icon={Send} title={t('tabs.conversions')} detail={t('conversionsBlurb')} testId="settings-ads-conversions">
          <ConversionsPanel canResolve />
        </AdsFold>
      )}
    </div>
  );
}
