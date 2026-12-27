import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChannelState, WorkspaceChannel, WorkspaceChannels } from '@/lib/channels/workspace';

// The moved channel pages redirect here before their section's ChannelGate exists, so these two pages explain a
// channel that is off themselves (fix-e).
const h = vi.hoisted(() => ({
  search: '',
  hook: { data: null as WorkspaceChannels | null, loading: false, error: false },
}));
vi.mock('@/hooks/use-can', () => ({ useCan: () => true }));
vi.mock('next/navigation', () => ({ usePathname: () => '/automation', useSearchParams: () => new URLSearchParams(h.search) }));
vi.mock('@/hooks/use-workspace-channels', () => ({
  ChannelsSaveError: class extends Error {},
  useWorkspaceChannels: () => ({ ...h.hook, refresh: vi.fn(), save: vi.fn() }),
}));
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));
vi.mock('@/components/flows/flow-list', () => ({ FlowList: ({ files }: { files?: boolean }) => <main data-files={String(files)}>page content</main> }));
vi.mock('@/components/automation/automation-basics', () => ({ AutomationBasics: () => <main>page content</main> }));

import AutomationPage from './page';
import AutomationBasicPage from './basic/page';

const channel = (name: 'whatsapp' | 'instagram', state: ChannelState): WorkspaceChannel => ({
  channel: name, available: state !== 'unavailable', unavailableReason: state === 'unavailable' ? 'plan' : null,
  enabled: state === 'live', explicit: false, connection: state === 'live' ? 'live' : 'none', state,
});
const workspace = (whatsapp: ChannelState, instagram: ChannelState): WorkspaceChannels => ({
  channels: { whatsapp: channel('whatsapp', whatsapp), instagram: channel('instagram', instagram) },
  enabled: (['whatsapp', 'instagram'] as const).filter((name) => ({ whatsapp, instagram })[name] === 'live'),
  chosen: true,
});

beforeEach(() => {
  h.search = '';
  h.hook = { data: workspace('live', 'off'), loading: false, error: false };
});

// A06 (127): the switch is read in the page, on the server, at each request.
it.each([['', 'false'], ['TRUE', 'false'], ['true', 'true']])('flow files with FLOW_FILES_ENABLED=%s: %s', (value, files) => {
  vi.stubEnv('FLOW_FILES_ENABLED', value);
  const html = renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={{}} onError={() => {}}><AutomationPage /></NextIntlClientProvider>);
  vi.unstubAllEnvs();
  expect(html).toContain(`data-files="${files}"`);
});

describe.each([['/automation', AutomationPage], ['/automation/basic', AutomationBasicPage]])('%s', (_path, Page) => {
  const render = (search: string) => {
    h.search = search;
    return renderToStaticMarkup(
      <NextIntlClientProvider locale="en" messages={{}} onError={() => {}} getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>
        <Page />
      </NextIntlClientProvider>,
    );
  };

  it('explains a requested channel that is off, with Turn on, instead of the page', () => {
    const html = render('channel=instagram');
    expect(html).toContain('data-channel-gate="off"');
    expect(html).toContain('ChannelGate.turnOn');
    expect(html).not.toContain('page content');
  });

  it('explains a requested channel that is not available', () => {
    h.hook.data = workspace('live', 'unavailable');
    const html = render('channel=instagram');
    expect(html).toContain('data-channel-gate="unavailable"');
    expect(html).not.toContain('page content');
  });

  it('does the same for WhatsApp', () => {
    h.hook.data = workspace('off', 'live');
    expect(render('channel=whatsapp')).toContain('data-channel-gate="off"');
    expect(render('channel=instagram')).toContain('page content');
  });

  it.each(['', 'channel=whatsapp', 'channel=webchat', 'channel=__proto__'])('renders the page for "%s"', (search) => {
    const html = render(search);
    expect(html).toContain('page content');
    expect(html).not.toContain('data-channel-gate');
  });

  it('waits for the state of a requested channel only, and fails open', () => {
    h.hook = { data: null, loading: true, error: false };
    expect(render('channel=instagram')).not.toContain('page content');
    expect(render('')).toContain('page content');
    h.hook = { data: null, loading: false, error: true };
    expect(render('channel=instagram')).toContain('page content');
  });
});
