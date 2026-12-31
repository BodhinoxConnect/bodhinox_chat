'use client';

// The message a link names (&m=): a copied link, or the alert of a reminder about one message (A04, 197).
import { useState } from 'react';

import type { JumpRequest } from './search-request';

/**
 * The jump to make: a search hit picked later wins, and so does a link followed after a search hit (the alert of a reminder about
 * another message of the open chat). Whether its chat is the open one is asked by jumpRequestFor.
 */
export function useLinkJump(on: boolean, conversationId: string | null, messageId: string | null, hit: JumpRequest | null,
  setHit: (hit: null) => void): JumpRequest | null {
  const [seen, setSeen] = useState(messageId);
  if (seen !== messageId) {
    setSeen(messageId);
    if (messageId) setHit(null);
  }
  return hit ?? (on && conversationId && messageId ? { conversationId, messageId, nonce: 0 } : null);
}

/** Once the thread has the jump, so pressing the same alert again is a new link. The rest of the address stays, and nothing is loaded. */
export function forgetLinkMessage(): void {
  const url = new URL(window.location.href);
  if (!url.searchParams.has('m')) return;
  url.searchParams.delete('m');
  window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
}
