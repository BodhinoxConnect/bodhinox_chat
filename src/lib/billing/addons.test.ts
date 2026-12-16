import { afterEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ profile: null as null | { gstin: string | null; state_code: string | null; country: string }, inserted: [] as unknown[][], updates: [] as string[], pending: 0, pendingSql: '', activated: 1, interval: null as string | null }));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_ctx: unknown, fn: (tx: unknown) => unknown) => fn({
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?');
      if (sql.includes('FROM account_subscriptions')) return [{ provider_subscription_id: 'sub_1', current_period_end: new Date(Date.now() + 86_400_000), interval: db.interval }];
      if (sql.includes('FROM billing_profiles')) return db.profile ? [db.profile] : [];
      if (sql.includes('INSERT INTO add_ons')) { db.inserted.push(values); return [{ id: 'addon-1' }]; }
      if (sql.includes("status='pending'")) { db.pendingSql = sql; return [{ n: db.pending }]; }
      return [];
    },
    $executeRaw: async (strings: TemplateStringsArray) => {
      const sql = strings.join('?');
      db.updates.push(sql);
      return sql.includes("SET status='active'") ? db.activated : 1;
    },
  }),
}));

const limits = vi.hoisted(() => ({ value: 100 as number | null }));
vi.mock('./entitlements', () => ({
  getEntitlements: async () => ({ limits: { ai_messages: limits.value, seats: limits.value, whatsapp_numbers: limits.value } }),
}));

import { addonPacks, AddonInputError, parsePurchase, purchaseAddon } from './addons';
import type { BillingProvider } from './provider';

const env = (value: unknown) => ({ BILLING_ADDON_PRICES: typeof value === 'string' ? value : JSON.stringify(value) });

describe('addonPacks', () => {
  it('reads valid packs with INR by default', () => {
    expect(addonPacks(env([{ kind: 'ai_messages', quantity: 1000, amount_minor: 49900 }, { kind: 'extra_seats', quantity: 1, amount_minor: 29900, currency: 'INR' }])))
      .toEqual([{ kind: 'ai_messages', quantity: 1000, amountMinor: 49900, currency: 'INR' }, { kind: 'extra_seats', quantity: 1, amountMinor: 29900, currency: 'INR' }]);
    // Subscriptions and invoices are INR only, so a pack in another currency could never be charged or invoiced.
    expect(addonPacks(env([{ kind: 'extra_seats', quantity: 1, amount_minor: 29900, currency: 'USD' }]))).toEqual([]);
  });

  it('drops invalid entries and duplicate kinds', () => {
    expect(addonPacks(env([
      { kind: 'storage', quantity: 1, amount_minor: 1 },
      { kind: 'ai_messages', quantity: 0, amount_minor: 1 },
      { kind: 'ai_messages', quantity: 1.5, amount_minor: 1 },
      { kind: 'ai_messages', quantity: 1, amount_minor: -1 },
      { kind: 'ai_messages', quantity: 1, amount_minor: 1, currency: 'inr' },
      null,
      { kind: 'extra_numbers', quantity: 1, amount_minor: 100 },
      { kind: 'extra_numbers', quantity: 2, amount_minor: 100 },
    ]))).toEqual([{ kind: 'extra_numbers', quantity: 1, amountMinor: 100, currency: 'INR' }]);
  });

  it('reads the Instagram, practitioner and storage packs; storage counts bytes up to 1 TiB a pack', () => {
    const tenGb = 10 * 1024 ** 3;
    expect(addonPacks(env([
      { kind: 'extra_instagram_accounts', quantity: 1, amount_minor: 49900 },
      { kind: 'extra_staff', quantity: 5, amount_minor: 99900 },
      { kind: 'extra_storage', quantity: tenGb, amount_minor: 19900 },
    ])).map((p) => [p.kind, p.quantity])).toEqual([['extra_instagram_accounts', 1], ['extra_staff', 5], ['extra_storage', tenGb]]);
    // Only storage may pass the 1,000,000-unit cap, and never 1 TiB.
    expect(addonPacks(env([{ kind: 'extra_staff', quantity: 1_000_001, amount_minor: 1 }]))).toEqual([]);
    expect(addonPacks(env([{ kind: 'extra_storage', quantity: 2 ** 40 + 1, amount_minor: 1 }]))).toEqual([]);
    expect(addonPacks(env([{ kind: 'extra_storage', quantity: 2 ** 40, amount_minor: 1 }]))).toHaveLength(1);
  });

  it('reads optional quarterly and yearly prices; a malformed one drops the pack', () => {
    expect(addonPacks(env([{ kind: 'extra_seats', quantity: 1, amount_minor: 49900, amount_minor_quarter: 134700, amount_minor_year: 479000 }])))
      .toEqual([{ kind: 'extra_seats', quantity: 1, amountMinor: 49900, amountMinorQuarter: 134700, amountMinorYear: 479000, currency: 'INR' }]);
    expect(addonPacks(env([{ kind: 'extra_seats', quantity: 1, amount_minor: 49900, amount_minor_year: 479000 }]))[0])
      .toEqual({ kind: 'extra_seats', quantity: 1, amountMinor: 49900, amountMinorYear: 479000, currency: 'INR' });
    for (const bad of [0, -1, 1.5, '134700', null])
      expect(addonPacks(env([{ kind: 'extra_seats', quantity: 1, amount_minor: 49900, amount_minor_quarter: bad }]))).toEqual([]);
  });

  it('is empty when unset or malformed', () => {
    expect(addonPacks({})).toEqual([]);
    expect(addonPacks(env('{not json'))).toEqual([]);
    expect(addonPacks(env({ kind: 'ai_messages' }))).toEqual([]);
  });
});

describe('parsePurchase', () => {
  const packs = addonPacks(env([{ kind: 'ai_messages', quantity: 1000, amount_minor: 49900 }]));

  it('defaults to one pack', () => {
    expect(parsePurchase({ kind: 'ai_messages' }, packs)).toEqual({ pack: packs[0], packs: 1 });
    expect(parsePurchase({ kind: 'ai_messages', packs: 3 }, packs).packs).toBe(3);
  });

  it.each([null, {}, { kind: 'extra_seats' }, { kind: 'ai_messages', packs: 0 }, { kind: 'ai_messages', packs: 101 },
    { kind: 'ai_messages', packs: '2' }, { kind: 'ai_messages', packs: 1.5 }])('rejects %j', (body) => {
    expect(() => parsePurchase(body, packs)).toThrow(AddonInputError);
  });

  it('picks an AI credit pack by its quantity when several sizes are on sale', () => {
    const sizes = addonPacks(env([
      { kind: 'ai_messages', quantity: 1000, amount_minor: 79900 },
      { kind: 'ai_messages', quantity: 5000, amount_minor: 349900 },
      { kind: 'ai_messages', quantity: 20000, amount_minor: 1199900 },
      { kind: 'ai_messages', quantity: 5000, amount_minor: 1 }, // the same size twice: the first one wins
      { kind: 'extra_seats', quantity: 1, amount_minor: 29900 },
      { kind: 'extra_seats', quantity: 2, amount_minor: 59900 }, // other kinds keep one pack
    ]));
    expect(sizes.map((p) => [p.kind, p.quantity, p.amountMinor])).toEqual([
      ['ai_messages', 1000, 79900], ['ai_messages', 5000, 349900], ['ai_messages', 20000, 1199900], ['extra_seats', 1, 29900]]);
    expect(parsePurchase({ kind: 'ai_messages', quantity: 5000 }, sizes).pack.amountMinor).toBe(349900);
    expect(parsePurchase({ kind: 'ai_messages', quantity: 20000, packs: 2 }, sizes)).toEqual({ pack: sizes[2], packs: 2 });
    expect(parsePurchase({ kind: 'extra_seats' }, sizes).pack).toBe(sizes[3]);
    // Which size is meant must be said, and must be on sale.
    for (const body of [{ kind: 'ai_messages' }, { kind: 'ai_messages', quantity: 3000 }, { kind: 'ai_messages', quantity: '5000' }])
      expect(() => parsePurchase(body, sizes)).toThrow(AddonInputError);
  });

  it('caps a storage purchase at 1 TiB in all', () => {
    const storage = addonPacks(env([{ kind: 'extra_storage', quantity: 10 * 1024 ** 3, amount_minor: 19900 }]));
    expect(parsePurchase({ kind: 'extra_storage', packs: 100 }, storage).packs).toBe(100);
    const big = addonPacks(env([{ kind: 'extra_storage', quantity: 2 ** 39, amount_minor: 1 }]));
    expect(parsePurchase({ kind: 'extra_storage', packs: 2 }, big).packs).toBe(2);
    expect(() => parsePurchase({ kind: 'extra_storage', packs: 3 }, big)).toThrow(AddonInputError);
  });
});

describe('purchaseAddon GST', () => {
  const ACCOUNT = '11111111-1111-4111-8111-111111111111', USER = '22222222-2222-4222-8222-222222222222';
  const pack = { kind: 'ai_messages' as const, quantity: 1000, amountMinor: 100_000, currency: 'INR' };
  const provider = () => {
    const createAddon = vi.fn(async () => ({ outcome: 'ok' as const, value: { id: 'ao_1' } }));
    return { createAddon, p: { name: 'razorpay', createAddon } as unknown as BillingProvider };
  };
  afterEach(() => {
    vi.unstubAllEnvs();
    Object.assign(db, { profile: null, inserted: [], updates: [], pending: 0, pendingSql: '', activated: 1, interval: null });
  });

  it.each([
    ['in the seller state (CGST + SGST)', { gstin: null, state_code: '29', country: 'IN' }, 118_000],
    ['in another state (IGST)', { gstin: null, state_code: '27', country: 'IN' }, 118_000],
    ['with a GSTIN', { gstin: '27AAPFU0939F1ZV', state_code: '29', country: 'IN' }, 118_000],
    ['outside India (export, no GST)', { gstin: null, state_code: null, country: 'US' }, 100_000],
  ])('charges the pack price plus GST for a buyer %s', async (_label, profile, unit) => {
    vi.stubEnv('BILLING_SELLER_STATE_CODE', '29');
    db.profile = profile;
    const { createAddon, p } = provider();
    await expect(purchaseAddon(p, { accountId: ACCOUNT, userId: USER, pack, packs: 3 }, {} as never)).resolves.toEqual({ id: 'addon-1', status: 'active' });
    // The provider call carries the add-on row's id, so a lost answer can be matched later (audit finding 53).
    expect(createAddon).toHaveBeenCalledWith(expect.objectContaining({ amountMinor: unit, quantity: 3, currency: 'INR', reference: 'addon-1' }));
    // The recorded amount is what the provider charges, GST included (the invoice splits it back out).
    expect(db.inserted[0]).toContain(unit * 3);
  });

  it('charges a recurring pack the whole period price of a quarterly subscription and marks it renewing; an AI pack stays one-time', async () => {
    vi.stubEnv('BILLING_SELLER_STATE_CODE', '29');
    db.interval = 'quarter';
    const { createAddon, p } = provider();
    const seats = { kind: 'extra_seats' as const, quantity: 1, amountMinor: 49_900, currency: 'INR' };
    await purchaseAddon(p, { accountId: ACCOUNT, userId: USER, pack: seats, packs: 2 }, {} as never);
    // 3 x 49,900 = 149,700 + 18% GST = 176,646 per pack.
    expect(createAddon).toHaveBeenLastCalledWith(expect.objectContaining({ amountMinor: 176_646, quantity: 2 }));
    expect(db.inserted[0]).toEqual(expect.arrayContaining([176_646 * 2, true]));
    await purchaseAddon(p, { accountId: ACCOUNT, userId: USER, pack: { ...seats, amountMinorQuarter: 120_000 }, packs: 1 }, {} as never);
    expect(createAddon).toHaveBeenLastCalledWith(expect.objectContaining({ amountMinor: 141_600 }));
    await purchaseAddon(p, { accountId: ACCOUNT, userId: USER, pack, packs: 1 }, {} as never);
    expect(createAddon).toHaveBeenLastCalledWith(expect.objectContaining({ amountMinor: 118_000 }));
    expect(db.inserted[2].at(-1)).toBe(false);
  });

  it('refuses a second purchase of the same kind while one is still pending, before charging anything (audit finding 53)', async () => {
    vi.stubEnv('BILLING_SELLER_STATE_CODE', '29');
    db.pending = 1;
    const { createAddon, p } = provider();
    await expect(purchaseAddon(p, { accountId: ACCOUNT, userId: USER, pack, packs: 1 }, {} as never)).rejects.toMatchObject({ code: 'purchase_pending', status: 409 });
    expect(createAddon).not.toHaveBeenCalled();
    expect(db.inserted).toEqual([]);
    expect(db.updates.some((sql) => sql.includes('pg_advisory_xact_lock'))).toBe(true);
    // Only a marked purchase the sweep is still settling blocks; one handed to an operator (a day on, or unmarked) does not lock the workspace out.
    expect(db.pendingSql).toContain('provider_marker');
    expect(db.pendingSql).toContain('created_at >');
  });

  it('reports pending, not active, when the confirmed add-on could not be activated (its period ended meanwhile)', async () => {
    vi.stubEnv('BILLING_SELLER_STATE_CODE', '29');
    db.activated = 0;
    const { p } = provider();
    await expect(purchaseAddon(p, { accountId: ACCOUNT, userId: USER, pack, packs: 1 }, {} as never)).resolves.toEqual({ id: 'addon-1', status: 'pending' });
  });

  it('refuses a pack for a limit the plan leaves unlimited, before charging anything', async () => {
    vi.stubEnv('BILLING_SELLER_STATE_CODE', '29');
    limits.value = null;
    const { createAddon, p } = provider();
    await expect(purchaseAddon(p, { accountId: ACCOUNT, userId: USER, pack, packs: 1 }, {} as never)).rejects.toMatchObject({ code: 'limit_unlimited', status: 409 });
    expect(createAddon).not.toHaveBeenCalled();
    expect(db.inserted).toEqual([]);
    limits.value = 100;
  });

  it('refuses before recording anything when the seller state is not configured', async () => {
    vi.stubEnv('BILLING_SELLER_STATE_CODE', '');
    const { createAddon, p } = provider();
    await expect(purchaseAddon(p, { accountId: ACCOUNT, userId: USER, pack, packs: 1 }, {} as never)).rejects.toThrow(/BILLING_SELLER_STATE_CODE/);
    expect(createAddon).not.toHaveBeenCalled();
    expect(db.inserted).toEqual([]);
  });
});
