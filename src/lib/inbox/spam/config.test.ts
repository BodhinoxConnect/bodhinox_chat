import { afterEach, describe, expect, it, vi } from 'vitest';
import { botPausedSql, notSpamSql, spamProtectionEnabled, whatsappBlockEnabled } from './config';
import { hasForeignLink } from './detect';
import { parseSpamSettingsInput } from './settings';

afterEach(() => vi.unstubAllEnvs());

describe('switches', () => {
  it("are on only for exactly 'true', each on its own", () => {
    for (const value of [undefined, '', '1', 'TRUE', 'yes', ' true'])
      expect([spamProtectionEnabled({ WHATSAPP_SPAM_PROTECTION_ENABLED: value }), whatsappBlockEnabled({ WHATSAPP_BLOCK_USERS_ENABLED: value })]).toEqual([false, false]);
    expect(spamProtectionEnabled({ WHATSAPP_SPAM_PROTECTION_ENABLED: 'true' })).toBe(true);
    expect(whatsappBlockEnabled({ WHATSAPP_SPAM_PROTECTION_ENABLED: 'true' })).toBe(false);
    expect(whatsappBlockEnabled({ WHATSAPP_BLOCK_USERS_ENABLED: 'true' })).toBe(true);
  });
  it('add no SQL while off', () => {
    vi.stubEnv('WHATSAPP_SPAM_PROTECTION_ENABLED', '');
    expect(notSpamSql('c').sql).toBe('');
    expect(botPausedSql('c').sql).toBe('c.bot_paused');
    vi.stubEnv('WHATSAPP_SPAM_PROTECTION_ENABLED', 'true');
    expect(notSpamSql('c').sql).toBe('AND c.spam_at IS NULL');
    expect(botPausedSql('c').sql).toBe('(c.bot_paused OR c.spam_at IS NOT NULL) AS bot_paused');
  });
});

describe('hasForeignLink', () => {
  it('sees links of others, not WhatsApp’s or our own', () => {
    vi.stubEnv('PUBLIC_BASE_URL', 'https://app.example.test');
    for (const text of ['go https://win.example.com now', 'www.win.com', 'see win-big.com/x', 'https://wa.me.evil.com/1', 'https://wa.me/91?text=https://win.example.com'])
      expect(hasForeignLink(text), text).toBe(true);
    for (const text of ['hello', 'costs 2.500 or 3.5', 'https://wa.me/919876543210', 'https://chat.whatsapp.com/AbC'])
      expect(hasForeignLink(text), text).toBe(false);
  });
});

describe('hasForeignLink and a missing space after a full stop', () => {
  it('takes an everyday word for a link only with an address or a path', () => {
    for (const text of ['Please send price.in white colour also', 'Thanks.me and my wife will come', 'vivo t4.in stock?', 'for my shop.top quality only',
      'do you have t4.in?', 'ok.live near you. Mail me@shop.com'])
      expect(hasForeignLink(text), text).toBe(false);
    for (const text of ['http://win.in', 'www.win.shop', 'win.in/offer', 'win.top?ref=1', 'win.live#x', '(win-big.com)', 'loja.com.br', 'win.xyz!'])
      expect(hasForeignLink(text), text).toBe(true);
  });
});

describe('parseSpamSettingsInput', () => {
  const ok = { detect_links: true, detect_repeats: false, blocked_words: ['casino'] };
  it('takes the three fields only', () => {
    expect(parseSpamSettingsInput({ ...ok, account_id: 'x' })).toEqual(ok);
  });
  it.each([null, [], 'x', {}, { ...ok, detect_links: 'true' }, { ...ok, detect_repeats: undefined }, { ...ok, blocked_words: 'casino' },
    { ...ok, blocked_words: ['a'] }, { ...ok, blocked_words: ['x'.repeat(41)] }, { ...ok, blocked_words: [1] },
    { ...ok, blocked_words: Array.from({ length: 101 }, (_, i) => `word${i}`) }])('refuses %#', (body) => {
    expect(parseSpamSettingsInput(body)).toBeNull();
  });
});
