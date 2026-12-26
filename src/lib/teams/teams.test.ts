import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_TEAM_MEMBERS, MAX_TEAM_NAME, parseTeamInput, TeamError, teamLeadsEnabled } from './teams';

const A = '11111111-1111-4111-8111-111111111111';
const code = (fn: () => unknown) => {
  try {
    fn();
    return null;
  } catch (error) {
    return error instanceof TeamError ? error.code : 'other';
  }
};

describe('parseTeamInput', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('requires a name on create and trims it', () => {
    expect(parseTeamInput({ name: '  Sales ', member_ids: [A, A.toUpperCase()] }, false)).toEqual({ name: 'Sales', member_ids: [A] });
    expect(code(() => parseTeamInput({ member_ids: [] }, false))).toBe('invalid_name');
    expect(code(() => parseTeamInput({ name: 'x'.repeat(MAX_TEAM_NAME + 1) }, false))).toBe('invalid_name');
  });

  it('accepts a partial update and refuses unknown keys or bad member lists', () => {
    expect(parseTeamInput({ member_ids: [] }, true)).toEqual({ member_ids: [] });
    expect(code(() => parseTeamInput({ name: 'x', account_id: A }, true))).toBe('invalid_name');
    expect(code(() => parseTeamInput({ member_ids: ['nope'] }, true))).toBe('invalid_members');
    expect(code(() => parseTeamInput({ member_ids: Array(MAX_TEAM_MEMBERS + 1).fill(A) }, true))).toBe('invalid_members');
    expect(code(() => parseTeamInput(null, true))).toBe('invalid_name');
  });

  it('takes leads only while TEAM_LEADS_ENABLED is exactly true', () => {
    expect([undefined, '', 'false', '1', 'TRUE', 'true'].map((TEAM_LEADS_ENABLED) => teamLeadsEnabled({ TEAM_LEADS_ENABLED }))).toEqual([false, false, false, false, false, true]);
    vi.stubEnv('TEAM_LEADS_ENABLED', '');
    expect(code(() => parseTeamInput({ lead_ids: [A] }, true))).toBe('invalid_name');
    // Taking every mark away only closes chats, so it works with the switch off too.
    expect(parseTeamInput({ lead_ids: [] }, true)).toEqual({ lead_ids: [] });
    vi.stubEnv('TEAM_LEADS_ENABLED', 'true');
    expect(parseTeamInput({ lead_ids: [A, A.toUpperCase()] }, true)).toEqual({ lead_ids: [A] });
    expect(parseTeamInput({ name: 'x' }, true)).toEqual({ name: 'x' });
    for (const lead_ids of ['nope', ['nope'], null, Array(MAX_TEAM_MEMBERS + 1).fill(A)]) expect(code(() => parseTeamInput({ lead_ids }, true))).toBe('invalid_leads');
  });
});
