'use client';

// The workspace's holding message (AI page > Features and Settings > AI assistant): sent once when the AI
// or a flow cannot continue and the chat goes to the team. Empty uses the standard message in the
// workspace language (shown as the placeholder). Same rules as the API (holding-message-rules.ts).

import { useId, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { HOLDING_MESSAGE_MAX_CHARS, parseHoldingMessage } from '@/lib/ai/holding-message-rules';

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
    <section className="space-y-3 rounded-xl border border-border bg-card p-4" aria-labelledby={`${id}-title`}>
      <div className="space-y-1">
        <h2 id={`${id}-title`} className="text-base font-semibold">{t('title')}</h2>
        <p className="text-[13px] text-muted-foreground">{t('hint')}</p>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={`${id}-text`}>{t('label')}</Label>
        <Textarea id={`${id}-text`} rows={3} value={text} placeholder={defaultText} maxLength={HOLDING_MESSAGE_MAX_CHARS}
          aria-invalid={error ? true : undefined} aria-describedby={`${id}-help`}
          onChange={(e) => setText(e.target.value)} />
        <div id={`${id}-help`} className="flex items-start justify-between gap-3 text-xs text-muted-foreground">
          {error ? <span role="alert" className="text-destructive">{error}</span> : <span>{t('emptyHint')}</span>}
          <span className="shrink-0 tabular-nums">{t('counter', { count, max: HOLDING_MESSAGE_MAX_CHARS })}</span>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" disabled={busy || unchanged || !parsed.ok} onClick={() => { if (parsed.ok) void onSave(parsed.value); }}>
          {busy && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
          {t('save')}
        </Button>
        {value !== null && (
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void onSave(null)}>{t('reset')}</Button>
        )}
      </div>
    </section>
  );
}
