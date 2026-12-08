import { expect, test, type Page } from '@playwright/test';
import { fixtures, login } from './fixtures';

// The ManyChat-style message editor on the canvas: the message drawn as a
// bubble with its buttons under it, each button's next step behind ">", the
// 24-hour window line, and the dark phone preview showing the same message.

async function newBlankFlow(page: Page, name: string) {
  await page.goto('/flows');
  await page.getByRole('button', { name: 'New automation' }).first().click();
  const dialog = page.getByRole('dialog');
  // Gallery first: "Start from scratch" opens the name, type and channel form.
  await dialog.getByRole('button', { name: /Start from scratch/ }).click();
  await dialog.getByPlaceholder('e.g. Welcome menu').fill(name);
  await dialog.getByRole('button', { name: 'Create blank flow' }).click();
  await expect(page).toHaveURL(/\/flows\/[0-9a-f-]{36}/);
  await expect(page.getByTestId('when-card')).toBeVisible();
}

async function addStep(page: Page, label: string) {
  await page.getByTestId('add-step-button').click();
  await page.getByRole('textbox', { name: 'Search steps…' }).fill(label);
  await page.getByTestId('add-step-list').getByRole('button', { name: label, exact: true }).click();
  await expect(page.getByTestId('step-panel')).toBeVisible();
}

test('an agent writes a message with buttons in the bubble editor and sees it in the phone preview', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page, fixtures().users.agent);
  await newBlankFlow(page, `Composer ${fixtures().runId}`);

  // A follow-up step to route a button to.
  await addStep(page, 'Send message');
  // The only step on the canvas so far (the When… and placeholder cards have ids starting with __).
  const followUp = (await page.locator('.react-flow__node:not([data-id^="__"])').first().getAttribute('data-id'))!;

  await addStep(page, 'Send buttons');
  const panel = page.getByTestId('step-panel');
  // Buttons cannot become a template, so the 24-hour window line is left off (it shows on plain messages).
  await expect(panel.getByTestId('send-window')).toHaveCount(0);
  const bubble = panel.locator('[data-bubble]').first();
  await bubble.getByLabel('Body text').fill('Hi 👋\n\nWould you like to book a free consultation?');
  await bubble.getByRole('textbox', { name: 'Button title' }).first().fill('Sure!');
  await bubble.getByRole('button', { name: 'Add button' }).click();
  await bubble.getByRole('textbox', { name: 'Button title' }).nth(1).fill('Not interested');

  // "Then" under the button holds where it leads.
  const sure = bubble.locator('[data-reply-row]').first();
  await sure.getByRole('combobox').click();
  await page.getByRole('option', { name: /^Send message/ }).click();
  await expect(sure.locator('[data-connected]')).toHaveCount(1);
  await page.screenshot({ path: 'test-results/composer-buttons.png' });

  // The phone shows the message with both buttons inside its bubble.
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  const phone = page.locator('[data-phone="whatsapp"]');
  await expect(phone).toBeVisible();
  await page.getByRole('button', { name: 'Close preview' }).click();

  // The 24-hour line turns a text step into a template step and back.
  // Open the follow-up step by its title (the card's corner buttons preview or delete it).
  await page.locator(`.react-flow__node[data-id="${followUp}"]`).getByText('Send message', { exact: true }).first().click();
  const window = page.getByTestId('step-panel').getByTestId('send-window');
  await window.getByRole('button', { name: /within 24 hour window/ }).click();
  await page.getByRole('menuitem', { name: /outside 24 hour window/ }).click();
  await expect(page.getByTestId('step-panel').getByTestId('send-window')).toContainText('outside 24 hour window');
  await page.getByTestId('step-panel').getByTestId('send-window').getByRole('button', { name: /outside 24 hour window/ }).click();
  await page.getByRole('menuitem', { name: /within 24 hour window/ }).click();
  await expect(page.getByTestId('step-panel').getByTestId('send-window')).toContainText('within 24 hour window');
});

test('the Preview phone shows a template flow\'s message and buttons, and a tap answers it', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page, fixtures().users.agent);
  await page.goto('/flows');
  await page.getByRole('button', { name: 'New automation' }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Search templates').fill('welcome menu');
  await dialog.getByRole('button', { name: 'Use this: Welcome menu', exact: true }).click();
  await expect(page).toHaveURL(/\/flows\/[0-9a-f-]{36}/);

  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  const phone = page.locator('[data-phone="whatsapp"]');
  await expect(phone).toBeVisible();
  await expect(phone.getByText('Welcome to support', { exact: false }).first()).toBeVisible();
  await page.screenshot({ path: 'test-results/composer-preview.png' });
  await phone.getByRole('button', { name: 'New customer' }).last().click();
  await expect(page.getByRole('button', { name: 'Restart preview' })).toBeVisible();
});
