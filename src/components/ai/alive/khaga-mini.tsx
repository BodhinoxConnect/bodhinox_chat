import { KhagaSun3D } from '@/components/support/khaga-sun-3d';
import { cn } from '@/lib/utils';
import styles from './khaga-alive.module.css';

/** The 3D Khaga, small, for rows and headers. Decorative. */
export function KhagaMini({ state = 'idle', order = 0, className }: {
  state?: 'asleep' | 'idle' | 'thinking';
  /** Its place in the list, so neighbours do not blink together. */
  order?: number;
  className?: string;
}) {
  return (
    <span aria-hidden data-khaga-mini data-state={state} className={cn(styles.mini, className)}
      style={{ '--khaga-offset': `${-(order * 1.7) % 5}s` } as React.CSSProperties}>
      <KhagaSun3D headset={false} className="size-full" />
    </span>
  );
}
