import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';
import en from '../../../messages/en.json';
import { ChannelBadge, conversationChannel } from './channel-badge';
import { ChannelGlyph } from './channel-glyph';

const render = (node: React.ReactNode) =>
  renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={en}>{node}</NextIntlClientProvider>);

describe('website chat marks (v1.2-w3)', () => {
  it('reads the channel from the row; anything unknown stays WhatsApp', () => {
    expect(conversationChannel({ channel: 'webchat' })).toBe('webchat');
    expect(conversationChannel({ channel: 'instagram' })).toBe('instagram');
    expect(conversationChannel(null)).toBe('whatsapp');
  });

  it('always marks a web chat, while WhatsApp stays unmarked by default', () => {
    const badge = render(<ChannelBadge channel="webchat" />);
    expect(badge).toContain('Website chat');
    expect(badge).toContain('bg-sky-500/10');
    expect(render(<ChannelBadge channel="whatsapp" />)).toBe('');
  });

  it('draws the globe on sky blue', () => {
    expect(render(<ChannelGlyph channel="webchat" />)).toContain('bg-sky-600');
    expect(render(<ChannelGlyph channel="whatsapp" />)).not.toContain('bg-sky-600');
  });
});
