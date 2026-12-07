// WhatsApp › Automations and Instagram › Automations open the one Automation list, filtered to the channel.
import { describe, expect, it, vi } from 'vitest';

const redirect = vi.fn();
vi.mock('next/navigation', () => ({ redirect: (to: string) => redirect(to) }));

import WhatsAppAutomationsPage from './whatsapp/automations/page';
import InstagramAutomationsPage from './instagram/automations/page';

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
