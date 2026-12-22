import { describe, expect, it } from 'vitest';

import { flowPhoneCanvasEnabled } from './phone-canvas-flag';

describe('flowPhoneCanvasEnabled', () => {
  it('is on only for exactly true', () => {
    expect(flowPhoneCanvasEnabled({ FLOW_PHONE_CANVAS_ENABLED: 'true' })).toBe(true);
    for (const value of [undefined, '', '1', 'TRUE', 'false']) {
      expect(flowPhoneCanvasEnabled({ FLOW_PHONE_CANVAS_ENABLED: value })).toBe(false);
    }
  });
});
