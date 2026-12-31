'use client';

import { useEffect } from 'react';

/**
 * Puts "(3) " before the page title and keeps it there when the page changes its title ("99+" at most; 0: nothing).
 * Returns the undo: it takes off only a number this call wrote, so a page's own "(2) ..." stays.
 */
export function showUnreadInTitle(count: number, doc: Document = document): () => void {
  if (count <= 0) return () => undefined;
  const prefix = `(${count > 99 ? '99+' : count}) `;
  let base = '';
  let mine: string | null = null;
  // Our own write calls this once more and stops at the first line, so it cannot loop. Without a title there is nothing
  // to mark, and writing one would add a second <title> beside the one Next.js is about to add.
  const apply = () => {
    if (!doc.title || doc.title === mine) return;
    base = doc.title;
    doc.title = prefix + base;
    mine = doc.title;
  };
  apply();
  const observer = new MutationObserver(apply);
  observer.observe(doc.head, { childList: true, characterData: true, subtree: true });
  return () => {
    observer.disconnect();
    if (doc.title === mine) doc.title = base;
  };
}

/** The unread number of the bell on the browser tab (A03, 222). */
export function useTabUnread(count: number): void {
  useEffect(() => showUnreadInTitle(count), [count]);
}
