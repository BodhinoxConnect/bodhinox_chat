'use client';

// The workspace's Facebook Pages (v2.3-f) for the inbox and settings: GET /api/messenger/pages (any member, never a
// token), asked only while Messenger is in use. Like useInstagramAccounts: mounted components share one request for
// 30 seconds, and disconnected Pages are included, because their chats stay listed. Asked again when the window gets the focus:
// a chat of a broken Page is read-only, until an admin has reconnected it.

import { useEffect, useState } from 'react';
import { useAuth } from '@/hooks/use-auth';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { authFetch } from '@/lib/auth/client';

export interface MessengerPageOption {
  /** messenger_pages.id, as in conversations.messenger_page_id. */
  id: string;
  /** The Page's name, else its Facebook id. */
  label: string;
  status: string;
}

const SHARE_MS = 30_000;
const NONE: MessengerPageOption[] = [];
let cached: { accountId: string; at: number; pages: Promise<MessengerPageOption[]> } | null = null;

export function toPageOptions(json: unknown): MessengerPageOption[] {
  const pages = (json as { pages?: { id: string; pageId: string; name: string | null; status: string }[] } | null)?.pages;
  return Array.isArray(pages) ? pages.map((page) => ({ id: page.id, label: page.name || page.pageId, status: page.status })) : NONE;
}

/** After a change in Settings: the inbox must not go by the old state. */
export function forgetMessengerPages(): void {
  cached = null;
}

function load(accountId: string): Promise<MessengerPageOption[]> {
  if (cached?.accountId !== accountId || Date.now() - cached.at > SHARE_MS) {
    cached = { accountId, at: Date.now(), pages: authFetch('/api/messenger/pages', { cache: 'no-store' })
      .then(async (res) => (res.ok ? toPageOptions(await res.json()) : NONE))
      .catch(() => NONE) };
  }
  return cached.pages;
}

/** Empty while loading, while Messenger is not in use and on failure. */
export function useMessengerPages(): MessengerPageOption[] {
  const { accountId } = useAuth();
  const inUse = useWorkspaceChannels().data?.messenger?.inUse === true;
  const [loaded, setLoaded] = useState<{ accountId: string; pages: MessengerPageOption[] } | null>(null);
  useEffect(() => {
    if (!accountId || !inUse) return;
    let live = true;
    const ask = () => void load(accountId).then((pages) => {
      // A read that failed (NONE itself) leaves what is known.
      if (live && pages !== NONE) setLoaded({ accountId, pages });
    });
    ask();
    window.addEventListener('focus', ask);
    return () => {
      live = false;
      window.removeEventListener('focus', ask);
    };
  }, [accountId, inUse]);
  return inUse && loaded?.accountId === accountId ? loaded.pages : NONE;
}
