import { cn } from '@/lib/utils';
import styles from './khaga-icon.module.css';

/**
 * Khaga dressed for the job, drawn over the sun mark (48×48 view box):
 * - support: a headset with a boom mic (Khaga Support, the staff support inbox)
 * - business: a white collar and a blue tie (the AI agents, autopilot, replies Khaga sends)
 * - analyst: round gold glasses (lead assessment, contact insights)
 * - creator: a pencil and a sparkle (writing campaigns, building flows)
 */
export type KhagaCharacter = 'support' | 'business' | 'analyst' | 'creator';

/** The accessory layer for a character; shared by KhagaIcon and the 3D launcher sun. */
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
  if (character === 'business') {
    return (
      <g data-khaga-character="business">
        {/* White collar points and a blue tie under the face. */}
        <path d="M17.2 36.6 24 38.6 21.4 43.4Z" fill="#FFFFFF" stroke="#D5D5DC" strokeWidth="0.6" strokeLinejoin="round" />
        <path d="M30.8 36.6 24 38.6 26.6 43.4Z" fill="#FFFFFF" stroke="#D5D5DC" strokeWidth="0.6" strokeLinejoin="round" />
        <path d="M22.2 38.2h3.6l-0.6 2.6h-2.4Z" fill="#0A6CDB" />
        <path d="M22.6 40.6h2.8l1.6 5.4L24 48l-3-2Z" fill="#0A84FF" />
        <path d="M23.2 41.4 24.4 46.2" stroke="#FFFFFF" strokeOpacity="0.45" strokeWidth="0.7" strokeLinecap="round" />
      </g>
    );
  }
  if (character === 'analyst') {
    return (
      <g data-khaga-character="analyst" fill="none">
        {/* Round gold glasses over the eyes, with a glint. */}
        <circle cx="19.9" cy="24" r="4.4" stroke="#F5B544" strokeWidth="1.5" fill="#FFFFFF" fillOpacity="0.08" />
        <circle cx="28.1" cy="24" r="4.4" stroke="#F5B544" strokeWidth="1.5" fill="#FFFFFF" fillOpacity="0.08" />
        <path d="M23.4 23.2Q24 22.4 24.6 23.2" stroke="#F5B544" strokeWidth="1.3" strokeLinecap="round" />
        <path d="M15.6 23.2 12.4 21.8M32.4 23.2 35.6 21.8" stroke="#F5B544" strokeWidth="1.3" strokeLinecap="round" />
        <path d="M17.6 21.6Q18.6 20.6 19.8 20.6" stroke="#FFFFFF" strokeOpacity="0.7" strokeWidth="0.8" strokeLinecap="round" />
      </g>
    );
  }
  if (character === 'creator') {
    return (
      <g data-khaga-character="creator">
        {/* A pencil at the lower right and a sparkle at the upper right. */}
        <g transform="rotate(45 38 38)">
          <rect x="35.6" y="27" width="4.8" height="15" rx="0.8" fill="#FFC83D" />
          <rect x="37.8" y="27" width="2.6" height="15" rx="0.6" fill="#F2A800" />
          <rect x="35.6" y="25" width="4.8" height="2.8" rx="0.8" fill="#FF7A9A" />
          <rect x="35.6" y="27.4" width="4.8" height="1.2" fill="#C9CBD3" />
          <path d="M35.6 42h4.8L38 46.6Z" fill="#F7D9A8" />
          <path d="M37.2 45 38 46.6 38.8 45Z" fill="#26262B" />
        </g>
        <path d="M40.5 4.5 41.6 7.6 44.7 8.7 41.6 9.8 40.5 12.9 39.4 9.8 36.3 8.7 39.4 7.6Z" fill="#A78BFA" stroke="#FFFFFF" strokeWidth="0.6" strokeLinejoin="round" />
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
}: {
  className?: string;
  activity?: 'idle' | 'searching' | 'thinking' | 'typing';
  character?: KhagaCharacter;
}) {
  return (
    <svg viewBox="0 0 48 48" fill="none" aria-hidden="true" focusable="false"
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
