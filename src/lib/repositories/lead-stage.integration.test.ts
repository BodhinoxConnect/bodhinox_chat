// Risk R6 (Inbox P1.2): the contact panel's lead stage picker moves a deal with a browser
// `deals.update({ stage_id })` through the data gateway, sending no pipeline_id. The move must
// stay inside the deal's own pipeline (deals_stage_pipeline_fkey on account_id, pipeline_id,
// stage_id), viewers are refused, and another workspace's deal or stage is never touched.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import type { QuerySpec, TenantContext } from '@/lib/data/types';
import { executeQuery } from './crm';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantPair,
} from '@/test/tenancy/fixtures';

const databases = fixtureDatabaseUrls();

/** The browser path, exactly as lead-stage-section.tsx calls it. */
const moveStage = (context: TenantContext, dealId: string, stageId: string) =>
  executeQuery({
    resource: 'deals', operation: 'update', values: { stage_id: stageId },
    filters: [{ field: 'id', op: 'eq', value: dealId }], returning: true, projection: 'id,stage_id',
  } as QuerySpec, context, true, false);

async function stageOf(accountId: string, dealId: string): Promise<string> {
  const rows = await fixtureOwnerPool().query('SELECT stage_id::text FROM deals WHERE account_id=$1::uuid AND id=$2::uuid', [accountId, dealId]);
  return rows.rows[0].stage_id;
}

describe.skipIf(!databases)('[TEN-01] inbox lead stage picker: stage moves stay in the deal pipeline and tenant', () => {
  let pair: TenantPair;
  let sameStage: string;
  let otherPipelineStage: string;

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'leadstage' });
    const pool = fixtureOwnerPool();
    const { a } = pair;
    const insert = async (sql: string, params: unknown[]) => (await pool.query(`${sql} RETURNING id::text`, params)).rows[0].id as string;
    // A second stage in the deal's pipeline, and a second pipeline with its own stage.
    sameStage = await insert("INSERT INTO pipeline_stages(account_id,pipeline_id,name,position) VALUES($1::uuid,$2::uuid,'Qualified',1)",
      [a.accountId, a.ids.pipelines]);
    const otherPipeline = await insert("INSERT INTO pipelines(account_id,user_id,name) VALUES($1::uuid,$2::uuid,'Other pipeline')",
      [a.accountId, a.users.owner.userId]);
    otherPipelineStage = await insert("INSERT INTO pipeline_stages(account_id,pipeline_id,name) VALUES($1::uuid,$2::uuid,'Elsewhere')",
      [a.accountId, otherPipeline]);
  }, 60000);

  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60000);

  it('an agent moves the deal to another stage of its own pipeline', async () => {
    const { a } = pair;
    const moved = await moveStage(a.users.agent.context, a.ids.deals, sameStage);
    expect(moved.error).toBeNull();
    expect(moved.data).toEqual([{ id: a.ids.deals, stage_id: sameStage }]);
    expect(await stageOf(a.accountId, a.ids.deals)).toBe(sameStage);
  });

  it("refuses a stage from another of the workspace's pipelines and leaves the deal where it was", async () => {
    const { a } = pair;
    const before = await stageOf(a.accountId, a.ids.deals);
    const moved = await moveStage(a.users.agent.context, a.ids.deals, otherPipelineStage);
    expect(moved.error).not.toBeNull();
    expect(await stageOf(a.accountId, a.ids.deals)).toBe(before);
  });

  it('refuses a viewer', async () => {
    const { a } = pair;
    const before = await stageOf(a.accountId, a.ids.deals);
    const moved = await moveStage(a.users.viewer.context, a.ids.deals, a.ids.pipeline_stages);
    expect(moved.error).not.toBeNull();
    expect(await stageOf(a.accountId, a.ids.deals)).toBe(before);
  });

  it("refuses another workspace's stage, and never moves another workspace's deal", async () => {
    const { a, b } = pair;
    const ownBefore = await stageOf(a.accountId, a.ids.deals);
    const foreignStage = await moveStage(a.users.agent.context, a.ids.deals, b.ids.pipeline_stages);
    expect(foreignStage.error).not.toBeNull();
    expect(await stageOf(a.accountId, a.ids.deals)).toBe(ownBefore);

    const foreignBefore = await stageOf(b.accountId, b.ids.deals);
    const foreignDeal = await moveStage(a.users.owner.context, b.ids.deals, a.ids.pipeline_stages);
    expect(foreignDeal.error === null ? foreignDeal.data : []).toEqual([]);
    expect(await stageOf(b.accountId, b.ids.deals)).toBe(foreignBefore);
  });
});
