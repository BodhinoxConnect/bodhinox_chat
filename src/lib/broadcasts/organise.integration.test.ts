// v3.1-c on PostgreSQL, through the real roles, row-level security and (for the orders list) the real route: archive
// refuses a live campaign and changes nothing but archived_at, a campaign made live leaves the archive, labels keep one
// spelling and their limits, and no workspace or viewer reaches past its own.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest,
  type FixtureUser, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { campaignSales } from './attribution';
import {
  archiveBroadcast, campaignIdsWithLabel, listCampaignLabels, OrganiseError, setBroadcastLabels, unarchiveBroadcast,
} from './organise';
import { cancelRemainingBroadcast } from './pause';
import { cancelScheduledBroadcast, claimBroadcastStart } from './schedule';
import { resolveNeedsReview } from '@/lib/needs-review/review';
import { broadcastIntentKey, UNCERTAIN_SEND_MESSAGE } from '@/lib/whatsapp/broadcast-core';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

const databases = fixtureDatabaseUrls();
const code = (work: Promise<unknown>) => work.then(() => 'done', (error) => (error instanceof OrganiseError ? `${error.status} ${error.code}` : Promise.reject(error)));

describe.skipIf(!databases)('campaign labels, archive and orders on PostgreSQL (v3.1-c)', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  const q = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;
  const campaign = async (status: string, side: 'a' | 'b' = 'a', createdAt = new Date()) => (await q(
    `INSERT INTO broadcasts(account_id,user_id,name,template_name,status,created_at) VALUES($1,$2,'Organise','promo',$3,$4) RETURNING id::text`,
    [pair[side].accountId, pair[side].users.owner.userId, status, createdAt]))[0].id as string;
  const recipient = (broadcastId: string, status: string, error: string | null = null) => q(
    'INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,error_message) VALUES($1,$2,$3,$4,$5)',
    [pair.a.accountId, broadcastId, pair.a.contactId, status, error]);
  // set_updated_at stamps updated_at on every update of the row, whatever changed.
  const row = async (id: string) => (await q("SELECT to_jsonb(b) - 'updated_at' AS row FROM broadcasts b WHERE id=$1", [id]))[0]?.row as Record<string, unknown>;
  const archived = async (id: string) => (await row(id)).archived_at !== null;
  const audits = async (id: string) => (await q('SELECT action, metadata FROM audit_logs WHERE account_id=$1 AND resource_id=$2 ORDER BY created_at', [pair.a.accountId, id]));
  const labelsOf = async (id: string) => (await q('SELECT name FROM broadcast_labels WHERE broadcast_id=$1 ORDER BY lower(name)', [id])).map((r) => r.name);
  const agent = () => pair.a.users.agent.context;

  beforeAll(async () => { pair = await createTenantPair({ label: 'organise' }); });
  beforeEach(async () => {
    vi.stubEnv('CAMPAIGN_ORGANISE_ENABLED', 'true');
    await q('DELETE FROM broadcast_labels WHERE account_id=ANY($1::uuid[])', [[pair.a.accountId, pair.b.accountId]]);
  });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });

  describe('archive', () => {
    it.each(['scheduled', 'sending', 'paused'])('is refused for a %s campaign, and nothing changes', async (status) => {
      const id = await campaign(status);
      const before = await row(id);
      expect(await code(archiveBroadcast(agent(), id))).toBe('409 campaign_live');
      expect(await row(id)).toEqual(before);
      expect(await audits(id)).toEqual([]);
    });

    it.each(['draft', 'sent', 'failed', 'cancelled'])('takes a %s campaign, once, and changes only archived_at', async (status) => {
      const id = await campaign(status);
      await recipient(id, status === 'draft' ? 'pending' : 'sent');
      const before = await row(id);
      const people = await q('SELECT to_jsonb(r) AS r FROM broadcast_recipients r WHERE broadcast_id=$1', [id]);
      await archiveBroadcast(agent(), id);
      const after = await row(id);
      expect(after).toEqual({ ...before, archived_at: expect.any(String) });
      expect(await q('SELECT to_jsonb(r) AS r FROM broadcast_recipients r WHERE broadcast_id=$1', [id])).toEqual(people);
      await archiveBroadcast(agent(), id);
      expect(await row(id)).toEqual(after);

      await unarchiveBroadcast(agent(), id);
      await unarchiveBroadcast(agent(), id);
      expect(await row(id)).toEqual(before);
      const metadata = { broadcast_id: id };
      expect(await audits(id)).toEqual([{ action: 'broadcast.archived', metadata }, { action: 'broadcast.unarchived', metadata }]);
    });

    it('waits for people held back, and for sends whose outcome is unknown', async () => {
      for (const [status, error] of [['held', null], ['failed', UNCERTAIN_SEND_MESSAGE]] as const) {
        const id = await campaign('sent');
        await recipient(id, status, error);
        expect(await code(archiveBroadcast(agent(), id))).toBe('409 needs_review');
        expect(await archived(id)).toBe(false);
      }
      const flagged = await campaign('failed');
      await recipient(flagged, 'failed', 'x');
      await archiveBroadcast(agent(), flagged);
      await unarchiveBroadcast(agent(), flagged);
      await q('UPDATE broadcast_recipients SET outcome_uncertain_at=now() WHERE broadcast_id=$1', [flagged]);
      expect(await code(archiveBroadcast(agent(), flagged))).toBe('409 needs_review');
    });

    it.each(['dispatching', 'unknown'])("waits for a cancelled campaign's message still %s, until an admin settles it in Needs review", async (status) => {
      const id = await campaign('sending');
      for (let i = 0; i < 2; i++) await recipient(id, 'pending');
      const [{ id: sending }] = await q('SELECT id::text FROM broadcast_recipients WHERE broadcast_id=$1 LIMIT 1', [id]);
      const [{ id: intent }] = await q(`INSERT INTO outbound_intents(account_id,idempotency_key,status,updated_at)
        VALUES($1,$2,$3,now()-interval '1 hour') RETURNING id::text`,
        [pair.a.accountId, `${pair.a.accountId}:${broadcastIntentKey(id, sending, '14155550147')}`, status]);
      expect(await cancelRemainingBroadcast(agent(), id)).toEqual({ cancelled: 1, heldForReview: 1 });
      expect(await code(archiveBroadcast(agent(), id))).toBe('409 needs_review');
      expect(await archived(id)).toBe(false);
      await resolveNeedsReview({ ...pair.a.users.owner.context, userId: pair.a.users.owner.userId }, intent, 'was_sent');
      await archiveBroadcast(agent(), id);
      expect(await archived(id)).toBe(true);
    });

    it('takes a campaign cancelled before it started, whose people were never sent to', async () => {
      const id = await campaign('scheduled');
      await recipient(id, 'pending');
      expect(await cancelScheduledBroadcast(agent(), id)).toBe(true);
      await archiveBroadcast(agent(), id);
      expect(await archived(id)).toBe(true);
    });

    it('gives an API campaign back to the list with its next batch', async () => {
      const id = await campaign('sent');
      await q("UPDATE broadcasts SET kind='api' WHERE id=$1", [id]);
      await archiveBroadcast(agent(), id);
      expect(await claimBroadcastStart(pair.a.accountId, id)).toBe(true);
      expect(await row(id)).toMatchObject({ status: 'sending', archived_at: null });
    });

    it('is left by a campaign that becomes live, and by nothing else', async () => {
      for (const [from, to] of [['draft', 'scheduled'], ['failed', 'sending'], ['cancelled', 'paused']]) {
        const id = await campaign(from);
        await archiveBroadcast(agent(), id);
        await q('UPDATE broadcasts SET status=$2 WHERE id=$1', [id, to]);
        expect(await row(id)).toMatchObject({ status: to, archived_at: null });
      }
      const id = await campaign('failed');
      await archiveBroadcast(agent(), id);
      await q("UPDATE broadcasts SET status='sent' WHERE id=$1", [id]);
      await q("UPDATE broadcasts SET name='Renamed' WHERE id=$1", [id]);
      expect(await archived(id)).toBe(true);
    });

    it('never hides a campaign that is scheduled at the same moment', async () => {
      for (let i = 0; i < 5; i++) {
        const id = await campaign('draft');
        await Promise.all([code(archiveBroadcast(agent(), id)), q("UPDATE broadcasts SET status='scheduled' WHERE id=$1", [id])]);
        expect(await row(id)).toMatchObject({ status: 'scheduled', archived_at: null });
      }
    });
  });

  describe('labels', () => {
    it('sets, replaces and clears, and keeps the spelling the workspace already uses', async () => {
      const [first, second] = [await campaign('sending'), await campaign('draft')];
      expect(await setBroadcastLabels(agent(), first, ['VIP', 'Diwali'])).toEqual(['Diwali', 'VIP']);
      expect(await setBroadcastLabels(agent(), second, ['diwali', 'New'])).toEqual(['Diwali', 'New']);
      expect(await listCampaignLabels(agent(), [first, second])).toEqual({
        labels: [{ name: 'Diwali', campaigns: 2 }, { name: 'New', campaigns: 1 }, { name: 'VIP', campaigns: 1 }],
        by_campaign: { [first]: ['Diwali', 'VIP'], [second]: ['Diwali', 'New'] },
      });
      expect(await setBroadcastLabels(agent(), first, ['vip'])).toEqual(['VIP']);
      expect(await setBroadcastLabels(agent(), first, [])).toEqual([]);
      expect(await labelsOf(first)).toEqual([]);
      expect(await labelsOf(second)).toEqual(['Diwali', 'New']);
    });

    it('allows 50 different labels in a workspace, and saves nothing of a change that passes that', async () => {
      const names = Array.from({ length: 50 }, (_, i) => `Label ${String(i).padStart(2, '0')}`);
      for (let i = 0; i < 5; i++) await setBroadcastLabels(agent(), await campaign('draft'), names.slice(i * 10, i * 10 + 10));
      const id = await campaign('draft');
      await setBroadcastLabels(agent(), id, ['Label 00']);
      expect(await code(setBroadcastLabels(agent(), id, ['Label 01', 'One more']))).toBe('409 label_limit');
      expect(await labelsOf(id)).toEqual(['Label 00']);
    });

    it('finds campaigns by label in any case, newest first, and forgets a deleted campaign', async () => {
      const old = await campaign('sent', 'a', new Date('2026-01-01')), recent = await campaign('sent', 'a', new Date('2026-02-01'));
      for (const id of [old, recent]) await setBroadcastLabels(agent(), id, ['Eid']);
      expect(await campaignIdsWithLabel(agent(), 'EID')).toEqual({ ids: [recent, old], capped: false });
      await q('DELETE FROM broadcasts WHERE id=$1', [recent]);
      expect(await campaignIdsWithLabel(agent(), 'eid')).toEqual({ ids: [old], capped: false });
      expect(await q('SELECT 1 FROM broadcast_labels WHERE broadcast_id=$1', [recent])).toEqual([]);
    });
  });

  describe('tenancy and roles', () => {
    it("refuses another workspace's campaign and shows none of its labels", async () => {
      const theirs = await campaign('draft', 'b');
      await setBroadcastLabels(pair.b.users.agent.context, theirs, ['Theirs']);
      const before = await row(theirs);
      for (const work of [() => archiveBroadcast(agent(), theirs), () => unarchiveBroadcast(agent(), theirs), () => setBroadcastLabels(agent(), theirs, ['Mine'])])
        expect(await code(work())).toBe('404 not_found');
      expect(await row(theirs)).toEqual(before);
      expect(await labelsOf(theirs)).toEqual(['Theirs']);
      expect(await listCampaignLabels(agent(), [theirs])).toEqual({ labels: [], by_campaign: {} });
      expect(await campaignIdsWithLabel(agent(), 'Theirs')).toEqual({ ids: [], capped: false });
      expect(await withTenant(agent(), (tx) => tx.$queryRaw`SELECT 1 FROM broadcast_labels WHERE broadcast_id=${theirs}::uuid`)).toEqual([]);
    });

    it('lets a viewer read and not write, and the worker read only', async () => {
      const id = await campaign('draft');
      await setBroadcastLabels(agent(), id, ['Seen']);
      const viewer = pair.a.users.viewer.context;
      expect((await listCampaignLabels(viewer, [id])).by_campaign).toEqual({ [id]: ['Seen'] });
      await expect(withTenant(viewer, (tx) => tx.$executeRaw`INSERT INTO broadcast_labels(account_id,broadcast_id,name)
        VALUES(${pair.a.accountId}::uuid,${id}::uuid,'No')`)).rejects.toThrow(/row-level security/);
      const worker = { accountId: pair.a.accountId, role: 'owner' as const };
      expect(await withTenant(worker, (tx) => tx.$queryRaw`SELECT name FROM broadcast_labels WHERE broadcast_id=${id}::uuid`, getWorkerPrisma())).toEqual([{ name: 'Seen' }]);
      await expect(withTenant(worker, (tx) => tx.$executeRaw`DELETE FROM broadcast_labels WHERE broadcast_id=${id}::uuid`, getWorkerPrisma()))
        .rejects.toThrow(/permission denied/);
      expect(await labelsOf(id)).toEqual(['Seen']);
    });
  });

  describe('GET /api/broadcasts/[id]/orders', () => {
    let id: string;
    const get = async (user: FixtureUser, broadcastId: string, query = '') => {
      const { GET } = await import('@/app/api/broadcasts/[id]/orders/route');
      return callRoute(GET, await signedRequest(user, 'GET', `/api/broadcasts/${broadcastId}/orders${query}`), { id: broadcastId });
    };

    beforeAll(async () => {
      id = await campaign('sent');
      const buyer = randomUUID();
      await q("INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,'Buyer','+14155550147')", [buyer, pair.a.accountId, pair.a.users.owner.userId]);
      await q(`INSERT INTO broadcast_recipients(account_id,broadcast_id,contact_id,status,sent_at,delivered_at)
        VALUES($1,$2,$3,'delivered',now()-interval '2 days',now()-interval '2 days')`, [pair.a.accountId, id, buyer]);
      for (const [hours, status] of [[30, 'paid'], [20, 'fulfilled'], [10, 'paid'], [5, 'awaiting_payment']])
        await q(`INSERT INTO orders(account_id,source,contact_id,currency,subtotal_minor,shipping_minor,tax_minor,tax_inclusive,total_minor,status,priced_at,created_at)
          VALUES($1,'storefront',$2,'INR',5000,0,0,true,5000,$3,now(),now()-make_interval(hours => $4::int))`, [pair.a.accountId, buyer, status, hours]);
      await q("UPDATE orders SET amount_paid_minor=5000, amount_refunded_minor=2000 WHERE account_id=$1 AND status='fulfilled'", [pair.a.accountId]);
    });

    it('lists exactly the orders the campaign counts, page by page', async () => {
      const { orders: counted, revenue } = (await withTenant(agent(), (tx) => campaignSales(tx, pair.a.accountId, [id])))[id];
      const first = await get(pair.a.users.agent, id, '?limit=2');
      expect(first.status).toBe(200);
      expect(first.headers.get('cache-control')).toBe('private, no-store');
      const page = await first.json();
      expect(page).toMatchObject({ total: counted, capped: false });
      expect(page.orders).toHaveLength(2);
      const rest = await (await get(pair.a.users.agent, id, `?limit=2&cursor=${encodeURIComponent(page.next_cursor)}`)).json();
      expect(rest.next_cursor).toBeNull();
      const all = [...page.orders, ...rest.orders];
      expect(new Set(all.map((o: { id: string }) => o.id)).size).toBe(counted);
      expect(counted).toBe(3);
      // One order has 2,000 refunded: the list adds up to the revenue beside it.
      expect(all.map((o: { net_minor: number }) => o.net_minor).sort()).toEqual([3000, 5000, 5000]);
      expect(revenue).toEqual([{ currency: 'INR', minor: 13000 }]);
      expect(all.every((o: { status: string }) => o.status !== 'awaiting_payment')).toBe(true);
      expect((await get(pair.a.users.agent, id, '?cursor=nonsense')).status).toBe(400);
    });

    it('is empty without orders, 403 for a viewer, 404 for another workspace and while the switch is off', async () => {
      expect(await (await get(pair.a.users.agent, await campaign('sent'))).json()).toEqual({ orders: [], next_cursor: null, total: 0, capped: false });
      expect((await get(pair.a.users.viewer, id)).status).toBe(403);
      expect((await get(pair.b.users.owner, id)).status).toBe(404);
      vi.stubEnv('CAMPAIGN_ORGANISE_ENABLED', '');
      expect((await get(pair.a.users.agent, id)).status).toBe(404);
    });

    it('masks the phone number for a member who may not see it', async () => {
      const mask = (on: boolean) => q('UPDATE account_memberships SET mask_phone_numbers=$3 WHERE account_id=$1 AND user_id=$2', [pair.a.accountId, pair.a.users.agent.userId, on]);
      await mask(false);
      expect(JSON.stringify(await (await get(pair.a.users.agent, id)).json())).toContain('4155550147');
      await mask(true);
      try {
        const body = await (await get(pair.a.users.agent, id)).json();
        expect(body.orders).toHaveLength(3);
        expect(JSON.stringify(body)).not.toContain('4155550147');
      } finally {
        await mask(false);
      }
    });
  });
});
