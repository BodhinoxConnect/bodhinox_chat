import { expect, test, type CDPSession, type Locator, type Page } from '@playwright/test';
import { fixtures, login } from './fixtures';

// v2.2-c: the flow canvas on a 375 px touch screen (FLOW_PHONE_CANVAS_ENABLED, on in scripts/e2e-server.cjs):
// add, connect, edit, move and publish by touch, with no side scroll after any step.

test.use({ viewport: { width: 375, height: 812 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });

const noSideScroll = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'the page scrolls sideways').toBe(true);
const saved = (page: Page) => expect(page.locator('[data-save-state="saved"]')).toBeVisible({ timeout: 15_000 });
const steps = (page: Page) => page.locator('.react-flow__node-flow');
const edges = (page: Page) => page.locator('.react-flow__edge');
const sheet = (page: Page) => page.getByTestId('phone-step-sheet');

async function newBlankFlow(page: Page, name: string) {
  await page.goto('/flows');
  await page.getByRole('button', { name: 'Add automation' }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: /Start from scratch/ }).click();
  await dialog.getByPlaceholder('e.g. Welcome menu').fill(name);
  await dialog.getByRole('button', { name: 'Add blank flow' }).click();
  await expect(page).toHaveURL(/\/flows\/[0-9a-f-]{36}/);
  await expect(page.getByTestId('when-card')).toBeVisible();
}

/** Picks "Send message" in the open step sheet. */
async function pickMessage(page: Page) {
  await sheet(page).getByRole('textbox', { name: 'Search steps…' }).fill('Send message');
  await sheet(page).getByRole('button', { name: 'Send message', exact: true }).tap();
  await expect(sheet(page)).toBeHidden();
  await expect(page.getByTestId('step-panel')).toBeVisible();
}

/** The Canvas / Simple builder choice, in the editor's ⋮ menu. */
const viewChoice = (page: Page, name: 'Canvas' | 'Simple builder') => page.getByRole('menuitemradio', { name });
const openMenu = (page: Page) => page.getByTestId('editor-more').tap();
async function closeMenu(page: Page) {
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menuitemradio')).toHaveCount(0);
}

async function closePanel(page: Page) {
  await page.getByTestId('step-panel').getByRole('button', { name: 'Close step settings' }).tap();
  await expect(page.getByTestId('step-panel')).toBeHidden();
}

/** The whole flow in view; waits for the canvas to stand still. */
async function fit(page: Page) {
  await page.getByRole('button', { name: 'Fit to screen' }).tap();
  await still(page);
}
async function still(page: Page) {
  let last = '';
  await expect.poll(async () => {
    const now = await viewport(page);
    const same = now === last;
    last = now;
    return same;
  }, { intervals: [250] }).toBe(true);
}
const viewport = (page: Page) => page.locator('.react-flow__viewport').evaluate((el) => (el as HTMLElement).style.transform);
const zoomOf = async (page: Page) => Number(/scale\(([\d.]+)\)/.exec(await viewport(page))![1]);
/** A step's place on the canvas, from its own transform. */
const placeOf = async (card: Locator) => {
  const [, x, y] = /translate\((-?[\d.]+)px, ?(-?[\d.]+)px\)/.exec(await card.evaluate((el) => (el as HTMLElement).style.transform))!;
  return { x: Number(x), y: Number(y) };
};

/** One finger down on the card's name, an optional hold, a drag by `dy`, and up. */
async function swipe(cdp: CDPSession, card: Locator, dy: number, holdMs: number) {
  const box = (await card.locator('[data-step-group]').boundingBox())!;
  const x = Math.round(box.x + box.width * 0.3);
  const y = Math.round(box.y + box.height / 2);
  const touch = (type: 'touchStart' | 'touchMove', at: number) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: [{ x, y: at, id: 1 }] });
  await touch('touchStart', y);
  if (holdMs) await new Promise((done) => setTimeout(done, holdMs));
  for (let i = 1; i <= 6; i++) await touch('touchMove', y + (dy * i) / 6);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

test('a flow is built, connected, moved and set live on a phone', async ({ page }) => {
  test.setTimeout(process.env.CI ? 300_000 : 180_000);
  // next dev's own badge sits in the bottom left corner, on top of a bottom sheet's first button. It is not in the product.
  await page.addInitScript(() => {
    const style = document.createElement('style');
    style.textContent = 'nextjs-portal { display: none; }';
    document.addEventListener('DOMContentLoaded', () => document.head.append(style));
  });
  // An admin: publishing needs 'flows.publish', which a workspace may withhold from agents.
  await login(page, fixtures().users.admin);
  await newBlankFlow(page, `Phone ${fixtures().runId}`);

  await test.step('the canvas shows, with the view switch', async () => {
    await expect(page.locator('.react-flow')).toBeVisible();
    await openMenu(page);
    await expect(viewChoice(page, 'Canvas')).toHaveAttribute('aria-checked', 'true');
    await expect(viewChoice(page, 'Simple builder')).toBeVisible();
    await noSideScroll(page);
    await closeMenu(page);
  });

  await test.step('the first step comes from the bottom sheet and opens in one', async () => {
    await page.getByTestId('first-step-card').tap();
    await expect(page.getByRole('dialog', { name: 'Add a step here' })).toBeVisible();
    await expect(page.getByRole('tab')).toHaveCount(0);
    await pickMessage(page);
    const panel = page.getByTestId('step-panel');
    await expect(panel).toHaveAttribute('data-sheet', 'bottom');
    await panel.getByLabel('Text sent to the customer').fill('Hello from a phone');
    await saved(page);
    const box = (await panel.boundingBox())!;
    const canvas = (await page.locator('.react-flow').boundingBox())!;
    expect(box.x).toBe(0);
    expect(box.width).toBe(375);
    expect(Math.abs(box.y + box.height - (canvas.y + canvas.height))).toBeLessThanOrEqual(1);
    await still(page);
    const card = (await steps(page).first().boundingBox())!;
    expect(card.y).toBeGreaterThanOrEqual(canvas.y - 1);
    expect(card.y).toBeLessThan(box.y);
    await noSideScroll(page);
  });

  await test.step('"+" on an exit adds the next step', async () => {
    await closePanel(page);
    await fit(page);
    const before = await edges(page).count();
    await steps(page).first().locator('[data-next-stub] button').tap();
    await expect(sheet(page)).toBeVisible();
    await pickMessage(page);
    await page.getByTestId('step-panel').getByLabel('Text sent to the customer').fill('Second message');
    await saved(page);
    await expect(steps(page)).toHaveCount(2);
    await expect(edges(page)).toHaveCount(before + 1);
    await noSideScroll(page);
  });

  const second = steps(page).filter({ hasText: 'Second message' });
  await test.step('an exit is linked to a step that is there, and unlinked, by tapping', async () => {
    await closePanel(page);
    await page.getByTestId('add-step-button').tap();
    await expect(page.getByRole('dialog', { name: 'Add step' })).toBeVisible();
    await pickMessage(page);
    await page.getByTestId('step-panel').getByLabel('Text sent to the customer').fill('Third message');
    await closePanel(page);
    await expect(steps(page)).toHaveCount(3);
    await fit(page);
    const before = await edges(page).count();
    const stub = second.locator('[data-next-stub] button');
    const link = async () => {
      await stub.tap();
      await sheet(page).getByRole('tab', { name: 'Existing step' }).tap();
      await sheet(page).getByTestId('connect-target').filter({ hasText: 'Third message' }).tap();
      await expect(sheet(page)).toBeHidden();
      await expect(edges(page)).toHaveCount(before + 1);
      await expect(steps(page)).toHaveCount(3);
    };
    await link();
    // Arranged, no card covers the line that is tapped.
    await page.getByRole('button', { name: 'Arrange steps' }).tap();
    await still(page);
    const from = await second.getAttribute('data-id');
    const line = page.locator(`.react-flow__edge[data-id^="${from}--"] .react-flow__edge-path`);
    const middle = await line.evaluate((el) => {
      const path = el as unknown as SVGPathElement;
      const at = path.getPointAtLength(path.getTotalLength() / 2).matrixTransform(path.getScreenCTM()!);
      return { x: at.x, y: at.y };
    });
    await page.touchscreen.tap(middle.x, middle.y);
    await page.getByRole('button', { name: 'Delete connection' }).tap();
    await expect(edges(page)).toHaveCount(before);
    await link();
    await noSideScroll(page);
  });

  await test.step("a tap on an exit's dot changes where it leads", async () => {
    const first = steps(page).filter({ hasText: 'Hello from a phone' });
    const third = steps(page).filter({ hasText: 'Third message' });
    const when = page.locator('.react-flow__node-when');
    const [whenId, firstId, secondId, thirdId] = await Promise.all([when, first, second, third].map((card) => card.getAttribute('data-id')));
    const before = await edges(page).count();
    /** Taps a card's one dot, `up` canvas pixels above its centre, and picks a step that is there. */
    const relink = async (card: Locator, to: string, up = 0) => {
      await fit(page);
      const dot = (await card.locator('.react-flow__handle.source').boundingBox())!;
      await page.touchscreen.tap(dot.x + dot.width / 2, dot.y + dot.height / 2 - up * (await zoomOf(page)));
      await expect(sheet(page)).toBeVisible();
      await expect(page.getByTestId('step-panel')).toBeHidden();
      await sheet(page).getByRole('tab', { name: 'Existing step' }).tap();
      await sheet(page).getByTestId('connect-target').filter({ hasText: to }).tap();
      await expect(sheet(page)).toBeHidden();
      await expect(edges(page)).toHaveCount(before);
    };
    const linked = (from: string | null, to: string | null) =>
      expect(page.locator(`.react-flow__edge[data-id="${from === whenId ? `${from}->${to}` : `${from}--next--${to}`}"]`)).toHaveCount(1);

    await linked(secondId, thirdId);
    await relink(second, 'Hello from a phone');
    await linked(secondId, firstId);
    // Beside the 12 px dot, inside its larger tap area.
    await relink(second, 'Third message', 13);
    await linked(secondId, thirdId);

    await linked(whenId, firstId);
    await relink(when, 'Second message');
    await linked(whenId, secondId);
    await relink(when, 'Hello from a phone');
    await linked(whenId, firstId);
    await saved(page);
    await noSideScroll(page);
  });

  await test.step('a tap opens a step, and its close button puts the sheet away', async () => {
    await fit(page);
    await steps(page).filter({ hasText: 'Hello from a phone' }).locator('[data-step-group]').tap();
    await page.getByTestId('step-panel').getByLabel('Text sent to the customer').fill('Hello again');
    await saved(page);
    await closePanel(page);
    await expect(steps(page).filter({ hasText: 'Hello again' })).toHaveCount(1);
    await noSideScroll(page);
  });

  const cdp = await page.context().newCDPSession(page);
  await test.step('a long press moves a step; a swipe over it pans the canvas', async () => {
    await fit(page);
    const zoom = await zoomOf(page);
    const start = await placeOf(second);
    const view = await viewport(page);
    await swipe(cdp, second, 120, 550);
    await expect.poll(async () => Math.abs((await placeOf(second)).y - start.y - 120 / zoom)).toBeLessThan(3);
    const moved = await placeOf(second);
    expect(Math.abs(moved.x - start.x)).toBeLessThan(3);
    expect(await viewport(page)).toBe(view);
    await expect(page.getByTestId('step-panel')).toBeHidden();
    await saved(page);

    await swipe(cdp, second, -90, 0);
    await expect.poll(() => viewport(page)).not.toBe(view);
    expect(await placeOf(second)).toEqual(moved);
    await expect(page.getByTestId('step-panel')).toBeHidden();

    await page.reload();
    await expect(second).toHaveCount(1);
    const after = await placeOf(second);
    expect(Math.abs(after.x - moved.x)).toBeLessThan(1.5);
    expect(Math.abs(after.y - moved.y)).toBeLessThan(1.5);
    await noSideScroll(page);
  });

  await test.step('two fingers zoom', async () => {
    await still(page);
    const before = await zoomOf(page);
    const box = (await page.locator('.react-flow').boundingBox())!;
    await cdp.send('Input.synthesizePinchGesture', { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2), scaleFactor: 0.5, gestureSourceType: 'touch' });
    await expect.poll(() => zoomOf(page)).toBeLessThan(before);
    await noSideScroll(page);
  });

  await test.step('the trigger opens in a bottom sheet, and the flow goes live', async () => {
    await fit(page);
    await page.getByTestId('when-card').getByText(/keyword/i).first().tap();
    const trigger = page.getByTestId('trigger-panel');
    await expect(trigger).toHaveAttribute('data-sheet', 'bottom');
    await trigger.getByRole('button', { name: 'Edit' }).tap();
    await trigger.getByLabel('Keywords').fill(`phone${fixtures().runId}`);
    await trigger.getByLabel('Keywords').press('Enter');
    await saved(page);
    await page.getByTestId('flow-version-bar').getByRole('button', { name: 'Set live', exact: true }).tap();
    await expect(page.getByTestId('flow-status').getByText('Live v1')).toBeVisible();
    await noSideScroll(page);
  });

  await test.step('the Simple builder stays a choice, and is remembered', async () => {
    await openMenu(page);
    await viewChoice(page, 'Simple builder').tap();
    await expect(page.locator('.react-flow')).toHaveCount(0);
    await noSideScroll(page);
    await page.reload();
    await openMenu(page);
    await expect(viewChoice(page, 'Simple builder')).toHaveAttribute('aria-checked', 'true');
    await expect(page.locator('.react-flow')).toHaveCount(0);
    await viewChoice(page, 'Canvas').tap();
    await expect(page.locator('.react-flow')).toBeVisible();
    await noSideScroll(page);
  });
});
