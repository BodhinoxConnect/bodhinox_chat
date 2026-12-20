'use client';

// Settings -> Channels -> WhatsApp: a wa.me chat link, its QR code (PNG/SVG)
// and a website button for one of the workspace's own numbers. Everything is
// generated in the browser: nothing is saved and nothing is sent anywhere.
import { useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Copy, Download, ExternalLink } from 'lucide-react';

import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { OptionSelect } from '@/components/ui/option-select';
import { SettingsBlock, SettingsGroup } from '../settings-row';
import { numberLabel } from './use-whatsapp-numbers';
import type { WhatsAppNumberDto } from '@/lib/whatsapp/number-admin';
import { encodeQr, qrSvgMarkup, qrSvgPath, QrTooLongError } from '@/lib/qr/encode';
import { CHAT_BUTTON_STYLES, CHAT_LINK_MESSAGE_MAX, chatButtonSnippet, waMeDigits, waMeLink, type ChatButtonStyle } from '@/lib/whatsapp/chat-link';
import { cn } from '@/lib/utils';

export function saveBlob(blob: Blob, fileName: string) {
  const href = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href, download: fileName });
  a.click();
  URL.revokeObjectURL(href);
}

export function downloadPng(modules: boolean[][], fileName: string) {
  const border = 4;
  const cells = modules.length + border * 2;
  const scale = Math.max(8, Math.floor(1024 / cells));
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = cells * scale;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#000';
  modules.forEach((row, y) =>
    row.forEach((dark, x) => {
      if (dark) ctx.fillRect((x + border) * scale, (y + border) * scale, scale, scale);
    })
  );
  canvas.toBlob((blob) => {
    if (blob) saveBlob(blob, fileName);
  }, 'image/png');
}

export function WhatsAppLinkCard({ numbers }: { numbers: WhatsAppNumberDto[] }) {
  const t = useTranslations('whatsappNumbers');
  const usable = numbers.filter((n) => !n.removed && n.accessible !== false);
  const [numberId, setNumberId] = useState(() => (usable.find((n) => n.is_default) ?? usable[0])?.id ?? '');
  const [message, setMessage] = useState('');
  const [manualPhone, setManualPhone] = useState('');
  const [buttonStyle, setButtonStyle] = useState<ChatButtonStyle>('pill');

  const selected = usable.find((n) => n.id === numberId) ?? usable[0];
  const knownDigits = selected ? waMeDigits(selected.display_phone_number) : null;
  // A stored number wa.me cannot use (too short, malformed) falls back to typing it.
  const digits = knownDigits ?? waMeDigits(manualPhone);
  const link = digits ? waMeLink(digits, message) : null;

  const qr = useMemo(() => {
    if (!link) return null;
    try {
      return { modules: encodeQr(link), tooLong: false };
    } catch (error) {
      if (error instanceof QrTooLongError) return { modules: null, tooLong: true };
      throw error;
    }
  }, [link]);

  if (!selected) return null;

  const buttonLabel = t('link.buttonLabel');
  const buttonNote = t('link.buttonNote');
  const snippet = link ? chatButtonSnippet(link, buttonLabel, { style: buttonStyle, note: buttonNote }) : '';
  const floating = buttonStyle === 'floating' || buttonStyle === 'floatingLabel';
  const copy = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      toast.success(t('link.copied'));
    } catch {
      toast.error(t('link.copyFailed'));
    }
  };
  const label = (n: WhatsAppNumberDto) => numberLabel(n, (key, values) => t(key, values));

  return (
    <SettingsGroup title={t('link.title')} footer={t('link.description')} testId="whatsapp-link-card">
      <SettingsBlock className="@container">
        <div className="grid grid-cols-[minmax(0,1fr)] gap-6 @xl:has-[svg[role=img]]:grid-cols-[minmax(0,1fr)_auto]">
          <div className="min-w-0 space-y-4">
            {usable.length > 1 && (
              <div>
                <label className="mb-1 block text-xs text-muted-foreground">{t('link.number')}</label>
                <OptionSelect
                  value={selected.id}
                  onValueChange={(id) => {
                    setNumberId(id);
                    // A phone typed for one number must never build another number's link.
                    setManualPhone('');
                  }}
                  options={usable.map((n) => ({ value: n.id, label: label(n) }))}
                  aria-label={t('link.number')}
                />
              </div>
            )}
            {knownDigits ? (
              <p className="text-sm font-medium text-foreground">+{knownDigits}</p>
            ) : (
              <div>
                <label htmlFor="whatsapp-link-phone" className="mb-1 block text-xs text-muted-foreground">{t('link.phoneMissing')}</label>
                <Input
                  id="whatsapp-link-phone"
                  inputMode="tel"
                  autoComplete="off"
                  value={manualPhone}
                  onChange={(e) => setManualPhone(e.target.value)}
                  placeholder={t('link.phonePlaceholder')}
                  className="bg-muted text-foreground"
                />
              </div>
            )}
            <div>
              <label htmlFor="whatsapp-link-message" className="mb-1 block text-xs text-muted-foreground">{t('link.message')}</label>
              <Textarea
                id="whatsapp-link-message"
                value={message}
                maxLength={CHAT_LINK_MESSAGE_MAX}
                onChange={(e) => setMessage(e.target.value)}
                placeholder={t('link.messagePlaceholder')}
                className="min-h-20 bg-muted text-foreground"
              />
            </div>

            {link && (
              <div>
                <label htmlFor="whatsapp-link-url" className="mb-1 block text-xs text-muted-foreground">{t('link.linkLabel')}</label>
                <div className="flex flex-wrap items-center gap-2">
                  <Input id="whatsapp-link-url" readOnly value={link} className="min-w-52 flex-1 bg-muted font-mono text-xs text-foreground" onFocus={(e) => e.currentTarget.select()} />
                  <Button type="button" variant="outline" size="sm" onClick={() => void copy(link)}>
                    <Copy className="size-4" />
                    {t('link.copyLink')}
                  </Button>
                  <a
                    href={link}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={t('link.openLink')}
                    title={t('link.openLink')}
                    className={buttonVariants({ variant: 'ghost', size: 'icon' })}
                  >
                    <ExternalLink className="size-4" />
                  </a>
                </div>
              </div>
            )}
          </div>
          {qr?.modules ? (
            <div className="flex shrink-0 flex-col items-center gap-3">
              <svg
                viewBox={`0 0 ${qr.modules.length + 8} ${qr.modules.length + 8}`}
                className="size-44 rounded-xl border border-separator bg-white"
                shapeRendering="crispEdges"
                role="img"
                aria-label={t('link.qrLabel')}
              >
                <rect width="100%" height="100%" fill="#fff" />
                <path d={qrSvgPath(qr.modules)} fill="#000" />
              </svg>
              <div className="flex flex-wrap justify-center gap-2">
                <Button type="button" variant="outline" size="sm" onClick={() => downloadPng(qr.modules, `whatsapp-qr-${digits}.png`)}>
                  <Download className="size-4" />
                  {t('link.downloadPng')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => saveBlob(new Blob([qrSvgMarkup(qr.modules)], { type: 'image/svg+xml' }), `whatsapp-qr-${digits}.svg`)}
                >
                  <Download className="size-4" />
                  {t('link.downloadSvg')}
                </Button>
              </div>
            </div>
          ) : qr?.tooLong ? (
            <p className="text-xs text-muted-foreground">{t('link.qrTooLong')}</p>
          ) : null}
        </div>
      </SettingsBlock>
      {link && (
        <SettingsBlock className="space-y-2">
          <p className="text-xs font-medium text-muted-foreground">{t('link.buttonTitle')}</p>
          {/* Pick a look; the preview and the code below follow it. */}
          {/* A gallery: each choice shows a small picture of its own style (a plain span, not a second link), its name under it. */}
          <div role="radiogroup" aria-label={t('link.buttonStyle')} className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
            {CHAT_BUTTON_STYLES.map((style) => {
              const on = buttonStyle === style;
              return (
                <button
                  key={style}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  onClick={() => setButtonStyle(style)}
                  className={cn(
                    'group/style flex flex-col overflow-hidden rounded-xl text-start transition-shadow focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary',
                    on ? 'ring-2 ring-primary' : 'ring-1 ring-separator hover:ring-foreground/25',
                  )}
                >
                  <span
                    aria-hidden
                    className="pointer-events-none relative flex h-24 items-center justify-center overflow-hidden bg-white px-2 [transform:translateZ(0)] [&>span]:shrink-0 [&>span]:origin-center [&>span]:scale-50 [&>span]:whitespace-nowrap"
                    dangerouslySetInnerHTML={{ __html: chatButtonSnippet('#', buttonLabel, { style, note: buttonNote, preview: true }) }}
                  />
                  <span className={cn('px-2.5 py-2 text-xs', on ? 'font-semibold text-foreground' : 'text-muted-foreground')}>
                    {t(`link.styles.${style}`)}
                  </span>
                </button>
              );
            })}
          </div>
          {/* A small page mock-up. transform makes it the frame for the floating styles, so they float in its corner
              rather than over Settings. The markup is the generated code itself (url and label escaped). */}
          <div
            className={cn('relative flex items-center rounded-xl border border-separator bg-white p-4 [transform:translateZ(0)]', floating ? 'h-28' : 'min-h-20')}
            dangerouslySetInnerHTML={{ __html: snippet }}
          />
          {floating ? <p className="text-xs text-muted-foreground">{t('link.floatingHint')}</p> : null}
          <textarea
            readOnly
            value={snippet}
            aria-label={t('link.buttonTitle')}
            className="block min-h-20 w-full resize-none rounded-md border bg-muted p-2 font-mono text-xs text-foreground"
            onFocus={(e) => e.currentTarget.select()}
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => void copy(snippet)}>
              <Copy className="size-4" />
              {t('link.copySnippet')}
            </Button>
            <p className="text-xs text-muted-foreground">{t('link.snippetHint')}</p>
          </div>
        </SettingsBlock>
      )}
    </SettingsGroup>
  );
}
