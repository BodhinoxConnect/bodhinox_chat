import { describe, expect, it } from 'vitest';
import { parseSection, type ShopSection } from './shop-sections';
import { sectionCode } from './shop-section-code';
import { isFor, visitOf } from './shop-visitors';

const from = (search: string, referrer = '') => visitOf(search, referrer, []).from;

describe('where a visitor comes from', () => {
  it('is told by utm_source, as campaigns write it', () => {
    for (const [source, place] of [['whatsapp', 'whatsapp'], ['wa', 'whatsapp'], ['IG_story', 'instagram'], ['Google-Ads', 'google'], ['fb', 'facebook'], ['yt', 'youtube']]) expect(from(`?utm_source=${source}`)).toEqual([place]);
    for (const source of ['newsletter', 'wander', 'big', '']) expect(from(`?utm_source=${source}`)).toEqual([]);
  });
  it('is told by the site before, and by nothing that only looks like it', () => {
    const sites = [['https://l.instagram.com/?u=x', 'instagram'], ['https://lm.facebook.com/', 'facebook'], ['https://web.whatsapp.com/', 'whatsapp'], ['android-app://com.whatsapp/', 'whatsapp'],
      ['https://www.google.co.in/', 'google'], ['https://google.com.br/', 'google'], ['https://www.google.de/search', 'google'], ['https://m.youtube.com/', 'youtube'], ['https://youtu.be/', 'youtube']];
    for (const [site, place] of sites) expect(from('', site)).toEqual([place]);
    for (const site of ['', 'nonsense', 'https://notfacebook.com/', 'https://facebook.com.evil.example/', 'https://google.evil.example/', 'https://mail.google.com/', 'https://shop.example/?ref=google.com']) expect(from('', site)).toEqual([]);
  });
  it('keeps only the campaign words the shop asks for, in any case', () => {
    expect(visitOf('?utm_source=Diwali&utm_campaign=secret-1', '', ['DIWALI', 'other']).words).toEqual(['diwali']);
    expect(visitOf('?utm_campaign=diwali', '', ['diwali']).words).toEqual(['diwali']);
    expect(visitOf('?utm_campaign=diwali-2', '', ['diwali']).words).toEqual([]);
    expect(visitOf('', '', ['']).words).toEqual([]);
  });
  it('decides who a section is for: one match is enough', () => {
    const visit = { from: ['google' as const], words: ['diwali'] };
    expect(isFor({ from: ['whatsapp', 'google'] }, visit)).toBe(true);
    expect(isFor({ words: ['Diwali'] }, visit)).toBe(true);
    expect(isFor({ from: ['whatsapp'], words: ['holi'] }, visit)).toBe(false);
  });
});

describe('who a section is for', () => {
  const read = (visitors: unknown): ShopSection => parseSection({ id: 'txt001', type: 'text', settings: { text: 'Hi' }, items: [], visitors }, 's');
  const refused = (visitors: unknown) => { try { read(visitors); return null; } catch (error) { return (error as { field: string }).field; } };
  it('is kept only when something is picked', () => {
    for (const nothing of [undefined, null, {}, { words: [], from: [] }, { words: ['  '] }]) expect('visitors' in read(nothing)).toBe(false);
    expect(read({ words: ['Diwali', 'diwali', ' holi '], from: ['google', 'whatsapp', 'google'] }).visitors).toEqual({ words: ['Diwali', 'holi'], from: ['whatsapp', 'google'] });
  });
  it('is refused with its place when it is not right', () => {
    expect(refused('all')).toBe('s.visitors');
    expect(refused({ words: 'diwali' })).toBe('s.visitors.words');
    expect(refused({ words: ['a', 'b', 'c', 'd'] })).toBe('s.visitors.words');
    expect(refused({ words: ['a', 'x'.repeat(41)] })).toBe('s.visitors.words.1');
    expect(refused({ from: ['google', 'tiktok'] })).toBe('s.visitors.from.1');
  });
  it('is not in the code of a section that is shared', () => expect(sectionCode('Mine', read({ from: ['google'] }))).toBe(sectionCode('Mine', read(undefined))));
});
