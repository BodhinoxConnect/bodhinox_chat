import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closesConversations, compileMutation, compileSelect } from './query';

const context = { accountId: '00000000-0000-0000-0000-000000000001', userId: '00000000-0000-0000-0000-000000000002', role: 'admin' } as never;

describe('compileMutation', () => {
  it('binds null as SQL NULL for jsonb columns, not the JSON value null', () => {
    const q = compileMutation({ resource: 'message_templates', operation: 'insert', values: { name: 'x', body_text: 'b', cards: null, buttons: [{ type: 'QUICK_REPLY', text: 'Yes' }] }, filters: [] } as never, context);
    const values = (q as { values: unknown[] }).values;
    expect(values).toContain(null);
    expect(values).not.toContain('null');
    expect(values).toContain(JSON.stringify([{ type: 'QUICK_REPLY', text: 'Yes' }]));
  });
  it('A04: knows a save that closes chats, and adds the ids beside the result only when asked', () => {
    const save = (values: unknown, resource = 'conversations') => ({ resource, operation: 'update', values, filters: [] }) as never;
    expect(closesConversations(save({ status: 'closed' }))).toBe(true);
    expect(closesConversations(save([{ status: 'open' }, { status: 'closed' }]))).toBe(true);
    for (const other of [save({ status: 'open' }), save({ assigned_agent_id: null }), save({ status: 'closed' }, 'deals')]) expect(closesConversations(other)).toBe(false);
    expect(compileMutation(save({ status: 'closed' }), context).text).toMatch(/AS result FROM changed t$/);
    expect(compileMutation(save({ status: 'closed' }), context, true, true).text).toMatch(/AS result, t\.id::text AS id FROM changed t$/);
  });
});

describe('hidden messages in scope() (v2.4-j)', () => {
  beforeEach(() => { vi.stubEnv('HIDE_MESSAGE_ENABLED', 'true'); });
  afterEach(() => { vi.unstubAllEnvs(); });
  const spec = (resource: string) => ({ resource, operation: 'select', filters: [] }) as never;
  const as = (role: string | undefined) => ({ accountId: '00000000-0000-0000-0000-000000000001', userId: role ? '00000000-0000-0000-0000-000000000002' : null, role }) as never;

  it('leaves hidden messages out for agents and viewers, in browser and server contexts', () => {
    for (const role of ['agent', 'viewer'])
      for (const browser of [true, false])
        expect(compileSelect(spec('messages'), as(role), browser).text).toContain('t.hidden_at IS NULL');
  });

  it('keeps them for owners, admins and the worker, and leaves reactions unchanged', () => {
    for (const role of ['owner', 'admin', undefined])
      for (const browser of [true, false])
        expect(compileSelect(spec('messages'), as(role), browser).text).not.toContain('hidden_at IS NULL');
    expect(compileSelect(spec('message_reactions'), as('agent'), true).text).not.toContain('hidden_at IS NULL');
  });

  it('adds no hidden_at filter at all while HIDE_MESSAGE_ENABLED is off (the query main ran)', () => {
    vi.stubEnv('HIDE_MESSAGE_ENABLED', '');
    for (const role of ['agent', 'viewer'])
      for (const browser of [true, false]) {
        const text = compileSelect(spec('messages'), as(role), browser).text;
        expect(text).not.toContain('hidden_at IS NULL');
        expect(text).toContain('conversation_id');
      }
  });
});

describe('tidied templates in scope() (v3.1-d)', () => {
  beforeEach(() => { vi.stubEnv('TEMPLATE_ORGANISE_ENABLED', 'true'); });
  afterEach(() => { vi.unstubAllEnvs(); });
  const roles = ['owner', 'admin', 'agent', 'viewer', undefined];
  const as = (role: string | undefined) => ({ accountId: '00000000-0000-0000-0000-000000000001', userId: role ? '00000000-0000-0000-0000-000000000002' : null, role }) as never;
  const text = (role: string | undefined, browser: boolean) =>
    compileSelect({ resource: 'message_templates', operation: 'select', filters: [] } as never, as(role), browser).text;

  it('leaves archived and to-be-deleted templates out of every member\'s screens', () => {
    for (const role of ['owner', 'admin', 'agent', 'viewer']) {
      expect(text(role, true)).toContain('t.archived_at IS NULL');
      expect(text(role, true)).toContain('t.delete_requested_at IS NULL');
    }
  });

  it('adds the team limit for agents and viewers only', () => {
    for (const role of ['agent', 'viewer']) expect(text(role, true)).toContain('template_team_limits');
    for (const role of ['owner', 'admin']) expect(text(role, true)).not.toContain('template_team_limits');
  });

  it('never filters a server read, so what already uses a template keeps finding it', () => {
    for (const role of roles) {
      expect(text(role, false)).not.toContain('archived_at IS NULL');
      expect(text(role, false)).not.toContain('template_team_limits');
    }
  });

  it('runs the same query as before while the switch is off', () => {
    const server = roles.map((role) => text(role, false));
    vi.stubEnv('TEMPLATE_ORGANISE_ENABLED', '');
    expect(roles.map((role) => text(role, false))).toEqual(server);
    for (const role of roles) {
      expect(text(role, true)).not.toContain('archived_at IS NULL');
      expect(text(role, true)).not.toContain('template_team_limits');
    }
  });
});
