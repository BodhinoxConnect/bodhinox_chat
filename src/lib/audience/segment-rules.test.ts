// S7c: the four rules' shapes, their bound values, and that segments saved before still parse.
import { describe, expect, it } from 'vitest';
import { audienceFilterSchema, compileAudienceFilter, type AudienceCondition } from './filter';

const ID = '11111111-1111-4111-8111-111111111111';
const ok = (condition: unknown) => audienceFilterSchema.safeParse({ conditions: [condition] }).success;

describe('source, first message, lead stage and last seen', () => {
  it.each([
    { field: 'source', op: 'is', value: 'Fair' }, { field: 'source', op: 'is_not', value: 'Fair' }, { field: 'source', op: 'is_empty' },
    { field: 'first_message', op: 'contains', value: 'price' },
    { field: 'lead_stage', op: 'in_any', stageIds: [ID] }, { field: 'lead_stage', op: 'in_none', stageIds: [ID] },
    { field: 'last_seen', op: 'before', value: '2026-12-01' }, { field: 'last_seen', op: 'after', value: '2026-12-01' },
    // Saved before.
    { field: 'created_at', op: 'after', value: '2026-12-01' }, { field: 'company', op: 'is_empty' }, { field: 'list', op: 'in_any', listIds: [ID] },
  ])('takes %j', (condition) => expect(ok(condition)).toBe(true));

  it.each([
    { field: 'source', op: 'is' }, { field: 'source', op: 'is', value: ' ' }, { field: 'source', op: 'contains', value: 'a' },
    { field: 'first_message', op: 'contains' }, { field: 'first_message', op: 'contains', value: '' }, { field: 'first_message', op: 'is_empty' },
    { field: 'lead_stage', op: 'in_any', stageIds: [] }, { field: 'lead_stage', op: 'in_any', stageIds: ['x'] },
    { field: 'lead_stage', op: 'in_any', stageIds: Array(51).fill(ID) }, { field: 'last_seen', op: 'after', value: '2026-13-40' },
    { field: 'last_seen', op: 'after', value: '2026-12-01', account_id: ID },
  ])('refuses %j', (condition) => expect(ok(condition)).toBe(false));

  it('values are bound, and every sub-query names the workspace', () => {
    const nasty = "'; DROP TABLE contacts; --";
    const conditions: AudienceCondition[] = [{ field: 'source', op: 'is', value: nasty }, { field: 'first_message', op: 'contains', value: nasty },
      { field: 'lead_stage', op: 'in_none', stageIds: [ID] }, { field: 'last_seen', op: 'before', value: '2026-12-01' }];
    const compiled = compileAudienceFilter(ID, { conditions });
    expect(compiled.sql).not.toContain('DROP');
    expect(compiled.values).toEqual(expect.arrayContaining([nasty, `%${nasty}%`]));
    expect(compiled.sql.match(/account_id=\?::uuid/g)).toHaveLength(3);
  });
});
