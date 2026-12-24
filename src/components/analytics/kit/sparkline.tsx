import { smoothPath } from '@/components/analytics/insights/charts';
import { cn } from '@/lib/utils';

const W = 120, H = 28, PAD = 3;

/** The shape of a figure over the period, without axes: decoration beside the number that says it. */
export function Sparkline({ values, className }: { values: (number | null)[]; className?: string }) {
  const known = values.filter((v): v is number => v != null);
  const box = cn('block h-7 w-full max-w-36', className);
  if (known.length < 2) return <span aria-hidden className={box} />;
  // A lone extreme day must not press the rest flat: the line stops at the top.
  const sorted = [...known].sort((a, b) => a - b);
  const top = Math.max(sorted[Math.ceil(sorted.length * 0.95) - 1] * 1.6, sorted[0], 0.0001);
  const max = Math.min(sorted[sorted.length - 1] || 1, top);
  const points = values.flatMap((v, i): [number, number][] => (v == null ? [] : [[PAD + (i * (W - 2 * PAD)) / (values.length - 1), H - PAD - (Math.min(v, max) / max) * (H - 2 * PAD)]]));
  return (
    <svg aria-hidden viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className={cn(box, 'viz-draw overflow-visible')} style={{ direction: 'ltr' }}>
      <path d={smoothPath(points)} fill="none" stroke="var(--primary)" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}
