import { describe, expect, it } from 'vitest';
import { audienceToolsEnabled } from './tools-flag';

describe('audienceToolsEnabled', () => {
  it('is on only for exactly "true"', () => {
    expect(audienceToolsEnabled({ AUDIENCE_TOOLS_ENABLED: 'true' })).toBe(true);
    for (const value of [undefined, '', 'TRUE', '1', ' true']) expect(audienceToolsEnabled({ AUDIENCE_TOOLS_ENABLED: value })).toBe(false);
  });
});
