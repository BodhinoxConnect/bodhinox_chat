// v1.2-w4: the chat frame's markup (rendered statically; the request flow is in chat-state and api-client).
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import en from '../../../messages/en.json';
import { DEFAULT_APPEARANCE, publicAppearance, type WidgetAppearance } from '@/lib/webchat/appearance';
import { offForm, publicPrechat } from '@/lib/webchat/prechat';
import { ChatView, WebchatFrame, withPageAgent } from './webchat-frame';
import { Starters } from './starters';
import { parsePageAgent } from '@/lib/webchat/agent-rules';
import type { ChatItem } from './chat-state';

const render = (node: React.ReactNode) => renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={en}>{node}</NextIntlClientProvider>);
const KEY = 'wk_abcdefghijklmnopqrstuvwx';
const look = (over: Partial<WidgetAppearance> = {}, unbranded = false) => publicAppearance({ ...DEFAULT_APPEARANCE, ...over }, { key: KEY, unbranded, locale: 'en' });
const frame = (over: Partial<React.ComponentProps<typeof WebchatFrame>> = {}) => render(
  <WebchatFrame widgetKey={KEY} maxLength={4000} pollOpenMs={3000} pollClosedMs={20000} away={false} allowedDomains={['shop.example.com']}
    prechat={publicPrechat(offForm())} uploads={false} appearance={look()} preview {...over} />);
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
    const html = render(<ChatView items={[]} look={look()} away={false} unavailable maxLength={4000} onSend={() => {}} />);
    expect(html).toContain('data-testid="webchat-unavailable"');
    expect(html).toContain(en.WebchatWidget.unavailable);
    expect(html).not.toContain('webchat-composer');
  });

  it('escapes message text and shows failed messages with a retry button', () => {
    const html = render(<ChatView look={look()} maxLength={4000} away={false} onSend={() => {}} onRetry={() => {}} items={[
      item({ text: '<img src=x onerror=alert(1)> javascript:alert(1)' }),
      item({ id: null, clientId: 'c1', from: 'visitor', text: 'hi', state: 'failed' }),
    ]} />);
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).not.toContain('href="javascript');
    expect(html).toContain(en.WebchatWidget.failed);
    expect(html).toContain(`>${en.WebchatWidget.retry}</button>`);
  });

  it('[v1.2-w6] hides the Powered by line only when the owner asked and the plan allows it', () => {
    expect(frame({ appearance: look({ hide_branding: true }) })).toContain(en.WebchatWidget.poweredBy);
    expect(frame({ appearance: look({}, true) })).toContain(en.WebchatWidget.poweredBy);
    expect(frame({ appearance: look({ hide_branding: true }, true) })).not.toContain(en.WebchatWidget.poweredBy);
  });

  it('[v1.2-w6] shows the greeting as a first team message that is not part of the chat', () => {
    const chat = (appearance: Partial<WidgetAppearance>, items: ChatItem[] = []) => render(
      <ChatView items={items} look={look(appearance)} away={false} maxLength={4000} onSend={() => {}} />);
    expect(chat({})).toContain(en.WebchatWidget.empty);
    expect(chat({})).not.toContain('data-testid="webchat-message"');
    const on = chat({ greeting: true });
    expect(on).toContain(en.WebchatWidget.greeting);
    expect(on).not.toContain(en.WebchatWidget.empty);
    expect(chat({ greeting: true, texts: { en: { greeting: 'Namaste!' } } }, [item({ text: 'later' })])).toMatch(/Namaste!.*later/);
    // The starters still see a chat without messages.
    expect(frame({ appearance: look({ greeting: true }), prechat: { ...publicPrechat(offForm()), starters: ['Where is my order?'] } })).toContain('webchat-starters');
  });

  it('[v1.2-w6] shows the owner texts literally, as text', () => {
    const html = frame({ away: true, appearance: look({ greeting: true, texts: { en: { title: 'Hi {name} <b>', greeting: "It's {count, plural}", away: '<i>{x}</i>' } } }) });
    expect(html).toContain('Hi {name} &lt;b&gt;</h1>');
    expect(html).toContain('It&#x27;s {count, plural}');
    expect(html).toContain('&lt;i&gt;{x}&lt;/i&gt;');
  });

  it('[v1.2-w6] sets the colour variables, language and header picture on the frame', () => {
    const id = '99999999-9999-4999-8999-999999999999';
    const html = frame({ appearance: look({ color: '#0071e3', bubble: 'square', avatar: id }) });
    expect(html).toContain('lang="en"');
    expect(html).toContain('--wc-bubble:0.25rem;--primary:#0071e3;--primary-foreground:#ffffff');
    expect(html).toContain(`src="/api/public/webchat/${KEY}/asset/${id}" alt=""`);
    expect(frame()).not.toContain('--primary');
    expect(frame()).not.toContain('webchat-avatar');
  });

  it('never uses dangerouslySetInnerHTML', () => {
    const dir = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
    for (const file of readdirSync(dir).filter((name) => name.endsWith('.tsx') && !name.endsWith('.test.tsx')))
      expect(readFileSync(path.join(dir, file), 'utf8'), file).not.toContain('dangerouslySetInnerHTML');
  });
});

describe('page agents and the AI label (v1.5-j)', () => {
  const prechat = { ...publicPrechat(offForm()), starters: ['Where is my order?'] };
  const view = (pageAgent: unknown, items: ChatItem[] = []) => {
    const shown = withPageAgent(prechat, look({ greeting: true, texts: { en: { greeting: 'Welcome!' } } }), parsePageAgent(pageAgent));
    return render(<ChatView items={items} look={shown.look} away={false} maxLength={4000} onSend={() => {}}
      starters={<Starters items={shown.prechat.starters} onPick={() => {}} />} />);
  };

  it('replaces the greeting and the starters with the page rule\'s on an empty chat', () => {
    const html = view({ greeting: 'Questions about plans?', starters: ['Which plan?'] });
    expect(html).toContain('Questions about plans?');
    expect(html).not.toContain('Welcome!');
    expect(html).toContain('Which plan?');
    expect(html).not.toContain('Where is my order?');
  });

  it('keeps the form\'s greeting and starters without a page agent or with a malformed one', () => {
    for (const bad of [undefined, null, { greeting: 'x', starters: [], agent_id: 'a' }, { greeting: 1, starters: [] }]) {
      const html = view(bad);
      expect(html).toContain('Welcome!');
      expect(html).toContain('Where is my order?');
    }
    // A greeting alone keeps the form's starters; starters alone keep the owner's greeting.
    expect(view({ greeting: 'Hello pricing', starters: [] })).toContain('Where is my order?');
    expect(view({ greeting: null, starters: ['Only this'] })).toContain('Welcome!');
  });

  it('labels AI replies with the name and avatar, escaped, and nothing changes without ai', () => {
    const items = [item({ id: 'b', text: 'Our plans start at 499.', ai: true }), item({ id: 'c', text: 'From a person' })];
    const chat = (ai: React.ComponentProps<typeof ChatView>['ai']) => render(
      <ChatView items={items} look={look()} away={false} maxLength={4000} onSend={() => {}} ai={ai} />);
    const named = chat({ name: '<b>Maya</b>', avatarUrl: `/api/public/webchat/${KEY}/asset/88888888-8888-4888-8888-888888888888` });
    expect(named).toContain('data-testid="webchat-ai-label"');
    expect(named).toContain('&lt;b&gt;Maya&lt;/b&gt;');
    expect(named).not.toContain('<b>Maya');
    expect(named).toContain('data-testid="webchat-ai-avatar"');
    expect(named).toContain('<span class="sr-only">&lt;b&gt;Maya&lt;/b&gt;:</span>');
    expect(named.match(/webchat-ai-label/g)).toHaveLength(1);
    const unnamed = chat({ name: null, avatarUrl: null });
    expect(unnamed).toContain(`<span class="sr-only">${en.WebchatWidget.aiDefaultName}:</span>`);
    expect(unnamed).not.toContain('webchat-ai-avatar');
    const plain = chat(null);
    expect(plain).not.toContain('webchat-ai-label');
    expect(plain).toBe(render(<ChatView items={items.map((entry) => ({ ...entry, ai: undefined }))} look={look()} away={false} maxLength={4000} onSend={() => {}} />));
  });
});
