import { expect, test, type Page } from '@playwright/test';
import { fixtures, login } from './fixtures';
import { testDatabase } from './global-setup';

// v1.1-f teammate collision (INBOX_COLLISION_ENABLED=true comes from scripts/e2e-server.cjs): two
// members open the same chat in two browser sessions and see each other. The conversation and a
// fresh customer message (so the reply window is open) are seeded straight into the test database;
// WhatsApp is never contacted and the test never presses "Send anyway".

let conversationId = '';
const AGENT = 'E2E agent';

test.beforeAll(async () => {
  const { accountA, users, runId } = fixtures();
  const db = await testDatabase();
  try {
    const phone = `1416${String(Date.now()).slice(-7)}`;
    const existing = await db.query<{ id: string }>(
      `SELECT c.id FROM conversations c JOIN contacts k ON k.id = c.contact_id
       WHERE c.account_id=$1 AND k.name=$2 ORDER BY c.created_at LIMIT 1`,
      [accountA, `Collision ${runId}`],
    );
    if (existing.rows[0]) {
      conversationId = existing.rows[0].id;
    } else {
      const contact = (await db.query<{ id: string }>(
        'INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4) RETURNING id',
        [accountA, users.owner.id, `Collision ${runId}`, phone],
      )).rows[0].id;
      conversationId = (await db.query<{ id: string }>(
        `INSERT INTO conversations(account_id,user_id,contact_id,status,last_message_text,last_message_at)
         VALUES($1,$2,$3,'open','Is anyone there?',NOW()) RETURNING id`,
        [accountA, users.owner.id, contact],
      )).rows[0].id;
    }
    await db.query(
      `INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text)
       VALUES($1,$2,'customer','text','Is anyone there?')`,
      [accountA, conversationId],
    );
  } finally {
    await db.end();
  }
});

async function openChat(page: Page) {
  await page.goto(`/whatsapp/inbox?c=${conversationId}`);
  await expect(page.getByPlaceholder('Type a message')).toBeVisible();
}

test('two members on one chat see each other, typing shows, and Send warns once', async ({ browser }) => {
  // CI's 2-core machines can take 10 s to answer one beat, so there the config's longer limits apply.
  if (!process.env.CI) test.setTimeout(120_000);
  const { users } = fixtures();
  const ownerContext = await browser.newContext();
  const agentContext = await browser.newContext();
  try {
    const ownerPage = await ownerContext.newPage();
    const agentPage = await agentContext.newPage();
    await login(ownerPage, users.owner);
    await login(agentPage, users.agent);
    await openChat(agentPage);
    await openChat(ownerPage);

    const banner = ownerPage.locator('[data-collision-banner]');
    await expect(banner).toContainText(`${AGENT} is also here`);
    await expect(ownerPage.locator('[data-row-viewing]').first()).toBeVisible();

    // The agent types slowly over about one beat (a typing ping every 3 s): the owner sees it on
    // their next beat.
    const agentBox = agentPage.getByPlaceholder('Type a message');
    await agentBox.click();
    await agentBox.pressSequentially('Let me check that', { delay: 400 });
    await expect(banner).toContainText(`${AGENT} is typing`);

    // The owner tries to send while the agent is still typing: a one-time warning, text kept.
    await agentBox.pressSequentially(' for you', { delay: 300 });
    const ownerBox = ownerPage.getByPlaceholder('Type a message');
    await ownerBox.click();
    await ownerBox.fill('I will take this one');
    await ownerBox.press('Enter');
    const warning = ownerPage.locator('[data-collision-warning]');
    await expect(warning).toBeVisible();
    await expect(warning.getByRole('button', { name: 'Send anyway' })).toBeVisible();
    await expect(ownerBox).toHaveValue('I will take this one');
    await warning.getByRole('button', { name: 'Wait' }).click();
    await expect(warning).toHaveCount(0);
    await expect(ownerBox).toHaveValue('I will take this one');

    // The agent leaves: the banner goes once their row is gone or stale.
    await agentPage.goto('/whatsapp/inbox');
    await expect(banner).toHaveCount(0, { timeout: process.env.CI ? 60_000 : 30_000 });
  } finally {
    await ownerContext.close();
    await agentContext.close();
  }
});
