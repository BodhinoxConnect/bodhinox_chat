// v2.4-i: changing a comment flow's message step between "in the window" and "private reply"
// keeps the step's extra wordings, and adds no alt_texts key when there are none.
import { describe, expect, it, vi } from 'vitest';

vi.mock('next-intl', async (load) => ({ ...(await load<typeof import('next-intl')>()), useTranslations: () => (key: string) => key }));

import type { BuilderNode } from '../shared';
import { switchSendMode } from './node-config-form';

const node = (node_type: BuilderNode['node_type'], config: Record<string, unknown>): BuilderNode => ({ node_key: 'n1', node_type, config });

describe('switchSendMode', () => {
  it('keeps alt_texts when switching to a private reply and back', () => {
    const toReply = switchSendMode(node('send_message', { text: 'Hi', next_node_key: 'n2', alt_texts: ['Hello', 'Hey'] }), 'private_reply', 'Opt in');
    expect(toReply).toEqual({ node_type: 'ig_private_reply', config: { text: 'Hi', opt_in_label: 'Opt in', next_node_key: 'n2', alt_texts: ['Hello', 'Hey'] } });
    const back = switchSendMode(node('ig_private_reply', toReply!.config as Record<string, unknown>), 'window', 'Opt in');
    expect(back).toEqual({ node_type: 'send_message', config: { text: 'Hi', next_node_key: 'n2', alt_texts: ['Hello', 'Hey'] } });
  });

  it('adds no alt_texts key when the step has none', () => {
    const toReply = switchSendMode(node('send_message', { text: 'Hi', next_node_key: '' }), 'private_reply', 'Opt in');
    expect(toReply!.config).not.toHaveProperty('alt_texts');
    const back = switchSendMode(node('ig_private_reply', { text: 'Hi', opt_in_label: 'x', next_node_key: '' }), 'window', 'Opt in');
    expect(back!.config).not.toHaveProperty('alt_texts');
  });

  it('returns null when the mode does not change', () => {
    expect(switchSendMode(node('send_message', { text: 'Hi' }), 'window', 'Opt in')).toBeNull();
  });
});
