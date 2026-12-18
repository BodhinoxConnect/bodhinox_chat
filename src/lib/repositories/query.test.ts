import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compileMutation, compileSelect } from './query';

const context = { accountId: '00000000-0000-0000-0000-000000000001', userId: '00000000-0000-0000-0000-000000000002', role: 'admin' } as never;

describe('compileMutation', () => {
  it('binds null as SQL NULL for jsonb columns, not the JSON value null', () => {
    const q = compileMutation({ resource: 'message_templates', operation: 'insert', values: { name: 'x', body_text: 'b', cards: null, buttons: [{ type: 'QUICK_REPLY', text: 'Yes' }] }, filters: [] } as never, context);
    const values = (q as { values: unknown[] }).values;
    expect(values).toContain(null);
    expect(values).not.toContain('null');
    expect(values).toContain(JSON.stringify([{ type: 'QUICK_REPLY', text: 'Yes' }]));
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
