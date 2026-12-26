'use client';

import { useEffect, useSyncExternalStore } from 'react';
import { useAuth } from '@/hooks/use-auth';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { authFetch } from '@/lib/auth/client';

/**
 * The name customers see above the signed-in member's WhatsApp texts (A03, 235; GET and PUT
 * /api/account/preferences/customer-name), one copy for the profile, the composer and the chat preview. Nothing is asked
 * while the channel state has no `teamTools`. The server decides again at every send.
 */
export interface CustomerNameAnswer {
  customer_name: string | null;
  fallback_name: string | null;
  shown: boolean;
  sent_name: string | null;
  text_limit: number;
}

const ENDPOINT = '/api/account/preferences/customer-name';
/** An admin can turn names on or off meanwhile: a chat opened after this asks again. */
const MAX_AGE_MS = 5 * 60_000;

type Entry = { key: string | null; data: CustomerNameAnswer | null; at: number; inflight: Promise<void> | null };
let entry: Entry = { key: null, data: null, at: 0, inflight: null };
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const publish = (next: Entry) => {
  entry = next;
  for (const listener of listeners) listener();
};

/** Reads the name for this member; `force` also when the copy is new. A failed read keeps the copy. */
export function loadCustomerName(key: string, force = false): Promise<void> {
  if (entry.key !== key) publish({ key, data: null, at: 0, inflight: null });
  if (!force && (entry.inflight || Date.now() - entry.at < MAX_AGE_MS)) return entry.inflight ?? Promise.resolve();
  let inflight: Promise<void> | null = null;
  inflight = (async () => {
    const answer = await authFetch(ENDPOINT, { cache: 'no-store' })
      .then(async (res) => (res.ok ? ((await res.json()) as CustomerNameAnswer) : res.status === 404 ? null : undefined))
      .catch(() => undefined);
    // Another member or workspace, or a later request or save, has taken over.
    if (entry.key !== key || entry.inflight !== inflight) return;
    publish({ key, data: answer === undefined ? entry.data : answer, at: answer === undefined ? 0 : Date.now(), inflight: null });
  })();
  entry = { ...entry, inflight };
  return inflight;
}

/** Saves the member's own name ('' = the fallback); throws an Error whose message is the server's code. */
export async function saveCustomerName(key: string, name: string): Promise<CustomerNameAnswer> {
  const res = await authFetch(ENDPOINT, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ customer_name: name || null }) });
  const answer = (await res.json().catch(() => ({}))) as CustomerNameAnswer & { code?: unknown };
  if (!res.ok) throw new Error(typeof answer.code === 'string' ? answer.code : 'failed');
  if (entry.key === key) publish({ key, data: answer, at: Date.now(), inflight: null });
  return answer;
}

/** Names were turned on or off here: whoever shows the name next asks again. */
export function forgetCustomerName(): void {
  publish({ ...entry, data: null, at: 0, inflight: null });
}

/** `refresh` changes when the name may be asked for again (the open chat). `data` is null until it is known, and while the switch is off. */
export function useCustomerName(wanted: boolean, refresh?: string): { data: CustomerNameAnswer | null; key: string | null; reload: () => void } {
  const { accountId, user } = useAuth();
  const on = useWorkspaceChannels().data?.teamTools === true && wanted;
  const key = on && accountId && user?.id ? `${accountId}:${user.id}` : null;
  const now = useSyncExternalStore(subscribe, () => entry, () => entry);
  useEffect(() => {
    if (key) void loadCustomerName(key);
  }, [key, refresh]);
  return { data: key && now.key === key ? now.data : null, key, reload: () => { if (key) void loadCustomerName(key, true); } };
}
