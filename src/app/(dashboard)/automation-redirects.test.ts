// WhatsApp › Automations and Instagram › Automations open the one Automation list, filtered to the channel.
import { describe, expect, it, vi } from 'vitest';

const redirect = vi.fn();
vi.mock('next/navigation', () => ({ redirect: (to: string) => redirect(to) }));

import WhatsAppAutomationsPage from './whatsapp/automations/page';
import InstagramAutomationsPage from './instagram/automations/page';
import InstagramBasicsPage from './instagram/basics/page';
import InstagramQuickAutomationsPage from './instagram/quick-automations/page';

describe('channel automation pages', () => {
  it.each([
    ['whatsapp', WhatsAppAutomationsPage],
    ['instagram', InstagramAutomationsPage],
  ] as const)('%s redirects to the unified list with its channel preset', (channel, Page) => {
    redirect.mockClear();
    Page();
    expect(redirect).toHaveBeenCalledWith(`/automation?channel=${channel}`);
  });
});

describe('Instagram pages that moved into the Automation section', () => {
  it('Basics opens the Basic tab on Instagram', () => {
    redirect.mockClear();
    InstagramBasicsPage();
    expect(redirect).toHaveBeenCalledWith('/automation/basic?channel=instagram');
  });

  it.each([
    [{ wizard: 'comment_links' }, '/automation?wizard=comment_links'],
    [{ edit: 'f 1' }, '/automation?edit=f%201'],
    [{}, '/automation?channel=instagram&new=1'],
  ])('Quick automations %o lands on the same setup', async (params, to) => {
    redirect.mockClear();
    await InstagramQuickAutomationsPage({ searchParams: Promise.resolve(params) });
    expect(redirect).toHaveBeenCalledWith(to);
  });
});
