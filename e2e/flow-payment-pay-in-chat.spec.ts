import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { fixtures, login } from './fixtures';
import { withDb } from './journeys';
import { pickOption } from './ui';

// v2.1-c: a payment step that already stores "pay in chat" shows how the customer pays, so it can be switched to
// the payment link and back. Runs with the WhatsApp Pay switches off, like production: steps that do not store it
// never show the choice.

async function seedFlow(pay: Record<string, unknown>): Promise<string> {
  const f = fixtures();
  const id = randomUUID();
  await withDb(async (db) => {
    await db.query(`INSERT INTO flows(id,account_id,user_id,name,status,trigger_type,trigger_config,entry_node_id)
      VALUES($1,$2,$3,$4,'draft','keyword',$5,'start')`,
    [id, f.accountA, f.users.admin.id, `Pay in chat ${id.slice(0, 8)}`, JSON.stringify({ keywords: [`pay${id.slice(0, 8)}`] })]);
    await db.query(`INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES
      ($1,$2,'start','start','{"next_node_key":"pay"}'),($1,$2,'pay','payment_link',$3),($1,$2,'thanks','end','{}')`,
    [f.accountA, id, JSON.stringify({ amount: '499', currency: 'INR', message: 'Pay here', paid_next: 'thanks', ...pay })]);
  });
  return id;
}

const storedMethod = (id: string) => withDb(async (db) =>
  (await db.query("SELECT config->>'method' AS method FROM flow_nodes WHERE flow_id=$1 AND node_type='payment_link'", [id])).rows[0]?.method ?? null);

async function openStep(page: Page, id: string) {
  await page.goto(`/flows/${id}`);
  await page.locator('.react-flow__node[data-id="pay"]').click();
  const panel = page.getByTestId('step-panel');
  await expect(panel).toBeVisible();
  return panel;
}

test('a step that stores pay in chat can be switched to the payment link and back', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const id = await seedFlow({ method: 'pay_in_chat' });
  await login(page, fixtures().users.admin);
  let panel = await openStep(page, id);
  const method = () => panel.getByRole('combobox', { name: 'How the customer pays' });
  await expect(method()).toContainText('Pay in chat on WhatsApp');

  await pickOption(page, method(), 'Payment link');
  // Stored as before the feature: the link is the default and leaves no method behind.
  await expect.poll(() => storedMethod(id), { timeout: 15_000 }).toBeNull();
  await expect(method()).toContainText('Payment link');
  await pickOption(page, method(), 'Pay in chat on WhatsApp');
  await expect.poll(() => storedMethod(id), { timeout: 15_000 }).toBe('pay_in_chat');

  // A reload reads it back.
  panel = await openStep(page, id);
  await expect(method()).toContainText('Pay in chat on WhatsApp');
});

test('a payment link step shows no choice while WhatsApp Pay is off', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const id = await seedFlow({});
  await login(page, fixtures().users.admin);
  const panel = await openStep(page, id);
  await expect(panel.getByLabel('Amount').first()).toBeVisible();
  await expect(panel.getByText('How the customer pays')).toHaveCount(0);
});
