import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/db/prisma', () => ({
  getPrisma: vi.fn(), getPlatformPrisma: vi.fn(), platformDatabaseConfigured: vi.fn(() => false),
  getWorkerPrisma: () => { throw new Error('no database in unit tests'); },
}));

import { alertWebhookUrl, createOpsAlerter, memoryAlertState, type AlertStateStore } from './alerts';
import type { OpsHealthRow, VoiceOpsRow } from './health';

const healthy: OpsHealthRow = { lastBeatAgeS: 5, pendingDue: 0, oldestDueAgeS: null, expiredRunningLeases: 0, failedJobs1h: 0,
  unknownIntents: 0, stuckDispatching10m: 0, unprocessedWebhooks15m: 0, latestMigration: '20261113090100_ops_health_fn' };
const URL_ = 'https://alerts.example.com/hook/abc';

function harness(rows: Array<OpsHealthRow | Error>, response = { ok: true }, readVoice?: () => Promise<VoiceOpsRow | null>) {
  let clock = 0;
  const sent: Record<string, unknown>[] = [];
  const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => { sent.push(JSON.parse(String(init?.body))); return response as Response; });
  const read = vi.fn(async () => { const next = rows.length > 1 ? rows.shift()! : rows[0]; if (next instanceof Error) throw next; return next; });
  const logs: string[] = [];
  const alerter = createOpsAlerter({ url: URL_, read, readVoice, fetchImpl: fetchImpl as unknown as typeof fetch, now: () => clock, log: (m) => logs.push(m),
    state: memoryAlertState(() => clock) });
  return { alerter, sent, read, fetchImpl, logs, advance: (ms: number) => { clock += ms; } };
}

describe('[OPS-01] ops alert hook', () => {
  it('accepts https URLs (http only on loopback) and nothing else', () => {
    expect(alertWebhookUrl(URL_)?.href).toBe(URL_);
    expect(alertWebhookUrl('http://127.0.0.1:9000/x')).not.toBeNull();
    expect(alertWebhookUrl('http://alerts.example.com/x')).toBeNull();
    expect(alertWebhookUrl('file:///etc/passwd')).toBeNull();
    expect(alertWebhookUrl('not a url')).toBeNull();
    expect(alertWebhookUrl(undefined)).toBeNull();
  });

  it('is a no-op without a URL: no database read, no request', async () => {
    const read = vi.fn();
    const fetchImpl = vi.fn();
    const alerter = createOpsAlerter({ url: '', read, fetchImpl });
    expect(alerter.enabled).toBe(false);
    expect(await alerter.tick()).toBe('disabled');
    expect(read).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('sends on state change only, at most once a minute, and repeats every 15 minutes while down', async () => {
    const h = harness([healthy, { ...healthy, lastBeatAgeS: 500 }]);
    expect(await h.alerter.tick()).toBe('unchanged'); // healthy start is not news
    expect(await h.alerter.tick()).toBe('skipped');   // within 60 s
    h.advance(60_000);
    expect(await h.alerter.tick()).toBe('sent');
    expect(h.sent[0]).toMatchObject({ source: 'bodhinox-worker', status: 'down', previous: 'ok', failing: ['worker'] });
    for (let i = 0; i < 14; i++) { h.advance(60_000); expect(await h.alerter.tick()).toBe('unchanged'); }
    h.advance(60_000);
    expect(await h.alerter.tick()).toBe('sent'); // 15-minute repeat while down
    expect(h.sent).toHaveLength(2);
  });

  it('reports recovery, and the payload carries check names and numbers only', async () => {
    const degraded = { ...healthy, oldestDueAgeS: 900, pendingDue: 12, unknownIntents: 2 };
    const h = harness([degraded, degraded, healthy, healthy]);
    expect(await h.alerter.tick()).toBe('held'); // a non-down change waits for a second check
    h.advance(60_000);
    expect(await h.alerter.tick()).toBe('sent');
    h.advance(60_000);
    expect(await h.alerter.tick()).toBe('held');
    h.advance(60_000);
    expect(await h.alerter.tick()).toBe('sent');
    expect(h.sent.map((p) => [p.previous, p.status])).toEqual([['ok', 'degraded'], ['degraded', 'ok']]);
    const first = h.sent[0];
    expect(first.failing).toEqual(['queue', 'intents']);
    expect(Object.keys(first).sort()).toEqual(['at', 'failing', 'numbers', 'previous', 'source', 'status', 'text']);
    expect(Object.values(first.numbers as Record<string, unknown>).every((v) => v === null || typeof v === 'number')).toBe(true);
    expect(JSON.stringify(h.sent)).not.toMatch(/20261113|migration|postgres|https?:/);
  });

  it('an unreadable ops query alerts as degraded; a failed delivery is retried next check and logs no URL', async () => {
    const h = harness([new Error('connect ECONNREFUSED postgresql://u:p@db')], { ok: false });
    expect(await h.alerter.tick()).toBe('held');
    h.advance(60_000);
    expect(await h.alerter.tick()).toBe('failed');
    expect(h.logs).toEqual(['[ops] alert delivery failed']);
    h.advance(60_000);
    expect(await h.alerter.tick()).toBe('failed');
    expect(h.fetchImpl).toHaveBeenCalledTimes(2); // the held status stays confirmed, so each later check retries
    expect(h.sent[0]).toMatchObject({ status: 'degraded', failing: ['ops'] });
    expect(JSON.stringify(h.sent)).not.toMatch(/ECONNREFUSED|postgresql/);
    const init = h.fetchImpl.mock.calls[0][1] as RequestInit;
    expect(init.method).toBe('POST');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('a status hovering at the threshold does not flap: one-check blips are never sent', async () => {
    const degraded = { ...healthy, oldestDueAgeS: 301, pendingDue: 5 };
    const h = harness([degraded, healthy, degraded, healthy, degraded, healthy]);
    for (let i = 0; i < 6; i++) { expect(['held', 'unchanged']).toContain(await h.alerter.tick()); h.advance(60_000); }
    expect(h.sent).toHaveLength(0);
  });

  it('jobs that exhausted their retries in the last hour are a failing check, sent as a count only', async () => {
    const failed = { ...healthy, failedJobs1h: 4 };
    const h = harness([failed, failed]);
    expect(await h.alerter.tick()).toBe('held');
    h.advance(60_000);
    expect(await h.alerter.tick()).toBe('sent');
    expect(h.sent[0]).toMatchObject({ status: 'degraded', failing: ['jobs'], numbers: { failed1h: 4 } });
    expect(h.sent[0].text).toBe('Bodhinox operations: degraded (was ok); failing: jobs');
  });

  it('sends stuck in dispatching for over 10 minutes are a failing check, sent as a count only', async () => {
    const stuck = { ...healthy, stuckDispatching10m: 2 };
    const h = harness([stuck, stuck]);
    expect(await h.alerter.tick()).toBe('held');
    h.advance(60_000);
    expect(await h.alerter.tick()).toBe('sent');
    expect(h.sent[0]).toMatchObject({ status: 'degraded', failing: ['dispatching'], numbers: { stuckDispatching10m: 2 } });
    expect(h.sent[0].text).toBe('Bodhinox operations: degraded (was ok); failing: dispatching');
  });

  it('webhook receipts unprocessed after 15 minutes are a failing check', async () => {
    const stuck = { ...healthy, unprocessedWebhooks15m: 3 };
    const h = harness([stuck, stuck]);
    expect(await h.alerter.tick()).toBe('held');
    h.advance(60_000);
    expect(await h.alerter.tick()).toBe('sent');
    expect(h.sent[0]).toMatchObject({ status: 'degraded', failing: ['webhooks'] });
  });

  describe('voice (ca1-d)', () => {
    const quiet: VoiceOpsRow = { activeLines: 0, readToAgeS: null, unconfirmed1h: 0, unseen1h: 0, indiaBlock1h: 0, busy1h: 0, stuck: 0 };

    it('sends the six names and numbers only, as degraded', async () => {
      const h = harness([healthy], undefined, async () => ({ activeLines: 1, readToAgeS: 2000, unconfirmed1h: 1, unseen1h: 2, indiaBlock1h: 3, busy1h: 4, stuck: 5 }));
      expect(await h.alerter.tick()).toBe('held');
      h.advance(60_000);
      expect(await h.alerter.tick()).toBe('sent');
      expect(h.sent[0]).toMatchObject({ status: 'degraded',
        failing: ['voice_provider_check', 'voice_unconfirmed', 'voice_unseen', 'voice_india_block', 'voice_busy', 'voice_stuck'],
        numbers: { voiceActiveLines: 1, voiceRecordsAgeS: 2000, voiceUnconfirmed1h: 1, voiceUnseen1h: 2, voiceIndiaBlock1h: 3, voiceBusy1h: 4, voiceStuck: 5 } });
      expect(Object.values(h.sent[0].numbers as Record<string, unknown>).every((v) => v === null || typeof v === 'number')).toBe(true);
    });

    it('is silent for an installation without voice, and when the voice query fails', async () => {
      for (const readVoice of [async () => quiet, async () => null, async () => { throw new Error('statement timeout'); }]) {
        const h = harness([healthy], undefined, readVoice);
        expect(await h.alerter.tick()).toBe('unchanged');
        expect(h.sent).toHaveLength(0);
      }
    });

    it('a failing voice query still lets a dead worker alert as down at once', async () => {
      const h = harness([{ ...healthy, lastBeatAgeS: 500 }], undefined, async () => { throw new Error('statement timeout'); });
      expect(await h.alerter.tick()).toBe('sent');
      expect(h.sent[0]).toMatchObject({ status: 'down', failing: ['worker'], numbers: { voiceActiveLines: null, voiceStuck: null } });
    });
  });

  describe('shared state (v1.1-a)', () => {
    const down = { ...healthy, lastBeatAgeS: 500 };
    function shared(clock: () => number) {
      const inner = memoryAlertState(clock);
      const ctl = { broken: false, failSent: false };
      const store: AlertStateStore = {
        claim: async (ms) => { if (ctl.broken) throw new Error('connect ECONNREFUSED postgresql://u:p@db'); return inner.claim(ms); },
        setPending: async (p) => { if (ctl.broken) throw new Error('down'); return inner.setPending(p); },
        markSent: async (st) => { if (ctl.broken || ctl.failSent) throw new Error('down'); return inner.markSent(st); },
      };
      return { store, ctl };
    }

    it('two alerters sharing one store, ticked in the same minute, send exactly one alert', async () => {
      let clock = 0;
      const { store } = shared(() => clock);
      const fetchImpl = vi.fn(async () => ({ ok: true }) as Response);
      const make = () => createOpsAlerter({ url: URL_, read: async () => down, fetchImpl: fetchImpl as unknown as typeof fetch, now: () => clock, log: () => {}, state: store });
      const [a, b] = [make(), make()];
      const results = await Promise.all([a.tick(), b.tick()]);
      expect(results.sort()).toEqual(['sent', 'skipped']);
      clock += 60_000;
      expect((await Promise.all([a.tick(), b.tick()])).sort()).toEqual(['skipped', 'unchanged']);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    it('falls back to local state when the store is unreachable, and sends one recovery once it is back', async () => {
      let clock = 0;
      const { store, ctl } = shared(() => clock);
      const rows: OpsHealthRow[] = [down, healthy, healthy, healthy];
      const sent: Record<string, unknown>[] = [];
      const fetchImpl = vi.fn(async (_u: unknown, init?: RequestInit) => { sent.push(JSON.parse(String(init?.body))); return { ok: true } as Response; });
      const logs: string[] = [];
      const alerter = createOpsAlerter({ url: URL_, read: async () => rows.length > 1 ? rows.shift()! : rows[0], fetchImpl: fetchImpl as unknown as typeof fetch,
        now: () => clock, log: (m) => logs.push(m), state: store });
      ctl.broken = true;
      expect(await alerter.tick()).toBe('sent');
      ctl.broken = false;
      clock += 60_000;
      expect(await alerter.tick()).toBe('held');
      clock += 60_000;
      expect(await alerter.tick()).toBe('sent');
      clock += 60_000;
      expect(await alerter.tick()).toBe('unchanged');
      expect(sent.map((p) => [p.previous, p.status])).toEqual([['ok', 'down'], ['down', 'ok']]);
      expect(logs.join(' ')).not.toMatch(/postgres|https?:/);
    });

    it('a stale fallback send never overwrites a newer shared report', async () => {
      let clock = 0;
      const inner = memoryAlertState(() => clock);
      let bBroken = false;
      const storeB: AlertStateStore = {
        claim: async (ms) => { if (bBroken) throw new Error('down'); return inner.claim(ms); },
        setPending: async (p) => { if (bBroken) throw new Error('down'); return inner.setPending(p); },
        markSent: async (st) => { if (bBroken) throw new Error('down'); return inner.markSent(st); },
      };
      const markSent = vi.spyOn(inner, 'markSent');
      let health: OpsHealthRow = down;
      const fetchImpl = vi.fn(async () => ({ ok: true }) as Response);
      const make = (state: AlertStateStore) => createOpsAlerter({ url: URL_, read: async () => health, fetchImpl: fetchImpl as unknown as typeof fetch,
        now: () => clock, log: () => {}, state });
      const a = make(inner);
      const b = make(storeB);
      expect(await a.tick()).toBe('sent'); // A reports down (shared)
      clock += 60_000; bBroken = true;
      expect(await b.tick()).toBe('sent'); // B falls back and sends down from its own mirror
      bBroken = false; health = healthy;
      clock += 60_000; expect(await a.tick()).toBe('held');
      clock += 60_000; expect(await a.tick()).toBe('sent'); // A reports the recovery (newer than B's send)
      markSent.mockClear(); fetchImpl.mockClear();
      clock += 60_000;
      expect(await b.tick()).toBe('unchanged');
      expect(markSent).not.toHaveBeenCalled();
      expect(fetchImpl).not.toHaveBeenCalled();
      expect((await inner.claim(0))?.reported).toBe('ok');
    });

    it('a failed state write never throws and logs no URL', async () => {
      const clock = 0;
      const { store, ctl } = shared(() => clock);
      ctl.failSent = true;
      const logs: string[] = [];
      const fetchImpl = vi.fn(async () => ({ ok: true }) as Response);
      const alerter = createOpsAlerter({ url: URL_, read: async () => down, fetchImpl: fetchImpl as unknown as typeof fetch, now: () => clock, log: (m) => logs.push(m), state: store });
      expect(await alerter.tick()).toBe('sent');
      expect(logs).toEqual(['[ops] alert state not saved']);
      expect(logs.join(' ')).not.toMatch(/https?:/);
    });
  });
});
