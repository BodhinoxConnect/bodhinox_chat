// The alert of a reminder about one message (A04, 197): it leads there from the open chat too, each time it is pressed.
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react', async (original) => (await import('@/test/hook-runner')).withRunner(await original()));

import { mount } from '@/test/hook-runner';
import type { JumpRequest } from './search-request';
import { forgetLinkMessage, useLinkJump } from './use-link-jump';

afterEach(() => vi.unstubAllGlobals());

/** The inbox at an address; the thread takes each jump over as message-thread.tsx does. */
function inbox(address: string) {
  const window = { location: { href: '' }, history: { replaceState: vi.fn((_state: unknown, _title: string, to: string) => { window.location.href = new URL(to, window.location.href).href; }) } };
  vi.stubGlobal('window', window);
  const state = { on: true, hit: null as JumpRequest | null };
  const query = () => new URL(window.location.href).searchParams;
  const go = (to: string) => { window.location.href = new URL(to, 'https://app.example').href; };
  go(address);
  const view = mount(() => useLinkJump(state.on, query().get('c'), query().get('m'), state.hit, (hit) => { state.hit = hit; }));
  return { state, view, window, press(to: string) { go(to); view.rerender(); view.rerender(); }, taken() { forgetLinkMessage(); view.rerender(); } };
}

describe('the message of a link', () => {
  it('jumps again when the same alert is pressed again, and keeps the rest of the address', () => {
    const page = inbox('/whatsapp/inbox?c=A&filter=mine');
    expect(page.view.result()).toBeNull();
    for (let press = 0; press < 2; press++) {
      page.press('/whatsapp/inbox?c=A&m=M&filter=mine#x');
      expect(page.view.result()).toEqual({ conversationId: 'A', messageId: 'M', nonce: 0 });
      page.taken();
      expect(page.view.result()).toBeNull();
      expect(page.window.location.href).toBe('https://app.example/whatsapp/inbox?c=A&filter=mine#x');
    }
    page.taken();
    expect(page.window.history.replaceState).toHaveBeenCalledTimes(2);
  });

  it('pressed in the open chat wins over an earlier search hit, and a later hit over the link', () => {
    const page = inbox('/inbox?c=A');
    page.state.hit = { conversationId: 'A', messageId: 'H', nonce: 1 };
    page.view.rerender();
    expect(page.view.result()?.messageId).toBe('H');
    page.press('/inbox?c=A&m=M');
    expect(page.view.result()?.messageId).toBe('M');
    page.state.hit = { conversationId: 'A', messageId: 'H', nonce: 2 };
    page.view.rerender();
    expect(page.view.result()?.messageId).toBe('H');
  });

  it('does nothing while neither the chat tools nor the schedule tools are on', () => {
    const page = inbox('/inbox?c=A&m=M');
    page.state.on = false;
    page.view.rerender();
    expect(page.view.result()).toBeNull();
  });
});
