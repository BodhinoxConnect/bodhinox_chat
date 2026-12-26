import { describe, expect, it } from 'vitest';
import { flowSendFailurePathEnabled } from './send-failure-flag';
import { SEND_FAILURE_NODE_TYPES, WINDOW_PRECHECK_NODE_TYPES, hasSendFailurePort, sendFailureNext } from './send-failure-port';

const node = (node_type: string, config: Record<string, unknown> = {}) => ({ node_type, config });

describe('the Failed port of a message step', () => {
  it('covers the seventeen message steps, and the window check only free-form ones', () => {
    expect([...SEND_FAILURE_NODE_TYPES].sort()).toEqual(['ask_address', 'ask_location', 'ask_media', 'collect_input', 'send_buttons', 'send_card',
      'send_catalog', 'send_form', 'send_gallery', 'send_list', 'send_location', 'send_media', 'send_message', 'send_product', 'send_product_list', 'send_sms', 'send_template']);
    expect([...WINDOW_PRECHECK_NODE_TYPES].every((type) => SEND_FAILURE_NODE_TYPES.has(type))).toBe(true);
    for (const type of ['send_template', 'send_form', 'send_product', 'send_card']) expect(WINDOW_PRECHECK_NODE_TYPES.has(type)).toBe(false);
  });

  it('is offered once the key is a string and connected once it is not empty', () => {
    expect(hasSendFailurePort(node('send_message', { failure_next: '' }))).toBe(true);
    expect(sendFailureNext(node('send_message', { failure_next: '' }))).toBeNull();
    expect(sendFailureNext(node('send_message', { failure_next: 'backup' }))).toBe('backup');
    expect(hasSendFailurePort(node('send_message'))).toBe(false);
    expect(hasSendFailurePort(node('send_message', { failure_next: 3 }))).toBe(false);
  });

  it.each(['google_sheets', 'payment_link', 'ig_private_reply', 'ai_reply'])('%s keeps its own ports', (type) => {
    expect(hasSendFailurePort(node(type, { failure_next: 'x' }))).toBe(false);
    expect(sendFailureNext(node(type, { failure_next: 'x' }))).toBeNull();
  });

  it('is off unless the switch is exactly true', () => {
    for (const value of [undefined, '', '1', 'TRUE', 'false']) expect(flowSendFailurePathEnabled({ FLOW_SEND_FAILURE_PATH_ENABLED: value })).toBe(false);
    expect(flowSendFailurePathEnabled({ FLOW_SEND_FAILURE_PATH_ENABLED: 'true' })).toBe(true);
  });
});
