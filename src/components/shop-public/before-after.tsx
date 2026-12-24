'use client';

import { useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { ChevronsLeftRight, ChevronsUpDown } from 'lucide-react';

/**
 * Two pictures of the same size on top of each other with a line to drag between them. The whole picture can be dragged
 * (up and down still scrolls the page); by keyboard it is an ordinary slider, moved with the arrow keys. `upDown`: the line lies flat
 * and goes up and down; a finger then moves it by its handle alone, so the page still scrolls over the pictures.
 */
export function BeforeAfter({ before, after, labels, labelsAt, upDown = false, bar }: {
  before: ReactNode; after: ReactNode; labels: { compare: string; before: string; after: string; /** They are the owner's own words, which can be long. */ own?: boolean };
  /** Where the words on the pictures stand; one over and one under a flat line. */
  labelsAt?: 'top' | 'bottom' | 'none' | null; upDown?: boolean; /** The colors of the line and its handle. */ bar?: { background: string; color: string };
}) {
  const box = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState(50);
  const follow = (event: PointerEvent) => {
    const rect = box.current?.getBoundingClientRect();
    if (rect?.width) setAt(Math.round(Math.min(100, Math.max(0, (upDown ? (event.clientY - rect.top) / rect.height : (event.clientX - rect.left) / rect.width) * 100))));
  };
  const tag = `rounded-full bg-black/70 px-3 py-1 text-xs font-semibold text-white${labels.own ? ` rounded-2xl! [overflow-wrap:anywhere] ${upDown ? 'max-w-[85%]' : 'max-w-[45%]'}` : ''}`, named = labelsAt !== 'none';
  const edge = (over: boolean) => (over ? 'absolute top-3' : 'absolute bottom-3'), top = labelsAt === 'top';
  const Sign = upDown ? ChevronsUpDown : ChevronsLeftRight;
  return (
    <div ref={box} className={`relative ${upDown ? 'cursor-ns-resize' : 'cursor-ew-resize'} touch-pan-y select-none overflow-hidden [&_img]:pointer-events-none`}
      onPointerDown={(e) => { if (upDown && e.pointerType !== 'mouse' && !(e.target as HTMLElement).closest('[data-handle]')) return; e.currentTarget.setPointerCapture(e.pointerId); follow(e); }}
      onPointerMove={(e) => { if (e.currentTarget.hasPointerCapture(e.pointerId)) follow(e); }}>
      {after}
      {named && <span className={`${edge(top && !upDown)} ${tag} ${upDown ? 'left-3' : 'right-3'}`}>{labels.after}</span>}
      <div className="absolute inset-0" style={{ clipPath: upDown ? `inset(0 0 ${100 - at}% 0)` : `inset(0 ${100 - at}% 0 0)` }}>
        {before}
        {named && <span className={`${edge(top || upDown)} ${tag} left-3`}>{labels.before}</span>}
      </div>
      {/* The arrow up moves a flat line up. */}
      <input type="range" min={0} max={100} step={5} value={upDown ? 100 - at : at} onChange={(e) => setAt(upDown ? 100 - Number(e.target.value) : Number(e.target.value))} aria-orientation={upDown ? 'vertical' : undefined}
        aria-label={labels.compare} aria-valuetext={`${labels.before} ${at}%, ${labels.after} ${100 - at}%`}
        className="peer pointer-events-none absolute inset-0 size-full opacity-0" />
      <span aria-hidden style={{ ...(upDown ? { top: `${at}%` } : { left: `${at}%` }), ...(bar && { background: bar.background }) }}
        className={`pointer-events-none absolute ${upDown ? 'inset-x-0 h-0.5 -translate-y-1/2' : 'inset-y-0 w-0.5 -translate-x-1/2'} bg-white shadow-[0_0_6px_rgba(0,0,0,0.5)] peer-focus-visible:[&>span]:ring-4 peer-focus-visible:[&>span]:ring-black`}>
        <span data-handle={upDown || undefined} style={bar} className={`absolute left-1/2 top-1/2 grid size-11 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full bg-white text-black shadow-lg${upDown ? ' pointer-events-auto touch-none' : ''}`}>
          <Sign className="size-5" />
        </span>
      </span>
    </div>
  );
}
