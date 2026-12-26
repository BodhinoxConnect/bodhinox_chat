'use client';

// Settings › Profile (A03, 235): the name customers see above this member's WhatsApp text replies. Nothing while
// INBOX_TEAM_TOOLS_ENABLED is off, and for viewers, who never write to customers. Saved from the page's Unsaved changes bar.
import { useCallback, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { InlineError } from '@/components/ui/inline-error';
import { Input } from '@/components/ui/input';
import { useCan } from '@/hooks/use-can';
import { saveCustomerName, useCustomerName } from '@/hooks/use-customer-name';
import { MAX_CUSTOMER_NAME, parseCustomerName } from '@/lib/inbox/customer-name';
import { useSettingsDraft } from './settings-draft';
import { SettingsBlock, SettingsGroup, SettingsRow } from './settings-row';

export function CustomerNameGroup() {
  const t = useTranslations('Settings.profile');
  const tFailed = useTranslations('NotificationPreferences');
  const { data, failed, key, reload } = useCustomerName(useCan('send-messages', 'chats'));
  // null: not touched, so the stored name shows.
  const [draft, setDraft] = useState<string | null>(null);
  const [invalid, setInvalid] = useState(false);
  const [saving, setSaving] = useState(false);
  const stored = data?.customer_name ?? '';
  const value = draft ?? stored;
  const dirty = data !== null && value.trim() !== stored;

  const save = async (): Promise<boolean> => {
    if (!key || !dirty || saving) return !dirty;
    if (value.trim() && !parseCustomerName(value)) {
      setInvalid(true);
      document.getElementById('profile-customer-name')?.focus();
      return false;
    }
    setSaving(true);
    try {
      await saveCustomerName(key, value.trim());
      setDraft(null);
      toast.success(t('profileSaved'));
      return true;
    } catch (error) {
      if (error instanceof Error && error.message === 'invalid_customer_name') setInvalid(true);
      else toast.error(tFailed('saveFailed'));
      return false;
    } finally {
      setSaving(false);
    }
  };
  const discard = useCallback(() => {
    setDraft(null);
    setInvalid(false);
  }, []);
  useSettingsDraft('profile:customer-name', { dirty, saving, save, discard });

  if (failed) return <SettingsGroup title={t('customerName')}><SettingsBlock><InlineError onRetry={reload} className="py-4" /></SettingsBlock></SettingsGroup>;
  if (!data) return null;
  return (
    <div id="customer-name" className="scroll-mt-4">
      <SettingsGroup footer={<span id="profile-customer-name-hint">{t('customerNameHint')}{data.shown ? null : ` ${t('customerNameOff')}`}</span>}>
        <SettingsRow label={t('customerName')} htmlFor="profile-customer-name" errorId="profile-customer-name-error"
          error={invalid ? t('customerNameInvalid', { max: MAX_CUSTOMER_NAME }) : null}>
          <Input
            id="profile-customer-name"
            dir="auto"
            value={value}
            placeholder={data.fallback_name ?? undefined}
            autoComplete="off"
            maxLength={200}
            readOnly={saving}
            aria-invalid={invalid || undefined}
            aria-describedby={invalid ? 'profile-customer-name-error' : 'profile-customer-name-hint'}
            onChange={(event) => {
              setDraft(event.target.value);
              setInvalid(false);
            }}
            onKeyDown={(event) => {
              // Enter saves this name, not the profile form around it.
              if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
              event.preventDefault();
              void save();
            }}
          />
        </SettingsRow>
      </SettingsGroup>
    </div>
  );
}
