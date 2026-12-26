import { describe, expect, it } from 'vitest';
import { templateOneTapEnabled, templateOrganiseEnabled } from './template-organise-flag';

describe.each([
  ['TEMPLATE_ORGANISE_ENABLED', templateOrganiseEnabled],
  ['TEMPLATE_ONE_TAP_ENABLED', templateOneTapEnabled],
] as const)('%s', (name, enabled) => {
  it('is on only for exactly "true"', () => {
    expect(enabled({ [name]: 'true' })).toBe(true);
    for (const value of [undefined, '', 'TRUE', '1', 'yes', ' true', 'false']) expect(enabled({ [name]: value })).toBe(false);
  });
  it('is not turned on by the other switch', () => {
    expect(enabled({ TEMPLATE_ORGANISE_ENABLED: 'true', TEMPLATE_ONE_TAP_ENABLED: 'true', [name]: '' })).toBe(false);
  });
});
