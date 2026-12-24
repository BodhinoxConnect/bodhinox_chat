'use client';

// P4 UI preview (System B): campaign gap features. Nothing here is saved or sent yet.
// - WhatsApp link and QR code maker: real, client side (wa.me link + the shop's QR encoder).
// - Delivery options on the send step: A/B test, automatic retry of failed messages, Meta's
//   Marketing Messages Lite route and an SMS backup. P4 UI preview: local state only; System A
//   adds the fields to the campaign create request and the worker.

import { useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Copy, Download, FlaskConical, MessageSquareText, QrCode, RotateCcw, Zap } from 'lucide-react';
import { toast } from 'sonner';
import { campaignAbTestPublicEnabled } from '@/lib/broadcasts/ab-test-flag';
import { encodeQr, qrSvgPath } from '@/lib/qr/encode';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Switch } from '@/components/ui/switch';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { GroupedList, GroupedListField, groupedControl } from '@/components/ui/grouped-list';
import { cn } from '@/lib/utils';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';

/** https://wa.me/<digits>?text=<message> */
export function waLink(phone: string, message: string): string {
  const digits = phone.replace(/\D/g, '');
  const text = message.trim();
  return `https://wa.me/${digits}${text ? `?text=${encodeURIComponent(text)}` : ''}`;
}

const linkField = cn(groupedControl, '-mx-2 w-[calc(100%+1rem)] px-2 text-muted-foreground md:text-[15px]');

export function WhatsAppLinkDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const t = useTranslations('P4Preview.campaigns.link');
  // P4 UI preview: the demo number; System A pre-fills the workspace's default WhatsApp number.
  const [phone, setPhone] = useState('+91 98765 43210');
  const [message, setMessage] = useState('Hi! I would like to know more.');
  const link = waLink(phone, message);
  const valid = phone.replace(/\D/g, '').length >= 8;
  const qr = useMemo(() => {
    if (!valid) return null;
    try {
      const modules = encodeQr(link);
      return { path: qrSvgPath(modules), size: modules.length + 8 };
    } catch {
      return null;
    }
  }, [link, valid]);

  const copy = async () => {
    await navigator.clipboard.writeText(link).catch(() => undefined);
    toast.success(t('copied'));
  };
  const download = () => {
    if (!qr) return;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${qr.size} ${qr.size}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="${qr.path}" fill="#000"/></svg>`;
    const href = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
    Object.assign(document.createElement('a'), { href, download: 'whatsapp-qr.svg' }).click();
    URL.revokeObjectURL(href);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-lg">
        <DialogHeader className="px-4 pt-4 pb-3">
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>
        <div className="slim-scroll min-h-0 flex-1 overflow-y-auto border-y border-separator bg-muted/40 px-4 py-3 flex flex-col gap-3 sm:flex-row-reverse sm:gap-4 sm:py-4">
          {/* The tile keeps its place while the number is unfinished. White in dark mode too: phones must read the code. */}
          <div className={cn('grid size-36 shrink-0 place-items-center self-center rounded-group border border-separator p-1 sm:size-44 sm:self-start sm:p-2', qr ? 'bg-white' : 'bg-grouped-surface')}>
            {qr ? (
              <svg viewBox={`0 0 ${qr.size} ${qr.size}`} className="size-full" shapeRendering="crispEdges" role="img" aria-label={t('qrLabel')}>
                <rect width="100%" height="100%" fill="#fff" />
                <path d={qr.path} fill="#000" />
              </svg>
            ) : <QrCode className="size-10 text-muted-foreground/50" aria-hidden />}
          </div>
          <GroupedList className="min-w-0 flex-1" footer={<span dir={valid ? 'ltr' : undefined} className="block truncate" title={valid ? link : undefined}>{valid ? link : t('phoneNeeded')}</span>}>
            <GroupedListField stacked htmlFor="wa-link-phone" label={t('phone')}>
              <Input id="wa-link-phone" value={phone} onChange={(e) => setPhone(e.target.value)} inputMode="tel" className={linkField} />
            </GroupedListField>
            <GroupedListField stacked htmlFor="wa-link-message" label={t('message')}>
              <Textarea id="wa-link-message" value={message} onChange={(e) => setMessage(e.target.value)} rows={2} className={cn(linkField, 'max-h-28 min-h-11 resize-none sm:min-h-14')} />
            </GroupedListField>
          </GroupedList>
        </div>
        <DialogFooter className="m-0 flex-row border-t-0 bg-transparent max-sm:*:flex-1">
          <Button variant="outline" disabled={!qr} onClick={download}><Download className="size-4" aria-hidden />{t('download')}</Button>
          <Button disabled={!valid} onClick={copy}><Copy className="size-4" aria-hidden />{t('copy')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export const LinkQrIcon = QrCode;

function OptionRow({ icon: Icon, title, hint, checked, onChange, children }: {
  icon: typeof Zap; title: string; hint: string; checked: boolean; onChange: (v: boolean) => void; children?: React.ReactNode;
}) {
  return (
    <div className="space-y-2">
      <div className="flex items-start gap-3">
        <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary"><Icon className="size-4" aria-hidden /></span>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-foreground">{title}</p>
          <p className="text-xs text-muted-foreground">{hint}</p>
        </div>
        <Switch checked={checked} onCheckedChange={onChange} aria-label={title} />
      </div>
      {checked && children && <div className="ml-10 flex flex-wrap items-center gap-2">{children}</div>}
    </div>
  );
}

// P4 UI preview: sample approved templates for version B. System A uses the template list the wizard loads.
const SAMPLE_TEMPLATES = ['diwali_offer_v2', 'festive_sale_short', 'new_arrivals_photo'];

/** The send step's delivery options card. */
export function DeliveryOptionsCard() {
  const t = useTranslations('P4Preview.campaigns.delivery');
  const [ab, setAb] = useState(false);
  const [split, setSplit] = useState<'10' | '20' | '50'>('20');
  const [versionB, setVersionB] = useState(SAMPLE_TEMPLATES[0]);
  const [winner, setWinner] = useState<'read' | 'click' | 'reply'>('click');
  const [retry, setRetry] = useState(true);
  const [tries, setTries] = useState<'1' | '2' | '3'>('2');
  const [mmLite, setMmLite] = useState(false);
  const [sms, setSms] = useState(false);

  return (
    <div className="space-y-4 rounded-xl border border-border p-4">
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm font-medium text-foreground">{t('title')}</p>
        <span className="rounded-full bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">{t('previewTag')}</span>
      </div>
      {/* The real A/B test is chosen with the template once its switch is on. */}
      {!campaignAbTestPublicEnabled() && <OptionRow icon={FlaskConical} title={t('abTitle')} hint={t('abHint')} checked={ab} onChange={setAb}>
        <span className="text-xs text-muted-foreground">{t('abSplit')}</span>
        <SegmentedControl aria-label={t('abSplit')} value={split} onValueChange={setSplit}
          options={[{ value: '10', label: '10%' }, { value: '20', label: '20%' }, { value: '50', label: '50%' }]} />
        <select aria-label={t('abVersionB')} value={versionB} onChange={(e) => setVersionB(e.target.value)}
          className="h-9 rounded-xl bg-muted px-3 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring">
          {SAMPLE_TEMPLATES.map((name) => <option key={name} value={name}>{t('abVersionBOption', { name })}</option>)}
        </select>
        <span className="text-xs text-muted-foreground">{t('abWinner')}</span>
        <SegmentedControl aria-label={t('abWinner')} value={winner} onValueChange={setWinner}
          options={[{ value: 'read', label: t('abRead') }, { value: 'click', label: t('abClick') }, { value: 'reply', label: t('abReply') }]} />
      </OptionRow>}
      <OptionRow icon={RotateCcw} title={t('retryTitle')} hint={t('retryHint')} checked={retry} onChange={setRetry}>
        <span className="text-xs text-muted-foreground">{t('retryTries')}</span>
        <SegmentedControl aria-label={t('retryTries')} value={tries} onValueChange={setTries}
          options={[{ value: '1', label: '1' }, { value: '2', label: '2' }, { value: '3', label: '3' }]} />
        <span className="text-xs text-muted-foreground">{t('retryGap')}</span>
      </OptionRow>
      <OptionRow icon={Zap} title={t('mmLiteTitle')} hint={t('mmLiteHint')} checked={mmLite} onChange={setMmLite} />
      <OptionRow icon={MessageSquareText} title={t('smsTitle')} hint={t('smsHint')} checked={sms} onChange={setSms} />
    </div>
  );
}
