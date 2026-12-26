import { describe, expect, it } from 'vitest';
import { inboxStartAutomationEnabled } from './extra-steps-flag';
import { flowOpensWithTemplate, MemberStartError, parseMemberStart, ruleOpensWithTemplate, type RuleStep } from './member-start';
import type { VersionNode } from './versions';

const node = (node_key: string, node_type: string, config: Record<string, unknown> = {}): VersionNode => ({ node_key, node_type, config });
const start = node('start', 'start', { next_node_key: 'a' });
const template = (key: string) => node(key, 'send_template', { template_name: 't', next_node_key: 'after' });
const after = node('after', 'send_message', { text: 'hi' });

describe('a flow outside the 24-hour window', () => {
  it.each<[string, VersionNode[], boolean]>([
    ['a template first', [start, template('a'), after], true],
    ['a text first', [start, node('a', 'send_message', { text: 'x', next_node_key: 'b' }), template('b')], false],
    ['a silent step, then a template', [start, node('a', 'set_tag', { next_node_key: 'b' }), template('b'), after], true],
    ['a template on both paths', [start, node('a', 'condition', { true_next: 'b', false_next: 'c' }), template('b'), template('c'), after], true],
    ['a template on one path only', [start, node('a', 'condition', { true_next: 'b', false_next: 'after' }), template('b'), after], false],
    ['one path that says nothing', [start, node('a', 'condition', { true_next: 'b', false_next: 'end' }), template('b'), after, node('end', 'end')], true],
    ['a randomizer with a text path', [start, node('a', 'randomizer', { paths: [{ id: '1', next_node_key: 'b' }, { id: '2', next_node_key: 'after' }] }), template('b'), after], false],
    ['a circle of silent steps', [start, node('a', 'set_tag', { next_node_key: 'b' }), node('b', 'set_tag', { next_node_key: 'a' })], true],
    ['going on in another flow', [start, node('a', 'connect_flow', { flow_id: 'x' })], false],
    ['an action that starts another flow', [start, node('a', 'actions', { actions: [{ type: 'start_flow', flow_id: 'x' }], next_node_key: 'b' }), template('b')], false],
    ['a step this code does not know', [start, node('a', 'something_new', {})], false],
  ])('%s', (_name, nodes, expected) => expect(flowOpensWithTemplate('start', nodes)).toBe(expected));
});

describe('a rule outside the 24-hour window', () => {
  const step = (id: string, step_type: string, parent: string | null = null, branch: string | null = null): RuleStep =>
    ({ id, step_type, parent_step_id: parent, branch });
  it.each<[string, RuleStep[], boolean]>([
    ['a template first', [step('1', 'add_tag'), step('2', 'send_template'), step('3', 'send_message')], true],
    ['a text first', [step('1', 'send_message'), step('2', 'send_template')], false],
    ['a template on both branches, then a text', [step('1', 'condition'), step('y', 'send_template', '1', 'yes'), step('n', 'send_template', '1', 'no'), step('2', 'send_message')], true],
    ['a template on one branch, then a text', [step('1', 'condition'), step('y', 'send_template', '1', 'yes'), step('2', 'send_message')], false],
    ['a text on one branch', [step('1', 'condition'), step('y', 'send_template', '1', 'yes'), step('n', 'send_buttons', '1', 'no')], false],
    ['no message at all', [step('1', 'add_tag')], true],
  ])('%s', (_name, steps, expected) => expect(ruleOpensWithTemplate(steps)).toBe(expected));
});

describe('the request', () => {
  const id = 'AAAAAAAA-0000-4000-8000-000000000001', request_id = '00000000-0000-4000-8000-00000000000B';
  it('takes exactly kind, id and request_id', () => {
    expect(parseMemberStart({ kind: 'rule', id, request_id })).toEqual({ kind: 'rule', id: id.toLowerCase(), requestId: request_id.toLowerCase() });
  });
  it.each([null, [], {}, { kind: 'flow', id }, { kind: 'campaign', id, request_id }, { kind: 'flow', id: 'x', request_id },
    { kind: 'flow', id, request_id: 1 }, { kind: 'flow', id, request_id, account_id: id }])('refuses %j', (body) => {
    expect(() => parseMemberStart(body)).toThrow(MemberStartError);
  });
  it('is off unless the switch is exactly true', () => {
    for (const value of [undefined, '', '1', 'TRUE']) expect(inboxStartAutomationEnabled({ INBOX_START_AUTOMATION_ENABLED: value })).toBe(false);
    expect(inboxStartAutomationEnabled({ INBOX_START_AUTOMATION_ENABLED: 'true' })).toBe(true);
  });
});
