import { describe, expect, it } from 'vitest';

import { API_SCOPES } from '@/lib/api-keys/scopes';
import { AUTOMATION_TOOL_IDS, automationToolsEnabled, parseAutomationToolLinks, RECOMMENDED_SCOPES } from './config';

describe('automation tools config', () => {
  it('is on only for exactly "true"', () => {
    expect(automationToolsEnabled({ AUTOMATION_TOOLS_ENABLED: 'true' })).toBe(true);
    for (const value of [undefined, '', 'TRUE', '1', ' true']) expect(automationToolsEnabled({ AUTOMATION_TOOLS_ENABLED: value })).toBe(false);
  });

  it('keeps an https link for every known tool', () => {
    const links = Object.fromEntries(AUTOMATION_TOOL_IDS.map((id) => [id, `https://tools.example.com/${id}?a=1`]));
    expect(parseAutomationToolLinks(JSON.stringify(links))).toEqual(links);
  });

  it.each([
    ['http', 'http://tools.example.com'], ['javascript', 'javascript:alert(1)'], ['data', 'data:text/html,x'],
    ['a login in the address', 'https://user:pass@tools.example.com'], ['a user name', 'https://user@tools.example.com'],
    ['a relative address', '/settings'], ['a number', 5], ['null', null], ['an object', { url: 'https://x.example' }],
    ['a very long address', `https://tools.example.com/${'a'.repeat(500)}`],
  ])('drops %s and keeps the good link beside it', (_name, value) => {
    expect(parseAutomationToolLinks(JSON.stringify({ zapier: value, make: 'https://make.example.com/' }))).toEqual({ make: 'https://make.example.com/' });
  });

  it('drops an unknown tool', () => {
    expect(parseAutomationToolLinks('{"ifttt":"https://ifttt.example.com","__proto__":{"zapier":"https://x.example.com"}}')).toEqual({});
  });

  it.each([undefined, '', '{', '[]', '["https://x.example.com"]', '"https://x.example.com"', 'null', '5'])('reads %j as no links', (raw) => {
    expect(parseAutomationToolLinks(raw)).toEqual({});
  });

  it('recommends only scopes that exist, and none for campaigns, calls or reading messages', () => {
    for (const scope of RECOMMENDED_SCOPES) expect(API_SCOPES).toContain(scope);
    for (const scope of ['messages:read', 'conversations:read', 'broadcasts:send', 'calls:read', 'calls:write']) expect(RECOMMENDED_SCOPES).not.toContain(scope);
  });
});
