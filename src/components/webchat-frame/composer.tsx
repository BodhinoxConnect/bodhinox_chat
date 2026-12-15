'use client';

/**
 * The message box: Enter sends, Shift+Enter adds a line, text over the limit cannot be sent. The
 * hidden `website` field is a honeypot for bots; people never see or fill it.
 */
import { forwardRef, useEffect, useRef, useState } from 'react';
import { SendHorizontal } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';

export interface ComposerProps { maxLength: number; disabled?: boolean; onSend(text: string, website: string): void }

export const Composer = forwardRef<HTMLTextAreaElement, ComposerProps>(function Composer({ maxLength, disabled, onSend }, ref) {
  const t = useTranslations('WebchatWidget');
  const [text, setText] = useState('');
  const [website, setWebsite] = useState('');
  const form = useRef<HTMLFormElement>(null);
  // Text typed on a slow connection before React took over the server-rendered box is kept.
  useEffect(() => {
    const typed = form.current?.querySelector('textarea')?.value;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (typed) setText(typed);
  }, []);
  const length = text.length;
  const tooLong = length > maxLength;
  const canSend = !disabled && text.trim().length > 0 && !tooLong;

  const submit = () => {
    if (!canSend) return;
    onSend(text.trim(), website);
    setText('');
  };

  return (
    <form ref={form} className="border-t border-border px-3 pt-2 pb-3" onSubmit={(event) => { event.preventDefault(); submit(); }}>
      <label htmlFor="webchat-composer" className="sr-only">{t('composerLabel')}</label>
      <div className="flex items-end gap-2">
        <Textarea id="webchat-composer" ref={ref} rows={1} value={text} placeholder={t('placeholder')}
          aria-invalid={tooLong || undefined} aria-describedby={tooLong ? 'webchat-too-long' : undefined}
          className="max-h-32 min-h-10 resize-none rounded-2xl text-[15px]"
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); submit(); }
          }} />
        <Button type="submit" size="icon" aria-label={t('send')} disabled={!canSend} data-testid="webchat-send">
          <SendHorizontal className="size-4" aria-hidden />
        </Button>
      </div>
      <input type="text" name="website" value={website} onChange={(event) => setWebsite(event.target.value)}
        tabIndex={-1} autoComplete="off" aria-hidden="true" className="absolute -left-[9999px] h-px w-px opacity-0" />
      {length > maxLength * 0.9 && (
        <p className={tooLong ? 'mt-1 text-xs text-destructive' : 'mt-1 text-xs text-muted-foreground'} id="webchat-too-long" aria-live="polite">
          {tooLong ? t('tooLong', { max: maxLength }) : `${length}/${maxLength}`}
        </p>
      )}
    </form>
  );
});
