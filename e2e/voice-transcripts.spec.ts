import { expect, test, type Request } from '@playwright/test';
import en from '../messages/en.json';
import { fixtures, login } from './fixtures';
import { testDatabase } from './global-setup';

// v1.5-a voice notes as text. VOICE_TRANSCRIPTS_ENABLED and a made-up provider key are set in scripts/e2e-server.cjs; no
// worker runs, so a note that is asked for stays pending and no provider is ever called. Everything else is seeded.
const t = en.InboxTranscripts;

test('a team reads, asks for and finds the text of voice notes', async ({ page }, info) => {
  test.slow();
  const { accountA, runId, users } = fixtures();
  const key = `${runId}${info.retry}`;
  const word = `tamarind${key}`;
  const db = await testDatabase();
  let chat: string;
  const notes: string[] = [];
  try {
    const one = async (sql: string, values: unknown[]) => (await db.query<{ id: string }>(`${sql} RETURNING id`, values)).rows[0].id;
    await db.query('INSERT INTO ai_workspace_settings(account_id,transcripts_enabled) VALUES($1,true) ON CONFLICT (account_id) DO UPDATE SET transcripts_enabled=true', [accountA]);
    const contact = await one('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4)',
      [accountA, users.owner.id, `Voice ${key}`, `9166${info.retry}${String(parseInt(runId, 16) % 1e7).padStart(7, '0')}`]);
    chat = await one("INSERT INTO conversations(account_id,user_id,contact_id,status,last_message_text,last_message_at,assigned_agent_id) VALUES($1,$2,$3,'open','[audio]',now(),$4)",
      [accountA, users.owner.id, contact, users.agent.id]);
    for (const minutes of [3, 2, 1])
      notes.push(await one("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,media_url,created_at) VALUES($1,$2,'customer','audio','/api/whatsapp/media/1',now() - $3 * interval '1 minute')", [accountA, chat, minutes]));
    await db.query("INSERT INTO message_transcripts(account_id,message_id,status,text,language) VALUES($1,$2,'ready',$3,'en')", [accountA, notes[0], `Please send the ${word} jar`]);
    await db.query("INSERT INTO message_transcripts(account_id,message_id,status,error_code) VALUES($1,$2,'failed','timeout')", [accountA, notes[1]]);
  } finally {
    await db.end();
  }
  await page.route('**/api/whatsapp/media/1', (route) => route.fulfill({ status: 404 }));
  await login(page, users.agent);
  await page.goto(`/whatsapp/inbox?c=${chat}`);
  const note = (index: number) => page.locator(`[data-message-id="${notes[index]}"]`);
  // The dev server compiles the chat's routes on the first open.
  await expect(note(0)).toContainText(`Please send the ${word} jar`, { timeout: 60_000 });
  await expect(note(1)).toContainText(t.reasons.timeout);
  await expect(note(1).getByRole('button', { name: t.tryAgain })).toBeVisible();
  // A press can be lost while the chat still loads (its media settle, the dev server reloads the page): press until one is
  // answered. The route compiles on this first call, so the answer gets the test's time, not one expect's.
  const isRequest = (r: Request) => r.method() === 'POST' && r.url().endsWith(`/api/inbox/transcripts/${notes[2]}`);
  await expect(async () => {
    if (await note(2).getByText(t.pending).isVisible()) return;
    const sent = page.waitForRequest(isRequest, { timeout: 5_000 });
    sent.catch(() => undefined);
    await note(2).getByRole('button', { name: t.transcribe }).click({ timeout: 5_000 });
    expect((await (await sent).response())?.ok()).toBe(true);
  }).toPass();
  await expect(note(2)).toContainText(t.pending);

  await page.getByRole('button', { name: en.Inbox.conversationList.searchInMessages }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('searchbox').fill(word);
  await dialog.getByRole('button', { name: new RegExp(word) }).click();
  await expect(note(0)).toBeVisible();
});

test('an admin turns voice notes as text on and off on the AI page', async ({ page }) => {
  await login(page, fixtures().users.admin);
  await page.goto('/agents?tab=features');
  const toggle = page.getByRole('switch', { name: en.AiStudio.features.items.transcribe.name });
  await expect(toggle).toBeVisible();
  const before = await toggle.getAttribute('aria-checked');
  for (const expected of [before === 'true' ? 'false' : 'true', before!]) {
    const saved = page.waitForResponse((r) => r.url().endsWith('/api/ai/settings') && r.request().method() === 'PUT');
    await toggle.click();
    expect((await saved).ok()).toBe(true);
    await expect(toggle).toHaveAttribute('aria-checked', expected);
  }
});
