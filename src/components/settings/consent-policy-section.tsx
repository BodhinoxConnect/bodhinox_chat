'use client';

/**
 * Settings › Channels › WhatsApp (v1.1-i): how much an opt-out stops, and the label of the workspace's current
 * privacy wording (GET/PUT /api/account/consent-policy). Nothing while CONSENT_STATUS_V2_ENABLED is off. Members see
 * the values; admins and owners change them.
 */

import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { OptionSelect } from '@/components/ui/option-select';
import { useCan } from '@/hooks/use-can';
import { rememberConsentPolicy, useConsentPolicy } from '@/hooks/use-consent-v2';
import { authFetch } from '@/lib/auth/client';
import type { OptOutBlocks } from '@/lib/contacts/consent';
import type { ConsentPolicy } from '@/lib/contacts/consent-events';
import { SettingsBlock, SettingsGroup, SettingsRow } from './settings-row';

const BLOCKS: Record<OptOutBlocks, 'blocksMarketing' | 'blocksMarketingUtility' | 'blocksAllAutomated'> = {
  marketing: 'blocksMarketing', marketing_and_utility: 'blocksMarketingUtility', all_automated: 'blocksAllAutomated',
};

export function ConsentPolicySection({ className = 'mt-10' }: { className?: string } = {}) {
  const policy = useConsentPolicy();
  return policy ? <PolicyForm initial={policy} className={className} /> : null;
}

function PolicyForm({ initial, className }: { initial: ConsentPolicy; className: string }) {
  const t = useTranslations('SettingsRedesign.consentKeywords');
  const canEdit = useCan('edit-settings', 'contacts');
  const [form, setForm] = useState(initial);
  const [saving, setSaving] = useState(false);
  const editable = canEdit && !saving;

  const save = async () => {
    setSaving(true);
    try {
      const res = await authFetch('/api/account/consent-policy', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(form),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) {
        toast.error(t(json?.code === 'invalid_policy' ? 'invalidPolicy' : 'saveFailed'));
        return;
      }
      setForm(json);
      rememberConsentPolicy(json);
      toast.success(t('policySaved'));
    } catch {
      toast.error(t('saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsGroup id="consent-policy" className={className} title={t('policyTitle')} footer={t('optOutBlocksHelp')}>
      <SettingsRow label={t('optOutBlocks')} htmlFor="consent-opt-out-blocks">
        <OptionSelect id="consent-opt-out-blocks" aria-label={t('optOutBlocks')} value={form.opt_out_blocks} disabled={!editable}
          onValueChange={(value) => setForm((current) => ({ ...current, opt_out_blocks: value as OptOutBlocks }))}
          options={(Object.keys(BLOCKS) as OptOutBlocks[]).map((value) => ({ value, label: t(BLOCKS[value]) }))} />
      </SettingsRow>
      <SettingsBlock>
        <p className="text-xs text-muted-foreground" aria-live="polite">{t(`${BLOCKS[form.opt_out_blocks]}Help`)}</p>
      </SettingsBlock>
      <SettingsRow label={t('policyVersion')} hint={t('policyVersionHelp')} htmlFor="consent-policy-version">
        <Input id="consent-policy-version" value={form.policy_version ?? ''} maxLength={40} disabled={!editable}
          onChange={(e) => setForm((current) => ({ ...current, policy_version: e.target.value === '' ? null : e.target.value }))} />
      </SettingsRow>
      <SettingsBlock>
        {canEdit ? (
          <div className="flex justify-end">
            <Button type="button" className="min-h-11 sm:min-h-9" disabled={!editable} onClick={() => void save()}>
              {saving && <Loader2 className="size-3.5 animate-spin" aria-hidden />} {t('save')}
            </Button>
          </div>
        ) : <p className="text-xs text-muted-foreground">{t('adminOnly')}</p>}
      </SettingsBlock>
    </SettingsGroup>
  );
}
