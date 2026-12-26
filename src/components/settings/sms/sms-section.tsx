'use client';

/**
 * Settings > Channels > SMS (v2.3-a; shown only with NEXT_PUBLIC_SMS_ENABLED). An admin connects the workspace's own Exotel account, keeps
 * the DLT senders and templates, sends one test SMS and reads the recent SMS. An agent reads the live templates; a viewer has no SMS page
 * (the settings page hides it); a custom role gets the parts whose areas it may use (useSmsRights). Without the plan feature nothing new can be added, but the account can still be disconnected.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { FeatureLocked } from '@/components/billing/feature-locked';
import { InlineError } from '@/components/ui/inline-error';
import { planAllows, usePlan } from '@/lib/billing/client';
import { SettingsPanelHead } from '../settings-panel-head';
import { SettingsBlock, SettingsGroup, SettingsLoading } from '../settings-row';
import { ConnectionCard, SwitchedOffCard } from './connection-card';
import { RecentCard } from './recent-card';
import { SendersCard } from './senders-card';
import { loadSms, useSmsRights, type SmsData, type SmsRights } from './sms-client';
import { TemplatesCard } from './templates-card';

/** A failed reload leaves the page as it is. `shownTo`: the rights the data on the page was read with, null for none. */
export const keepsPage = (next: SmsData | 'off' | 'failed', shownTo: SmsRights | null, rights: SmsRights) => next === 'failed' && shownTo === rights;

export function SmsSection() {
  const t = useTranslations('Sms');
  const rights = useSmsRights();
  const locked = !planAllows(usePlan(), 'sms');
  const [data, setData] = useState<SmsData | 'off' | 'failed' | null>(null);
  const [turn, setTurn] = useState(0);
  const shownTo = useRef<SmsRights | null>(null);
  const failedText = t('loadFailed');
  const reload = useCallback(() => setTurn((n) => n + 1), []);
  useEffect(() => {
    let live = true;
    void loadSms(rights).then((next) => {
      if (!live) return;
      if (keepsPage(next, shownTo.current, rights)) { toast.error(failedText); return; }
      shownTo.current = next === 'failed' ? null : rights;
      setData(next);
    });
    return () => { live = false; };
  }, [rights, turn, failedText]);

  return (
    <div data-support-area="settings.channels">
      <SettingsPanelHead title={t('title')} description={t('description')} note />
      <div className="space-y-8">
        {locked && <FeatureLocked feature="sms" notice />}
        <SmsPanel data={data} rights={rights} locked={locked} onReload={reload} />
      </div>
    </div>
  );
}

export function SmsPanel({ data, rights, locked, onReload }: { data: SmsData | 'off' | 'failed' | null; rights: SmsRights; locked: boolean; onReload: () => void }) {
  const t = useTranslations('Sms');
  if (data === null) return <SettingsLoading rows={4} />;
  if (data === 'failed') return <SettingsGroup><SettingsBlock><InlineError message={t('loadFailed')} onRetry={onReload} /></SettingsBlock></SettingsGroup>;
  if (data === 'off') return <SwitchedOffCard admin={rights.channels} onChanged={onReload} />;
  return (
    <>
      {rights.channels && <ConnectionCard connection={data.connection} locked={locked} onChanged={onReload} />}
      {rights.channels && <SendersCard senders={data.senders} locked={locked} onChanged={onReload} />}
      {/* A member who may send but not see the connection: the server says when it is missing. */}
      {rights.readTemplates && <TemplatesCard templates={data.templates} senders={data.senders} connected={!rights.channels || data.connection?.status === 'active'}
        admin={rights.editTemplates} canTest={rights.send} locked={locked} onChanged={onReload} />}
      {rights.send && <RecentCard messages={data.messages} onRefresh={onReload} />}
    </>
  );
}
