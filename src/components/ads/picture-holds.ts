'use client';

// A picture chosen or made here is shown from a blob: address, which keeps the whole file in memory until it is
// released. The ad card and the Add ad window can show the same one, so each holds what it shows and the address is
// released once nobody does.

import { useEffect } from 'react';

const holds = new Map<string, number>();

/** Holds the addresses until the returned function is called. Only blob: addresses need it; others are ignored. */
export function holdPictures(urls: readonly string[]): () => void {
  const held = urls.filter((url) => url.startsWith('blob:'));
  for (const url of held) holds.set(url, (holds.get(url) ?? 0) + 1);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    for (const url of held) {
      holds.set(url, holds.get(url)! - 1);
      // Checked a moment later: React lets go before it takes hold again.
      setTimeout(() => {
        if (holds.get(url) !== 0) return;
        holds.delete(url);
        URL.revokeObjectURL(url);
      }, 0);
    }
  };
}

/** Holds the pictures a component keeps, until they are replaced or it goes away. */
export function useHeldPictures(pictures: readonly ({ preview: string } | null | undefined)[]): void {
  const key = pictures.flatMap((picture) => (picture?.preview.startsWith('blob:') ? [picture.preview] : [])).join('\n');
  useEffect(() => (key ? holdPictures(key.split('\n')) : undefined), [key]);
}
