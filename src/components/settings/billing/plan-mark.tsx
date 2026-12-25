import { cn } from '@/lib/utils';

/** Petal angles per plan: the flower opens further with every plan. Outer petals come first, so they sit behind. */
const PETALS: Record<string, number[]> = {
  free: [0],
  basic: [-32, 32, 0],
  pro: [-58, 58, -29, 29, 0],
  scale: [-80, 80, -53, 53, -27, 27, 0],
  enterprise: [0, 45, 90, 135, 180, 225, 270, 315],
};

/** One petal from the flower's heart (0,0) up. */
const PETAL = 'M0 0C-9 -8 -9 -19 0 -28C9 -19 9 -8 0 0Z';

/** The plan's own mark: a lotus in the accent colour, from a bud (Free) to full bloom (Enterprise). */
export function PlanMark({ plan, className }: { plan: string | null | undefined; className?: string }) {
  const bloom = plan === 'enterprise';
  // A plan with a name of its own (made for one workspace) shows the middle flower.
  const petals = PETALS[plan ?? ''] ?? PETALS.pro;
  return (
    <span aria-hidden className={cn('grid size-20 shrink-0 place-items-center rounded-2xl bg-primary/10 text-primary', className)}>
      <svg viewBox={bloom ? '-30 -30 60 60' : '-30 -44 60 60'} className="size-[72%]" data-plan-mark={plan ?? undefined}>
        {petals.map((angle) => (
          <path key={angle} d={PETAL} transform={`rotate(${angle})`} fill="currentColor" fillOpacity={0.22} stroke="currentColor" strokeWidth={1.75} strokeLinejoin="round" />
        ))}
        {bloom ? <circle r={4.5} fill="currentColor" /> : null}
      </svg>
    </span>
  );
}
