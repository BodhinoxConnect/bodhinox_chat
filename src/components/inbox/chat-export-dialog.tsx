'use client';

/**
 * Export chat (v3.0-f; opened from the thread's More menu while CHAT_EXPORT_V2_ENABLED is on): the format, a range of
 * days, the photos and files as a zip, and a link by email. A plain file downloads at once; anything larger is prepared
 * by the worker and appears under Recent exports, where only the member who asked sees it, for 24 hours.
 */
import { useCallback, useEffect, useId, useState } from 'react';
import { Download, Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { useFormatBytes } from './media-library/media-picker';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { useFormatter } from '@/lib/format/use-formatter';
import type { ChatExport, ChatExportStatus } from '@/lib/inbox/chat-export';
import { CHAT_EXPORT_FORMATS } from '@/lib/inbox/chat-export-switch';
import {
  chatExportErrorKey, downloadChatExport, exportChat, loadChatExports, needsPreparing, pollWhilePending,
  type ChatExportChoices, type ChatExportOptions,
} from './chat-export-api';

const EMPTY: ChatExportChoices = { format: 'csv', from: '', to: '', media: false, email: false };
const DEFAULTS = { emailAvailable: false, mediaLimitMb: 250, linkHours: 24 };

const STATUS_TONE: Record<ChatExportStatus, string> = {
  queued: 'bg-primary/10 text-primary',
  running: 'bg-primary/10 text-primary',
  ready: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-400',
  failed: 'bg-destructive/10 text-destructive',
  expired: 'bg-muted text-muted-foreground',
};

export function ChatExportForm({ choices, onChange, options, busy, onSubmit }: {
  choices: ChatExportChoices;
  onChange: (choices: ChatExportChoices) => void;
  options: Pick<ChatExportOptions, 'emailAvailable' | 'mediaLimitMb' | 'linkHours'>;
  busy: boolean;
  onSubmit: () => void;
}) {
  const t = useTranslations('Inbox.chatExport');
  const id = useId();
  const set = (change: Partial<ChatExportChoices>) => onChange({ ...choices, ...change });
  const box = (field: 'media' | 'email', label: string, hint: string) => (
    <label className="flex min-h-11 cursor-pointer items-start gap-2.5 py-1.5">
      <Checkbox className="mt-0.5" checked={choices[field]} aria-describedby={`${id}-${field}`}
        onCheckedChange={(checked) => set({ [field]: checked === true })} />
      <span className="min-w-0">
        <span className="block text-sm">{label}</span>
        <span id={`${id}-${field}`} className="text-muted-foreground block text-xs">{hint}</span>
      </span>
    </label>
  );
  return (
    <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); onSubmit(); }}>
      <div className="space-y-1.5">
        <span className="block text-sm leading-none font-medium">{t('format')}</span>
        <SegmentedControl aria-label={t('format')} value={choices.format} onValueChange={(format) => set({ format })}
          options={CHAT_EXPORT_FORMATS.map((value) => ({ value, label: t(`formats.${value}`) }))} />
      </div>
      <div className="space-y-1.5">
        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1.5">
            <Label htmlFor={`${id}-from`}>{t('from')}</Label>
            <Input id={`${id}-from`} type="date" value={choices.from} max={choices.to || undefined} aria-describedby={`${id}-range`}
              onChange={(event) => set({ from: event.target.value })} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`${id}-to`}>{t('to')}</Label>
            <Input id={`${id}-to`} type="date" value={choices.to} min={choices.from || undefined} aria-describedby={`${id}-range`}
              onChange={(event) => set({ to: event.target.value })} />
          </div>
        </div>
        <p id={`${id}-range`} className="text-muted-foreground text-xs">{t('rangeHint')}</p>
      </div>
      <div>
        {box('media', t('media'), t('mediaHint', { mb: options.mediaLimitMb }))}
        {options.emailAvailable && box('email', t('email.option'), t('email.hint', { hours: options.linkHours }))}
      </div>
      <Button type="submit" className="min-h-11 w-full sm:min-h-9" disabled={busy}>
        {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}
        {needsPreparing(choices) ? t('prepare') : t('download')}
      </Button>
    </form>
  );
}

export function ChatExportList({ exports, downloading, onDownload }: {
  exports: ChatExport[];
  /** The export being downloaded. */
  downloading: string | null;
  onDownload: (id: string) => void;
}) {
  const t = useTranslations('Inbox.chatExport');
  const format = useFormatter();
  const formatBytes = useFormatBytes();
  if (!exports.length) return null;
  const range = (item: ChatExport) => {
    // Calendar days: shown as they are, whatever the viewer's zone.
    const day = (value: string) => format.dateTime(new Date(`${value}T00:00:00Z`), { dateStyle: 'medium', timeZone: 'UTC' });
    if (item.from && item.to) return t('range.between', { from: day(item.from), to: day(item.to) });
    return item.from ? t('range.from', { from: day(item.from) }) : item.to ? t('range.to', { to: day(item.to) }) : t('range.all');
  };
  return (
    <section aria-label={t('recent')} className="border-border border-t pt-3">
      <h3 className="text-sm font-medium">{t('recent')}</h3>
      <ul aria-live="polite" className="divide-border divide-y">
        {exports.map((item) => (
          <li key={item.id} className="flex items-start justify-between gap-3 py-2.5">
            <div className="min-w-0 space-y-0.5">
              <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
                <span>{t(`formats.${item.format}`)}{item.media ? ` · ${t('withFiles')}` : ''}</span>
                <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_TONE[item.status]}`}>{t(`status.${item.status}`)}</span>
              </p>
              <p className="text-muted-foreground text-xs">
                {range(item)}{item.status === 'ready' && item.byteSize !== null ? ` · ${formatBytes(item.byteSize)}` : ''}
              </p>
              {item.status === 'ready' && (
                <>
                  {item.truncated && <p className="text-muted-foreground text-xs">{t('truncated')}</p>}
                  {!!item.mediaSkipped && <p className="text-muted-foreground text-xs">{t('skipped', { count: item.mediaSkipped })}</p>}
                  {item.expiresAt && (
                    <p className="text-muted-foreground text-xs">
                      {t('expires', { time: format.dateTime(new Date(item.expiresAt), { dateStyle: 'medium', timeStyle: 'short' }) })}
                    </p>
                  )}
                </>
              )}
            </div>
            {item.status === 'ready' && (
              <Button type="button" size="sm" variant="outline" className="shrink-0" disabled={downloading !== null} onClick={() => onDownload(item.id)}>
                {downloading === item.id ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Download className="size-4" aria-hidden />}
                {t('download')}
              </Button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

export function ChatExportDialog({ conversationId, open, onOpenChange }: {
  conversationId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations('Inbox.chatExport');
  const [choices, setChoices] = useState(EMPTY);
  const [options, setOptions] = useState<ChatExportOptions | null>(null);
  const [busy, setBusy] = useState(false);
  const [downloading, setDownloading] = useState<string | null>(null);
  const exports = options?.exports;

  const load = useCallback(async () => {
    try {
      setOptions(await loadChatExports(conversationId));
    } catch {
      // The form works without the list; the next poll or opening asks again.
    }
  }, [conversationId]);
  useEffect(() => {
    if (open) void load();
  }, [open, load]);
  useEffect(() => (open && exports ? pollWhilePending(exports, () => void load()) : undefined), [open, exports, load]);

  const failed = (error: unknown) => toast.error(t(`errors.${chatExportErrorKey(error)}`));
  const submit = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const result = await exportChat(conversationId, choices);
      if (result.kind === 'saved') toast.success(t('saved', { name: result.name }));
      else {
        toast.success(t(result.long ? 'longChat' : 'preparing'));
        await load();
      }
    } catch (error) {
      failed(error);
    } finally {
      setBusy(false);
    }
  };
  const download = async (id: string) => {
    setDownloading(id);
    try {
      toast.success(t('saved', { name: await downloadChatExport(id) }));
    } catch (error) {
      failed(error);
      void load();
    } finally {
      setDownloading(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>
        <ChatExportForm choices={choices} onChange={setChoices} options={options ?? DEFAULTS} busy={busy} onSubmit={() => void submit()} />
        <ChatExportList exports={exports ?? []} downloading={downloading} onDownload={(id) => void download(id)} />
      </DialogContent>
    </Dialog>
  );
}
