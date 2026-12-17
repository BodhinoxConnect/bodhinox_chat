'use client';

// Settings > Profile: the tracked links an admin made for this member (v1.3-k), to copy or show as a QR code. Nothing
// while NEXT_PUBLIC_CHAT_SOURCE_TRACKING_ENABLED is off, when there are none, or when they cannot be read.
import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Copy, QrCode } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { authFetch } from '@/lib/auth/client';
import { chatSourceTrackingUiEnabled } from '@/lib/chat-links/config';
import { encodeQr, qrSvgMarkup } from '@/lib/qr/encode';
import { cn } from '@/lib/utils';
import { downloadPng, saveBlob } from './numbers/whatsapp-link-card';
import { SETTINGS_ROW_HAIRLINE, SettingsGroup, SettingsMoreMenu } from './settings-row';

export interface MyLink { id: string; name: string; url: string }

export function MyChatLinks() {
  const [links, setLinks] = useState<MyLink[]>([]);
  useEffect(() => {
    if (!chatSourceTrackingUiEnabled()) return;
    let live = true;
    authFetch('/api/chat-links/mine', { cache: 'no-store' })
      .then(async (res) => (res.ok ? ((await res.json()) as { links: MyLink[] }).links : []))
      .then((next) => { if (live) setLinks(next); })
      .catch(() => undefined);
    return () => { live = false; };
  }, []);
  return <MyChatLinksView links={links} />;
}

export function MyChatLinksView({ links }: { links: MyLink[] }) {
  const t = useTranslations('Settings.profile.myChatLinks');
  if (!links.length) return null;
  const copy = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      toast.success(t('copied'));
    } catch {
      toast.error(t('copyFailed'));
    }
  };
  return (
    <SettingsGroup title={t('title')} footer={t('footer')} testId="my-chat-links">
      {links.map(({ id, name, url }) => (
        <div key={id} className={cn(SETTINGS_ROW_HAIRLINE, 'flex items-center gap-2 py-3 ps-4 pe-2')}>
          <div className="min-w-0 flex-1 space-y-0.5">
            <p className="truncate text-sm font-medium text-foreground">{name}</p>
            <p className="truncate font-mono text-xs text-muted-foreground" dir="ltr">{url}</p>
          </div>
          <Button type="button" variant="ghost" size="icon" className="size-11 shrink-0 sm:size-9" aria-label={t('copy', { name })} onClick={() => void copy(url)}>
            <Copy className="size-4" />
          </Button>
          <SettingsMoreMenu
            className="shrink-0"
            label={t('more', { name })}
            actions={[
              { label: t('qrPng'), icon: QrCode, onSelect: () => downloadPng(encodeQr(url), `chat-link-${url.slice(-7)}.png`) },
              { label: t('qrSvg'), icon: QrCode, onSelect: () => saveBlob(new Blob([qrSvgMarkup(encodeQr(url))], { type: 'image/svg+xml' }), `chat-link-${url.slice(-7)}.svg`) },
            ]}
          />
        </div>
      ))}
    </SettingsGroup>
  );
}
