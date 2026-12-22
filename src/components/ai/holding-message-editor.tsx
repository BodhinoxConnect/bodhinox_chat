'use client';

// The workspace's holding message (AI page > Features and Settings > AI assistant): sent once when the AI
// or a flow cannot continue and the chat goes to the team. Empty uses the standard message in the
// workspace language (shown as the placeholder). Same rules as the API (holding-message-rules.ts).

import { useId, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Loader2 } from 'lucide-react';
import { GROUP_SURFACE, ROW_HAIRLINE } from '@/components/ai/kit/page-kit';
import { Button } from '@/components/ui/button';
import { groupedControl } from '@/components/ui/grouped-list';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { HOLDING_MESSAGE_MAX_CHARS, parseHoldingMessage } from '@/lib/ai/holding-message-rules';
import { cn } from '@/lib/utils';

export interface HoldingMessageEditorProps {
  /** The stored custom message, or null for the standard one. */
  value: string | null;
  /** The standard message in the workspace language. */
  defaultText: string;
  busy: boolean;
  onSave: (value: string | null) => Promise<boolean>;
}

export function HoldingMessageEditor({ value, defaultText, busy, onSave }: HoldingMessageEditorProps) {
  const t = useTranslations('AiStudio.holding');
  const id = useId();
  const [text, setText] = useState(value ?? '');
  // A newly saved value (or reset) replaces the draft (React's "adjust state when a prop changes").
  const [synced, setSynced] = useState(value);
  if (synced !== value) {
    setSynced(value);
    setText(value ?? '');
  }

  const parsed = parseHoldingMessage(text);
  const unchanged = parsed.ok && parsed.value === value;
  const count = [...text.replace(/\r\n/g, '\n').trim()].length;
  const error = parsed.ok ? null : parsed.error === 'too_long' ? t('errors.too_long', { max: HOLDING_MESSAGE_MAX_CHARS }) : t('errors.content');

  return (
    <section className="flex flex-col gap-1.5" aria-labelledby={`${id}-title`}>
      <div className="px-4">
        <h2 id={`${id}-title`} className="text-headline">{t('title')}</h2>
        <p className="mt-0.5 text-subhead text-muted-foreground">{t('hint')}</p>
      </div>
      <div className={cn(GROUP_SURFACE, 'overflow-hidden')}>
        <div className="space-y-1 px-4 py-2.5">
          <Label htmlFor={`${id}-text`}>{t('label')}</Label>
          <Textarea id={`${id}-text`} rows={3} value={text} placeholder={defaultText} maxLength={HOLDING_MESSAGE_MAX_CHARS}
            className={cn(groupedControl, '-mx-2 w-[calc(100%+1rem)] resize-none px-2 md:text-[15px]')}
            aria-invalid={error ? true : undefined} aria-describedby={`${id}-help`}
            onChange={(e) => setText(e.target.value)} />
          <p id={`${id}-help`} className="text-footnote text-muted-foreground">
            {error ? <span role="alert" className="text-destructive">{error}</span> : t('emptyHint')}
          </p>
        </div>
        <div className={cn(ROW_HAIRLINE, 'flex flex-wrap items-center justify-between gap-2 px-4 py-2.5')}>
          <span className="text-footnote text-muted-foreground tabular-nums">{t('counter', { count, max: HOLDING_MESSAGE_MAX_CHARS })}</span>
          <div className="flex flex-wrap items-center justify-end gap-2">
            {value !== null && (
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => void onSave(null)}>{t('reset')}</Button>
            )}
            <Button size="sm" disabled={busy || unchanged || !parsed.ok} onClick={() => { if (parsed.ok) void onSave(parsed.value); }}>
              {busy && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
              {t('save')}
            </Button>
          </div>
        </div>
      </div>
    </section>
  );
}
