// spam-a: the thread's menu items and banner: who sees what, and nothing at all with both switches off.
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/components/ui/dropdown-menu', () => ({
  DropdownMenuItem: ({ children, disabled }: { children: React.ReactNode; disabled?: boolean }) => <button disabled={disabled}>{children}</button>,
  DropdownMenuSeparator: () => <hr />,
}));
vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import en from '../../../../messages/en.json';
import { SpamBanner } from './spam-banner';
import { ThreadSpamItems } from './thread-spam-items';
import { blockError, BLOCK_ERRORS, type ThreadSpam } from './use-thread-spam';

const render = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={{ Inbox: en.Inbox, UiKit: en.UiKit }} timeZone="UTC">{node}</NextIntlClientProvider>);
const state = (over: Partial<ThreadSpam> = {}): ThreadSpam => ({ spamOn: true, blockOn: true, isSpam: false, reason: null,
  block: { state: 'none', error_code: null }, busy: false, asking: null, ask: () => {}, mark: () => {}, requestBlock: () => {}, ...over });
const items = (over: Partial<ThreadSpam>, isAdmin: boolean, canMark = true) =>
  render(<ThreadSpamItems spam={state(over)} canMark={canMark} isAdmin={isAdmin} />);
const banner = (over: Partial<ThreadSpam>, canMark = true) => render(<SpamBanner spam={state(over)} canMark={canMark} name="Asha" />);

describe('menu items', () => {
  it('an agent marks and unmarks, an admin also blocks', () => {
    expect(items({}, false)).toContain('Mark as spam');
    expect(items({}, false)).not.toContain('WhatsApp');
    expect(items({ isSpam: true }, false)).toContain('Not spam');
    expect(items({}, true)).toContain('Block on WhatsApp');
  });
  it('offers unblock for a blocked customer, both after an unclear result, and waits while one runs', () => {
    const at = (s: NonNullable<ThreadSpam['block']>['state']) => items({ block: { state: s, error_code: null } }, true);
    expect(at('blocked')).toContain('Unblock on WhatsApp');
    expect(at('blocked')).not.toContain('>Block on WhatsApp');
    expect(at('unknown')).toMatch(/Block on WhatsApp.*Unblock on WhatsApp/);
    expect(at('blocking')).toContain('<button disabled="">');
  });
  it('is empty with the switches off, and for a viewer', () => {
    expect(items({ spamOn: false, blockOn: false }, true)).toBe('');
    expect(items({}, false, false)).toBe('');
  });
});

describe('banner', () => {
  it('says why the chat is in Spam and offers Not spam', () => {
    for (const reason of ['manual', 'link', 'blocked_word', 'repeated', 'ai'] as const)
      expect(banner({ isSpam: true, reason })).toContain(en.Inbox.spam.reasons[reason]);
    expect(banner({ isSpam: true, reason: 'link' })).toContain('Not spam');
    expect(banner({ isSpam: true, reason: 'link' }, false)).not.toContain('Not spam');
  });
  it('explains a failed and an unclear block', () => {
    expect(banner({ block: { state: 'failed', error_code: 'limit_reached' } })).toContain('limit of blocked people');
    expect(banner({ block: { state: 'unknown', error_code: null } })).toContain('WhatsApp Manager');
    expect(banner({ block: { state: 'blocked', error_code: null } })).toContain('Blocked on WhatsApp.');
  });
  it('shows nothing otherwise', () => {
    expect(banner({})).toBe('');
    expect(banner({ spamOn: false, blockOn: false, block: null })).toBe('');
  });
  it('has a text for every code and treats a new one as a refusal', () => {
    expect(Object.keys(en.Inbox.spam.blockErrors).sort()).toEqual([...BLOCK_ERRORS].sort());
    expect(blockError('something_new')).toBe('meta_error');
  });
});
