import { describe, expect, it } from 'vitest';
import { channelCopyNotice } from './copy-notice';

describe('channelCopyNotice', () => {
  it('lists dropped triggers once each and counts blocking errors per step', () => {
    const notice = channelCopyNotice(
      [
        { severity: 'warning', scope: 'trigger', field: 'trigger_type', message: 'dropped' },
        { severity: 'error', scope: 'node', node_key: 'a', field: 'node_type', message: 'not on Instagram' },
        { severity: 'error', scope: 'node', node_key: 'a', field: 'config', message: 'second problem, same step' },
        { severity: 'error', scope: 'node', node_key: 'b', field: 'node_type', message: 'not on Instagram' },
        { severity: 'error', scope: 'trigger', field: 'extra_triggers', message: 'trigger problem' },
      ],
      ['order_received', 'order_received', 'template_reply'],
    );
    expect(notice).toEqual({ dropped: ['order_received', 'template_reply'], blocking: 3 });
  });

  it('reads a clean copy, and tolerates a missing or malformed answer', () => {
    expect(channelCopyNotice([], [])).toEqual({ dropped: [], blocking: 0 });
    expect(channelCopyNotice(undefined, undefined)).toEqual({ dropped: [], blocking: 0 });
    expect(channelCopyNotice([null, 'x', { severity: 'error' }], [3, 'keyword'])).toEqual({ dropped: ['keyword'], blocking: 1 });
  });
});
