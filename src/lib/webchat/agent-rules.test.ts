import { describe, expect, it } from 'vitest';
import { aiDisplayName, parseAgentRulesInput, parsePageAgent, pickPageRule, publicPageAgent, type AgentRule } from './agent-rules';

const AGENT = '44444444-4444-4444-8444-444444444444';
const rule = (over: Partial<AgentRule> = {}): AgentRule => ({ pattern: '/pricing*', agent_id: AGENT, greeting: 'Hi', starters: ['Plans?'], ...over });

describe('parseAgentRulesInput', () => {
  it('accepts a valid list, normalising patterns, texts and ids', () => {
    expect(parseAgentRulesInput({ rules: [
      rule({ pattern: 'https://shop.example.com/pricing/', agent_id: AGENT.toUpperCase(), greeting: '  Hi\nthere  ', starters: [' A '] }),
      rule({ pattern: '/blog/**', agent_id: null, greeting: '', starters: ['B'] }),
      rule({ pattern: '*', greeting: null, starters: [] }),
    ] })).toEqual([
      { pattern: '/pricing', agent_id: AGENT, greeting: 'Hi\nthere', starters: ['A'] },
      { pattern: '/blog/*', agent_id: null, greeting: null, starters: ['B'] },
      { pattern: '*', agent_id: AGENT, greeting: null, starters: [] },
    ]);
    expect(parseAgentRulesInput({ rules: [] })).toEqual([]);
  });

  it.each([
    ['not an object', null], ['an array', []], ['an extra top key', { rules: [], x: 1 }], ['rules as text', { rules: 'x' }],
    ['an extra rule key', { rules: [{ ...rule(), regex: '.*' }] }], ['a missing rule key', { rules: [{ pattern: '/a', agent_id: null, greeting: 'x' }] }],
    ['11 rules', { rules: Array.from({ length: 11 }, (_, i) => rule({ pattern: `/p${i}` })) }],
    ['a regular expression', { rules: [rule({ pattern: '(.*)' })] }], ['a pattern with a space', { rules: [rule({ pattern: '/a b' })] }],
    ['a backslash', { rules: [rule({ pattern: '/a\\b' })] }], ['duplicate patterns', { rules: [rule(), rule({ pattern: '/pricing*/' })] }],
    ['a greeting over 300', { rules: [rule({ greeting: 'x'.repeat(301) })] }], ['5 starters', { rules: [rule({ starters: ['a', 'b', 'c', 'd', 'e'] })] }],
    ['a starter over 80', { rules: [rule({ starters: ['x'.repeat(81)] })] }], ['an empty starter', { rules: [rule({ starters: ['  '] })] }],
    ['a control character in the greeting', { rules: [rule({ greeting: 'a\u0007b' })] }], ['a newline in a starter', { rules: [rule({ starters: ['a\nb'] })] }],
    ['an empty rule', { rules: [rule({ agent_id: null, greeting: ' ', starters: [] })] }], ['a non-uuid agent', { rules: [rule({ agent_id: 'abc' })] }],
    ['a numeric agent', { rules: [{ ...rule(), agent_id: 7 }] }],
  ])('refuses %s', (_label, body) => {
    expect(parseAgentRulesInput(body)).toBeNull();
  });
});

describe('pickPageRule', () => {
  const domains = ['shop.example.com', '*.example.org'];
  const rules = [rule({ pattern: '/pricing*', greeting: 'pricing' }), rule({ pattern: '/*', greeting: 'any' })];

  it('takes the first match in stored order', () => {
    expect(pickPageRule(rules, 'https://shop.example.com/pricing/team', domains)?.greeting).toBe('pricing');
    expect(pickPageRule(rules, 'https://shop.example.com/about', domains)?.greeting).toBe('any');
    expect(pickPageRule([...rules].reverse(), 'https://shop.example.com/pricing', domains)?.greeting).toBe('any');
  });

  it('gives null when nothing matches; * crosses /; query and fragment never count', () => {
    expect(pickPageRule([rule({ pattern: '/blog' })], 'https://shop.example.com/blog/a', domains)).toBeNull();
    expect(pickPageRule([rule({ pattern: '/b*z' })], 'https://shop.example.com/b/c/z', domains)).not.toBeNull();
    expect(pickPageRule([rule({ pattern: '/a' })], 'https://shop.example.com/a?x=/b#/c', domains)).not.toBeNull();
    expect(pickPageRule([rule({ pattern: '*x=*' })], 'https://shop.example.com/a?x=1', domains)).toBeNull();
  });

  it('never applies on a host that is not allowed, and a wildcard allows sub-domains only', () => {
    expect(pickPageRule(rules, 'https://other.example.com/pricing', domains)).toBeNull();
    expect(pickPageRule(rules, 'https://shop.example.com/pricing', [])).toBeNull();
    expect(pickPageRule(rules, 'https://a.example.org/pricing', domains)).not.toBeNull();
    expect(pickPageRule(rules, 'https://example.org/pricing', domains)).toBeNull();
  });

  it('gives null for a missing or malformed address', () => {
    for (const url of [null, '', 'not a url', 'javascript:alert(1)', 'ftp://shop.example.com/pricing']) expect(pickPageRule(rules, url, domains)).toBeNull();
  });
});

describe('publicPageAgent and parsePageAgent', () => {
  it('hands out only the greeting and starters, or null without either', () => {
    expect(publicPageAgent(rule())).toEqual({ greeting: 'Hi', starters: ['Plans?'] });
    expect(publicPageAgent(rule({ greeting: null, starters: [] }))).toBeNull();
    expect(publicPageAgent(null)).toBeNull();
  });

  it('reads a session body strictly', () => {
    expect(parsePageAgent({ greeting: 'Hi', starters: ['A'] })).toEqual({ greeting: 'Hi', starters: ['A'] });
    expect(parsePageAgent({ greeting: null, starters: ['A'] })).toEqual({ greeting: null, starters: ['A'] });
    for (const bad of [null, 'x', [], {}, { greeting: 'Hi' }, { greeting: 'Hi', starters: 'A' }, { greeting: 1, starters: [] },
      { greeting: 'Hi', starters: [], agent_id: AGENT }, { greeting: 'x'.repeat(301), starters: [] }, { greeting: 'Hi', starters: ['a', 'b', 'c', 'd', 'e'] },
      { greeting: null, starters: [] }]) expect(parsePageAgent(bad)).toBeNull();
  });
});

describe('aiDisplayName', () => {
  it('trims and keeps 1..40 characters without control characters', () => {
    expect(aiDisplayName('  Maya  ')).toBe('Maya');
    expect(aiDisplayName('x'.repeat(40))).toBe('x'.repeat(40));
    for (const bad of [null, 7, '', '   ', 'x'.repeat(41), 'a\nb', 'a\u0000b', 'a b']) expect(aiDisplayName(bad)).toBeNull();
  });
});
