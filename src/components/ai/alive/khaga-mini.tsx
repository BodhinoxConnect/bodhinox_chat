import { cn } from '@/lib/utils';
import type { AgentRole } from '@/components/ai/agents/agent-view';
import { KhagaSun } from './khaga-sun';
import styles from './khaga-alive.module.css';

/** A small living Khaga in CSS only, for rows and headers: the logo's sun, each role with its own light. Decorative. */
export function KhagaMini({ role = 'general', state = 'idle', order = 0, className }: {
  role?: AgentRole;
  state?: 'asleep' | 'idle' | 'thinking';
  /** Its place in the list, so neighbours do not blink together. */
  order?: number;
  className?: string;
}) {
  return (
    <span aria-hidden data-role={role} data-state={state} className={cn(styles.mini, className)}
      style={{ '--khaga-offset': `${-(order * 1.7) % 11}s` } as React.CSSProperties}>
      <span className={styles.miniBall}><span className={styles.miniLight} /></span>
      <KhagaSun />
      <span className={styles.miniEyes}><i /><i /></span>
    </span>
  );
}
