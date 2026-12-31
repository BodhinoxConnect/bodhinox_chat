// v3.4-c: the translation in the bubble and the choice in the chat's menu.
import type { ReactNode } from 'react';
import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const toast = vi.hoisted(() => ({ success: vi.fn(), warning: vi.fn(), error: vi.fn() }));
vi.mock('react', async (original) => (await import('@/test/hook-runner')).withRunner(await original()));
vi.mock('next-intl', async (original) => {
  const real = await original<typeof import('next-intl')>();
  return { ...real, useTranslations: (ns: string) => (ns === 'InboxTranslations' ? (key: string) => (en.InboxTranslations as Record<string, string>)[key] : real.useTranslations(ns as never)) };
});
vi.mock('sonner', () => ({ toast }));
vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import type { Message } from '@/types';
import { elements, find, text } from '@/test/drawn';
import { mount } from '@/test/hook-runner';
import en from '../../../../messages/en.json';
import { MessageBubble } from '../message-bubble';
import { TranslateChatItem } from './translate-chat-item';
import { TranslationsProvider, type ThreadTranslations } from './use-thread-translations';

const t = en.InboxTranslations;
type Row = { status: 'pending' | 'ready'; language: string; text: string | null };
const thread = (over: Partial<ThreadTranslations> = {}, row?: Row): ThreadTranslations =>
  ({ byMessage: new Map(row ? [['m', { message_id: 'm', ...row }]] : []), choice: null, active: true, canChange: true, choose: async () => ({ active: true }), ...over });
const html = (value: ThreadTranslations | null, child: ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Kolkata"><TranslationsProvider value={value}>{child}</TranslationsProvider></NextIntlClientProvider>);
const message = { id: 'm', conversation_id: 'c', sender_type: 'customer', content_type: 'text', content_text: 'नमस्ते', status: 'delivered', created_at: '2026-01-01T12:00:00Z' } as Message;
const ready: Row = { status: 'ready', language: 'en', text: 'Hello <b>there</b> https://example.com' };
const bubble = (row: Row | undefined, over: Partial<Message> = {}, props = {}) =>
  html(thread({}, row), <MessageBubble message={{ ...message, ...over }} {...props} />);

describe('in the bubble', () => {
  it('shows the original and the translation under it, as plain text in its own language', () => {
    for (const channel of ['whatsapp', 'instagram', 'messenger', 'webchat'] as const) {
      const out = bubble(ready, {}, { channel });
      expect(out.indexOf('नमस्ते')).toBeLessThan(out.indexOf(t.label));
      expect(out).toMatch(/<p lang="en" dir="ltr"[^>]*>Hello &lt;b&gt;there&lt;\/b&gt; https:\/\/example\.com<\/p>/);
      expect(out).not.toContain('<a ');
      expect(out).toMatch(new RegExp(`<button type="button" aria-expanded="true" aria-controls="[^"]+"[^>]*>${t.hide}</button>`));
    }
    expect(bubble({ ...ready, language: 'ar', text: 'مرحبا' })).toMatch(/<p lang="ar" dir="rtl"[^>]*>مرحبا/);
  });

  it('is quiet while waiting, and shows only the original without a row or while the switch is off', () => {
    const waiting = bubble({ status: 'pending', language: 'en', text: null });
    expect(waiting).toContain(t.translating);
    expect(waiting).not.toContain('data-translation="ready"');
    expect(bubble(undefined)).not.toContain('data-translation');
    expect(html(null, <MessageBubble message={message} />)).not.toContain('data-translation');
  });

  it("stands under a caption and a kept deleted message, never under ours, an edited or a cleared one", () => {
    const shown = (over: Partial<Message>) => bubble(ready, over).includes('data-translation="ready"');
    expect(shown({ content_type: 'image', media_url: '/api/whatsapp/media/1' })).toBe(true);
    expect(shown({ deleted_by_customer_at: '2026-01-01T12:01:00Z' })).toBe(true);
    expect(shown({ deleted_by_customer_at: '2026-01-01T12:01:00Z', content_text: undefined })).toBe(false);
    expect(shown({ edited_by_customer_at: '2026-01-01T12:01:00Z' })).toBe(false);
    expect(shown({ sender_type: 'agent' })).toBe(false);
  });

  it('can be hidden and shown again', async () => {
    // A context cannot be read outside React, so the hook is replaced for this one.
    vi.resetModules();
    vi.doMock('./use-thread-translations', () => ({ useMessageTranslations: () => thread({}, ready) }));
    vi.doMock('react', async (original) => ({ ...(await import('@/test/hook-runner')).withRunner(await original<typeof import('react')>()), useId: () => 'id' }));
    const runner = await import('@/test/hook-runner');
    const { MessageTranslation } = await import('./message-translation');
    const page = runner.mount(() => MessageTranslation({ messageId: 'm' }));
    const button = () => find(elements(page.result()), 'button')!.props as { onClick: () => void; 'aria-expanded': boolean };
    const block = () => find(elements(page.result()), 'div', (props) => props.id === 'id')!.props.hidden;
    expect([block(), button()['aria-expanded'], text(find(elements(page.result()), 'button')!.props.children)]).toEqual([false, true, t.hide]);
    button().onClick();
    await page.settle();
    expect([block(), button()['aria-expanded'], text(find(elements(page.result()), 'button')!.props.children)]).toEqual([true, false, t.show]);
    vi.doUnmock('./use-thread-translations');
  });
});

describe('in the chat menu', () => {
  const menu = (value: ThreadTranslations | null) => elements(mount(() => TranslateChatItem({ translations: value })).result());
  const items = (value: ThreadTranslations) => menu(value).filter((e) => e.name === 'DropdownMenuRadioItem').map((e) => text(e.props.children));
  const group = (value: ThreadTranslations) => find(menu(value), 'DropdownMenuRadioGroup')!.props as { value: string; onValueChange: (next: string) => void };
  beforeEach(() => { Object.values(toast).forEach((fn) => fn.mockReset()); });

  it('is there only for a member who may change it', () => {
    expect(menu(null)).toEqual([]);
    expect(menu(thread({ canChange: false }))).toEqual([]);
    expect(find(menu(thread()), 'DropdownMenuSubTrigger')).toBeTruthy();
  });

  it('names what the workspace does only while the chat follows it', () => {
    expect(items(thread())).toEqual([t.followOn, t.on, t.off]);
    expect(items(thread({ active: false }))[0]).toBe(t.followOff);
    expect(items(thread({ choice: true }))[0]).toBe(t.follow);
    expect([null, true, false].map((choice) => group(thread({ choice })).value)).toEqual(['workspace', 'on', 'off']);
  });

  it('saves a new choice and says from when it counts, that Translation is off, or that it failed', async () => {
    const pick = async (next: string, result: { active: boolean } | null, choice: boolean | null = null) => {
      const choose = vi.fn(async () => result);
      group(thread({ choice, choose })).onValueChange(next);
      await new Promise((resolve) => setImmediate(resolve));
      return choose.mock.calls;
    };
    expect(await pick('workspace', { active: true })).toEqual([]);
    expect(await pick('off', { active: false })).toEqual([[false]]);
    expect(await pick('workspace', { active: true }, false)).toEqual([[null]]);
    expect(toast.success.mock.calls).toEqual([[t.saved], [t.saved]]);
    expect(await pick('on', { active: false })).toEqual([[true]]);
    expect(toast.warning).toHaveBeenCalledWith(t.needsTranslation);
    await pick('on', null);
    expect(toast.error).toHaveBeenCalledWith(t.saveFailed);
  });
});
