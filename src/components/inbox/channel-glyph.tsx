import { cn } from '@/lib/utils';
import type { ConversationChannel } from '@/types';

/**
 * The channel as a small brand-coloured badge with its glyph: a speech bubble with a
 * handset on WhatsApp green, a camera outline on the Instagram gradient, a globe on
 * sky blue for website chat. Drawn here
 * (not an icon font) so it stays crisp from 12px up. Decorative: pair it with text or
 * an aria-label where the channel matters.
 */
export function ChannelGlyph({
  channel,
  className,
  title,
}: {
  channel: ConversationChannel;
  className?: string;
  title?: string;
}) {
  const instagram = channel === 'instagram';
  const webchat = channel === 'webchat';
  return (
    <span
      aria-hidden={title ? undefined : true}
      role={title ? 'img' : undefined}
      aria-label={title}
      title={title}
      data-channel-glyph={channel}
      className={cn(
        'inline-flex size-4 shrink-0 items-center justify-center rounded-full text-white',
        instagram ? 'bg-[linear-gradient(45deg,#f9a03f,#d6338a_55%,#7b3fe4)]' : webchat ? 'bg-sky-600' : 'bg-[#25D366]',
        className
      )}
    >
      {webchat ? (
        // Website chat (v1.2-w3): a globe.
        <svg viewBox="0 0 24 24" className="size-[70%]" fill="none" stroke="currentColor" strokeWidth={2}>
          <circle cx="12" cy="12" r="8.5" />
          <path d="M3.5 12h17M12 3.5c2.4 2.4 3.6 5.2 3.6 8.5s-1.2 6.1-3.6 8.5c-2.4-2.4-3.6-5.2-3.6-8.5s1.2-6.1 3.6-8.5Z" strokeLinejoin="round" />
        </svg>
      ) : instagram ? (
        <svg viewBox="0 0 24 24" className="size-[68%]" fill="none" stroke="currentColor" strokeWidth={2.4}>
          <rect x="3.5" y="3.5" width="17" height="17" rx="5" />
          <circle cx="12" cy="12" r="4" />
          <circle cx="17.3" cy="6.7" r="1.1" fill="currentColor" stroke="none" />
        </svg>
      ) : (
        <svg viewBox="0 0 24 24" className="size-[72%]" fill="none">
          <path
            d="M12 3.2a8.8 8.8 0 0 0-7.55 13.3L3.3 20.7l4.35-1.12A8.8 8.8 0 1 0 12 3.2Z"
            stroke="currentColor"
            strokeWidth={2}
            strokeLinejoin="round"
          />
          <path
            d="M9.1 7.9c.2-.4.45-.42.68-.42h.5c.18 0 .4.02.52.36l.68 1.62c.08.2.04.42-.1.6l-.5.6c-.12.14-.14.32-.04.5a6.6 6.6 0 0 0 2.4 2.36c.18.1.38.08.5-.04l.62-.62c.18-.18.4-.22.6-.12l1.6.7c.28.12.4.3.4.52v.42c0 .3-.12.6-.4.8-.6.42-1.42.62-2.24.42-1.72-.42-3.58-2-4.6-3.6-.62-1-.82-2.2-.42-3.12Z"
            fill="currentColor"
          />
        </svg>
      )}
    </span>
  );
}
