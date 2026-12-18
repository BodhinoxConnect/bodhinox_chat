// v2.4-f: the web forms switches are on only for exactly 'true'.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { webFormsEnabled, webFormsUiEnabled } from './config';

afterEach(() => vi.unstubAllEnvs());

describe('web forms switches', () => {
  it.each([[undefined, false], ['', false], ['TRUE', false], ['1', false], ['true ', false], ['true', true]])('WEB_FORMS_ENABLED=%j is %s', (value, on) => {
    expect(webFormsEnabled({ WEB_FORMS_ENABLED: value })).toBe(on);
  });

  it('reads the process env by default, and the build variable separately', () => {
    vi.stubEnv('WEB_FORMS_ENABLED', 'true');
    vi.stubEnv('NEXT_PUBLIC_WEB_FORMS_ENABLED', '');
    expect(webFormsEnabled()).toBe(true);
    expect(webFormsUiEnabled()).toBe(false);
    vi.stubEnv('NEXT_PUBLIC_WEB_FORMS_ENABLED', 'true');
    expect(webFormsUiEnabled()).toBe(true);
  });
});
