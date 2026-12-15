'use client';

import { useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { ChevronsLeftRight } from 'lucide-react';

/**
 * Two pictures of the same size on top of each other with a line to drag between them. The whole picture can be dragged
 * (up and down still scrolls the page); by keyboard it is an ordinary slider, moved with the arrow keys.
 */
export function BeforeAfter({ before, after, labels }: {
  before: ReactNode; after: ReactNode; labels: { compare: string; before: string; after: string };
}) {
  const box = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState(50);
  const follow = (event: PointerEvent) => {
    const rect = box.current?.getBoundingClientRect();
    if (rect?.width) setAt(Math.round(Math.min(100, Math.max(0, ((event.clientX - rect.left) / rect.width) * 100))));
  };
  const tag = 'absolute bottom-3 rounded-full bg-black/70 px-3 py-1 text-xs font-semibold text-white';
  return (
    <div ref={box} className="relative cursor-ew-resize touch-pan-y select-none overflow-hidden [&_img]:pointer-events-none"
      onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); follow(e); }}
      onPointerMove={(e) => { if (e.currentTarget.hasPointerCapture(e.pointerId)) follow(e); }}>
      {after}
      <span className={`${tag} right-3`}>{labels.after}</span>
      <div className="absolute inset-0" style={{ clipPath: `inset(0 ${100 - at}% 0 0)` }}>
        {before}
        <span className={`${tag} left-3`}>{labels.before}</span>
      </div>
      <input type="range" min={0} max={100} step={5} value={at} onChange={(e) => setAt(Number(e.target.value))}
        aria-label={labels.compare} aria-valuetext={`${labels.before} ${at}%, ${labels.after} ${100 - at}%`}
        className="peer pointer-events-none absolute inset-0 size-full opacity-0" />
      <span aria-hidden style={{ left: `${at}%` }}
        className="pointer-events-none absolute inset-y-0 w-0.5 -translate-x-1/2 bg-white shadow-[0_0_6px_rgba(0,0,0,0.5)] peer-focus-visible:[&>span]:ring-4 peer-focus-visible:[&>span]:ring-black">
        <span className="absolute left-1/2 top-1/2 grid size-11 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full bg-white text-black shadow-lg">
          <ChevronsLeftRight className="size-5" />
        </span>
      </span>
    </div>
  );
}
