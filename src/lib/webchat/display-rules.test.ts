// v1.2-w7: the pure display rules shared by the server, the Settings tab and the loader.
import { describe, expect, it } from 'vitest';
import {
  dayKey, DEFAULT_DISPLAY_RULES, matchPattern, normalizePattern, pageAllowed, parseDisplayRules, parseDisplayRulesInput,
  parsePublicDisplay, publicDisplay, shouldShow, type DisplayRules,
} from './display-rules';

const rules = (over: Partial<DisplayRules> = {}): DisplayRules => ({ ...structuredClone(DEFAULT_DISPLAY_RULES), ...over });
const serve = (over: Partial<DisplayRules> = {}, away = false) => publicDisplay(rules(over), { away, teaserText: 'Built in' });

describe('matchPattern', () => {
  it.each([
    ['/pricing', '/pricing', true], ['/pricing', '/pricing/', true], ['/pricing', '/pricing/x', false], ['/pricing', '/Pricing', false],
    ['/pricing', '/pricing?plan=pro#top', true], ['/blog/*', '/blog/a', true], ['/blog/*', '/blog/a/b', true], ['/blog/*', '/blog', false],
    ['*', '/', true], ['*', '/anything/at/all', true], ['*/checkout', '/en/checkout', true], ['*/checkout', '/checkout', true],
    ['*/checkout', '/en/checkout/done', false], ['/a*b*c', '/a-b-b-c', true], ['/a*b*c', '/abcbc', true], ['/a*b*c', '/a-c-b', false],
    ['/a*b*c', '/abcd', false], ['/', '/', true], ['/', '/x', false], ['/a.c', '/abc', false], ['/(a|b)+', '/(a|b)+', true],
    // location.pathname is percent-encoded; an owner types the letters.
    ['/café/*', '/caf%C3%A9/menu', true], ['/caf%C3%A9', '/café', true], ['/café', '/caf%c3%a9', true], ['/caf%c3%a9', '/caf%C3%A9', true], ['/가격', '/%EA%B0%80%EA%B2%A9', true],
  ])('%s on %s is %s', (pattern, path, expected) => {
    expect(matchPattern(pattern, path)).toBe(expected);
  });

  it('answers quickly on the worst case (no catastrophic backtracking)', () => {
    const started = performance.now();
    const run = 'a'.repeat(30);
    for (let i = 0; i < 30; i++) expect(matchPattern(`/${run}*${run}*${run}*${run}*${run}*b`, `/${'a'.repeat(5000)}`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe('normalizePattern', () => {
  it.each([
    [' /pricing ', '/pricing'], ['https://shop.example.com/pricing/?a=1#x', '/pricing'], ['HTTP://shop.example.com', '/'], ['/', '/'],
    ['/blog/**', '/blog/*'], ['/blog/', '/blog'], ['*/checkout', '*/checkout'], ['/precios-ñ', '/precios-ñ'], [`/${'x'.repeat(199)}`, `/${'x'.repeat(199)}`],
  ])('%s becomes %s', (input, expected) => expect(normalizePattern(input)).toBe(expected));

  it.each([
    ['no leading slash', 'pricing'], ['empty', ' '], ['a space', '/a b'], ['a control character', '/a\u0001b'], ['a backslash', '/a\\b'],
    ['over 200 characters', `/${'x'.repeat(200)}`], ['more than five stars', '/*a*b*c*d*e*'], ['a lone surrogate', '/a\ud800'], ['not text', 5],
    ['a query only', '?a=1'],
  ])('refuses %s', (_label, input) => expect(normalizePattern(input)).toBeNull());
});

it('pageAllowed: all, only, except, and an empty list never hides the widget', () => {
  const patterns = ['/pricing', '/blog/*'];
  expect(pageAllowed({ mode: 'all', patterns }, '/x')).toBe(true);
  expect(pageAllowed({ mode: 'only', patterns }, '/blog/a')).toBe(true);
  expect(pageAllowed({ mode: 'only', patterns }, '/x')).toBe(false);
  expect(pageAllowed({ mode: 'except', patterns }, '/pricing')).toBe(false);
  expect(pageAllowed({ mode: 'except', patterns }, '/x')).toBe(true);
  for (const mode of ['only', 'except'] as const) expect(pageAllowed({ mode, patterns: [] }, '/x')).toBe(true);
});

describe('parseDisplayRulesInput', () => {
  it('accepts the defaults and normalises patterns, duplicates and the teaser text', () => {
    expect(parseDisplayRulesInput(rules())).toEqual(DEFAULT_DISPLAY_RULES);
    expect(parseDisplayRulesInput(rules({ pages: { mode: 'only', patterns: ['https://a.com/x/', '/x', '/y/**'] },
      teaser: { enabled: true, text: ' Hi ', after_seconds: 0 } })))
      .toMatchObject({ pages: { mode: 'only', patterns: ['/x', '/y/*'] }, teaser: { enabled: true, text: 'Hi', after_seconds: 0 } });
  });

  const { position, teaser, auto_open: auto } = DEFAULT_DISPLAY_RULES;
  it.each<[string, unknown]>([
    ['nothing', null], ['an array', []], ['a missing value', { ...rules(), schedule: undefined }], ['an empty object', {}],
    ['an unknown key', { ...rules(), css: 'x' }], ['a nested regex', rules({ pages: { mode: 'all', patterns: [], regex: '.*' } as never })],
    ['a nested url', rules({ teaser: { ...teaser, url: 'https://x' } as never })],
    ['31 patterns', rules({ pages: { mode: 'only', patterns: Array.from({ length: 31 }, (_, i) => `/p${i}`) } })],
    ['one bad pattern', rules({ pages: { mode: 'only', patterns: ['/ok', 'bad'] } })],
    ['patterns as text', rules({ pages: { mode: 'only', patterns: '/a' as never } })],
    ['offset 201', rules({ position: { ...position, offset_x: 201 } })], ['a negative offset', rules({ position: { ...position, offset_y: -1 } })],
    ['half a pixel', rules({ position: { ...position, offset_y: 1.5 } })], ['a text offset', rules({ position: { ...position, offset_x: '20' as never } })],
    ['after 0 seconds', rules({ auto_open: { ...auto, after_seconds: 0 } })], ['after 601 seconds', rules({ auto_open: { ...auto, after_seconds: 601 } })],
    ['scroll 101', rules({ auto_open: { ...auto, scroll_percent: 101 } })], ['a long teaser', rules({ teaser: { ...teaser, text: 'x'.repeat(121) } })],
    ['a teaser with a line break', rules({ teaser: { ...teaser, text: 'a\nb' } })],
    ['a teaser with a lone surrogate', rules({ teaser: { ...teaser, text: 'a\ud800' } })],
    ['teaser seconds 601', rules({ teaser: { ...teaser, after_seconds: 601 } })],
    ['an unknown mode', rules({ pages: { mode: 'some' as never, patterns: [] } })], ['an unknown device', rules({ devices: 'tv' as never })],
    ['an unknown side', rules({ position: { ...position, side: 'top' as never } })], ['an unknown launcher', rules({ launcher: 'x' as never })],
    ['an unknown schedule', rules({ schedule: 'weekends' as never })],
  ])('refuses %s', (_label, body) => expect(parseDisplayRulesInput(body)).toBeNull());
});

it('parseDisplayRules falls back field by field', () => {
  for (const raw of [null, [], 'x', 5, {}]) expect(parseDisplayRules(raw)).toEqual(DEFAULT_DISPLAY_RULES);
  expect(parseDisplayRules({ pages: { mode: 'only', patterns: ['/a', 'bad', 7] }, devices: 'tv', position: { side: 'left', offset_x: 999, offset_y: 40 },
    auto_open: { after_seconds: 9, scroll_percent: 'x' } })).toEqual({ ...DEFAULT_DISPLAY_RULES, pages: { mode: 'only', patterns: ['/a'] },
    position: { side: 'left', offset_x: 20, offset_y: 40 }, auto_open: { after_seconds: 9, scroll_percent: null } });
});

describe('the block on the wire', () => {
  it('is the widget as before when it is missing or malformed', () => {
    for (const raw of [undefined, null, [], 'x', { x: -5, y: 'a', side: 'top', pages: 5, auto: [], teaser: { text: 5 } }])
      expect(parsePublicDisplay(raw)).toEqual(serve());
  });

  it('round-trips what the server serves', () => {
    const served = serve({ pages: { mode: 'except', patterns: ['/a/*'] }, devices: 'desktop', position: { side: 'left', offset_x: 0, offset_y: 200 },
      launcher: 'hide', auto_open: { after_seconds: 5, scroll_percent: 50 }, teaser: { enabled: true, text: 'Hi', after_seconds: 0 },
      schedule: 'working_hours' }, true);
    expect(served.off_hours).toBe(true);
    expect(parsePublicDisplay(JSON.parse(JSON.stringify(served)))).toEqual(served);
  });

  it('off_hours needs the schedule and being away; the teaser needs the switch and falls back to the built-in text', () => {
    expect(serve({ schedule: 'working_hours' }, false).off_hours).toBe(false);
    expect(serve({}, true).off_hours).toBe(false);
    expect(serve({ teaser: { enabled: false, text: 'Hi', after_seconds: 5 } }).teaser).toBeNull();
    expect(serve({ teaser: { enabled: true, text: '', after_seconds: 5 } }).teaser).toEqual({ text: 'Built in', seconds: 5 });
  });
});

it('shouldShow: pages, device, and off hours hide a new visitor but not one with a chat', () => {
  const at = { path: '/a', mobile: false, hasChat: false };
  expect(shouldShow(serve(), at)).toBe(true);
  expect(shouldShow(serve({ pages: { mode: 'except', patterns: ['/a'] } }), at)).toBe(false);
  expect(shouldShow(serve({ devices: 'mobile' }), at)).toBe(false);
  expect(shouldShow(serve({ devices: 'mobile' }), { ...at, mobile: true })).toBe(true);
  expect(shouldShow(serve({ devices: 'desktop' }), { ...at, mobile: true })).toBe(false);
  const closed = serve({ schedule: 'working_hours' }, true);
  expect(shouldShow(closed, at)).toBe(false);
  expect(shouldShow(closed, { ...at, hasChat: true })).toBe(true);
});

it('dayKey is the local calendar day', () => expect(dayKey(new Date(2026, 0, 5, 23, 59))).toBe('2026-01-05'));
