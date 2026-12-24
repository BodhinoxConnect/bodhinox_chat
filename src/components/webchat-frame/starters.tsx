'use client';

/** Up to four starter questions on an empty chat (v1.2-w5): a tap sends the question as a message. */
import { useTranslations } from 'next-intl';

export function Starters({ items, onPick, label }: { items: string[]; onPick(text: string): void; /** v1.5-i: e.g. "Suggested replies". */ label?: string }) {
  const t = useTranslations('WebchatWidget');
  return (
    <ul aria-label={label ?? t('startersLabel')} className="flex flex-col items-end gap-2 px-4 pb-3" data-testid="webchat-starters">
      {items.map((text, index) => (
        <li key={index} className="max-w-full">
          <button type="button" onClick={() => onPick(text)}
            className="min-h-10 max-w-full rounded-2xl border border-border bg-background px-3.5 py-2 text-left text-[15px] leading-snug break-words text-foreground hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
            {text}
          </button>
        </li>
      ))}
    </ul>
  );
}
