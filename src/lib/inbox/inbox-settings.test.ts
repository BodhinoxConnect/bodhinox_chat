import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TenantTransaction } from '@/lib/db/tenant';
import { InboxSettingsError, parseInboxSettingsInput, readInboxSettings } from './inbox-settings';

const base = {
  timezone: 'Asia/Kolkata',
  working_hours: { mon: [{ start: '13:00', end: '18:00' }, { start: '09:00', end: '12:00' }] },
  away_message_enabled: true,
  away_message: '  We are closed, back at 9.  ',
  auto_resolve_after_hours: 24,
  sla_first_response_minutes: 15,
};

const code = (body: unknown) => {
  try { parseInboxSettingsInput(body); } catch (error) { return error instanceof InboxSettingsError ? error.code : 'other'; }
  return null;
};

describe('parseInboxSettingsInput', () => {
  it('normalises a valid body', () => {
    expect(parseInboxSettingsInput(base)).toEqual({
      ...base,
      working_hours: { mon: [{ start: '09:00', end: '12:00' }, { start: '13:00', end: '18:00' }] },
      away_message: 'We are closed, back at 9.',
    });
  });
  it('treats empty limits as off and keeps a disabled away text', () => {
    expect(parseInboxSettingsInput({ ...base, away_message_enabled: false, auto_resolve_after_hours: null, sla_first_response_minutes: '' }))
      .toMatchObject({ away_message_enabled: false, away_message: 'We are closed, back at 9.', auto_resolve_after_hours: null, sla_first_response_minutes: null });
  });
  it.each([
    [{ ...base, timezone: 'Mars/Base' }, 'invalid_timezone'],
    [null, 'invalid_timezone'],
    [{ ...base, working_hours: { mon: [{ start: '10:00', end: '09:00' }] } }, 'invalid_working_hours'],
    [{ ...base, working_hours: { funday: [] } }, 'invalid_working_hours'],
    [{ ...base, away_message: '   ' }, 'invalid_away_message'],
    [{ ...base, away_message: 'x'.repeat(1025) }, 'invalid_away_message'],
    [{ ...base, away_message_enabled: 'yes' }, 'invalid_away_message'],
    [{ ...base, auto_resolve_after_hours: 721 }, 'invalid_auto_resolve'],
    [{ ...base, auto_resolve_after_hours: '24' }, 'invalid_auto_resolve'],
    [{ ...base, sla_first_response_minutes: 0 }, 'invalid_sla'],
  ])('rejects %j with %s', (body, expected) => expect(code(body)).toBe(expected));

  describe('closing by minutes and closing reasons (A04)', () => {
    afterEach(() => vi.unstubAllEnvs());
    const both = { ...base, auto_resolve_after_minutes: 5, close_reason_mode: 'sometimes' };
    it('ignores both while the switch is off, whatever they hold', () => {
      for (const key of ['auto_resolve_after_minutes', 'close_reason_mode']) expect(parseInboxSettingsInput(both)).not.toHaveProperty(key);
    });
    it('checks them while it is on, and keeps absent ones out', () => {
      vi.stubEnv('INBOX_CLOSE_TOOLS_ENABLED', 'true');
      expect(code(both)).toBe('invalid_auto_resolve_minutes');
      expect(code({ ...both, auto_resolve_after_minutes: 10 })).toBe('invalid_close_reason_mode');
      expect(parseInboxSettingsInput({ ...base, auto_resolve_after_minutes: null, close_reason_mode: 'ask' })).toMatchObject({ auto_resolve_after_minutes: null, close_reason_mode: 'ask', auto_resolve_after_hours: 24 });
      expect(parseInboxSettingsInput(base)).not.toHaveProperty('auto_resolve_after_minutes');
    });
  });

  describe('the Instagram away switch (Stage 2)', () => {
    it('is left out when the body omits it, so older clients keep the stored value', () => {
      expect(parseInboxSettingsInput(base)).not.toHaveProperty('instagram_away_message_enabled');
    });
    it('passes a boolean through, independent of the WhatsApp switch', () => {
      expect(parseInboxSettingsInput({ ...base, away_message_enabled: false, instagram_away_message_enabled: true }))
        .toMatchObject({ away_message_enabled: false, instagram_away_message_enabled: true });
      expect(parseInboxSettingsInput({ ...base, instagram_away_message_enabled: false }))
        .toMatchObject({ instagram_away_message_enabled: false });
    });
    it.each([
      [{ ...base, instagram_away_message_enabled: 'yes' }],
      [{ ...base, away_message_enabled: false, away_message: '', instagram_away_message_enabled: true }],
      [{ ...base, away_message_enabled: false, away_message: null, instagram_away_message_enabled: true }],
      // 400 Korean characters fit the shared 1024-character limit but not Instagram's 1000 bytes.
      [{ ...base, away_message: '한'.repeat(400), instagram_away_message_enabled: true }],
    ])('refuses %j (it needs a boolean and the away text)', (body) => expect(code(body)).toBe('invalid_away_message'));
  });

  describe('Stage 5 pause, assignment and visibility settings', () => {
    it('leaves each one out when the body omits it, so older clients keep the stored values', () => {
      const parsed = parseInboxSettingsInput(base);
      for (const key of ['agent_reply_pause_minutes', 'auto_assign_mode', 'agent_visibility']) expect(parsed).not.toHaveProperty(key);
    });
    it('passes valid values through, with null meaning "until resumed"', () => {
      expect(parseInboxSettingsInput({ ...base, agent_reply_pause_minutes: 60, auto_assign_mode: 'basic', agent_visibility: 'assigned_or_team' }))
        .toMatchObject({ agent_reply_pause_minutes: 60, auto_assign_mode: 'basic', agent_visibility: 'assigned_or_team' });
      expect(parseInboxSettingsInput({ ...base, agent_reply_pause_minutes: null, auto_assign_mode: 'off', agent_visibility: 'all' }))
        .toMatchObject({ agent_reply_pause_minutes: null, auto_assign_mode: 'off', agent_visibility: 'all' });
      expect(parseInboxSettingsInput({ ...base, agent_reply_pause_minutes: 10080 })).toMatchObject({ agent_reply_pause_minutes: 10080 });
    });
    it.each([
      [{ ...base, agent_reply_pause_minutes: 0 }, 'invalid_pause'],
      [{ ...base, agent_reply_pause_minutes: 10081 }, 'invalid_pause'],
      [{ ...base, agent_reply_pause_minutes: 1.5 }, 'invalid_pause'],
      [{ ...base, agent_reply_pause_minutes: '60' }, 'invalid_pause'],
      [{ ...base, auto_assign_mode: 'smart' }, 'invalid_assignment'],
      [{ ...base, auto_assign_mode: null }, 'invalid_assignment'],
      [{ ...base, agent_visibility: 'team' }, 'invalid_visibility'],
      [{ ...base, agent_visibility: '' }, 'invalid_visibility'],
    ])('rejects %j with %s', (body, expected) => expect(code(body)).toBe(expected));
  });

  describe('the handoff reminder (v1.1-d)', () => {
    it('is left out when the body omits it, so other cards keep the stored value', () => {
      expect(parseInboxSettingsInput(base)).not.toHaveProperty('handoff_reminder_minutes');
    });
    it.each([0, 15, 1440])('accepts %i minutes', (minutes) => {
      expect(parseInboxSettingsInput({ ...base, handoff_reminder_minutes: minutes })).toMatchObject({ handoff_reminder_minutes: minutes });
    });
    it.each([-1, 1441, 1.5, '15', null, true])('rejects %j with invalid_handoff_reminder', (minutes) => {
      expect(code({ ...base, handoff_reminder_minutes: minutes })).toBe('invalid_handoff_reminder');
    });
  });

  describe('read receipts (v1.3-q)', () => {
    it('accepts true and false, and is left out when the body omits it', () => {
      expect(parseInboxSettingsInput(base)).not.toHaveProperty('send_read_receipts');
      for (const on of [true, false]) expect(parseInboxSettingsInput({ ...base, send_read_receipts: on })).toMatchObject({ send_read_receipts: on });
    });
    it.each(['true', 1, null, {}])('rejects %j with invalid_read_receipts', (value) => {
      expect(code({ ...base, send_read_receipts: value })).toBe('invalid_read_receipts');
    });
  });

  describe('messages a customer deletes (left-c)', () => {
    it('accepts true and false, and is left out when the body omits it', () => {
      expect(parseInboxSettingsInput(base)).not.toHaveProperty('keep_customer_deleted_messages');
      for (const on of [true, false]) expect(parseInboxSettingsInput({ ...base, keep_customer_deleted_messages: on })).toMatchObject({ keep_customer_deleted_messages: on });
    });
    it.each(['true', 1, null, {}])('rejects %j with invalid_keep_deleted', (value) => {
      expect(code({ ...base, keep_customer_deleted_messages: value })).toBe('invalid_keep_deleted');
    });
  });

  describe('contact owner (v3.0-d)', () => {
    it('accepts true and false, and is left out when the body omits it', () => {
      expect(parseInboxSettingsInput(base)).not.toHaveProperty('auto_contact_owner');
      for (const on of [true, false]) expect(parseInboxSettingsInput({ ...base, auto_contact_owner: on })).toMatchObject({ auto_contact_owner: on });
    });
    it.each(['true', 1, null])('rejects %j with invalid_contact_owner_auto', (value) => {
      expect(code({ ...base, auto_contact_owner: value })).toBe('invalid_contact_owner_auto');
    });
  });

  describe('assignment method (ie-c)', () => {
    it('accepts both methods, and is left out when the body omits it', () => {
      expect(parseInboxSettingsInput(base)).not.toHaveProperty('auto_assign_method');
      for (const method of ['round_robin', 'fewest_open']) expect(parseInboxSettingsInput({ ...base, auto_assign_method: method })).toMatchObject({ auto_assign_method: method });
    });
    it.each(['x', 1, null])('rejects %j with invalid_assignment_method', (value) => {
      expect(code({ ...base, auto_assign_method: value })).toBe('invalid_assignment_method');
    });
    it.each([
      ['resolve_handback_enabled', 'invalid_resolve_handback'], ['resolve_summary_enabled', 'invalid_resolve_summary'],
    ] as const)('takes %s as true or false, optional (v3.0-a)', (key, error) => {
      expect(parseInboxSettingsInput(base)).not.toHaveProperty(key);
      for (const value of [true, false]) expect(parseInboxSettingsInput({ ...base, [key]: value })).toMatchObject({ [key]: value });
      for (const value of ['yes', 1, null]) expect(code({ ...base, [key]: value })).toBe(error);
    });
  });
});

describe('readInboxSettings handoff reminder default', () => {
  const ACCOUNT = '11111111-1111-4111-8111-111111111111';
  const fakeTx = (rows: unknown[]) => ({ $queryRaw: async () => rows }) as unknown as TenantTransaction;
  it('is 15 for a workspace without a settings row', async () => {
    expect((await readInboxSettings(fakeTx([]), ACCOUNT)).handoff_reminder_minutes).toBe(15);
  });
  it('read receipts are off for a workspace without a settings row', async () => {
    expect((await readInboxSettings(fakeTx([]), ACCOUNT)).send_read_receipts).toBe(false);
  });
  it('a resolve hands back but writes no summary without a settings row (v3.0-a)', async () => {
    expect(await readInboxSettings(fakeTx([]), ACCOUNT)).toMatchObject({ resolve_handback_enabled: true, resolve_summary_enabled: false });
  });
  it('nobody becomes a contact owner automatically without a settings row', async () => {
    expect((await readInboxSettings(fakeTx([]), ACCOUNT)).auto_contact_owner).toBe(false);
  });
  it('the assignment method is in turn without a settings row', async () => {
    expect((await readInboxSettings(fakeTx([]), ACCOUNT)).auto_assign_method).toBe('round_robin');
  });
  it('is the stored value, and 15 when a row carries none', async () => {
    const row = { timezone: 'UTC', working_hours: {}, away_message_enabled: false, away_message: null, auto_resolve_after_hours: null,
      sla_first_response_minutes: null, instagram_away_message_enabled: false, agent_reply_pause_minutes: null,
      auto_assign_mode: 'rules', agent_visibility: 'all' };
    expect((await readInboxSettings(fakeTx([{ ...row, handoff_reminder_minutes: 0 }]), ACCOUNT)).handoff_reminder_minutes).toBe(0);
    expect((await readInboxSettings(fakeTx([row]), ACCOUNT)).handoff_reminder_minutes).toBe(15);
  });
});

describe('away_reply_mode (v3.0-c)', () => {
  it('is optional, passes a known mode through and refuses another', () => {
    expect(parseInboxSettingsInput(base)).not.toHaveProperty('away_reply_mode');
    expect(parseInboxSettingsInput({ ...base, away_reply_mode: 'note' })).toMatchObject({ away_reply_mode: 'note' });
    for (const bad of ['both', null, true]) expect(code({ ...base, away_reply_mode: bad })).toBe('invalid_away_mode');
  });
  it('reads as customer without a row, a value or a known value', async () => {
    const read = (rows: unknown[]) => readInboxSettings({ $queryRaw: async () => rows } as unknown as TenantTransaction, 'a');
    const row = { ...base, instagram_away_message_enabled: false };
    expect((await read([])).away_reply_mode).toBe('customer');
    expect((await read([row])).away_reply_mode).toBe('customer');
    expect((await read([{ ...row, away_reply_mode: 'x' }])).away_reply_mode).toBe('customer');
    expect((await read([{ ...row, away_reply_mode: 'note' }])).away_reply_mode).toBe('note');
  });
});
