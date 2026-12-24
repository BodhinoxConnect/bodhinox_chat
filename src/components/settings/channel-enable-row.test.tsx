// The on/off switch at the top of a channel's own settings page: hidden once the
// channel is on and connected (or on, for a member), locked as the last channel,
// and the plan blocker with an Upgrade link.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { effectiveChannels, type ChannelFacts, type WorkspaceChannels } from '@/lib/channels/workspace';
import type { Channel } from '@/types';

const h = vi.hoisted(() => ({ canEdit: true, data: null as WorkspaceChannels | null, error: false }));
vi.mock('@/hooks/use-can', () => ({ useCan: () => h.canEdit }));
vi.mock('@/hooks/use-workspace-channels', () => ({
  ChannelsSaveError: class extends Error {},
  useWorkspaceChannels: () => ({ data: h.data, loading: false, error: h.error, refresh: vi.fn(), save: vi.fn() }),
}));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/lib/billing/entitlements', () => ({ getEntitlements: vi.fn() }));

import { ChannelEnableRow, switchBlock, useChannelEnabled } from './channel-enable-row';

const facts = (over: Partial<ChannelFacts> = {}): ChannelFacts => ({
  rows: {}, connections: { whatsapp: 'none', instagram: 'none' }, instagramPlatform: true, instagramPlan: true, ...over,
});
const render = (channel: Channel) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={{}} onError={() => {}} getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>
      <ChannelEnableRow channel={channel} />
    </NextIntlClientProvider>,
  );
// The attribute, not the switch's `disabled:` classes.
const LOCKED = /aria-disabled="true"|\sdisabled=""|data-disabled=""/;
const switchOf = (html: string) => html.match(/role="switch"[^>]*>/)?.[0] ?? '';

beforeEach(() => {
  h.canEdit = true;
  h.data = null;
  h.error = false;
});

// Moved from channels-card.test.tsx when the "All channels" page was removed.
describe('switchBlock', () => {
  it('blocks turning off a connected channel and the last enabled channel', () => {
    const live = effectiveChannels(facts({ connections: { whatsapp: 'live', instagram: 'none' } }));
    expect(switchBlock(live, 'whatsapp')).toBe('connected');
    expect(switchBlock(live, 'instagram')).toBeNull();
    const onlyWhatsapp = effectiveChannels(facts());
    expect(switchBlock(onlyWhatsapp, 'whatsapp')).toBe('lastChannel');
    const both = effectiveChannels(facts({ rows: { whatsapp: true, instagram: true } }));
    expect(switchBlock(both, 'whatsapp')).toBeNull();
    expect(switchBlock(both, 'instagram')).toBeNull();
  });

  it('blocks Instagram while it is not available', () => {
    expect(switchBlock(effectiveChannels(facts({ instagramPlan: false })), 'instagram')).toBe('unavailable');
    expect(switchBlock(effectiveChannels(facts({ instagramPlatform: false })), 'instagram')).toBe('unavailable');
  });
});

describe('ChannelEnableRow', () => {
  it('renders nothing once the channel is on and connected', () => {
    h.data = effectiveChannels(facts({ rows: { whatsapp: true, instagram: true }, connections: { whatsapp: 'live', instagram: 'none' } }));
    expect(render('whatsapp')).toBe('');
  });

  it('offers an enabled switch for an off channel', () => {
    h.data = effectiveChannels(facts());
    const html = render('instagram');
    expect(html).toContain('data-testid="channel-enable-instagram"');
    expect(html).toContain('Channels.settings.useChannel');
    expect(html).toContain('Channels.settings.useChannelHint');
    expect(switchOf(html)).not.toMatch(LOCKED);
  });

  it('locks the last channel on with its note', () => {
    h.data = effectiveChannels(facts());
    const html = render('whatsapp');
    expect(html).toContain('Channels.settings.lastChannel');
    expect(switchOf(html)).toMatch(LOCKED);
  });

  it('shows the plan note with an Upgrade link', () => {
    h.data = effectiveChannels(facts({ instagramPlan: false }));
    const html = render('instagram');
    expect(html).toContain('Channels.settings.notIncluded');
    expect(html).toContain('href="/settings?tab=plan"');
    expect(switchOf(html)).toMatch(LOCKED);
  });

  it('is read-only for members, and hidden for them once the channel is on', () => {
    h.canEdit = false;
    h.data = effectiveChannels(facts());
    const off = render('instagram');
    expect(off).toContain('Channels.settings.adminOnly');
    expect(switchOf(off)).toMatch(LOCKED);
    expect(render('whatsapp')).toBe('');
  });
});

describe('useChannelEnabled', () => {
  const Probe = ({ channel }: { channel: Channel }) => <>{String(useChannelEnabled(channel))}</>;
  const probe = (channel: Channel) => renderToStaticMarkup(<Probe channel={channel} />);

  it('is null while loading, the channel state once loaded, and true when loading failed', () => {
    expect(probe('whatsapp')).toBe('null');
    h.data = effectiveChannels(facts());
    expect(probe('whatsapp')).toBe('true');
    expect(probe('instagram')).toBe('false');
    h.data = null;
    h.error = true;
    expect(probe('instagram')).toBe('true');
  });
});
