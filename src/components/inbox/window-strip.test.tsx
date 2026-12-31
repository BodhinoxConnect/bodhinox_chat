import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';
import en from '../../../messages/en.json';
import type { Conversation } from '@/types';
import type { StripMode } from '@/lib/inbox/window-strip';
import { WindowStrip } from './session-rail';

const NOW = Date.parse('2026-12-07T12:00:00Z');
const hoursAgo = (h: number) => new Date(NOW - h * 3_600_000).toISOString();

let seq = 0;
function chat(over: Partial<Conversation> & { name?: string | null; phone?: string | null } = {}): Conversation {
  seq += 1;
  const { name = `Person ${seq}`, phone = null, ...rest } = over;
  return {
    id: `00000000-0000-0000-0000-${String(seq).padStart(12, '0')}`,
    contact_id: `c${seq}`,
    status: 'open',
    unread_count: 0,
    last_message_at: hoursAgo(seq / 10),
    last_customer_message_at: hoursAgo(seq / 10),
    contact: { id: `c${seq}`, name, phone } as Conversation['contact'],
    ...rest,
  } as Conversation;
}

function render(props: { conversations: Conversation[]; pinned?: Conversation[]; mode?: StripMode; compact?: boolean; active?: string | null }) {
  const html = renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en}>
      <WindowStrip
        conversations={props.conversations}
        pinned={props.pinned}
        now={NOW}
        activeConversationId={props.active ?? null}
        onSelect={() => {}}
        compact={props.compact}
        mode={props.mode ?? 'expiring'}
        onModeChange={() => {}}
        userId="me"
      />
    </NextIntlClientProvider>
  );
  return html;
}

/** Every button of the strip's avatars, as its opening tag. */
const avatars = (html: string) => html.match(/<button[^>]*data-strip-index="\d+"[^>]*>/g) ?? [];
const attr = (tag: string, name: string) => tag.match(new RegExp(`${name}="([^"]*)"`))?.[1] ?? null;
const count = (html: string, needle: string) => html.split(needle).length - 1;
const text = (html: string) => html.replace(/<[^>]+>/g, ' ');

describe('WindowStrip', () => {
  it('keeps the support area and names the group by the mode', () => {
    const html = render({ conversations: [chat()] });
    const root = html.match(/<div[^>]*data-window-strip="true"[^>]*>/)![0];
    expect(attr(root, 'data-support-area')).toBe('inbox.conversation-list.window-strip');
    expect(attr(root, 'role')).toBe('group');
    expect(attr(root, 'aria-label')).toBe('Quick chats: Expiring soon');
    expect(html).toContain('data-window-strip-mode="expiring"');
    expect(text(html)).toContain('Expiring soon');
  });

  it('calls a Messenger chat without a name a Facebook user, any other Unknown', () => {
    const html = render({ conversations: [chat({ name: null, channel: 'messenger' }), chat({ name: null })], compact: true });
    expect(avatars(html).map((tag) => attr(tag, 'aria-label'))).toEqual([expect.stringMatching(/^Unknown/), expect.stringMatching(/^Facebook user/)]);
  });

  it('shows pins first, ten at most, with one tab stop and arrows past five', () => {
    const pins = [chat(), chat()];
    const rest = Array.from({ length: 12 }, () => chat());
    const html = render({ conversations: [...rest, ...pins], pinned: pins, compact: true });
    const buttons = avatars(html);
    expect(buttons).toHaveLength(10);
    expect(count(html, 'data-strip-pinned=""')).toBe(2);
    expect(html.indexOf('data-strip-pinned=""')).toBeLessThan(html.indexOf('data-strip-index="0"'));
    expect(buttons.filter((b) => attr(b, 'tabindex') === '0')).toHaveLength(1);
    expect(html).toContain('data-window-strip-arrow="next"');
    expect(html).toMatch(/aria-live="polite"[^>]*>Page 1 of 2</);
  });

  it('draws no initials from a number and names an unknown contact', () => {
    const html = render({ conversations: [chat({ name: null, phone: '+919876543210' }), chat({ name: null })] });
    const labels = avatars(html).map((b) => attr(b, 'aria-label'));
    expect(labels.some((l) => l?.startsWith('+919876543210,'))).toBe(true);
    expect(labels.some((l) => l?.startsWith('Unknown contact,'))).toBe(true);
    // The number shows whole under the avatar; the avatar itself is a person glyph, never "+9".
    expect(html).not.toMatch(/>\+9\d?</);
  });

  it('marks the open chat with aria-current', () => {
    const open = chat();
    const html = render({ conversations: [open, chat()], active: open.id });
    expect(count(html, 'aria-current="true"')).toBe(1);
  });

  it('stays with its mode button when there is nothing to show', () => {
    const html = render({ conversations: [chat({ last_customer_message_at: hoursAgo(30) })], mode: 'unread' });
    expect(html).toContain('data-window-strip="true"');
    expect(html).toMatch(/data-window-strip-empty="true"[^>]*>No unread chats</);
    expect(html).toContain('data-window-strip-mode="unread"');
    expect(avatars(html)).toHaveLength(0);
  });
});
