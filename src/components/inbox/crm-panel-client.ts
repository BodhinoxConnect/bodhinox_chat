// The browser side of the CRM details beside the chat (v2.1-h), without React so it can be tested on its own: loads
// GET /api/contacts/<id>/crm, asks for a refresh of a stale copy once, and after a refresh or "Add" asks again a few times until the
// answer is there. It talks only to our own API; nothing here calls a CRM.
import type { CrmPanelRecord, CrmProvider } from '@/lib/integrations/crm/providers';

/** How long to wait before each new look after a refresh or an add. */
export const POLL_DELAYS_MS = [2000, 3000, 5000, 8000, 12000] as const;

type Send = (input: string, init?: RequestInit) => Promise<Response>;
export type CrmAction = 'refresh' | 'add';
export interface CrmPanelState {
  records: CrmPanelRecord[] | null;
  /** What a member started and is waiting for, per CRM. */
  busy: Partial<Record<CrmProvider, CrmAction>>;
  /** It took longer than every look: shown until the next action. */
  slow: Partial<Record<CrmProvider, true>>;
  /** A refusal of our own API (its code), per CRM. */
  refused: Partial<Record<CrmProvider, string>>;
}

const at = (iso: string | null | undefined) => (iso ? Date.parse(iso) : Number.NaN);

/** The answer has arrived: a read or a try since the request (refresh), or the add has ended (add). */
export function answered(record: CrmPanelRecord | undefined, action: CrmAction, requestedAt: string): boolean {
  if (!record) return true;
  const since = at(requestedAt);
  if (record.connection !== 'active') return true;
  if (action === 'refresh') return at(record.tried_at) >= since || at(record.synced_at) >= since;
  return record.linked || (!!record.push && record.push.status !== 'working' && at(record.push.updated_at) >= since);
}

export function openCrmPanel(contactId: string, send: Send, onState: (state: CrmPanelState) => void) {
  const base = `/api/contacts/${encodeURIComponent(contactId)}/crm`;
  let state: CrmPanelState = { records: null, busy: {}, slow: {}, refused: {} };
  let closed = false, autoAsked = false;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  /** The newest wait per CRM; an older one stops. */
  const turns: Partial<Record<CrmProvider, number>> = {};
  const publish = (next: Partial<CrmPanelState>) => {
    if (closed) return;
    state = { ...state, ...next };
    onState(state);
  };
  const without = <T extends object>(map: T, key: CrmProvider): T => Object.fromEntries(Object.entries(map).filter(([k]) => k !== key)) as T;

  async function load(): Promise<CrmPanelRecord[] | null> {
    try {
      const res = await send(base, { cache: 'no-store' });
      if (!res.ok) return null;
      const body = (await res.json()) as { records?: CrmPanelRecord[] };
      if (closed || !Array.isArray(body.records)) return null;
      publish({ records: body.records });
      return body.records;
    } catch {
      return null;
    }
  }

  function wait(provider: CrmProvider, action: CrmAction, requestedAt: string, quiet: boolean) {
    const turn = (turns[provider] ?? 0) + 1;
    turns[provider] = turn;
    const look = (step: number) => {
      const timer = setTimeout(async () => {
        timers.delete(timer);
        if (closed || turns[provider] !== turn) return;
        const records = await load();
        if (closed || turns[provider] !== turn) return;
        const done = records && answered(records.find((r) => r.provider === provider), action, requestedAt);
        if (done) return publish({ busy: without(state.busy, provider) });
        if (step + 1 < POLL_DELAYS_MS.length) return look(step + 1);
        publish({ busy: without(state.busy, provider), ...(quiet ? {} : { slow: { ...state.slow, [provider]: true } }) });
      }, POLL_DELAYS_MS[step]);
      timers.add(timer);
    };
    look(0);
  }

  async function act(provider: CrmProvider, action: CrmAction, auto = false): Promise<void> {
    if (!auto) publish({ busy: { ...state.busy, [provider]: action }, slow: without(state.slow, provider), refused: without(state.refused, provider) });
    let body: { queued?: boolean; requested_at?: string; code?: string } = {};
    let ok = false;
    try {
      const res = await send(`${base}/${provider}/${action}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(action === 'refresh' ? { auto } : {}),
      });
      ok = res.ok;
      body = await res.json().catch(() => ({}));
    } catch {
      ok = false;
    }
    if (closed) return;
    if (!ok) {
      return auto ? undefined : publish({ busy: without(state.busy, provider), refused: { ...state.refused, [provider]: body.code ?? 'generic' } });
    }
    if (body.queued && body.requested_at) return wait(provider, action, body.requested_at, auto);
    if (!auto) publish({ busy: without(state.busy, provider) });
    await load();
  }

  return {
    /** Loads the stored details, and the first time asks once for every stale copy a member may refresh. */
    async reload(): Promise<void> {
      const records = await load();
      if (!records || autoAsked) return;
      autoAsked = true;
      for (const record of records) if (record.linked && record.stale && record.can_act) await act(record.provider, 'refresh', true);
    },
    act: (provider: CrmProvider, action: CrmAction) => act(provider, action),
    close() {
      closed = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    },
  };
}
