import type { ComponentProps } from 'react';

import { cn } from '@/lib/utils';
import styles from './khaga-icon.module.css';

/** Khaga dressed for the job, drawn over the sun mark (48×48 view box). support: a headset with a boom mic. */
export type KhagaCharacter = 'support';

/** The accessory layer for a character; used by KhagaIcon. */
export function KhagaAccessory({ character }: { character?: KhagaCharacter }) {
  if (character === 'support') {
    return (
      <g data-khaga-character="support">
        {/* A slim graphite headset: band resting on the ring, pill ear pods, a thin boom mic. */}
        <path d="M9.8 24A14.2 14.2 0 0 1 38.2 24" stroke="#2C2C31" strokeWidth="2.1" strokeLinecap="round" />
        <path d="M12.4 16.6A14.2 14.2 0 0 1 21 10.1" stroke="#FFFFFF" strokeOpacity="0.35" strokeWidth="0.6" strokeLinecap="round" />
        <rect x="7.3" y="19.4" width="5" height="9.6" rx="2.5" fill="#2C2C31" />
        <rect x="35.7" y="19.4" width="5" height="9.6" rx="2.5" fill="#2C2C31" />
        <rect x="11.1" y="21.2" width="1.2" height="6" rx="0.6" fill="#F28A24" />
        <rect x="35.7" y="21.2" width="1.2" height="6" rx="0.6" fill="#F28A24" />
        <rect x="8.2" y="20.6" width="1" height="3.4" rx="0.5" fill="#FFFFFF" fillOpacity="0.3" />
        <path d="M9.8 28.6C10.6 33.4 13.8 35.4 18.2 35.4" stroke="#2C2C31" strokeWidth="1.4" strokeLinecap="round" fill="none" />
        <circle cx="19.4" cy="35.4" r="1.9" fill="#2C2C31" />
        <circle cx="19.4" cy="35.4" r="0.7" fill="#F28A24" />
      </g>
    );
  }
  return null;
}

/** Decorative KHAGA mark. Keep activity text alongside it for screen readers. */
export function KhagaIcon({
  className,
  activity = 'idle',
  character,
  ...props
}: ComponentProps<'svg'> & {
  /** still: no movement of its own, for buttons and lists (AiSparkles). */
  activity?: 'idle' | 'searching' | 'thinking' | 'typing' | 'still';
  character?: KhagaCharacter;
}) {
  return (
    <svg viewBox="0 0 48 48" fill="none" aria-hidden={props.role ? undefined : true} focusable="false" {...props}
      data-khaga-activity={activity}
      className={cn('h-6 w-6 shrink-0', styles.icon, styles[activity], className)}>
      <g fill="#F28A24" className={styles.petals}>
        {[0, 45, 90, 135, 180, 225, 270, 315].map((angle) => (
          <path key={angle} transform={`rotate(${angle} 24 24)`}
            d="M24 1C21 4.5 19.8 7 24 10.5C28.2 7 27 4.5 24 1Z" />
        ))}
      </g>
      <circle cx="24" cy="24" r="14.5" fill="#FFFAED" stroke="#D96820" strokeWidth="1.25" />
      <rect x="12.5" y="12.5" width="23" height="23" rx="11" fill="#22221F" />
      <g fill="#FFFAED" className={styles.eyes}>
        <rect x="18" y="19" width="3.5" height="10" rx="1.75" />
        <rect x="26.5" y="19" width="3.5" height="10" rx="1.75" />
      </g>
      <KhagaAccessory character={character} />
    </svg>
  );
}
