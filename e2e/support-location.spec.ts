// Khaga Support note location in a real browser DOM (src/components/support/location.ts, bundled
// here with esbuild): crumbs from the nearest marked area plus dialog and tab, the heading fallback
// without a marker, no text from redacted or text-free regions, route patterns and the query allowlist
// (ids, emails and phone numbers dropped). Runs on a static page: no app server route, no database.
import { build } from 'esbuild';
import { expect, test } from '@playwright/test';

let bundle = '';
const UUID = '3f0c2a1e-7b4d-4c5a-9e8f-1a2b3c4d5e6f';

test.beforeAll(async () => {
  const out = await build({
    stdin: {
      contents: 'import { captureLocation } from "./src/components/support/location"; (window as any).__capture = captureLocation;',
      resolveDir: process.cwd(), loader: 'ts',
    },
    bundle: true, write: false, format: 'iife', platform: 'browser',
    define: { 'process.env.NEXT_PUBLIC_BUILD_SHA': '""' },
  });
  bundle = out.outputFiles[0].text;
});

const PAGE = `
  <main>
    <section data-support-area="inbox.contact-sidebar">
      <div data-support-area="inbox.contact-sidebar.tags">
        <div role="tablist"><button role="tab" aria-selected="false">Overview</button><button role="tab" aria-selected="true">Details</button></div>
        <button id="add-tag" aria-label="Add tag" data-testid="add-tag">+</button>
        <ul><li><button id="row-button">Priya Sharma +91 98765 43210</button></li></ul>
      </div>
      <div data-support-redact><h3 id="secret-heading">Priya Sharma</h3><button id="redacted-button" aria-label="Priya Sharma">x</button></div>
    </section>
    <section><h2>Billing history</h2><div><button id="unmarked">Download</button></div></section>
    <div role="dialog" aria-labelledby="dlg-title"><h2 id="dlg-title">Edit contact</h2>
      <div data-support-area="contacts.contact-form"><button id="in-dialog" aria-label="Save">Save</button></div>
    </div>
  </main>`;

async function capture(page: import('@playwright/test').Page, id: string, url = { pathname: `/inbox/${UUID}`, search: '' }) {
  return page.evaluate(([elId, u]) => (window as unknown as { __capture: (el: Element, u: unknown) => unknown }).__capture(document.getElementById(elId as string)!, u),
    [id, url] as const) as Promise<{ location: Record<string, unknown> & { crumbs: string[] }; locator: Record<string, unknown> }>;
}

test.describe('support note location', () => {
  test.beforeEach(async ({ page }) => {
    await page.setContent(PAGE);
    await page.addScriptTag({ content: bundle });
  });

  test('crumbs, files, tab and locator from the nearest marked area', async ({ page }) => {
    const { location, locator } = await capture(page, 'add-tag', { pathname: `/inbox/${UUID}/7`, search: '?tab=open&view=1234&email=a%40b.co&mode=+44%2020%207946%200958&q=secret' });
    expect(location).toEqual({
      area: 'inbox.contact-sidebar.tags',
      crumbs: ['Bodhinox Connect', 'Inbox', 'Conversation', 'Contact sidebar', 'Tags', 'Details', '"Add tag" button'],
      files: ['src/components/inbox/contact-sidebar.tsx', 'src/components/inbox/inbox-view.tsx'],
      route: '/inbox/[id]/[id]', query: { tab: 'open' }, tab: 'Details', dialog: null,
    });
    expect(locator).toEqual({
      testid: 'add-tag', areaPath: '[data-support-area="inbox.contact-sidebar.tags"] > button', role: null, name: 'Add tag',
    });
  });

  test('never reads text inside rows, lists or redacted regions', async ({ page }) => {
    const row = await capture(page, 'row-button');
    expect(JSON.stringify(row)).not.toContain('Priya');
    expect(row.location.crumbs.at(-1)).toBe('button');
    const redacted = await capture(page, 'redacted-button');
    expect(JSON.stringify(redacted)).not.toContain('Priya');
    expect(redacted.location.area).toBe('inbox.contact-sidebar');
  });

  test('falls back to the nearest safe heading without a marker, and names the open dialog', async ({ page }) => {
    const plain = await capture(page, 'unmarked', { pathname: '/settings', search: '' });
    expect(plain.location).toMatchObject({ area: null, files: [], route: '/settings', tab: null });
    expect(plain.location.crumbs).toEqual(['Bodhinox Connect', 'Settings', 'Billing history', 'button']);
    const inDialog = await capture(page, 'in-dialog', { pathname: '/contacts', search: '' });
    expect(inDialog.location.crumbs).toEqual(['Bodhinox Connect', 'Contacts', 'Contact form', 'Edit contact', '"Save" button']);
    expect(inDialog.location.dialog).toBe('Edit contact');
  });
});
