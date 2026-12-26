import { expect, test, type Locator, type Page } from '@playwright/test';
import { fixtures, login, settled } from './fixtures';
import ar from '../messages/ar.json';
import en from '../messages/en.json';

// A05 pull request 1 (FLOW_EXTRA_STEPS_ENABLED and FLOW_ENTRY_LIMIT_ENABLED, on in scripts/e2e-server.cjs): an author
// sets a map pin, "Skip if we already know the answer", a returning customer condition and the entry limit with the
// keyboard only, and finds them again after a reload. Then a look at phone width, dark, and right to left.

const saved = (page: Page) => expect(page.locator('[data-save-state="saved"]')).toBeVisible({ timeout: 20_000 });
const steps = (page: Page) => page.getByTestId('basic-builder').getByRole('navigation', { name: 'Steps' });
const editor = (page: Page) => page.getByTestId('step-editor');

/** Presses a control as a keyboard user does. */
async function press(target: Locator, key = 'Enter') {
  await target.focus();
  await expect(target).toBeFocused();
  await target.press(key);
}

/** Opens a list or menu with the keyboard, goes to a choice by typing its name, and takes it. */
async function choose(page: Page, trigger: Locator, name: string, role: 'option' | 'menuitem' | 'menuitemradio' = 'option', whole: string | RegExp = name) {
  await press(trigger);
  const choice = page.getByRole(role, { name: whole, exact: true });
  await expect(choice).toBeVisible();
  await page.keyboard.type(name);
  await expect(choice).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(choice).toBeHidden();
}

async function addStep(page: Page, name: string) {
  await choose(page, steps(page).getByRole('button', { name: 'More steps' }), name, 'menuitem');
  await expect(editor(page)).toHaveAttribute('aria-label', name);
}

/** The dry run and Settings are in the editor's menu. */
const fromMenu = (page: Page, name: string) => choose(page, page.getByTestId('editor-more'), name, 'menuitem');

const noSideScroll = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'the page scrolls sideways').toBe(true);

test('an author sets the new steps and the entry limit with the keyboard, and finds them after a reload', async ({ page }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  // next dev's own badge sits on top of the forms at phone width. It is not in the product.
  await page.addInitScript(() => {
    const style = document.createElement('style');
    style.textContent = 'nextjs-portal { display: none; }';
    document.addEventListener('DOMContentLoaded', () => document.head.append(style));
  });
  await login(page, fixtures().users.agent);
  await page.goto('/flows');
  await page.getByRole('button', { name: 'Add automation' }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: /Start from scratch/ }).click();
  await dialog.getByPlaceholder('e.g. Welcome menu').fill(`Extra steps ${fixtures().runId}`);
  await dialog.getByRole('button', { name: 'Add blank flow' }).click();
  await expect(page.getByTestId('when-card')).toBeVisible();
  await choose(page, page.getByTestId('editor-more'), 'Simple builder', 'menuitemradio');

  await test.step('a map pin: not a point, then a point, a name and an address', async () => {
    await addStep(page, 'Send location');
    const point = editor(page).getByLabel('Google Maps link or map point');
    // Nothing typed yet: the publish check's words, at the field and not a second time in the list below.
    await expect(editor(page).getByText(/Enter the latitude/)).toHaveCount(1);
    await expect(point).toHaveAccessibleDescription(/Enter the latitude/);
    await point.focus();
    await page.keyboard.type('MG Road');
    await expect(point).toHaveAttribute('aria-invalid', 'true');
    await expect(point).toHaveAccessibleDescription(/Paste the full Google Maps link/);
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('12.9716, 77.5946');
    await expect(point).not.toHaveAttribute('aria-invalid', 'true');
    await expect(editor(page).getByRole('link', { name: 'Check on Google Maps' })).toHaveAttribute('href', /query=12\.9716,77\.5946$/);
    await editor(page).getByLabel('Place name (optional)').focus();
    await page.keyboard.type('Our shop');
    await editor(page).getByLabel('Address (optional)').focus();
    await page.keyboard.type('12 MG Road, Bengaluru');
    await expect(page.getByTestId('step-phone').getByRole('img', { name: 'Send location' })).toBeVisible();
    await expect(page.getByTestId('step-phone')).toContainText('12 MG Road, Bengaluru');
    await page.screenshot({ path: 'test-results/extra-steps-pin.png', animations: 'disabled' });
  });

  await test.step('a question that is skipped when the answer is known', async () => {
    await addStep(page, 'Ask question');
    await editor(page).getByLabel('Prompt sent to the customer').focus();
    await page.keyboard.type('What is your name?');
    const tick = editor(page).getByRole('checkbox', { name: 'Skip if we already know the answer' });
    await press(tick, 'Space');
    await expect(tick).toBeChecked();
    await expect(tick).toHaveAccessibleDescription(/Choose where to save the answer first/);
    await choose(page, editor(page).getByLabel('Save answer to'), 'name');
    await expect(tick).not.toHaveAttribute('aria-invalid', 'true');
    await expect(editor(page).getByText(/only the name on the customer's profile/)).toBeVisible();
  });

  await test.step('a condition for new customers', async () => {
    await addStep(page, 'If / else');
    await choose(page, editor(page).getByLabel('If', { exact: true }).first(), 'New or returning customer');
    const choice = editor(page).getByRole('radiogroup', { name: 'New or returning customer' });
    await expect(choice.getByRole('radio', { name: 'Returning customer' })).toBeChecked();
    await expect(choice).toHaveAccessibleDescription(/more than 24 hours before/);
    await press(choice.getByRole('radio', { name: 'New customer' }), 'Space');
    await expect(choice.getByRole('radio', { name: 'New customer' })).toBeChecked();
    // The map pin leads to it.
    await press(steps(page).getByRole('button', { name: /^Send location/ }).first());
    await choose(page, editor(page).getByRole('combobox', { name: 'Then' }), 'If / else', 'option', /^If \/ else/);
  });

  await test.step('once in three days for one person', async () => {
    await fromMenu(page, 'Flow settings');
    const panel = page.getByTestId('flow-settings-panel');
    await choose(page, panel.getByRole('combobox', { name: 'How often one person may enter' }), 'Once in a set time');
    const time = panel.getByLabel('Waiting time');
    await expect(time).toHaveValue('1');
    await time.focus();
    // Too long is cut to the longest time, never sent as it is.
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('400');
    await page.keyboard.press('Tab');
    await expect(time).toHaveValue('365');
    await time.focus();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('3');
    await page.keyboard.press('Tab');
    await expect(panel.getByText(/A clear choice is not limited/)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(panel).toBeHidden();
  });

  await saved(page);
  const flowId = /flows\/([0-9a-f-]{36})/.exec(page.url())![1];
  await page.reload();
  const list = steps(page);

  // The map pin's own words come from the Inbox, which Arabic has; the rest of the builder is in English there.
  const seePin = async (words = en.Inbox.location) => {
    await press(list.getByRole('button', { name: /^Send location/ }).first());
    await expect(editor(page).getByLabel(words.point)).toHaveValue('12.9716, 77.5946');
    await expect(editor(page).getByLabel(words.name)).toHaveValue('Our shop');
    await expect(editor(page).getByLabel(words.address)).toHaveValue('12 MG Road, Bengaluru');
  };
  const seeQuestion = async () => {
    await press(list.getByRole('button', { name: /^Ask question/ }).first());
    await expect(editor(page).getByRole('checkbox', { name: 'Skip if we already know the answer' })).toBeChecked();
    await expect(editor(page).getByLabel('Save answer to')).toContainText('name');
  };
  const seeCondition = async () => {
    await press(list.getByRole('button', { name: /^If \/ else/ }).first());
    await expect(editor(page).getByRole('radio', { name: 'New customer' })).toBeChecked();
  };
  const seeLimit = async () => {
    await fromMenu(page, 'Flow settings');
    const panel = page.getByTestId('flow-settings-panel');
    await expect(panel.getByLabel('Waiting time')).toHaveValue('3');
    await expect(panel.getByRole('combobox', { name: 'Unit' })).toContainText('days');
  };

  await test.step('everything is there after a reload', async () => {
    await seePin();
    await seeQuestion();
    await page.screenshot({ path: 'test-results/extra-steps-question.png', animations: 'disabled' });
    await seeCondition();
    await page.screenshot({ path: 'test-results/extra-steps-condition.png', animations: 'disabled' });
    await seeLimit();
    await page.screenshot({ path: 'test-results/extra-steps-limit.png', animations: 'disabled' });
    await page.keyboard.press('Escape');
    // Stored as the engine reads it.
    const stored = (await (await page.request.get(`/api/flows/${flowId}`)).json()) as { flow: { fallback_policy: { entry_limit?: unknown } }; nodes: Array<{ node_type: string; config: Record<string, unknown> }> };
    const config = (type: string) => stored.nodes.find((n) => n.node_type === type)!.config;
    expect(stored.flow.fallback_policy.entry_limit).toBe(72);
    expect(config('send_location')).toMatchObject({ latitude: 12.9716, longitude: 77.5946, name: 'Our shop' });
    expect(config('collect_input')).toMatchObject({ skip_if_known: true, save_to: { target: 'contact_field', key: 'name' } });
    expect(config('condition')).toMatchObject({ rules: [{ subject: 'system', subject_key: 'returning', operator: 'equals', value: 'false' }] });
  });

  await test.step('the dry run asks which kind of customer', async () => {
    await fromMenu(page, 'Dry run');
    const panel = page.getByTestId('dry-run-panel');
    await choose(page, panel.getByRole('combobox', { name: 'New or returning customer' }), 'Returning customer');
    await press(panel.getByTestId('dry-run-start'));
    await expect(panel.getByRole('img', { name: 'Send location' })).toBeVisible();
    // The rule is for new customers, so a returning one takes the "no" side without a question.
    await expect(panel.getByTestId('dry-run-trace')).toContainText(en.Flows.builder.preview.notes.condition_false);
    await page.screenshot({ path: 'test-results/extra-steps-dry-run.png', animations: 'disabled' });
    await page.keyboard.press('Escape');
    await expect(panel).toBeHidden();
  });

  const look = async (name: string, words = en.Inbox.location) => {
    for (const [step, see] of [['pin', seePin], ['question', seeQuestion], ['condition', seeCondition]] as const) {
      await see(words);
      await noSideScroll(page);
      await editor(page).evaluate((el) => el.scrollIntoView({ block: 'start' }));
      await page.screenshot({ path: `test-results/extra-steps-${name}-${step}.png`, animations: 'disabled' });
    }
    await seeLimit();
    await noSideScroll(page);
    await page.screenshot({ path: `test-results/extra-steps-${name}-limit.png`, animations: 'disabled' });
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('flow-settings-panel')).toBeHidden();
  };

  await test.step('on a phone, in the dark', async () => {
    await page.evaluate(() => localStorage.setItem('wacrm.mode', 'dark'));
    await page.setViewportSize({ width: 375, height: 812 });
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-mode', 'dark');
    await look('phone-dark');
  });

  await test.step('from right to left, on a phone', async () => {
    await page.evaluate(() => localStorage.setItem('wacrm.mode', 'light'));
    // A locale answer still on its way would set the cookie back to English.
    await settled(page);
    await page.route('**/api/account/locale', (route) => route.fulfill({
      json: { language: 'ar', workspace_language: null, effective: 'ar', changed: false, available: ['en', 'es', 'ko', 'pt', 'ar'] },
    }));
    await page.context().addCookies([{ name: 'bodhinox_locale', value: 'ar', url: new URL(page.url()).origin, httpOnly: true, sameSite: 'Lax' }]);
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await look('phone-arabic', ar.Inbox.location);
  });
});
