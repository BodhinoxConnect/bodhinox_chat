import { describe, expect, it } from 'vitest';
import { resources, validateWrite } from '@/lib/data/contracts';
import type { TemplateButton } from '@/types';
import { utmSchema } from './create-campaign';
import { applyUtm, CLICK_TOKEN, trackedButtonIndex, validTrackedUrl } from './tracking';

const origin = 'https://app.example.com';
const tpl = (buttons: TemplateButton[]) => ({ buttons });

describe('click tracking helpers', () => {
  it('finds only a URL button pointing exactly at this app\'s /r/{{1}}', () => {
    expect(trackedButtonIndex(tpl([{ type: 'QUICK_REPLY', text: 'Hi' }, { type: 'URL', text: 'Shop', url: `${origin}/r/{{1}}` }]), origin)).toBe(1);
    expect(trackedButtonIndex(tpl([{ type: 'URL', text: 'Shop', url: 'https://evil.example/r/{{1}}' }]), origin)).toBe(-1);
    expect(trackedButtonIndex(tpl([{ type: 'URL', text: 'Shop', url: `${origin}/r/{{1}}/x` }]), origin)).toBe(-1);
    expect(trackedButtonIndex(null, origin)).toBe(-1);
  });

  it('accepts only absolute https destinations without credentials', () => {
    expect(validTrackedUrl('https://shop.example.com/sale?utm=wa')).toBe(true);
    expect(validTrackedUrl('http://shop.example.com')).toBe(false);
    expect(validTrackedUrl('javascript:alert(1)')).toBe(false);
    expect(validTrackedUrl('https://user:pass@shop.example.com')).toBe(false);
    expect(validTrackedUrl('/relative')).toBe(false);
    expect(validTrackedUrl(`https://a.example/${'x'.repeat(2048)}`)).toBe(false);
  });

  it('accepts only 32-hex click tokens', () => {
    expect(CLICK_TOKEN.test('0123456789abcdef0123456789abcdef')).toBe(true);
    expect(CLICK_TOKEN.test("x' OR 1=1 --")).toBe(false);
    expect(CLICK_TOKEN.test('test')).toBe(false);
  });
});

describe('applyUtm', () => {
  const link = 'https://shop.example/sale';

  it('adds the filled tags, percent-encoded', () => {
    expect(applyUtm(link, { source: 'whatsapp', medium: null, campaign: 'diwali_sale' })).toBe(`${link}?utm_source=whatsapp&utm_campaign=diwali_sale`);
    const odd = 'a b&c=d#e?f/g%20दीवाली';
    const out = applyUtm(link, { source: odd });
    expect(out).toBe(`${link}?utm_source=${encodeURIComponent(odd)}`);
    expect(new URL(out).searchParams.get('utm_source')).toBe(odd);
  });

  it('leaves the customer\'s own query and fragment as they are', () => {
    expect(applyUtm(`${link}?q=a+b&x=%7e#top?y`, { source: 'wa' })).toBe(`${link}?q=a+b&x=%7e&utm_source=wa#top?y`);
    expect(applyUtm(`${link}?`, { source: 'wa' })).toBe(`${link}?utm_source=wa`);
    expect(applyUtm(`${link}?a=1&`, { source: 'wa' })).toBe(`${link}?a=1&utm_source=wa`);
  });

  it('keeps a tag already in the link', () => {
    expect(applyUtm(`${link}?utm_source=mail`, { source: 'wa', medium: 'chat' })).toBe(`${link}?utm_source=mail&utm_medium=chat`);
    expect(applyUtm(`${link}?utm_source=mail`, { source: 'wa' })).toBe(`${link}?utm_source=mail`);
  });

  it('returns the same link when there is nothing to add, and when it would be too long or is not a link', () => {
    for (const tags of [null, undefined, {}, { source: '', medium: null }]) expect(applyUtm(link, tags)).toBe(link);
    const long = `${link}?x=${'a'.repeat(4060)}`;
    expect(applyUtm(long, { source: 'whatsapp', medium: 'campaign' })).toBe(long);
    expect(applyUtm('not a link', { source: 'wa' })).toBe('not a link');
    expect(applyUtm(link, { source: '\ud800' })).toBe(link);
  });

  it.each(['@evil.com', '//evil.com', 'https://evil.com', '\r\nLocation: https://evil.com', '\\evil.com', '../../x'])('never lets %j change the host or path', (value) => {
    for (const base of ['https://shop.example', link, `${link}?a=1#b`]) {
      const out = applyUtm(base, { source: value, medium: value, campaign: value });
      expect([new URL(out).host, new URL(out).pathname]).toEqual([new URL(base).host, new URL(base).pathname]);
      expect(out).not.toMatch(/[\r\n]/);
    }
  });

  it('accepts only short text without control characters as a tag', () => {
    expect(utmSchema.parse({ source: ' whatsapp ' })).toEqual({ source: 'whatsapp' });
    for (const source of ['', '  ', 'a\nb', 'a\u0000b', 'x'.repeat(101)]) expect(utmSchema.safeParse({ source }).success).toBe(false);
    expect(utmSchema.safeParse({ term: 'x' }).success).toBe(false);
  });
});

it('lets the campaign page read the tag columns, and the browser never write them', () => {
  const columns = ['utm_source', 'utm_medium', 'utm_campaign'];
  expect(resources.broadcasts.read).toEqual(expect.arrayContaining(columns));
  for (const column of columns)
    expect(() => validateWrite('broadcasts', { [column]: 'x' }, { accountId: '00000000-0000-4000-8000-000000000001', userId: '00000000-0000-4000-8000-000000000002', role: 'agent' }, true, 'update')).toThrow(/server-managed|cannot be changed/);
});
