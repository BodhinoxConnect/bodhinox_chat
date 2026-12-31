'use client';

// Settings › Chat assignment (A03, 235): whether WhatsApp text replies start with the member's name (show_agent_name). Nothing
// renders until the server says INBOX_TEAM_TOOLS_ENABLED is on (team_tools_available). Every member can read it; only admins
// and owners save. Each member chooses the name in the profile (customer-name-group.tsx).
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { Switch } from '@/components/ui/switch';
import { forgetCustomerName } from '@/hooks/use-customer-name';
import { SettingsGroup, SettingsRow } from '../settings-row';
import { readInboxSettings, saveInboxSetting } from './save-inbox-setting';

export function AgentNameCard({ canEdit }: { canEdit: boolean }) {
  const t = useTranslations('inboxSettings.agentName');
  const tCommon = useTranslations('inboxSettings');
  const [available, setAvailable] = useState(false);
  const [on, setOn] = useState(false);
  const saving = useRef(false);

  useEffect(() => {
    let live = true;
    readInboxSettings()
      .then((answer) => {
        if (!live) return;
        setOn(answer.settings.show_agent_name === true);
        setAvailable(answer.team_tools_available === true);
      })
      // Whether the feature is on here is unknown, so the card stays hidden; the cards beside it show the error.
      .catch(() => undefined);
    return () => { live = false; };
  }, []);

  // Saves at once; a change that could not be saved goes back. The switch is never disabled meanwhile, so it keeps the focus.
  const save = async (next: boolean) => {
    if (saving.current) return;
    saving.current = true;
    setOn(next);
    try {
      setOn((await saveInboxSetting(() => ({ show_agent_name: next }))).show_agent_name === true);
      forgetCustomerName();
      toast.success(tCommon('assignment.saved'));
    } catch {
      setOn(!next);
      toast.error(tCommon('error'));
    } finally {
      saving.current = false;
    }
  };

  if (!available) return null;
  return (
    <div id="agent-name" className="scroll-mt-4">
      <SettingsGroup title={t('title')} footer={canEdit ? t('description') : `${t('description')} ${tCommon('readOnly')}`}>
        <SettingsRow label={t('label')} htmlFor="show-agent-name">
          <Switch id="show-agent-name" checked={on} onCheckedChange={(next) => void save(next)} disabled={!canEdit} />
        </SettingsRow>
      </SettingsGroup>
    </div>
  );
}
