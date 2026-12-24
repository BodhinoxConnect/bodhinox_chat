'use client';

// Still pictures of the 3D Khaga (khaga-3d.ts) for the agent cards: awake, glad (shown while the card is pointed
// at) and asleep. They are drawn once for the whole page and kept, so many agents cost no more than one.

import { useEffect, useState } from 'react';
import { cn } from '@/lib/utils';
import { createKhaga3D, PETALS, type KhagaPose } from './khaga-3d';
import { KhagaMini } from './khaga-mini';
import styles from './khaga-alive.module.css';

type Pictures = Record<'awake' | 'glad' | 'asleep', string>;

const pose = (over: Partial<KhagaPose>, petal: Partial<KhagaPose['petals'][number]>, eye: { w: number; h: number; bend: number }): KhagaPose => ({
  yaw: -0.24, pitch: 0.1, roll: -0.05, y: 0, scale: 1, squash: 1, crown: 0.16, wake: 1, lookX: -0.5, lookY: 0,
  petals: Array.from({ length: PETALS }, () => ({ open: 0.08, curl: 0.16, length: 1, sway: 0, lit: 0, ...petal })), eyes: [eye, eye], ...over,
});

let drawn: Pictures | null | undefined;
/** undefined until asked for; null where WebGL 2 is missing. */
function pictures(): Pictures | null {
  if (drawn !== undefined) return drawn;
  const body = createKhaga3D(document.createElement('div'), () => undefined);
  if (!body) return (drawn = null);
  const shot = (p: KhagaPose) => { body.draw(p, 256); return body.canvas.toDataURL('image/webp', 0.92); };
  drawn = {
    awake: shot(pose({}, {}, { w: 1.8, h: 5, bend: 0 })),
    glad: shot(pose({ yaw: 0.12, pitch: 0, roll: 0.08, y: 0.06, crown: 0.4 }, { open: -0.1, length: 1.05 }, { w: 2.5, h: 0.85, bend: -0.24 })),
    asleep: shot(pose({ yaw: 0.06, pitch: 0.28, roll: 0.1, wake: 0, scale: 0.93 }, { open: 1.05, curl: 0.78, length: 0.9 }, { w: 2.3, h: 0.62, bend: 0.2 })),
  };
  body.destroy();
  return drawn;
}

/** Decorative. Put it inside a `group/agent` element to have it cheer up on hover. */
export function KhagaPortrait({ state, order = 0, className }: { state: 'asleep' | 'idle' | 'thinking'; order?: number; className?: string }) {
  const [shots, setShots] = useState<Pictures | null | undefined>(drawn);
  useEffect(() => {
    const frame = requestAnimationFrame(() => setShots(pictures()));
    return () => cancelAnimationFrame(frame);
  }, []);
  if (shots === null) return <KhagaMini state={state} order={order} className={className} />;
  const asleep = state === 'asleep';
  const face = 'absolute inset-0 size-full transition-opacity duration-300';
  return (
    <span aria-hidden data-state={state} className={cn(styles.portrait, className)} style={{ '--khaga-offset': `${-(order * 1.7) % 6}s` } as React.CSSProperties}>
      {shots && (
        <span className={styles.float}>
          {/* eslint-disable @next/next/no-img-element -- data URLs drawn in the browser */}
          <img alt="" src={shots.asleep} className={cn(face, !asleep && 'opacity-0')} />
          <img alt="" src={shots.awake} className={cn(face, asleep ? 'opacity-0' : 'group-hover/agent:opacity-0')} />
          <img alt="" src={shots.glad} className={cn(face, 'opacity-0', !asleep && 'group-hover/agent:opacity-100')} />
          {/* eslint-enable @next/next/no-img-element */}
        </span>
      )}
    </span>
  );
}
