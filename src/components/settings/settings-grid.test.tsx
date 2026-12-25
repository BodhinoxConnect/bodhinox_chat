// Settings overhaul: the grouped Overview and each channel page's shortcuts.
import React from 'react';
import { existsSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';

import { integrationCounts } from './settings-overview';
import { CHANNEL_SHORTCUTS, ChannelShortcuts } from './channel-shortcuts';
import type { IntegrationHealthRow } from '@/lib/platform/health';

const row = (kind: IntegrationHealthRow['kind'], state: IntegrationHealthRow['state']): IntegrationHealthRow =>
  ({ kind, id: `${kind}-${state}`, label: null, status: 'x', state, lastSuccessAt: null, lastErrorCode: null, tokenExpiresAt: null, href: '' });

describe('Settings overview', () => {
  it('counts connected tools and those needing attention, leaving the channels to their own rows', () => {
    expect(integrationCounts(null)).toBeNull();
    expect(integrationCounts([])).toEqual({ connected: 0, attention: 0 });
    expect(integrationCounts([
      row('whatsapp', 'ok'), row('instagram', 'attention'),
      row('shopify', 'ok'), row('razorpay', 'ok'), row('meta_ads', 'attention'), row('meetings', 'disconnected'),
    ])).toEqual({ connected: 2, attention: 1 });
  });
});

describe('channel shortcuts', () => {
  const pagePath = (href: string) => {
    const path = new URL(href, 'https://app.test').pathname;
    return `${process.cwd()}/src/app/(dashboard)${path}/page.tsx`;
  };

  it.each(['whatsapp', 'instagram'] as const)('links %s to pages that exist, with fields for both', (channel) => {
    for (const { href } of CHANNEL_SHORTCUTS[channel]) expect(existsSync(pagePath(href)), href).toBe(true);
    expect(CHANNEL_SHORTCUTS[channel].map((s) => s.id)).toContain('fields');
  });

  it('keeps each channel to its own tools', () => {
    expect(CHANNEL_SHORTCUTS.whatsapp.map((s) => s.href)).toContain('/templates');
    expect(CHANNEL_SHORTCUTS.instagram.map((s) => s.href)).toContain('/instagram/basics');
    expect(CHANNEL_SHORTCUTS.instagram.some((s) => s.href.startsWith('/whatsapp') || s.href === '/templates')).toBe(false);
  });

  it('renders one link row per shortcut under a Shortcuts heading', () => {
    const html = renderToStaticMarkup(
      <NextIntlClientProvider locale="en" messages={{}} onError={() => {}} getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>
        <ChannelShortcuts channel="instagram" />
      </NextIntlClientProvider>,
    );
    expect(html).toContain('SettingsRedesign.channels.shortcuts');
    expect(html.match(/<a /g)).toHaveLength(CHANNEL_SHORTCUTS.instagram.length);
    expect(html).toContain('href="/instagram/basics"');
  });
});
