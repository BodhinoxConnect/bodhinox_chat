import { describe, expect, it } from 'vitest';

import { settingsSteps } from './settings-steps';

const s = (query: string) => `http://localhost:3100/settings${query}`;

describe('back and forward in Settings', () => {
  it('has nowhere to go on the first page, and never leaves Settings', () => {
    expect(settingsSteps([s('?tab=whatsapp')], 0)).toEqual({ back: 0, forward: 0 });
    expect(settingsSteps(['http://localhost:3100/inbox', s('?tab=whatsapp'), 'http://localhost:3100/ads'], 1)).toEqual({ back: 0, forward: 0 });
  });

  it('goes to the page before and after', () => {
    expect(settingsSteps([s(''), s('?tab=whatsapp'), s('?tab=instagram')], 1)).toEqual({ back: -1, forward: 1 });
    // An app inside Integrations is a page of its own.
    expect(settingsSteps([s('?tab=integrations'), s('?tab=integrations&app=zoom')], 1)).toEqual({ back: -1, forward: 0 });
  });

  it('steps over addresses that show the same page', () => {
    expect(settingsSteps([s('?tab=profile'), s('?tab=whatsapp'), s('?tab=whatsapp#calls')], 2)).toEqual({ back: -2, forward: 0 });
    expect(settingsSteps([s(''), s('?tab=overview')], 1)).toEqual({ back: 0, forward: 0 });
  });

  it('is off when the browser hides an address or the place is unknown', () => {
    expect(settingsSteps([null, s('?tab=profile')], 1)).toEqual({ back: 0, forward: 0 });
    expect(settingsSteps([], -1)).toEqual({ back: 0, forward: 0 });
  });
});
