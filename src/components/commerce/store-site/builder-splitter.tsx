"use client";

/** The line between two parts of the builder that can be dragged to give one of them more room. The place is kept in this browser. */
import { useCallback, useState } from "react";
import { cn } from "@/lib/utils";

/** A size the owner chose on this computer, within its limits; the usual one when nothing (or nothing sensible) was kept. */
export function useKeptSize(key: string, usual: number, min: number, max: number): [number, (size: number) => void] {
  const limit = useCallback((size: number) => Math.round(Math.min(max, Math.max(min, size))), [min, max]);
  // The builder is only drawn after its data came, in the browser.
  const [size, setSize] = useState(() => {
    try { const kept = Number(localStorage.getItem(key)); return kept ? limit(kept) : usual; } catch { return usual; }
  });
  const set = useCallback((next: number) => {
    const value = limit(next);
    setSize(value);
    try { localStorage.setItem(key, String(value)); } catch { /* a private window keeps nothing */ }
  }, [key, limit]);
  return [size, set];
}

/**
 * `side`: what the dragging makes larger: what is before the line ("before") or after it ("after"). `per`: how much one pixel is, when the
 * size is not in pixels.
 */
export function Splitter({ label, upright, size, usual, min, max, side = "before", per = () => 1, onSize }: {
  label: string; /** Between left and right; else between top and bottom. */ upright?: boolean;
  size: number; usual: number; min: number; max: number; side?: "before" | "after"; per?: (line: HTMLElement) => number; onSize: (size: number) => void;
}) {
  const way = side === "before" ? 1 : -1;
  return (
    <div role="separator" tabIndex={0} aria-label={label} title={label} aria-orientation={upright ? "vertical" : "horizontal"} aria-valuenow={size} aria-valuemin={min} aria-valuemax={max}
      onDoubleClick={() => onSize(usual)}
      onKeyDown={(e) => {
        const step = e.key === (upright ? "ArrowRight" : "ArrowDown") ? 1 : e.key === (upright ? "ArrowLeft" : "ArrowUp") ? -1 : 0;
        if (!step) return;
        e.preventDefault();
        onSize(size + step * way * (max - min) / 20);
      }}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        const line = e.currentTarget, from = upright ? e.clientX : e.clientY, unit = per(line);
        line.setPointerCapture(e.pointerId);
        const move = (now: PointerEvent) => onSize(size + ((upright ? now.clientX : now.clientY) - from) * way * unit);
        const stop = () => { line.removeEventListener("pointermove", move); line.removeEventListener("lostpointercapture", stop); };
        line.addEventListener("pointermove", move);
        line.addEventListener("lostpointercapture", stop);
      }}
      className={cn("group relative z-10 hidden shrink-0 touch-none outline-none lg:block", upright ? "-mx-1 w-2 cursor-col-resize" : "-my-1 h-2 cursor-row-resize")}>
      <span aria-hidden className={cn("absolute bg-border transition-colors group-hover:bg-primary group-focus-visible:bg-primary group-active:bg-primary", upright ? "inset-y-0 left-1 w-px group-hover:w-0.5 group-focus-visible:w-0.5" : "inset-x-0 top-1 h-px group-hover:h-0.5 group-focus-visible:h-0.5")} />
    </div>
  );
}
