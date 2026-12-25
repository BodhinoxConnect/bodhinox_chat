// The v3.1-b conditions: tapped a campaign button, answered a form question.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TenantTransaction } from '@/lib/db/tenant';
import { assertFilterReferences, AudienceFilterError, compileAudienceFilter, parseAudienceFilter } from './filter';

const account = '00000000-0000-4000-8000-0000000000aa';
const id = '00000000-0000-4000-8000-000000000001';
const button = { field: 'campaign_button', broadcastId: id, button: "Yes, I'm in", op: 'tapped' };
const answer = { field: 'form_answer', formId: id, questionId: 'colour', optionId: 'Red_1', op: 'answered' };
const compile = (conditions: unknown[], match?: 'any') => compileAudienceFilter(account, parseAudienceFilter({ conditions, ...(match && { match }) }));

describe('retargeting by button or form answer (v3.1-b)', () => {
  beforeEach(() => { vi.stubEnv('AUDIENCE_TOOLS_ENABLED', 'true'); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('accepts both conditions, whatever the switch says, so a saved segment always loads', () => {
    expect(parseAudienceFilter({ conditions: [button, answer] }).conditions).toEqual([button, answer]);
    vi.stubEnv('AUDIENCE_TOOLS_ENABLED', '');
    expect(parseAudienceFilter({ conditions: [button, answer] }).conditions).toHaveLength(2);
  });

  it.each([
    ['an extra key', { ...button, extra: 1 }],
    ['an empty button', { ...button, button: '  ' }],
    ['a button that is too long', { ...button, button: 'x'.repeat(61) }],
    ['a wrong button op', { ...button, op: 'not_tapped' }],
    ['a bad campaign id', { ...button, broadcastId: 'x' }],
    ['a bad question id', { ...answer, questionId: "a' OR 1=1" }],
    ['a bad option id', { ...answer, optionId: 'red one' }],
    ['a wrong answer op', { ...answer, op: 'is' }],
    ['a free-text value', { ...answer, value: 'red' }],
  ])('refuses %s', (_label, condition) => {
    expect(() => parseAudienceFilter({ conditions: [condition] })).toThrow(AudienceFilterError);
  });

  it('binds every value as a parameter', () => {
    const tapped = compile([button]);
    expect(tapped.sql).toContain('FROM broadcast_recipients r');
    expect(tapped.sql).toContain('m.reply_to_message_id=p.id');
    expect(tapped.sql).not.toContain('Yes');
    expect(tapped.sql).not.toContain(id);
    expect(tapped.values).toEqual([account, account, id, button.button]);
    const answered = compile([answer]);
    expect(answered.sql).toContain('JOIN whatsapp_forms f ON f.account_id=fr.account_id');
    expect(answered.sql).not.toMatch(/colour|Red_1/);
    expect(answered.values).toEqual([account, account, id, 'colour', 'Red_1']);
    // Prisma prints one '?' for each bound value; the jsonb '?' operator would add one more.
    expect(answered.sql.split('?').length - 1).toBe(answered.values.length);
  });

  it('matches nobody while switched off, and never widens an "any" audience', () => {
    vi.stubEnv('AUDIENCE_TOOLS_ENABLED', '');
    expect(compile([button]).sql).toMatch(/AND FALSE$/);
    expect(compile([answer]).sql).toMatch(/AND FALSE$/);
    const any = compile([button, answer, { field: 'blocked', op: 'is', value: true }], 'any');
    expect(any.sql).toMatch(/AND \(\(FALSE\) OR \(FALSE\) OR \(c\.blocked_at IS NOT NULL\)\)$/);
  });

  it('is refused by the reference check while switched off, before any read', async () => {
    vi.stubEnv('AUDIENCE_TOOLS_ENABLED', '');
    const tx = { $queryRaw: vi.fn() } as unknown as TenantTransaction;
    for (const condition of [button, answer])
      await expect(assertFilterReferences(tx, account, parseAudienceFilter({ conditions: [condition] }))).rejects.toThrow('Audience tools are switched off');
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });
});
