import { expect, test, type Page } from '@playwright/test';
import { fixtures, login } from './fixtures';
import { testDatabase } from './global-setup';

// Saved replies with customer details: picking one with "/" fills the
// contact's details (and a custom field) into the draft, and a fill that
// arrives after the agent opened another chat never lands in that chat's
// draft. Everything is seeded straight into the test database; nothing is
// sent (WhatsApp is never contacted).

let needle = '';
let fieldName = '';
const chats: { conversationId: string; contactId: string; name: string }[] = [];

test.beforeAll(async () => {
  const { accountA, users, runId } = fixtures();
  needle = `qrv${runId}`;
  fieldName = `Plan ${needle}`;
  const db = await testDatabase();
  try {
    // Idempotent so a retried run reuses the same rows.
    const field =
      (await db.query<{ id: string }>('SELECT id FROM custom_fields WHERE account_id=$1 AND field_name=$2', [accountA, fieldName])).rows[0]?.id ??
      (
        await db.query<{ id: string }>(
          'INSERT INTO custom_fields(account_id,user_id,field_name) VALUES($1,$2,$3) RETURNING id',
          [accountA, users.owner.id, fieldName],
        )
      ).rows[0].id;
    chats.length = 0;
    for (const [index, first] of ['Meera', 'Arjun'].entries()) {
      const name = `${first} ${needle}`;
      const contactId =
        (await db.query<{ id: string }>('SELECT id FROM contacts WHERE account_id=$1 AND name=$2', [accountA, name])).rows[0]?.id ??
        (
          await db.query<{ id: string }>(
            'INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4) RETURNING id',
            [accountA, users.owner.id, name, `9177${index}${String(parseInt(runId, 16) % 1e7).padStart(7, '0')}`],
          )
        ).rows[0].id;
      await db.query(
        `INSERT INTO contact_custom_values(account_id,contact_id,custom_field_id,value) VALUES($1,$2,$3,$4)
         ON CONFLICT (contact_id,custom_field_id) DO NOTHING`,
        [accountA, contactId, field, index === 0 ? 'Gold' : 'Silver'],
      );
      const conversationId =
        (await db.query<{ id: string }>('SELECT id FROM conversations WHERE account_id=$1 AND contact_id=$2 LIMIT 1', [accountA, contactId])).rows[0]?.id ??
        (
          await db.query<{ id: string }>(
            `INSERT INTO conversations(account_id,user_id,contact_id,status,last_message_text,last_message_at,assigned_agent_id)
             VALUES($1,$2,$3,'open',$4,NOW(),$5) RETURNING id`,
            [accountA, users.owner.id, contactId, `Question from ${name}`, users.agent.id],
          )
        ).rows[0].id;
      await db.query(
        `INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text)
         SELECT $1,$2,'customer','text',$3
         WHERE NOT EXISTS (SELECT 1 FROM messages WHERE conversation_id=$2 AND content_text=$3)`,
        [accountA, conversationId, `Question from ${name}`],
      );
      chats.push({ conversationId, contactId, name });
    }
    await db.query(
      `INSERT INTO quick_replies(account_id,user_id,title,kind,content_text)
       SELECT $1,$2,$3,'text',$4
       WHERE NOT EXISTS (SELECT 1 FROM quick_replies WHERE account_id=$1 AND title=$3)`,
      [accountA, users.owner.id, needle, `Hi {{first_name|there}}, your plan is {{custom.${fieldName}}}`],
    );
  } finally {
    await db.end();
  }
});

const composer = (page: Page) => page.getByRole('textbox', { name: 'Message', exact: true });

async function openChat(page: Page, index: number) {
  await page.goto(`/whatsapp/inbox?c=${chats[index].conversationId}`);
  await expect(page.getByText(`Question from ${chats[index].name}`).last()).toBeVisible();
}

async function pickSavedReply(page: Page) {
  await composer(page).click();
  await composer(page).pressSequentially(`/${needle}`);
  await page.getByRole('option', { name: new RegExp(`/${needle}`) }).click();
}

test.describe('saved replies with customer details', () => {
  test('picking a saved reply fills the contact and custom field into the draft', async ({ page }) => {
    await login(page, fixtures().users.agent);
    await openChat(page, 0);
    await pickSavedReply(page);
    await expect(composer(page)).toHaveValue('Hi Meera, your plan is Gold');
  });

  test("a late fill never lands in the next chat's draft", async ({ page }) => {
    await login(page, fixtures().users.agent);
    await openChat(page, 0);

    // Hold the first contact's custom-value read until the agent has switched chats.
    const isHeldRead = (url: string) => url.includes('/api/crm/contact-custom-values') && url.includes(chats[0].contactId);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let seen = false;
    await page.route((url) => isHeldRead(url.toString()), async (route) => {
      seen = true;
      await held;
      await route.continue();
    });

    await pickSavedReply(page);
    await expect.poll(() => seen).toBe(true);
    await expect(composer(page)).toHaveValue('');

    // Switch in the app (no reload), so the composer stays mounted.
    await page.getByText(chats[1].name).first().click();
    await expect(page.getByText(`Question from ${chats[1].name}`).last()).toBeVisible();
    const answered = page.waitForResponse((response) => isHeldRead(response.url()));
    release();
    await answered;

    // The fill for the first customer resolved; the second chat's draft stays empty.
    await page.waitForTimeout(500);
    await expect(composer(page)).toHaveValue('');
    await page.unrouteAll();
  });
});
