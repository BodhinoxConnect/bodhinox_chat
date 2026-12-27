import { randomBytes, randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { login } from './fixtures';
import { removeWorkspaces, seedWorkspace, withDb, type Workspace } from './journeys';
import { confirmInApp } from './ui';

// ca3-c: calls the AI made whose result nobody knows, on Settings, Needs review. The calls are seeded: no phone rings, and "Call again" only makes the
// request wait. Dialling itself has database tests.

const run = randomBytes(4).toString('hex');
let workspace: Workspace;

/** A dial of half an hour ago without a clear answer. `talked`: the person was on the phone, so nobody may be called again. */
async function seedDial(name: string, digit: number, talked: boolean): Promise<string> {
  return withDb(async (db) => {
    const { accountId, owner } = workspace, number = `91900${String(Date.now()).slice(-6)}${digit}`;
    const one = async (sql: string, values: unknown[]) => (await db.query<{ id: string }>(sql, values)).rows[0].id;
    const contactId = await one('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4) RETURNING id', [accountId, owner.id, name, `+${number}`]);
    const lineId = await one("INSERT INTO voice_lines(account_id,label,phone_number) VALUES($1,$2,$3) RETURNING id", [accountId, `Line ${digit}`, `1422${String(Date.now()).slice(-6)}${digit}`]);
    const callId = await one(
      `INSERT INTO voice_calls(account_id,channel,direction,status,line_id,contact_id,livekit_call_id,language,purpose,max_call_seconds,started_at,answered_at,ended_at,duration_seconds,ended_by,end_reason)
       VALUES($1,'pstn','outbound',$2,$3,$4,$5,'en-IN','service',300,now() - interval '35 minutes',CASE WHEN $6 THEN now() - interval '34 minutes' END,now() - interval '30 minutes',CASE WHEN $6 THEN 240 END,'sweep','sweep_timeout')
       RETURNING id`, [accountId, talked ? 'completed' : 'failed', lineId, contactId, `e2e_${randomUUID()}`, talked]);
    await db.query("INSERT INTO voice_call_events(account_id,call_id,event_key,kind,source,applied,occurred_at) VALUES($1,$2,'app:dial_sent','dial_sent','app',false,now() - interval '35 minutes')", [accountId, callId]);
    const id = await one(
      `INSERT INTO voice_call_requests(account_id,contact_id,line_id,purpose,created_by,state,code,attempts,call_id,phone_number)
       VALUES($1,$2,$3,'service',$4,'unclear','no_word',1,$5,$6) RETURNING id`, [accountId, contactId, lineId, owner.id, callId, number]);
    await db.query("INSERT INTO outbound_intents(account_id,idempotency_key,status,created_at) VALUES($1,$2,'unknown',now() - interval '35 minutes')", [accountId, `${accountId}:voice-dial:${id}:${callId}`]);
    return id;
  });
}
const stateOf = (id: string) => withDb(async (db) => (await db.query<{ state: string }>('SELECT state FROM voice_call_requests WHERE id=$1', [id])).rows[0].state);

test.beforeAll(async () => {
  workspace = await seedWorkspace('voice-review');
  await withDb((db) => db.query(`INSERT INTO account_entitlement_overrides(account_id, features, limits, reason, set_by_email)
    VALUES ($1, '{"voice_agent":true}'::jsonb, '{}'::jsonb, 'e2e voice review', 'e2e@example.invalid')`, [workspace.accountId]));
});
test.afterAll(async () => { if (workspace) await removeWorkspaces([workspace.accountId], [workspace.owner.id]); });

test('an owner decides on calls of the AI with an unknown result, on a computer and a phone', async ({ page }, info) => {
  test.setTimeout(300_000);
  const again = `Asha ${run}`, talked = `Ravi with a rather long name for a small phone ${run}`;
  const [againId, talkedId] = [await seedDial(again, 1, false), await seedDial(talked, 2, true)];

  await login(page, workspace.owner);
  await page.goto('/settings?tab=needs-review');
  const panel = page.locator('[data-support-area="settings.needs-review"]');
  await expect(panel.getByText('Call made by the AI')).toHaveCount(2, { timeout: 60_000 });
  // Whoever was on the phone is not called again: only "Mark as handled".
  await expect(panel.getByRole('button', { name: 'Call again' })).toHaveCount(1);
  await expect(panel.getByRole('button', { name: 'Mark as handled' })).toHaveCount(1);

  for (const mode of ['light', 'dark']) for (const [width, height] of [[1280, 800], [360, 740]]) {
    await page.setViewportSize({ width, height });
    await page.evaluate((value) => { document.documentElement.dataset.mode = value; }, mode);
    await expect(panel.getByRole('button', { name: 'Call again' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${mode} ${width}`).toBeLessThanOrEqual(1);
    await page.screenshot({ path: info.outputPath(`review-${width}-${mode}.png`), animations: 'disabled' });
  }

  await panel.getByRole('button', { name: 'Call again' }).click();
  await expect(page.getByText(`Call ${again} again?`)).toBeVisible();
  await confirmInApp(page, 'Call again');
  await expect(panel.getByRole('link', { name: again })).toHaveCount(0);
  expect(await stateOf(againId)).toBe('waiting');
  await panel.getByRole('button', { name: 'Mark as handled' }).click();
  await expect(page.locator('[data-support-area="settings.needs-review"]')).toHaveCount(0);
  expect(await stateOf(talkedId)).toBe('done');
});
