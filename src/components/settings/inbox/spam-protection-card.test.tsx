// spam-a: the Spam protection card: hidden on 404/403 and errors, saves the three fields, and its word limits.
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock('@/lib/auth/client', () => ({ authFetch: h.authFetch }));

import en from '../../../../messages/en.json';
import { loadSpamRules, saveSpamRules, SpamProtectionCard, SpamRulesForm, wordsFromText } from './spam-protection-card';

const render = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={{ inboxSettings: en.inboxSettings, UiKit: en.UiKit }} timeZone="UTC">{node}</NextIntlClientProvider>);
const rules = { detect_links: true, detect_repeats: false, blocked_words: ['easy money', 'casino'] };

beforeEach(() => { h.authFetch.mockReset(); });

describe('spam protection card', () => {
  it.each([403, 404, 500])('stays hidden on %i', async (status) => {
    h.authFetch.mockResolvedValue(new Response('{}', { status }));
    expect(await loadSpamRules()).toBeNull();
    expect(render(<SpamProtectionCard />)).toBe('');
  });
  it('stays hidden when the request fails', async () => {
    h.authFetch.mockRejectedValue(new Error('offline'));
    expect(await loadSpamRules()).toBeNull();
  });
  it('shows the rules, one word per line', () => {
    const html = render(<SpamRulesForm initial={rules} />);
    expect(html).toContain('Spam protection');
    expect(html).toContain('easy money\ncasino');
    expect(html).toContain('One word or phrase per line, up to 100.');
    expect(html).not.toContain('role="alert"');
  });
  it('says what is wrong with too many or too short words', () => {
    const many = Array.from({ length: 101 }, (_, i) => `word${i}`);
    expect(wordsFromText(many.join('\n'))).toBeNull();
    expect(wordsFromText('x')).toBeNull();
    expect(wordsFromText('Easy money\n\ncasino\nCASINO')).toHaveLength(2);
    expect(render(<SpamRulesForm initial={{ ...rules, blocked_words: many }} />)).toContain('role="alert"');
  });
  it('saves the three fields, and throws when they were not saved', async () => {
    h.authFetch.mockResolvedValueOnce(new Response(JSON.stringify({ settings: rules })));
    expect(await saveSpamRules(rules)).toEqual(rules);
    const [url, init] = h.authFetch.mock.calls[0];
    expect([url, init.method, JSON.parse(init.body)]).toEqual(['/api/inbox/spam/settings', 'PUT', rules]);
    h.authFetch.mockResolvedValueOnce(new Response('{}', { status: 400 }));
    await expect(saveSpamRules(rules)).rejects.toThrow();
  });
});
