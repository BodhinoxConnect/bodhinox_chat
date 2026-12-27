// What page-subscription.ts writes to Meta when an answer is missing, refused or changed on the way. The connect and
// disconnect orders with real workspaces are in page-subscription.integration.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MetaApiError } from '@/lib/whatsapp/meta-api';

const graph = vi.hoisted(() => ({ pageSubscribedFields: vi.fn(), subscribePage: vi.fn(), unsubscribePage: vi.fn() }));
/**
 * Live connections as crm_page_subscription_uses answers them: `owner` holds the Page for lead forms (its row id is `leads-<owner>`),
 * `workspaces` lists the Instagram logins ('unified', 'facebook_page') and 'messenger' using it.
 */
const db = vi.hoisted(() => ({ owner: null as string | null, workspaces: {} as Record<string, string[]>, locks: [] as string[],
  open: 0, mostOpen: 0, lockFails: false }));

vi.mock('@/lib/instagram/graph', async (original) => ({ ...(await original<typeof import('@/lib/instagram/graph')>()), ...graph }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({
  $queryRaw: async (sql: TemplateStringsArray, _page: string, ending: string | null) => {
    if (!/FROM crm_page_subscription_uses\(/.test(sql.join('?'))) throw new Error('unexpected query');
    const uses = [...(db.owner && ending !== `leads-${db.owner}` ? ['leads'] : []), ...Object.values(db.workspaces).flat()];
    return [...new Set(uses)].map((use) => ({ use }));
  },
}) }));
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_ctx: unknown, work: (tx: unknown) => unknown, _db: unknown, options?: { timeoutMs?: number }) => {
  // Only the lock transaction asks for its own timeout.
  if (options?.timeoutMs) db.mostOpen = Math.max(db.mostOpen, ++db.open);
  try {
    return await work({
      $executeRaw: async (sql: TemplateStringsArray, ...values: unknown[]) => {
        if (!/pg_advisory_xact_lock/.test(sql.join('?'))) return 1;
        if (db.lockFails) throw new Error('canceling statement due to lock timeout');
        return db.locks.push(String(values[0]));
      },
    });
  } finally {
    if (options?.timeoutMs) db.open--;
  }
} }));

import { releasePageFor, subscribePageFor } from './page-subscription';

const ME = '11111111-1111-4111-8111-111111111111', OTHER = '33333333-3333-4333-8333-333333333333';
const page = { pageId: '501', pageToken: 'EAAG-test-only-page-token' };
const refused = new MetaApiError('Meta API error: 403', { code: 200, httpStatus: 403 });
const down = new MetaApiError('Meta API error: 500', { code: 2, httpStatus: 500 });
const written = () => graph.subscribePage.mock.calls.map(([, , fields]) => [...(fields as string[])].sort());

/** A Page whose current list is `fields`; a write replaces it (as Meta may) or adds to it. */
function atMeta(fields: string[], mode: 'replace' | 'add' = 'replace') {
  const state = { fields: [...fields] };
  graph.pageSubscribedFields.mockImplementation(async () => [...state.fields]);
  graph.subscribePage.mockImplementation(async (_id: string, _token: string, next: string[]) => {
    state.fields = mode === 'replace' ? [...next] : [...new Set([...state.fields, ...next])];
  });
  graph.unsubscribePage.mockImplementation(async () => { state.fields = []; });
  return state;
}

beforeEach(() => {
  for (const fn of Object.values(graph)) fn.mockReset();
  Object.assign(db, { owner: null, workspaces: {}, locks: [], open: 0, mostOpen: 0, lockFails: false });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => vi.useRealTimers());

describe('subscribePageFor', () => {
  it.each(['replace', 'add'] as const)('keeps the fields that are there, under the lock of the Page (writes %s)', async (mode) => {
    const state = atMeta(['feed'], mode);
    await subscribePageFor(ME, page, 'leads');
    expect(written()).toEqual([['feed', 'leadgen']]);
    expect(state.fields.sort()).toEqual(['feed', 'leadgen']);
    expect(db.locks).toEqual(['meta-page:501']);
  });

  it('asks the database what others need when Meta does not say, without failing the connect', async () => {
    atMeta([]);
    graph.pageSubscribedFields.mockRejectedValue(down);
    db.workspaces = { [OTHER]: ['unified'] };
    await subscribePageFor(ME, page, 'leads');
    expect(written()).toEqual([['feed', 'leadgen']]);
  });

  it('a refused list changes nothing: it is thrown, never retried with fewer fields', async () => {
    const state = atMeta(['messages', 'messaging_postbacks']);
    graph.subscribePage.mockRejectedValue(refused);
    await expect(subscribePageFor(ME, page, 'leads')).rejects.toBe(refused);
    expect(graph.subscribePage).toHaveBeenCalledTimes(1);
    expect(state.fields).toEqual(['messages', 'messaging_postbacks']);
  });

  it('Unified Login still connects when its token may not list the lead field: the app is on the Page already', async () => {
    const state = atMeta(['leadgen']);
    graph.subscribePage.mockRejectedValue(refused);
    await subscribePageFor(ME, page, 'unified');
    expect(state.fields).toEqual(['leadgen']);
    // Not when nothing put the app there, and not for another kind of failure.
    atMeta([]);
    graph.subscribePage.mockRejectedValue(refused);
    await expect(subscribePageFor(ME, page, 'unified')).rejects.toBe(refused);
    atMeta(['leadgen']);
    graph.subscribePage.mockRejectedValue(down);
    await expect(subscribePageFor(ME, page, 'unified')).rejects.toBe(down);
  });

  it('reads the list back: writes once more when a field is missing, and fails when its own never arrives', async () => {
    atMeta(['feed']);
    graph.pageSubscribedFields.mockResolvedValueOnce(['feed']).mockResolvedValueOnce(['leadgen']).mockResolvedValueOnce(['feed', 'leadgen']);
    await subscribePageFor(ME, page, 'leads');
    expect(written()).toEqual([['feed', 'leadgen'], ['feed', 'leadgen']]);
    graph.pageSubscribedFields.mockResolvedValue(['feed']);
    await expect(subscribePageFor(ME, page, 'leads')).rejects.toMatchObject({ httpStatus: 502 });
  });

  it('an unclear write is reported: nothing is saved and nothing else on the Page is touched', async () => {
    const state = atMeta(['feed']);
    const unclear = new TypeError('fetch failed');
    graph.subscribePage.mockRejectedValue(unclear);
    const save = vi.fn();
    await expect(subscribePageFor(ME, page, 'facebook_page', save)).rejects.toBe(unclear);
    expect(graph.subscribePage).toHaveBeenCalledTimes(1);
    expect(graph.unsubscribePage).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(state.fields).toEqual(['feed']);
  });

  it('saves the connection after the write and before the Page is free for the next call', async () => {
    const state = atMeta(['leadgen']);
    db.owner = ME;
    let leaving: Promise<void> | undefined;
    const id = await subscribePageFor(OTHER, page, 'facebook_page', async () => {
      expect(state.fields).toEqual(['leadgen', 'messages', 'messaging_postbacks']);
      leaving = releasePageFor(ME, page, 'leads', `leads-${ME}`); // Asked for now, it waits for its turn.
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(db.locks).toHaveLength(1);
      db.workspaces = { [OTHER]: ['facebook_page'] };
      return 'row-id';
    });
    expect(id).toBe('row-id');
    await leaving;
    expect(state.fields).toEqual(['messages', 'messaging_postbacks']);
    expect(graph.unsubscribePage).not.toHaveBeenCalled();
  });

  it('a save that fails can give the fields up at once, under the same lock, and its error is thrown', async () => {
    const state = atMeta(['leadgen']);
    db.owner = ME;
    const full = new Error('limit_reached');
    await expect(subscribePageFor(OTHER, page, 'facebook_page', async (undo) => { await undo(); throw full; })).rejects.toBe(full);
    expect(state.fields).toEqual(['leadgen']);
    expect(db.locks).toHaveLength(1);
  });

  it('Unified Login that finds the app on the Page already is saved too', async () => {
    atMeta(['leadgen']);
    graph.subscribePage.mockRejectedValue(refused);
    await expect(subscribePageFor(ME, page, 'unified', async () => 'row-id')).resolves.toBe('row-id');
  });

  it('a dead token is thrown before anything is written', async () => {
    graph.pageSubscribedFields.mockRejectedValue(new MetaApiError('Meta API error: 400', { code: 190, httpStatus: 400 }));
    await expect(subscribePageFor(ME, page, 'leads')).rejects.toMatchObject({ code: 190 });
    expect(graph.subscribePage).not.toHaveBeenCalled();
  });
});

describe('releasePageFor', () => {
  it('gives up only its own field, and takes the app off the Page when it was the last', async () => {
    const state = atMeta(['leadgen', 'feed']);
    db.owner = ME; // The connection that is ending still holds the Page.
    db.workspaces = { [OTHER]: ['unified'] };
    await releasePageFor(ME, page, 'leads', `leads-${ME}`);
    expect(state.fields).toEqual(['feed']);
    expect(graph.unsubscribePage).not.toHaveBeenCalled();

    db.workspaces = {};
    atMeta(['leadgen']);
    await releasePageFor(ME, page, 'leads', `leads-${ME}`);
    expect(graph.unsubscribePage).toHaveBeenCalledWith('501', page.pageToken);
  });

  it('puts back what another connection needs when an older connect had replaced the list', async () => {
    const state = atMeta(['leadgen']);
    db.workspaces = { [OTHER]: ['facebook_page'] };
    await releasePageFor(ME, page, 'leads');
    expect(state.fields).toEqual(['messages', 'messaging_postbacks']);
    expect(graph.unsubscribePage).not.toHaveBeenCalled();
  });

  it('keeps the Page as it is when its list cannot be read and something else uses it', async () => {
    atMeta(['leadgen', 'feed']);
    graph.pageSubscribedFields.mockRejectedValue(down);
    db.owner = OTHER;
    await releasePageFor(ME, page, 'instagram');
    expect(graph.subscribePage).not.toHaveBeenCalled();
    expect(graph.unsubscribePage).not.toHaveBeenCalled();
    // Nothing else uses it: the app leaves.
    db.owner = null;
    await releasePageFor(ME, page, 'instagram');
    expect(graph.unsubscribePage).toHaveBeenCalledTimes(1);
  });

  it('a use this release does not know keeps nothing and breaks nothing', async () => {
    atMeta(['leadgen']);
    db.workspaces = { [OTHER]: ['toString', 'later'] };
    await releasePageFor(ME, page, 'leads');
    expect(graph.unsubscribePage).toHaveBeenCalledTimes(1);
  });

  it('ends the row under the lock before Meta is asked, and leaves the Page alone when there was nothing to end or the end failed', async () => {
    const state = atMeta(['feed', 'messages', 'messaging_postbacks', 'message_echoes']);
    db.workspaces = { [ME]: ['messenger'], [OTHER]: ['unified'] };
    await releasePageFor(ME, page, 'messenger', null, async () => {
      expect(db.locks).toEqual(['meta-page:501']);
      expect(graph.pageSubscribedFields).not.toHaveBeenCalled();
      delete db.workspaces[ME];
      return true;
    });
    expect(state.fields).toEqual(['feed']);
    graph.pageSubscribedFields.mockClear();
    await releasePageFor(ME, page, 'messenger', null, async () => false);
    const broken = new Error('database down');
    await expect(releasePageFor(ME, page, 'messenger', null, async () => { throw broken; })).rejects.toBe(broken);
    expect(graph.pageSubscribedFields).not.toHaveBeenCalled();
  });

  it('keeps a field a second Instagram account on the same Page still needs', async () => {
    atMeta(['feed', 'leadgen']);
    db.owner = OTHER;
    db.workspaces = { [ME]: ['unified'] };
    await releasePageFor(ME, page, 'instagram', '44444444-4444-4444-8444-444444444444');
    expect(graph.subscribePage).not.toHaveBeenCalled();
  });

  it('does not touch a Page our app is not on', async () => {
    atMeta([]);
    await releasePageFor(ME, page, 'leads');
    expect(graph.unsubscribePage).not.toHaveBeenCalled();
  });

  it('a refused shorter list leaves the Page alone without blocking the disconnect; any other failure is thrown', async () => {
    const state = atMeta(['leadgen', 'messages', 'messaging_postbacks']);
    db.workspaces = { [OTHER]: ['facebook_page'] };
    graph.subscribePage.mockRejectedValue(refused);
    await releasePageFor(ME, page, 'leads');
    expect(state.fields).toEqual(['leadgen', 'messages', 'messaging_postbacks']);
    expect(graph.unsubscribePage).not.toHaveBeenCalled();
    graph.subscribePage.mockRejectedValue(down);
    await expect(releasePageFor(ME, page, 'leads')).rejects.toBe(down);
  });

  // Meta's documentation does not say whether a write replaces the list or adds to it.
  describe.each(['replace', 'add'] as const)('writes %s', (mode) => {
    it('drops fields an earlier connection left behind, whichever connection ends', async () => {
      atMeta(['leadgen', 'messages', 'messaging_postbacks'], mode);
      await releasePageFor(ME, page, 'leads');
      expect(graph.unsubscribePage).toHaveBeenCalledTimes(1);
      atMeta(['leadgen', 'messages', 'messaging_postbacks', 'feed'], mode);
      await releasePageFor(ME, page, 'instagram');
      expect(graph.unsubscribePage).toHaveBeenCalledTimes(2);
      expect(graph.subscribePage).not.toHaveBeenCalled();
    });

    it('drops them while somebody still needs another field, and never takes that one', async () => {
      const state = atMeta(['leadgen', 'messages', 'messaging_postbacks', 'feed'], mode);
      db.workspaces = { [OTHER]: ['unified'] };
      await releasePageFor(ME, page, 'leads');
      expect(written()).toEqual([['feed']]);
      expect(state.fields).toEqual(mode === 'replace' ? ['feed'] : ['leadgen', 'messages', 'messaging_postbacks', 'feed']);
      expect(graph.unsubscribePage).not.toHaveBeenCalled();
    });

    it('keeps a lone feed when ads end: an account subscribed by hand may need it', async () => {
      const state = atMeta(['leadgen', 'feed'], mode);
      await releasePageFor(ME, page, 'leads');
      expect(state.fields).toContain('feed');
      if (mode === 'replace') expect(state.fields).toEqual(['feed']);
      expect(graph.unsubscribePage).not.toHaveBeenCalled();
      // The Instagram connection itself gives it up.
      await releasePageFor(ME, page, 'instagram');
      expect(graph.unsubscribePage).toHaveBeenCalledTimes(1);
    });

    it('takes the app off when Meta keeps what was left out and nobody needs the Page', async () => {
      const state = atMeta(['leadgen', 'mention'], mode);
      await releasePageFor(ME, page, 'leads');
      expect(written()).toEqual([['mention']]);
      expect(graph.unsubscribePage).toHaveBeenCalledTimes(mode === 'add' ? 1 : 0);
      expect(state.fields).toEqual(mode === 'add' ? [] : ['mention']);
    });
  });
});

// Leads, Instagram (both logins) and Messenger on one Page, each in a workspace of its own, connected and disconnected in every order.
describe('every order of connecting and disconnecting', () => {
  const NEEDS: Record<string, string[]> = { leads: ['leadgen'], facebook_page: ['messages', 'messaging_postbacks'], unified: ['feed'],
    messenger: ['messages', 'messaging_postbacks', 'message_echoes'] };
  const orders = (list: string[]): string[][] => (list.length < 2 ? [list]
    : list.flatMap((first) => orders(list.filter((x) => x !== first)).map((rest) => [first, ...rest])));
  const live = new Set<string>();
  const sync = () => { db.owner = live.has('leads') ? ME : null; db.workspaces = Object.fromEntries([...live].filter((use) => use !== 'leads').map((use) => [use, [use]])); };

  it.each((['facebook_page', 'unified'] as const).flatMap((ig) => (['replace', 'add'] as const).map((mode) => [ig, mode] as const)))(
    'Instagram by %s, writes %s: nobody who is connected ever misses a field, and the app leaves with the last', async (ig, mode) => {
      const uses = ['leads', ig, 'messenger'];
      for (const connects of orders(uses)) for (const leaves of orders(uses)) {
        const state = atMeta([], mode);
        const label = `${connects.join('+')} then ${leaves.join('-')}`;
        const whole = () => { for (const use of live) expect(state.fields, `${label}: ${use}`).toEqual(expect.arrayContaining(NEEDS[use])); };
        live.clear(); sync();
        for (const use of connects) {
          await subscribePageFor(ME, page, use as 'leads', async () => { live.add(use); sync(); });
          whole();
        }
        for (const use of leaves) {
          await releasePageFor(ME, page, use === 'leads' || use === 'messenger' ? use : 'instagram', null, async () => { live.delete(use); sync(); return true; });
          whole();
          if (mode === 'replace' && live.size) expect([...state.fields].sort(), label).toEqual([...new Set([...live].flatMap((u) => NEEDS[u]))].sort());
        }
        // `feed` stays when it was not Instagram that left last: an account subscribed by hand may need it. If Meta only
        // ever adds fields, the others cannot be taken off beside it and stay too (nothing reads them any more).
        if (ig === 'facebook_page' || leaves[2] === ig) expect(state.fields, label).toEqual([]);
        else if (mode === 'replace') expect(state.fields.filter((f) => f !== 'feed'), label).toEqual([]);
      }
    });

  it('a refused Messenger write keeps the fields that were there', async () => {
    const state = atMeta(['leadgen', 'feed']);
    graph.subscribePage.mockRejectedValue(refused);
    const save = vi.fn();
    await expect(subscribePageFor(ME, page, 'messenger', save)).rejects.toBe(refused);
    expect(save).not.toHaveBeenCalled();
    expect(state.fields).toEqual(['leadgen', 'feed']);
    expect(graph.pageSubscribedFields).toHaveBeenCalledTimes(1); // A refusal wrote nothing: there is nothing to give up.
  });
});

describe('Messenger, when Meta does not answer clearly', () => {
  it('is refused before anything is written while the list of the Page is not shown', async () => {
    const state = atMeta(['feed']); // A Unified account connected by hand: no row names it.
    graph.pageSubscribedFields.mockRejectedValue(down);
    const save = vi.fn();
    await expect(subscribePageFor(ME, page, 'messenger', save)).rejects.toMatchObject({ httpStatus: 502 });
    expect([graph.subscribePage.mock.calls, save.mock.calls, state.fields]).toEqual([[], [], ['feed']]);
  });

  it('ending leaves the Page alone while its list is not shown; ads still take the app off', async () => {
    const state = atMeta(['feed', 'messages', 'messaging_postbacks', 'message_echoes']);
    graph.pageSubscribedFields.mockRejectedValue(down);
    await releasePageFor(ME, page, 'messenger');
    expect(state.fields).toHaveLength(4);
    expect([graph.subscribePage.mock.calls, graph.unsubscribePage.mock.calls]).toEqual([[], []]);
    await releasePageFor(ME, page, 'leads');
    expect(graph.unsubscribePage).toHaveBeenCalledTimes(1);
  });

  it.each([new TypeError('fetch failed'), down])('gives its fields up after a write that arrived although the answer was %s', async (lost) => {
    const state = atMeta(['feed', 'leadgen']);
    db.owner = OTHER;
    graph.subscribePage.mockImplementationOnce(async (_id: string, _token: string, next: string[]) => { state.fields = [...next]; throw lost; });
    await expect(subscribePageFor(ME, page, 'messenger', vi.fn())).rejects.toBe(lost);
    expect(state.fields.sort()).toEqual(['feed', 'leadgen']);
    expect(db.locks).toHaveLength(1);
  });

  it('keeps them for a Page that is connected already, and a clean-up that fails does not hide the first error', async () => {
    const state = atMeta(['messages', 'messaging_postbacks', 'message_echoes']);
    const lost = new TypeError('fetch failed');
    db.workspaces = { [ME]: ['messenger'] };
    graph.subscribePage.mockRejectedValue(lost);
    await expect(subscribePageFor(ME, page, 'messenger')).rejects.toBe(lost);
    expect(state.fields).toHaveLength(3);
    db.workspaces = {};
    graph.unsubscribePage.mockRejectedValue(down);
    await expect(subscribePageFor(ME, page, 'messenger')).rejects.toBe(lost);
  });

  it('gives up what arrived when one of its own fields never does', async () => {
    const state = atMeta([]);
    graph.subscribePage.mockImplementation(async (_id: string, _token: string, next: string[]) => { state.fields = next.filter((f) => f !== 'message_echoes'); });
    await expect(subscribePageFor(ME, page, 'messenger', vi.fn())).rejects.toMatchObject({ httpStatus: 502 });
    expect(state.fields).toEqual([]);
  });
});

describe('one at a time per process', () => {
  it('many releases at once never hold more than one lock transaction', async () => {
    atMeta([]);
    graph.pageSubscribedFields.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(['leadgen']), 2)));
    await Promise.all(Array.from({ length: 25 }, (_, i) => releasePageFor(ME, { ...page, pageId: String(600 + i) }, 'leads')));
    expect(db.mostOpen).toBe(1);
    expect(db.locks).toEqual(Array.from({ length: 25 }, (_, i) => `meta-page:${600 + i}`));
    expect(graph.unsubscribePage).toHaveBeenCalledTimes(25);
  });

  it('answers page_busy after 20 seconds without touching Meta, and the next call goes on', async () => {
    vi.useFakeTimers();
    atMeta(['leadgen']);
    let answer: (fields: string[]) => void = () => undefined;
    graph.pageSubscribedFields.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const slow = releasePageFor(ME, page, 'leads');
    const waiting = expect(releasePageFor(ME, page, 'leads')).rejects.toMatchObject({ code: 'page_busy', status: 409 });
    await vi.advanceTimersByTimeAsync(20_000);
    await waiting;
    expect(db.locks).toHaveLength(1);
    const third = releasePageFor(ME, page, 'leads');
    answer(['leadgen']);
    await Promise.all([slow, third]);
    expect(db.locks).toHaveLength(2);
  });

  it('a lock another process holds is page_busy too, and a failed call frees the turn', async () => {
    atMeta(['leadgen']);
    db.lockFails = true;
    await expect(releasePageFor(ME, page, 'leads')).rejects.toMatchObject({ code: 'page_busy' });
    expect(graph.pageSubscribedFields).not.toHaveBeenCalled();
    db.lockFails = false;
    await releasePageFor(ME, page, 'leads');
    expect(graph.unsubscribePage).toHaveBeenCalledTimes(1);
  });
});
