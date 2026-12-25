'use client';

/**
 * Settings > Channels > SMS (v2.3-a; shown only with NEXT_PUBLIC_SMS_ENABLED). An admin connects the workspace's own Exotel account, keeps
 * the DLT senders and templates, sends one test SMS and reads the recent SMS. An agent reads the live templates; a viewer has no SMS page
 * (the settings page hides it). Without the plan feature nothing new can be added, but the account can still be disconnected.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { FeatureLocked } from '@/components/billing/feature-locked';
import { InlineError } from '@/components/ui/inline-error';
import { useCan } from '@/hooks/use-can';
import { planAllows, usePlan } from '@/lib/billing/client';
import { SettingsPanelHead } from '../settings-panel-head';
import { SettingsBlock, SettingsGroup, SettingsLoading } from '../settings-row';
import { ConnectionCard, SwitchedOffCard } from './connection-card';
import { RecentCard } from './recent-card';
import { SendersCard } from './senders-card';
import { loadSms, type SmsData } from './sms-client';
import { TemplatesCard } from './templates-card';

/** A failed reload leaves the page as it is. `shownTo`: whose data is on the page (true: an admin's), null for none. */
export const keepsPage = (next: SmsData | 'off' | 'failed', shownTo: boolean | null, admin: boolean) => next === 'failed' && shownTo === admin;

export function SmsSection() {
  const t = useTranslations('Sms');
  const admin = useCan('edit-settings');
  const locked = !planAllows(usePlan(), 'sms');
  const [data, setData] = useState<SmsData | 'off' | 'failed' | null>(null);
  const [turn, setTurn] = useState(0);
  const shownTo = useRef<boolean | null>(null);
  const failedText = t('loadFailed');
  const reload = useCallback(() => setTurn((n) => n + 1), []);
  useEffect(() => {
    let live = true;
    void loadSms(admin).then((next) => {
      if (!live) return;
      if (keepsPage(next, shownTo.current, admin)) { toast.error(failedText); return; }
      shownTo.current = next === 'failed' ? null : admin;
      setData(next);
    });
    return () => { live = false; };
  }, [admin, turn, failedText]);

  return (
    <div data-support-area="settings.channels">
      <SettingsPanelHead title={t('title')} description={t('description')} note />
      <div className="space-y-8">
        {locked && <FeatureLocked feature="sms" notice />}
        <SmsPanel data={data} admin={admin} locked={locked} onReload={reload} />
      </div>
    </div>
  );
}

export function SmsPanel({ data, admin, locked, onReload }: { data: SmsData | 'off' | 'failed' | null; admin: boolean; locked: boolean; onReload: () => void }) {
  const t = useTranslations('Sms');
  if (data === null) return <SettingsLoading rows={4} />;
  if (data === 'failed') return <SettingsGroup><SettingsBlock><InlineError message={t('loadFailed')} onRetry={onReload} /></SettingsBlock></SettingsGroup>;
  if (data === 'off') return <SwitchedOffCard admin={admin} onChanged={onReload} />;
  const templates = <TemplatesCard templates={data.templates} senders={data.senders} connected={data.connection?.status === 'active'} admin={admin} locked={locked} onChanged={onReload} />;
  if (!admin) return templates;
  return (
    <>
      <ConnectionCard connection={data.connection} locked={locked} onChanged={onReload} />
      <SendersCard senders={data.senders} locked={locked} onChanged={onReload} />
      {templates}
      <RecentCard messages={data.messages} onRefresh={onReload} />
    </>
  );
}
