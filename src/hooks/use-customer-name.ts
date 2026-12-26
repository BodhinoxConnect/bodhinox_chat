'use client';

import { useCallback, useEffect, useSyncExternalStore } from 'react';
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
/** A failed read is tried once more after this. */
const RETRY_MS = 1_000;

/** `failed`: nothing is known, because it could not be read. */
type Entry = { key: string | null; data: CustomerNameAnswer | null; at: number; inflight: Promise<void> | null; failed?: boolean };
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

/** null: the server does not offer it; undefined: it could not be read. */
const readName = () => authFetch(ENDPOINT, { cache: 'no-store' })
  .then(async (res) => (res.ok ? ((await res.json()) as CustomerNameAnswer) : res.status === 404 ? null : undefined))
  .catch(() => undefined);

/** Reads the name for this member; `force` also when the copy is new. A failed read keeps the copy. */
export function loadCustomerName(key: string, force = false): Promise<void> {
  if (entry.key !== key) publish({ key, data: null, at: 0, inflight: null });
  if (!force && (entry.inflight || Date.now() - entry.at < MAX_AGE_MS)) return entry.inflight ?? Promise.resolve();
  let inflight: Promise<void> | null = null;
  inflight = (async () => {
    // Another member or workspace, or a later request or save, has taken over.
    const replaced = () => entry.key !== key || entry.inflight !== inflight;
    let answer = await readName();
    if (answer === undefined && !replaced()) {
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
      if (!replaced()) answer = await readName();
    }
    if (replaced()) return;
    if (answer === undefined) publish({ key, data: entry.data, at: 0, inflight: null, failed: entry.data === null });
    else publish({ key, data: answer, at: Date.now(), inflight: null });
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
  publish({ key: entry.key, data: null, at: 0, inflight: null });
}

/** `refresh` changes when the name may be asked for again (the open chat). `data` is null until it is known, and while the switch is off; `failed`: it could not be read. */
export function useCustomerName(wanted: boolean, refresh?: string): { data: CustomerNameAnswer | null; failed: boolean; key: string | null; reload: () => void } {
  const { accountId, user } = useAuth();
  const on = useWorkspaceChannels().data?.teamTools === true && wanted;
  const key = on && accountId && user?.id ? `${accountId}:${user.id}` : null;
  const now = useSyncExternalStore(subscribe, () => entry, () => entry);
  useEffect(() => {
    if (key) void loadCustomerName(key);
  }, [key, refresh]);
  const reload = useCallback(() => { if (key) void loadCustomerName(key, true); }, [key]);
  const mine = key !== null && now.key === key;
  return { data: mine ? now.data : null, failed: mine && now.failed === true, key, reload };
}
