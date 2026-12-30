// The report kind menus (request and schedule) offer call_summary only while
// NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED is 'true' (v2.0-f). The Select is replaced by plain markup so
// its closed menu's items can be read.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/ui/select', () => ({
  Select: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectTrigger: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SelectItem: ({ value, children }: { value: string; children: React.ReactNode }) => <span data-item={value}>{children}</span>,
}));

const state = vi.hoisted(() => ({ channels: null as { tickets: boolean } | null, access: null as object | null }));
vi.mock('@/hooks/use-auth', async (original) => ({
  ...(await original<typeof import('@/hooks/use-auth')>()), useAuth: () => ({ accountRole: 'admin', access: state.access }),
}));
vi.mock('@/hooks/use-workspace-channels', () => ({ useWorkspaceChannels: () => ({ data: state.channels }) }));

import { ConfirmProvider } from '@/components/ui/confirm-dialog';
import { REPORT_KIND_OPTIONS, ReportsTab } from './reports-tab';
import { SchedulesPanel } from './schedules-panel';

const render = (node: React.ReactNode) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={{}} onError={() => {}} getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>
      <ConfirmProvider>{node}</ConfirmProvider>
    </NextIntlClientProvider>,
  );

afterEach(() => { vi.unstubAllEnvs(); state.channels = null; state.access = null; });

describe('report kind menus', () => {
  it.each([undefined, '', 'TRUE', '1'])('omit call_summary while the public calling switch is %s', (value) => {
    vi.stubEnv('NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED', value as string);
    for (const html of [render(<ReportsTab canManage />), render(<SchedulesPanel />)]) {
      expect(html).toContain('data-item="campaign_summary"');
      expect(html).toContain('data-item="ads_summary"');
      expect(html).not.toContain('data-item="call_summary"');
    }
    // The full list (and existing runs' labels) is unchanged.
    expect(REPORT_KIND_OPTIONS).toContain('call_summary');
  });

  it("offer call_summary when the public calling switch is 'true'", () => {
    vi.stubEnv('NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED', 'true');
    for (const html of [render(<ReportsTab canManage />), render(<SchedulesPanel />)])
      expect(html).toContain('data-item="call_summary"');
  });

  it.each([['admin', true], ['agent', false], [null, false]])('offer a custom role call_summary with Manage in Chats only (%s)', (chats, offered) => {
    vi.stubEnv('NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED', 'true');
    state.access = { name: 'Reports', role: 'agent', levels: { reports: 'admin', chats } };
    for (const html of [render(<ReportsTab canManage />), render(<SchedulesPanel />)]) {
      expect(html).toContain('data-item="campaign_summary"');
      expect(html.includes('data-item="call_summary"')).toBe(offered);
    }
  });

  it('offer ticket_summary only while the workspace has customer tickets (v2.2-e)', () => {
    for (const channels of [null, { tickets: false }, { tickets: true }]) {
      state.channels = channels;
      for (const html of [render(<ReportsTab canManage />), render(<SchedulesPanel />)])
        expect(html.includes('data-item="ticket_summary"')).toBe(channels?.tickets === true);
    }
  });
});
