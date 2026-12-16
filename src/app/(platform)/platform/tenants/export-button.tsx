'use client';

// Subscribers: "Export CSV" downloads the workspaces matching the list's filters (POST /api/platform/tenants/export;
// account facts and counts only, recorded in the platform audit trail, a few exports per admin every 10 minutes).

import { useState } from 'react';
import { Download } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { PlatformApiError, platformDownload, useErrorText } from '../../_components/platform-api';
import { StatusMessage } from '../../_components/console-ui';

export function ExportButton({ search, state, plan }: { search: string; state: string; plan: string }) {
  const t = useTranslations('Platform.tenantExport');
  const errorText = useErrorText();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);

  async function download() {
    setBusy(true);
    setMessage(null);
    try {
      const file = await platformDownload('/api/platform/tenants/export', { search: search || null, state: state || null, plan: plan || null });
      const url = URL.createObjectURL(file.blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `bodhinox-subscribers-${new Date().toISOString().slice(0, 10)}.csv`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      if (file.truncated) setMessage({ text: t('truncated'), error: false });
    } catch (error) {
      setMessage({ text: error instanceof PlatformApiError && error.code === 'rate_limited' ? t('rateLimited')
        : errorText(error, [], () => t('failed')), error: true });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col items-end gap-2">
      <Button type="button" variant="secondary" className="min-h-11 sm:min-h-9" disabled={busy} onClick={() => void download()}
        data-testid="tenants-export">
        <Download className="size-4" aria-hidden />
        {busy ? t('busy') : t('button')}
      </Button>
      {message && <StatusMessage tone={message.error ? 'error' : 'info'}>{message.text}</StatusMessage>}
    </div>
  );
}
