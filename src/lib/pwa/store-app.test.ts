import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { inStoreApp, isStoreAppLaunch, STORE_APP_BOOT_SCRIPT, STORE_APP_KEY } from './store-app';

const ANDROID = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 Chrome/133.0.0.0 Mobile Safari/537.36';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1';
const DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/133.0.0.0 Safari/537.36';
const APP = 'android-app://in.bodhinoxconnect.app/';

const CASES: [string, { referrer: string; search: string; userAgent: string; standalone: boolean }, boolean][] = [
  ['launched by the app', { referrer: APP, search: '', userAgent: ANDROID, standalone: false }, true],
  ['the referrer without its slash', { referrer: APP.slice(0, -1), search: '', userAgent: ANDROID, standalone: false }, true],
  ['another app', { referrer: 'android-app://com.whatsapp/', search: '', userAgent: ANDROID, standalone: false }, false],
  ['an app whose name starts the same', { referrer: 'android-app://in.bodhinoxconnect.app2/', search: '', userAgent: ANDROID, standalone: false }, false],
  ['the start address on Android', { referrer: '', search: '?source=twa', userAgent: ANDROID, standalone: false }, true],
  ['the start address on a computer', { referrer: '', search: '?source=twa', userAgent: DESKTOP, standalone: false }, false],
  ['another source', { referrer: '', search: '?source=twain', userAgent: ANDROID, standalone: false }, false],
  ['a new tab inside the app', { referrer: 'https://app.bodhinoxconnect.in/terms', search: '', userAgent: ANDROID, standalone: true }, true],
  ['installed on an iPhone', { referrer: '', search: '', userAgent: IPHONE, standalone: true }, false],
  ['installed on a computer', { referrer: '', search: '', userAgent: DESKTOP, standalone: true }, false],
  ['Chrome on Android', { referrer: '', search: '', userAgent: ANDROID, standalone: false }, false],
];

function boot(input: (typeof CASES)[number][1], storage: Partial<Storage> = { getItem: () => null, setItem: () => undefined }) {
  const dataset: Record<string, string> = {};
  const matchMedia = () => ({ matches: input.standalone });
  runInNewContext(STORE_APP_BOOT_SCRIPT, {
    document: { referrer: input.referrer, documentElement: { dataset } },
    navigator: { userAgent: input.userAgent }, location: { search: input.search },
    window: { matchMedia }, matchMedia, sessionStorage: storage,
  });
  return dataset.storeApp === '1';
}

describe('knowing the page runs in the Android app', () => {
  it.each(CASES)('%s', (_name, input, expected) => {
    expect(isStoreAppLaunch(input)).toBe(expected);
    expect(boot(input)).toBe(expected);
  });

  it('is remembered for the tab, and still works when storage is blocked', () => {
    const plain = CASES[CASES.length - 1][1];
    const setItem = vi.fn();
    boot(CASES[0][1], { getItem: () => null, setItem });
    expect(setItem).toHaveBeenCalledWith(STORE_APP_KEY, '1');
    expect(boot(plain, { getItem: (key) => (key === STORE_APP_KEY ? '1' : null), setItem })).toBe(true);
    const blocked = () => { throw new Error('blocked'); };
    expect(boot(CASES[0][1], { getItem: blocked, setItem: blocked })).toBe(true);
    expect(boot(plain, { getItem: blocked, setItem: blocked })).toBe(false);
  });
});

describe('inStoreApp', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('reads the mark and is false on the server', () => {
    expect(inStoreApp()).toBe(false);
    vi.stubGlobal('document', { documentElement: { dataset: { storeApp: '1' } } });
    expect(inStoreApp()).toBe(true);
  });
});

it('every link to the plan page and to the prices has an address the hiding rule in globals.css matches', () => {
  const css = readFileSync('src/app/globals.css', 'utf8');
  expect(css).toContain('a[href^="/settings?tab=plan"]');
  expect(css).toContain('a[href^="/pricing"]');
  const files = readdirSync('src', { recursive: true, encoding: 'utf8' }).filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f));
  const odd = files.flatMap((file) => {
    const source = readFileSync(join('src', file), 'utf8');
    return !source.includes('tab=plan') ? [] : source.split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line) && /settings\?[^'"`\s]*tab=plan/.test(line) && !/['"`]\/settings\?tab=plan/.test(line))
      .map((line) => `${file}: ${line.trim()}`);
  });
  expect(odd).toEqual([]);
}, 60_000);
