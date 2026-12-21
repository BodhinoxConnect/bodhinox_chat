import { useId } from 'react';
import styles from './khaga-alive.module.css';

/** Where a petal grows from in the 48 by 48 drawing: petals stretch away from here. */
export const PETAL_BASE = 10.5;

/** The logo's sun (khaga-icon.tsx) without its face: eight flame petals and the cream ring. */
export function KhagaSun() {
  const id = useId();
  return (
    <svg viewBox="0 0 48 48" fill="none" aria-hidden focusable="false" className={styles.sun}>
      {/* The logo orange, warmer where a petal leaves the ring and sunlit at its tip. */}
      <defs>
        <linearGradient id={id} gradientUnits="userSpaceOnUse" x1="24" y1="11" x2="24" y2="1">
          <stop stopColor="#E8741C" /><stop offset=".45" stopColor="#F28A24" /><stop offset="1" stopColor="#FFC46B" />
        </linearGradient>
      </defs>
      <g fill={`url(#${id})`} className={styles.petals}>
        {Array.from({ length: 8 }, (_, i) => (
          <path key={i} transform={`rotate(${i * 45} 24 24)`} d="M24 1C21 4.5 19.8 7 24 10.5C28.2 7 27 4.5 24 1Z" />
        ))}
      </g>
      <circle cx="24" cy="24" r="13.2" stroke="#FFFAED" strokeWidth="2.6" />
      <circle cx="24" cy="24" r="14.5" stroke="#D96820" strokeWidth="1.25" />
    </svg>
  );
}
