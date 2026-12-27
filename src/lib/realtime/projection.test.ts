import { expect, it } from 'vitest';
import { projectRealtimePayload } from './projection';
it('strips internal creation markers from both outbox snapshots without modifying stored payloads', () => {
  const payload = {
    table: 'contacts',
    eventType: 'UPDATE',
    new: { id: 'c', name: 'New', inbound_created_meta_id: 'wamid.NEW' },
    old: { id: 'c', name: 'Old', inbound_created_meta_id: 'wamid.OLD' },
  };
  expect(projectRealtimePayload(payload)).toEqual({
    table: 'contacts',
    eventType: 'UPDATE',
    new: { id: 'c', name: 'New' },
    old: { id: 'c', name: 'Old' },
  });
  expect(payload.new.inbound_created_meta_id).toBe('wamid.NEW');
});
it('gives INSERT and DELETE events an empty object for the missing side', () => {
  expect(projectRealtimePayload({ table: 'messages', eventType: 'INSERT', new: { id: 'm' }, old: null })).toEqual({
    table: 'messages', eventType: 'INSERT', new: { id: 'm' }, old: {},
  });
  expect(projectRealtimePayload({ table: 'messages', eventType: 'DELETE', new: null, old: { id: 'm' } })).toEqual({
    table: 'messages', eventType: 'DELETE', new: {}, old: { id: 'm' },
  });
});
it('sends note events without the note text or mentions', () => {
  const note = {
    id: 'n', account_id: 'a', conversation_id: 'c', author_id: 'u', body: 'Customer is VIP',
    mentions: ['u2'], created_at: 't', edited_at: null, deleted_at: null,
  };
  const out = projectRealtimePayload({ table: 'conversation_notes', eventType: 'UPDATE', new: note, old: note }) as Record<string, Record<string, unknown>>;
  for (const side of [out.new, out.old]) {
    expect(side).toEqual({ id: 'n', account_id: 'a', conversation_id: 'c', author_id: 'u', created_at: 't', edited_at: null, deleted_at: null });
    expect(JSON.stringify(side)).not.toContain('VIP');
  }
});
it('sends a hidden message event (v2.4-j) with only the allow-listed fields on both sides', () => {
  const row = {
    id: 'm', account_id: 'a', conversation_id: 'c', created_at: 't', arrival_sequence: 3, sender_type: 'customer',
    status: 'read', updated_at: 'u', content_text: 'secret order 42', media_url: 'https://x/y.jpg',
    interactive_payload: { body: 'secret' }, sender_id: 's',
  };
  const out = projectRealtimePayload({
    table: 'messages', eventType: 'UPDATE', new: { ...row, hidden_at: 'h', hidden_by: 'u1' }, old: { ...row, hidden_at: null, hidden_by: null },
  }) as Record<string, Record<string, unknown>>;
  const base = { id: 'm', account_id: 'a', conversation_id: 'c', created_at: 't', arrival_sequence: 3, sender_type: 'customer', status: 'read', updated_at: 'u' };
  expect(out.new).toEqual({ ...base, hidden_at: 'h', hidden_by: 'u1' });
  expect(out.old).toEqual({ ...base, hidden_at: null, hidden_by: null });
  expect(JSON.stringify(out)).not.toContain('secret');
});
it('sends the DELETE of a hidden message (v2.4-j) without its content', () => {
  const old = { id: 'm', account_id: 'a', conversation_id: 'c', content_text: 'secret order 42', media_url: 'https://x/y.jpg', hidden_at: 'h', hidden_by: 'u1' };
  const out = projectRealtimePayload({ table: 'messages', eventType: 'DELETE', new: null, old }) as Record<string, Record<string, unknown>>;
  expect(out.new).toEqual({});
  expect(out.old).toEqual({ id: 'm', account_id: 'a', conversation_id: 'c', hidden_at: 'h', hidden_by: 'u1' });
  expect(JSON.stringify(out)).not.toContain('secret');
});
it('sends an unhide with its content again (the new row is not hidden)', () => {
  const row = { id: 'm', content_text: 'hello', hidden_by: null };
  const out = projectRealtimePayload({ table: 'messages', eventType: 'UPDATE', new: { ...row, hidden_at: null }, old: { ...row, hidden_at: 'h' } }) as Record<string, Record<string, unknown>>;
  expect(out.new.content_text).toBe('hello');
});
it('leaves messages that are not hidden, and other tables, unchanged', () => {
  const row = { id: 'm', content_text: 'hello', media_url: 'u', hidden_at: null, hidden_by: null };
  expect(projectRealtimePayload({ table: 'messages', eventType: 'UPDATE', new: row, old: row })).toEqual({
    table: 'messages', eventType: 'UPDATE', new: row, old: row,
  });
  const other = { id: 'x', content_text: 'kept', hidden_at: 'h' };
  expect(projectRealtimePayload({ table: 'contacts', eventType: 'UPDATE', new: other, old: other })).toEqual({
    table: 'contacts', eventType: 'UPDATE', new: other, old: other,
  });
});
it('never sends a campaign recipient\'s own discount code (backlog 341) or time (backlog 92)', () => {
  const row = { id: 'r', status: 'sent', coupon_code: 'ABCDEFGH23', send_after: '2027-06-01T09:30:00Z', whatsapp_config_id: 'n' };
  for (const [now, before] of [[row, null], [row, { ...row, coupon_code: null }], [null, row]]) {
    const out = projectRealtimePayload({ table: 'broadcast_recipients', eventType: 'UPDATE', new: now, old: before });
    expect(JSON.stringify(out)).not.toContain('coupon_code');
    expect(JSON.stringify(out)).not.toContain('send_after');
    expect(JSON.stringify(out)).not.toContain('whatsapp_config_id');
    expect(JSON.stringify(out)).toContain('sent');
  }
});
