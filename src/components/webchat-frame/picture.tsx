'use client';

import { useState, type ReactNode } from 'react';

/** A picture of the widget's look; when it cannot load (deleted, or the widget is switched off) `fallback` shows instead. */
export function Picture({ src, size, className, testId, fallback = null }:
  { src: string; size: number; className?: string; testId?: string; fallback?: ReactNode }) {
  const [failed, setFailed] = useState<string | null>(null);
  if (failed === src) return fallback;
  return (
    // eslint-disable-next-line @next/next/no-img-element -- a small picture the app serves itself
    <img src={src} alt="" width={size} height={size} className={className} data-testid={testId} onError={() => setFailed(src)}
      // In the server-rendered frame the error can come before React listens for it.
      ref={(el) => { if (el?.complete && el.naturalWidth === 0) setFailed(src); }} />
  );
}
