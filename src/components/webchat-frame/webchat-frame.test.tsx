// v1.2-w4: the chat frame's markup (rendered statically; the request flow is in chat-state and api-client).
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import en from '../../../messages/en.json';
import { offForm, publicPrechat } from '@/lib/webchat/prechat';
import { ChatView, WebchatFrame } from './webchat-frame';
import type { ChatItem } from './chat-state';

const render = (node: React.ReactNode) => renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={en}>{node}</NextIntlClientProvider>);
const KEY = 'wk_abcdefghijklmnopqrstuvwx';
const frame = (over: Partial<React.ComponentProps<typeof WebchatFrame>> = {}) => render(
  <WebchatFrame widgetKey={KEY} maxLength={4000} pollOpenMs={3000} pollClosedMs={20000} away={false} allowedDomains={['shop.example.com']}
    prechat={publicPrechat(offForm())} uploads={false} preview {...over} />);
const item = (over: Partial<ChatItem>): ChatItem => ({ id: 'a', clientId: null, from: 'team', text: 'x', at: '1', state: 'sent', ...over });

describe('WebchatFrame', () => {
  it('previews a sample conversation as a labelled log with a labelled composer', () => {
    const html = frame();
    expect(html).toContain('role="log"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain(`aria-label="${en.WebchatWidget.title}"`);
    expect(html).toMatch(/<label for="webchat-composer"[^>]*>Your message<\/label>/);
    expect(html).toContain('id="webchat-composer"');
    expect(html).toContain('Hi! Do you ship to Pune?');
    expect(html).toContain('href="https://example.com/shipping" target="_blank" rel="noopener noreferrer nofollow"');
    expect(html).toContain(en.WebchatWidget.poweredBy);
  });

  it('shows the away notice only when away', () => {
    expect(frame({ away: true })).toContain('data-testid="webchat-away"');
    expect(frame()).not.toContain('data-testid="webchat-away"');
  });

  it('renders the unavailable state without a composer', () => {
    const html = render(<ChatView items={[]} away={false} unavailable maxLength={4000} onSend={() => {}} />);
    expect(html).toContain('data-testid="webchat-unavailable"');
    expect(html).toContain(en.WebchatWidget.unavailable);
    expect(html).not.toContain('webchat-composer');
  });

  it('escapes message text and shows failed messages with a retry button', () => {
    const html = render(<ChatView maxLength={4000} away={false} onSend={() => {}} onRetry={() => {}} items={[
      item({ text: '<img src=x onerror=alert(1)> javascript:alert(1)' }),
      item({ id: null, clientId: 'c1', from: 'visitor', text: 'hi', state: 'failed' }),
    ]} />);
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).not.toContain('href="javascript');
    expect(html).toContain(en.WebchatWidget.failed);
    expect(html).toContain(`>${en.WebchatWidget.retry}</button>`);
  });

  it('never uses dangerouslySetInnerHTML', () => {
    const dir = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
    for (const file of readdirSync(dir).filter((name) => name.endsWith('.tsx') && !name.endsWith('.test.tsx')))
      expect(readFileSync(path.join(dir, file), 'utf8'), file).not.toContain('dangerouslySetInnerHTML');
  });
});
