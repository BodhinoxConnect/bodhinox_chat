// v1.2-w4: the loader renders nothing unless the key, the script origin and the config all check out.
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}) }));
import { DEFAULT_APPEARANCE } from '@/lib/webchat/appearance';
import { DEFAULT_DISPLAY_RULES, parsePublicDisplay } from '@/lib/webchat/display-rules';
import { publicConfig } from '@/lib/webchat/public-config';
import { isWidgetKey, parseConfig, parseLauncher, scriptOrigin, unreadLabel } from './config';

const KEY = 'wk_abcdefghijklmnopqrstuvwx';
const IMAGE = '99999999-9999-4999-8999-999999999999';
const PLAIN = { color: null, onColor: null, icon: 'chat', image: null };
const made = async (appearance = {}) => JSON.parse(JSON.stringify(
  await publicConfig(KEY, { away: false, visitorUploads: false, unbranded: false, displayRules: DEFAULT_DISPLAY_RULES,
    appearance: { ...DEFAULT_APPEARANCE, ...appearance } }, 'en'))) as Record<string, unknown>;
const body = await made();
const real = () => ({ ...body });

describe('parseConfig', () => {
  it('accepts the real publicConfig() output', () => {
    expect(parseConfig(real(), KEY)).toEqual({ key: KEY, maxMessageLength: 4000, poll: { openMs: 3000, closedMs: 20000 }, away: false,
      labels: { open: 'Open chat', close: 'Close chat', unread: 'Open chat, {count} unread', title: 'Chat with us', dismiss: 'Dismiss message' }, launcher: PLAIN,
      display: parsePublicDisplay(undefined), popups: false });
    expect(parseConfig({ ...real(), popups: true }, KEY)?.popups).toBe(true);
  });

  it('[v1.2-w7] a config cached before display rules is the widget as before', () => {
    const old = { ...real(), display: undefined, labels: { ...(body.labels as object), dismiss: undefined } };
    expect(parseConfig(old, KEY)).toMatchObject({ display: parsePublicDisplay(undefined), labels: { dismiss: 'Close chat' } });
  });

  it('[v1.2-w7] carries the display rules through', () => {
    expect(parseConfig({ ...real(), display: { side: 'left', x: 0, launcher: 'hide' } }, KEY)?.display).toMatchObject({ side: 'left', x: 0, y: 20, launcher: 'hide' });
  });

  it('[v1.2-w6] carries a valid launcher look through', async () => {
    expect(parseConfig(await made({ color: '#0071e3', launcher_icon: 'message', launcher_image: IMAGE }), KEY)?.launcher)
      .toEqual({ color: '#0071e3', onColor: '#ffffff', icon: 'message', image: `/api/public/webchat/${KEY}/asset/${IMAGE}` });
  });

  it.each([
    ['no launcher', undefined], ['a non-object', 'x'], ['null', null],
    ['a bad colour', { color: 'red;x', on_color: '#ffffff' }], ['one colour only', { color: '#0071e3' }],
    ['an unknown icon', { icon: '<svg>' }], ['another host', { image: `https://evil.test/api/public/webchat/${KEY}/asset/${IMAGE}` }],
    ['another path', { image: `/api/public/webchat/${KEY}/asset/../x` }], ['another widget', { image: `/api/public/webchat/wk_zzzzzzzzzzzzzzzzzzzzzzzz/asset/${IMAGE}` }],
  ])('[v1.2-w6] still parses, with the built-in look, for %s', (_label, launcher) => {
    expect(parseConfig({ ...real(), launcher }, KEY)?.launcher).toEqual(PLAIN);
    expect(parseLauncher(launcher, KEY)).toEqual(PLAIN);
  });

  it('rejects another key', () => {
    expect(parseConfig(real(), 'wk_zzzzzzzzzzzzzzzzzzzzzzzz')).toBeNull();
  });

  it.each([
    ['poll too fast', { poll: { open_ms: 999, closed_ms: 20000 } }],
    ['poll too slow', { poll: { open_ms: 3000, closed_ms: 120001 } }],
    ['fractional poll', { poll: { open_ms: 3000.5, closed_ms: 20000 } }],
    ['max length 0', { max_message_length: 0 }],
    ['max length over 10000', { max_message_length: 10001 }],
    ['missing labels', { labels: undefined }],
    ['missing label', { labels: { open: 'a', close: 'b', unread: 'c' } }],
    ['over-long label', { labels: { open: 'a'.repeat(81), close: 'b', unread: 'c', title: 'd' } }],
    ['non-string label', { labels: { open: 1, close: 'b', unread: 'c', title: 'd' } }],
  ])('rejects %s', (_label, over) => {
    expect(parseConfig({ ...real(), ...over }, KEY)).toBeNull();
  });

  it.each([null, 'x', [], 42])('rejects the non-object %j', (body) => {
    expect(parseConfig(body, KEY)).toBeNull();
  });
});

describe('validators', () => {
  it('accepts only wk_ plus 24 characters as a key', () => {
    expect(isWidgetKey(KEY)).toBe(true);
    for (const bad of ['wk_short', `${KEY}x`, 'xk_abcdefghijklmnopqrstuvwx', 'wk_abcdefghijklmnopqrstuv<x', null, 5]) expect(isWidgetKey(bad)).toBe(false);
  });

  it('takes the origin of an absolute http(s) script src only', () => {
    expect(scriptOrigin('https://app.example.com/widget/v1.js')).toBe('https://app.example.com');
    expect(scriptOrigin('http://localhost:3100/widget/v1.js')).toBe('http://localhost:3100');
    for (const bad of ['javascript:alert(1)', 'data:text/javascript,1', '/widget/v1.js', '//app.example.com/widget/v1.js', '', undefined])
      expect(scriptOrigin(bad)).toBeNull();
  });

  it('fills the unread label', () => {
    expect(unreadLabel('Open chat, {count} unread', 3)).toBe('Open chat, 3 unread');
    expect(unreadLabel('Open chat, {count} unread', 120)).toBe('Open chat, 99+ unread');
  });
});
