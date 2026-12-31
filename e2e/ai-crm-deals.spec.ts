import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import en from '../messages/en.json';
import { login, settled } from './fixtures';
import { removeWorkspaces, seedWorkspace, withDb, type Workspace } from './journeys';

// v3.4-d: which CRM fields the AI may use, the steps along which it may move a lead, and its moves on the lead and the contact. The steps are
// saved for real. The CRM is answered here (no CRM is connected in these tests): its route is tested in src/lib/integrations/crm. What the AI
// does with either is tested in src/lib/ai/ai-deal-moves.integration.test.ts.
const t = en.Pipelines.aiMoves, d = en.Crm.display;
const [pipeline, contact, deal] = [randomUUID(), randomUUID(), randomUUID()];
const stage = { New: randomUUID(), Qualified: randomUUID(), Proposal: randomUUID() };
let shop: Workspace;

test.beforeAll(async () => {
  shop = await seedWorkspace('ai-crm-deals');
  const { accountId, owner } = shop;
  await withDb(async (db) => {
    await db.query("INSERT INTO contacts(id,account_id,user_id,phone,name) VALUES($1,$2,$3,'919800000561','Asha Verma')", [contact, accountId, owner.id]);
    await db.query("INSERT INTO pipelines(id,account_id,user_id,name) VALUES($1,$2,$3,'Sales')", [pipeline, accountId, owner.id]);
    for (const [i, [name, id]] of Object.entries(stage).entries())
      await db.query('INSERT INTO pipeline_stages(id,account_id,pipeline_id,name,position) VALUES($1,$2,$3,$4,$5)', [id, accountId, pipeline, name, i]);
    await db.query("INSERT INTO deals(id,account_id,user_id,pipeline_id,stage_id,contact_id,title) VALUES($1,$2,$3,$4,$5,$6,'Villa')",
      [deal, accountId, owner.id, pipeline, stage.Qualified, contact]);
    // The second move came from a stage that was deleted since.
    for (const [ago, from] of [[1, stage.New], [2, randomUUID()]] as const)
      await db.query("INSERT INTO contact_activity(account_id,contact_id,kind,detail,created_at) VALUES($1,$2,'deal_stage_moved',$3,now()-$4*interval '1 hour')",
        [accountId, contact, JSON.stringify({ by: 'ai', deal_id: deal, from_stage_id: from, to_stage_id: stage.Qualified, message_id: randomUUID() }), ago]);
  });
});
test.afterAll(async () => { if (shop) await removeWorkspaces([shop.accountId], [shop.owner.id]); });

const noSideways = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
const steps = (page: Page) => page.getByTestId('ai-moves');
async function manage(page: Page) {
  await page.goto('/pipelines');
  // The menu closes when the board arrives under it.
  await settled(page);
  await page.getByRole('button', { name: /Sales/ }).first().click();
  await page.getByRole('menuitem', { name: en.Sales.pipeline.manageStages }).click();
  return page.getByRole('dialog', { name: en.Pipelines.settings.managePipeline });
}
const savedSteps = () => withDb(async (db) => (await db.query(
  'SELECT from_stage_id, to_stage_id, when_text FROM ai_deal_moves WHERE pipeline_id=$1 ORDER BY created_at', [pipeline])).rows);

test('an admin adds a step, sees what is wrong before and after saving, and removes it', async ({ page }) => {
  test.slow(); // the first page of the run is compiled here
  await login(page, shop.owner);
  let sheet = await manage(page);
  await expect(steps(page)).toContainText(t.empty);
  await sheet.getByRole('button', { name: t.add }).click();
  const one = sheet.getByRole('group', { name: 'Step 1' });
  await expect(one.getByLabel(t.when)).toBeFocused();
  const save = sheet.getByRole('button', { name: en.Pipelines.settings.saveChanges });

  await save.click();
  await expect(one.getByRole('alert')).toHaveText(t.whenMissing);
  await one.getByLabel(t.when).fill('asks for a price');
  await expect(one.getByRole('alert')).toHaveCount(0);
  // New to New: refused at once, on the stage.
  await one.getByLabel(t.to).click();
  await page.getByRole('option', { name: 'New', exact: true }).click();
  await expect(one.getByRole('alert')).toHaveText(t.same);
  await one.getByLabel(t.to).click();
  await page.getByRole('option', { name: 'Qualified' }).click();

  // The server refuses once: the window stays open with what was typed.
  await page.route('**/ai-moves', (route) => (route.request().method() === 'PUT' ? route.fulfill({ status: 400, json: { code: 'invalid' } }) : route.fallback()), { times: 1 });
  await save.click();
  await expect(page.getByText(t.refused)).toBeVisible();
  await expect(one.getByLabel(t.when)).toHaveValue('asks for a price');
  await page.unroute('**/ai-moves');
  await save.click();
  await expect(sheet).toBeHidden();
  expect(await savedSteps()).toEqual([{ from_stage_id: stage.New, to_stage_id: stage.Qualified, when_text: 'asks for a price' }]);

  sheet = await manage(page);
  await sheet.getByRole('button', { name: t.remove }).click();
  await expect(steps(page)).toBeFocused();
  await expect(steps(page)).toContainText(t.empty);
  await sheet.getByRole('button', { name: en.Pipelines.settings.saveChanges }).click();
  await expect(sheet).toBeHidden();
  expect(await savedSteps()).toEqual([]);
});

test('with the switch off the pipeline window is as before', async ({ page }) => {
  await page.route('**/ai-moves', (route) => route.fulfill({ json: { available: false, moves: [] } }));
  await login(page, shop.owner);
  const answered = page.waitForResponse('**/ai-moves');
  const sheet = await manage(page);
  await answered;
  await expect(sheet.getByRole('button', { name: en.Pipelines.settings.saveChanges })).toBeVisible();
  await expect(sheet.getByText(t.title)).toHaveCount(0);
});

test('a move by the AI is on the lead and on the contact, on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, shop.owner);
  await page.goto(`/pipelines?deal=${deal}`);
  const moves = page.getByRole('region', { name: t.history });
  await expect(moves.getByRole('listitem')).toHaveCount(2);
  await expect(moves.getByText('Moved from New to Qualified by AI')).toBeVisible();
  await expect(moves.getByText(t.movedUnknown)).toBeVisible();
  await noSideways(page);
  await page.goto(`/contacts/${contact}`);
  await expect(page.getByText('Moved from New to Qualified by AI')).toBeVisible();
  await noSideways(page);
});

/** The CRM routes, answered from `state`; each save is kept. */
async function crm(page: Page, ai: string[] | undefined) {
  const shown = [{ name: 'plan', label: 'Plan' }, { name: 'city', label: 'City' }];
  const state = { display_fields: shown, ai_read_fields: ai, saves: [] as unknown[] };
  await page.route(/\/api\/integrations\/crm(\/hubspot(\/fields)?)?(\?.*)?$/, async (route) => {
    const url = route.request().url();
    if (url.includes('/fields')) return route.fulfill({ json: { fields: [...shown, { name: 'tier', label: 'Tier' }].map((f) => ({ ...f, type: 'text' })) } });
    if (route.request().method() === 'PATCH') {
      const body = route.request().postDataJSON() as { ai_read_fields?: string[] };
      state.saves.push(body);
      if (body.ai_read_fields) state.ai_read_fields = body.ai_read_fields;
      return route.fulfill({ json: {} });
    }
    return route.fulfill({ json: { providers: [{ provider: 'hubspot', available: true, connection: { status: 'active', connected_at: '2027-04-01T00:00:00Z', settings: {
      external_label: '4242', push_new_contacts: true, field_map: [], display_fields: state.display_fields, chat_link_field: null, chat_link_ready: true,
      last_error_code: null, last_synced_at: null, ...(state.ai_read_fields ? { ai_read_fields: state.ai_read_fields } : {}) } } }] } });
  });
  await page.goto('/settings?tab=integrations&app=crm');
  await page.getByRole('button', { name: new RegExp(d.row) }).click();
  return { state, sheet: page.getByRole('dialog', { name: d.title }) };
}

test('an admin ticks a CRM field for the AI, on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, shop.owner);
  const { state, sheet } = await crm(page, []);
  await expect(sheet.getByText(d.aiHelp)).toBeVisible();
  const tick = (field: string) => sheet.getByRole('checkbox', { name: `${field}: ${d.aiUse}` });
  await expect(tick('Plan')).not.toBeChecked();
  await expect(tick('Tier')).toHaveCount(0);
  await tick('Plan').press('Space');
  await tick('City').click();
  await settled(page);
  await noSideways(page);
  // No longer shown: the tick goes too.
  await sheet.getByRole('checkbox', { name: 'City', exact: true }).click();
  await expect(tick('City')).toHaveCount(0);
  await sheet.getByRole('button', { name: d.save }).click();
  await expect(sheet).toBeHidden();
  expect(state.saves).toEqual([{ display_fields: ['plan'], ai_read_fields: ['plan'] }]);
  await expect(page.getByText('Used by the AI: 1')).toBeVisible();
});

test('with the switch off the CRM window says nothing about the AI', async ({ page }) => {
  await login(page, shop.owner);
  const { state, sheet } = await crm(page, undefined);
  await expect(sheet.getByRole('checkbox', { name: 'Plan', exact: true })).toBeChecked();
  await expect(sheet.getByText(d.aiUse)).toHaveCount(0);
  await sheet.getByRole('button', { name: d.save }).click();
  await expect(sheet).toBeHidden();
  expect(state.saves).toEqual([{ display_fields: ['plan', 'city'] }]);
});
