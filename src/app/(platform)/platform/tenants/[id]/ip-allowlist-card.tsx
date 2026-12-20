'use client';

// Workspace > Controls, super admins only (v1.4-s): turns off a workspace's list of allowed IP addresses when its own
// people are locked out. POST /api/platform/tenants/:id/ip-allowlist/disable with a reason. The entries stay.
import { useState } from 'react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { platformApi, useErrorText } from '../../../_components/platform-api';
import { ConsoleSection, StatusMessage } from '../../../_components/console-ui';

const ERRORS = ['invalid', 'not_found', 'reason_required', 'unknown_account', 'rate_limited'] as const;
const REASON_MIN = 10;

export function IpAllowlistCard({ accountId }: { accountId: string }) {
  const t = useTranslations('Platform.ipAllowlist');
  const tt = useTranslations('Platform.tenant');
  const errorText = useErrorText();
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: 'info' | 'error'; text: string } | null>(null);
  const missing = REASON_MIN - reason.trim().length;

  async function disable(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setMessage(null);
    try {
      const { changed } = await platformApi<{ changed: boolean }>(`/api/platform/tenants/${encodeURIComponent(accountId)}/ip-allowlist/disable`, {
        body: { reason: reason.trim() },
      });
      setReason('');
      setMessage({ tone: 'info', text: t(changed ? 'done' : 'none') });
    } catch (e) {
      setMessage({ tone: 'error', text: errorText(e, ERRORS, (code) => t(`errors.${code}`)) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <ConsoleSection title={t('title')} description={t('help')} testId="ip-allowlist-off">
      <form onSubmit={disable} className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="ip-allowlist-reason">{t('reason')}</Label>
          <Textarea id="ip-allowlist-reason" required minLength={REASON_MIN} maxLength={500} value={reason} aria-describedby="ip-allowlist-reason-hint"
            onChange={(e) => setReason(e.target.value)} />
          {missing > 0 && <p id="ip-allowlist-reason-hint" className="text-footnote text-muted-foreground">{tt('reasonMore', { count: missing })}</p>}
        </div>
        {message && <StatusMessage tone={message.tone}>{message.text}</StatusMessage>}
        <Button type="submit" variant="outline" className="w-fit" disabled={busy || missing > 0}>{t('confirm')}</Button>
      </form>
    </ConsoleSection>
  );
}
