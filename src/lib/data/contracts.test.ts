import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { getResource, resourceBySlug, validateQuery, validateWrite } from './contracts';
import { compileSelect } from '@/lib/repositories/query';
import type { Filter } from './types';

const tenant = {
  accountId: '11111111-1111-4111-8111-111111111111',
  userId: '22222222-2222-4222-8222-222222222222',
  role: 'agent' as const,
};
describe('fixed CRM resource authorization', () => {
  it('permits invitation roles only when trusted admins create new invitations', () => {
    const owner = { ...tenant, role: 'owner' as const };
    for (const role of ['admin', 'agent', 'viewer']) {
      expect(() => validateWrite('account_invitations', { role }, owner)).not.toThrow();
      expect(() => validateWrite('account_invitations', { role }, owner, false, 'update')).toThrow();
      expect(() => validateWrite('account_invitations', { role }, owner, false, 'upsert')).toThrow();
      expect(() => validateWrite('account_invitations', { role }, owner, true)).toThrow();
      expect(() => validateWrite('account_invitations', { role }, tenant)).toThrow();
    }
    for (const role of ['owner', 'invalid', null]) {
      expect(() => validateWrite('account_invitations', { role }, owner)).toThrow();
    }
    expect(() => validateWrite('account_memberships', { role: 'admin' }, owner)).toThrow();
  });
  it('exposes the latest customer timestamp as a tenant-scoped read-only conversation field', () => {
    const spec = validateQuery('conversations', { projection: 'id,last_customer_message_at' }, tenant, true);
    const sql = compileSelect(spec, tenant, true);
    expect(sql.text).toContain("sender_type = 'customer'");
    expect(sql.text).toContain('session_message.account_id = t.account_id');
    expect(() => validateWrite('conversations', { last_customer_message_at: '2026-10-19T12:00:00Z' }, tenant, true, 'update')).toThrow(/cannot be changed/);
  });
  it('knows every column the presence hook asks for (v3.0-d: manual_busy)', () => {
    const hook = readFileSync(join(process.cwd(), 'src/hooks/use-presence.ts'), 'utf8');
    const projection = /from\("member_presence"\)\s*\.select\("([^"]+)"\)/.exec(hook)?.[1];
    expect(projection).toContain('manual_busy');
    const spec = validateQuery('member_presence', { projection }, tenant, true);
    expect(compileSelect(spec, tenant, true).text).toContain('manual_busy');
    expect(() => validateWrite('member_presence', { manual_busy: true }, tenant, true, 'update')).toThrow();
  });
  it('reads the cost cap columns of a campaign, and lets nobody write them', () => {
    const spec = validateQuery('broadcasts', { projection: 'id,cost_cap_minor,cost_cap_hit,cost_unpriced_allowed' }, tenant, true);
    expect(compileSelect(spec, tenant, true).text).toContain('cost_cap_hit');
    for (const values of [{ cost_cap_minor: 100 }, { cost_cap_hit: null }, { cost_unpriced_allowed: true }, { waiting_until: null }, { waiting_reason: null }, { plan_month: null },
      { send_time_mode: null }, { local_start: 0 }, { local_latest: 1439 }, { number_mode: null }])
      expect(() => validateWrite('broadcasts', values, tenant, true, 'update')).toThrow(/server-managed/);
  });
  it('shows a campaign\'s time of day, never when one person\'s time comes (backlog 92)', () => {
    expect(() => validateQuery('broadcasts', { projection: 'id,send_time_mode,local_start,local_latest' }, tenant)).not.toThrow();
    const read = (projection: string) => compileSelect(validateQuery('broadcast_recipients', { projection }, tenant, true), tenant, true).text;
    expect(() => read('id,send_after')).toThrow();
    expect(() => read('id,whatsapp_config_id')).toThrow();
    expect(read('*')).toContain('sent_at');
    expect(read('*')).not.toContain('send_after');
    expect(read('*').split(' FROM ')[0]).not.toContain('whatsapp_config_id');
    expect(() => validateWrite('broadcast_recipients', { send_after: null }, tenant, true, 'update')).toThrow();
  });
  it('lets only the worker write the personalised-campaign columns (v3.1-a)', () => {
    for (const values of [{ missing_value_mode: 'skip' }, { person_media_kind: 'image' },
      { reply_mode: 'direct' }, { reply_assign_to: { mode: 'member', user_id: 'x' } }, { quiet_until_reply: true }])
      expect(() => validateWrite('broadcasts', values, tenant, true, 'update')).toThrow(/server-managed/);
    // A campaign's header file is fixed at creation; a template's is the member's own to save.
    expect(() => validateWrite('broadcasts', { header_media_url: 'https://cdn.example.org/a.png' }, tenant, true, 'update')).toThrow(/server-managed/);
    expect(() => validateWrite('message_templates', { header_media_url: 'https://cdn.example.org/a.png' }, { ...tenant, role: 'admin' }, true, 'update')).not.toThrow();
    for (const values of [{ header_media_url: 'https://cdn.example.org/a.png' }, { header_media_checked_at: null }]) {
      expect(() => validateWrite('broadcast_recipients', values, tenant, true, 'update')).toThrow(/Insufficient permission/);
      expect(() => validateWrite('broadcast_recipients', values, tenant, false, 'update', true)).not.toThrow();
    }
    expect(() => validateQuery('broadcast_recipients', { projection: 'id,header_media_url,header_media_checked_at' }, tenant)).not.toThrow();
    expect(() => validateQuery('broadcasts', { projection: 'id,missing_value_mode,person_media_kind' }, tenant)).not.toThrow();
  });
  it('reads and filters archived_at of a campaign, and lets no browser write it', () => {
    for (const filter of [{ field: 'archived_at', op: 'is', value: null }, { field: 'archived_at', op: 'gt', value: '1970-01-01T00:00:00.000Z' }] as const) {
      const spec = validateQuery('broadcasts', { projection: 'id,archived_at', filters: [filter] }, tenant, true);
      expect(compileSelect(spec, tenant, true).text).toContain('archived_at');
    }
    for (const operation of ['insert', 'update'] as const)
      expect(() => validateWrite('broadcasts', { archived_at: '2027-03-22T00:00:00.000Z' }, tenant, true, operation)).toThrow(/server-managed/);
  });
  it('requires validated routes for every browser automation and step mutation', () => {
    for (const resource of ['automations', 'automation_steps', 'flows', 'flow_nodes']) {
      const values =
        resource === 'automations'
          ? {
              name: 'Bypass attempt',
              trigger_type: 'scheduled',
              trigger_config: {},
              is_active: true,
            }
          : resource === 'flows'
          ? { name: 'Bypass attempt', status: 'active' }
          : resource === 'flow_nodes'
          ? { node_key: 'n', node_type: 'api_request', config: {} }
          : {
              automation_id: tenant.accountId,
              step_type: 'send_message',
              step_config: {},
            };
      for (const operation of [
        'insert',
        'update',
        'upsert',
        'delete',
      ] as const) {
        const query = {
          operation,
          filters: [{ field: 'id', op: 'eq' as const, value: tenant.userId }],
          ...(operation === 'delete' ? {} : { values }),
        };
        for (const role of ['agent', 'owner'] as const) {
          expect(() =>
            validateQuery(resource, query, { ...tenant, role }, true)
          ).toThrow(/permission/i);
          expect(() =>
            validateQuery(resource, query, { ...tenant, role })
          ).not.toThrow();
        }
      }
      expect(() =>
        validateQuery(resource, { projection: '*' }, tenant, true)
      ).not.toThrow();
    }
  });
  it('keeps inbound creation markers internal to trusted worker writes and server reads', () => {
    for (const resource of ['contacts', 'conversations']) {
      const browserQuery = validateQuery(
        resource,
        { projection: '*' },
        tenant,
        true
      );
      expect(compileSelect(browserQuery, tenant, true).text).not.toContain(
        'inbound_created_meta_id'
      );
      expect(() =>
        compileSelect(
          validateQuery(
            resource,
            { projection: 'inbound_created_meta_id' },
            tenant,
            true
          ),
          tenant,
          true
        )
      ).toThrow();
      expect(() =>
        validateWrite(
          resource,
          { inbound_created_meta_id: 'wamid.INTERNAL' },
          tenant,
          true
        )
      ).toThrow();
      expect(() =>
        validateWrite(
          resource,
          { inbound_created_meta_id: 'wamid.INTERNAL' },
          tenant
        )
      ).toThrow();
      expect(
        compileSelect(
          validateQuery(
            resource,
            { projection: 'inbound_created_meta_id' },
            tenant
          ),
          tenant
        ).text
      ).toContain('inbound_created_meta_id');
    }
  });
  it('keeps messages readable but server-managed for browser writes so attribution cannot be forged', () => {
    const conversationId = '33333333-3333-4333-8333-333333333333';
    const forged = { conversation_id: conversationId, sender_type: 'agent', sender_id: tenant.userId, content_type: 'text', content_text: 'x', status: 'sent', ai_generated: true };
    for (const role of ['agent', 'admin', 'owner'] as const) {
      const ctx = { ...tenant, role };
      expect(getResource('messages', true).browserWrite).toBe(false);
      for (const operation of ['insert', 'update', 'upsert'])
        expect(() => validateWrite('messages', operation === 'update' ? { sender_id: tenant.userId } : forged, ctx, true, operation)).toThrow(expect.objectContaining({ code: 'FORBIDDEN', status: 403 }));
      for (const operation of ['insert', 'update', 'delete'] as const)
        expect(() => validateQuery('messages', { operation, values: operation === 'delete' ? undefined : (operation === 'update' ? { sender_type: 'bot' } : forged), filters: operation === 'insert' ? [] : [{ field: 'conversation_id', op: 'eq', value: conversationId }] }, ctx, true)).toThrow(expect.objectContaining({ code: 'FORBIDDEN' }));
      expect(() => validateQuery('messages', { projection: 'id,sender_id,sender_type,ai_generated,status', filters: [{ field: 'conversation_id', op: 'eq', value: conversationId }] }, ctx, true)).not.toThrow();
    }
    // Server routes and workers (browser=false) still record sends.
    expect(() => validateWrite('messages', forged, tenant, false)).not.toThrow();
    expect(() => validateWrite('messages', { status: 'delivered' }, tenant, false, 'update')).not.toThrow();
    expect(() => validateQuery('messages', { operation: 'insert', values: forged, filters: [] }, tenant, false)).not.toThrow();
  });
  it('lets every member read the delivery times of messages, never write them from a browser', () => {
    const filters: Filter[] = [{ field: 'conversation_id', op: 'eq', value: '33333333-3333-4333-8333-333333333333' }];
    for (const role of ['viewer', 'agent', 'admin', 'owner'] as const)
      expect(() => validateQuery('messages', { projection: 'id,status,sent_at,delivered_at,read_at', filters }, { ...tenant, role }, true)).not.toThrow();
    expect(() => validateWrite('messages', { read_at: new Date().toISOString() }, { ...tenant, role: 'owner' }, true, 'update'))
      .toThrow(expect.objectContaining({ code: 'FORBIDDEN' }));
  });
  it('rejects forged HTTP timestamps and direct unread counter writes', () => {
    for (const field of ['created_at', 'updated_at'])
      expect(() =>
        validateWrite(
          'contacts',
          { name: 'Forged', [field]: '2000-01-01T00:00:00.000Z' },
          tenant,
          true
        )
      ).toThrow();
    expect(() =>
      validateWrite('conversations', { unread_count: 0 }, tenant, true)
    ).toThrow(/server-managed/);
    expect(() =>
      validateQuery(
        'contacts',
        {
          operation: 'insert',
          values: { inbound_created_meta_id: 'wamid.INTERNAL' },
          filters: [],
        },
        tenant,
        false,
        true
      )
    ).not.toThrow();
  });
  it('takes the name a customer saw only with a new message from the server (A03 235)', () => {
    const write = (browser: boolean, operation: string) => () => validateWrite('messages', { sender_name: 'Asha' }, tenant, browser, operation);
    expect(getResource('messages', true).read).toContain('sender_name');
    expect(getResource('messages').writable).not.toContain('sender_name');
    expect(write(false, 'insert')()).toEqual({ sender_name: 'Asha' });
    for (const [browser, operation] of [[true, 'insert'], [true, 'update'], [false, 'update'], [false, 'upsert']] as const) expect(write(browser, operation)).toThrow();
  });
  it('keeps a conversation number and the AI handoff stamps out of browser writes', () => {
    const id = [{ field: 'id', op: 'eq', value: '33333333-3333-4333-8333-333333333333' }] as Filter[];
    for (const [field, value] of [
      ['whatsapp_config_id', '44444444-4444-4444-8444-444444444444'],
      ['ai_handoff_at', null],
      ['ai_handoff_at', '2026-11-02T10:00:00.000Z'],
      ['ai_handoff_summary', 'Customer asked for a refund'],
      // spam-a: only the audited route and the inbound rules move a chat in or out of Spam.
      ['spam_at', null],
      ['spam_reason', 'manual'],
      ['spam_cleared_at', '2026-11-02T10:00:00.000Z'],
    ] as const) {
      for (const operation of ['insert', 'update', 'upsert'])
        expect(() => validateWrite('conversations', { [field]: value }, tenant, true, operation)).toThrow(/server-managed/);
      expect(() =>
        validateQuery('conversations', { operation: 'update', values: { [field]: value }, filters: id }, tenant, true)
      ).toThrow(/server-managed/);
      // Server routes (auto-reply, inbound webhook) still write them.
      expect(() => validateWrite('conversations', { [field]: value }, tenant, false, 'update')).not.toThrow();
    }
    // Pausing the bot from the inbox stays a browser write.
    expect(() =>
      validateQuery('conversations', { operation: 'update', values: { bot_paused: false, ai_autoreply_disabled: false }, filters: id }, tenant, true)
    ).not.toThrow();
  });
  it('lets a browser only save campaign drafts and rename campaigns', () => {
    const id = [{ field: 'id', op: 'eq', value: '33333333-3333-4333-8333-333333333333' }] as Filter[];
    const draft = {
      user_id: tenant.userId,
      account_id: tenant.accountId,
      name: 'Diwali',
      template_name: 'utility_x',
      template_language: 'en_US',
      template_variables: { body: ['a'] },
      audience_filter: { type: 'all' },
      status: 'draft',
    };
    // broadcasts/new "Save draft".
    expect(() => validateQuery('broadcasts', { operation: 'insert', values: draft }, tenant, true)).not.toThrow();
    for (const status of ['scheduled', 'sending', 'completed'])
      expect(() => validateWrite('broadcasts', { ...draft, status }, tenant, true)).toThrow();
    for (const [field, value] of [
      ['kind', 'api'],
      ['whatsapp_config_id', '44444444-4444-4444-8444-444444444444'],
      ['scheduled_at', '2026-11-05T18:00:00.000Z'],
    ] as const)
      expect(() => validateWrite('broadcasts', { ...draft, [field]: value }, tenant, true)).toThrow(/server-managed/);
    // A saved campaign's sending fields cannot be edited from the browser.
    for (const [field, value] of [
      ['template_name', 'promo_x'],
      ['template_language', 'hi'],
      ['template_variables', { body: ['b'] }],
      ['whatsapp_config_id', '44444444-4444-4444-8444-444444444444'],
      ['scheduled_at', '2026-11-05T18:00:00.000Z'],
      ['audience_filter', { type: 'all' }],
      ['status', 'scheduled'],
      ['kind', 'api'],
    ] as const) {
      for (const operation of ['update', 'upsert'])
        expect(() => validateWrite('broadcasts', { [field]: value }, tenant, true, operation)).toThrow(/server-managed/);
      expect(() =>
        validateQuery('broadcasts', { operation: 'update', values: { [field]: value }, filters: id }, tenant, true)
      ).toThrow(/server-managed/);
    }
    expect(() =>
      validateQuery('broadcasts', { operation: 'update', values: { name: 'Renamed' }, filters: id }, tenant, true)
    ).not.toThrow();
    // Campaign routes write them server-side.
    expect(() =>
      validateWrite('broadcasts', { template_name: 'promo_x', scheduled_at: '2026-11-05T18:00:00.000Z', status: 'scheduled' }, tenant, false, 'update')
    ).not.toThrow();
    // An Instagram draft keeps its channel and text; a browser can never pause, or change them afterwards.
    expect(() =>
      validateQuery('broadcasts', { operation: 'insert', values: { ...draft, template_name: '', channel: 'instagram', message_text: 'Hi {first name}' } }, tenant, true)
    ).not.toThrow();
    expect(() => validateWrite('broadcasts', { ...draft, status: 'paused' }, tenant, true)).toThrow();
    expect(() => validateWrite('broadcasts', { ...draft, paused_at: '2026-11-05T18:00:00.000Z' }, tenant, true)).toThrow(/server-managed/);
    for (const [field, value] of [['channel', 'instagram'], ['message_text', 'changed'], ['paused_at', null], ['status', 'paused']] as const) {
      expect(() =>
        validateQuery('broadcasts', { operation: 'update', values: { [field]: value }, filters: id }, tenant, true)
      ).toThrow(/server-managed/);
    }
  });
  it('keeps the Stage 5 timed pause and Instagram subscription out of browser writes', () => {
    for (const operation of ['insert', 'update'] as const) {
      for (const [field, value] of [['bot_paused_until', '2026-11-20T10:00:00.000Z'], ['bot_paused_by', tenant.userId]] as const)
        expect(() => validateWrite('conversations', { [field]: value }, tenant, true, operation)).toThrow(/server-managed/);
      for (const field of ['instagram_opted_out_at', 'instagram_opted_in_at', 'messenger_opted_out_at', 'messenger_opted_in_at', 'sms_opted_in_at', 'sms_opted_out_at', 'privacy_consent_at', 'privacy_policy_version'])
        expect(() => validateWrite('contacts', { [field]: '2026-11-20T10:00:00.000Z' }, tenant, true, operation)).toThrow(/server-managed/);
    }
    // The server (routes and the flow engine) may still write them inside withTenant.
    expect(() => validateWrite('conversations', { bot_paused_until: '2026-11-20T10:00:00.000Z' }, tenant, false, 'update')).not.toThrow();
    expect(() => validateWrite('contacts', { instagram_opted_out_at: null }, tenant, false, 'update')).not.toThrow();
    // Browsers still read them (the inbox shows who paused and until when).
    expect(getResource('conversations', true).read).toEqual(expect.arrayContaining(['bot_paused_until', 'bot_paused_by']));
    expect(getResource('contacts', true).read).toEqual(expect.arrayContaining(['instagram_opted_out_at', 'instagram_opted_in_at', 'messenger_opted_out_at', 'messenger_opted_in_at', 'sms_opted_out_at', 'privacy_consent_at']));
  });
  it('v1.1-c: shows the phone-app reply stamps and message origin but lets no caller write them', () => {
    const admin = { ...tenant, role: 'admin' as const };
    expect(getResource('conversations', true).read).toEqual(expect.arrayContaining(['phone_app_reply_at', 'phone_app_paused_until']));
    expect(getResource('messages', true).read).toContain('coexistence_origin');
    for (const [table, field] of [['conversations', 'phone_app_reply_at'], ['conversations', 'phone_app_paused_until'], ['messages', 'coexistence_origin']] as const) {
      for (const browser of [true, false]) {
        expect(() => validateWrite(table, { [field]: null }, admin, browser, 'update')).toThrow();
        expect(() => validateWrite(table, { [field]: null }, admin, browser, 'update', true)).toThrow();
      }
    }
    expect(getResource('ai_configs', true).read).toContain('phone_app_pause_minutes');
    expect(() => validateWrite('ai_configs', { phone_app_pause_minutes: 60 }, admin, true, 'update')).toThrow();
    expect(() => validateWrite('ai_configs', { phone_app_pause_minutes: 60 }, admin, false, 'update')).not.toThrow();
  });
  it('v1.1-r: shows the deleted marks of a message but lets no caller set or clear them', () => {
    const admin = { ...tenant, role: 'admin' as const };
    for (const field of ['deleted_by_customer_at', 'deleted_in_phone_app_at']) {
      expect(getResource('messages', true).read).toContain(field);
      for (const browser of [true, false])
        for (const operation of ['insert', 'update'] as const)
          expect(() => validateWrite('messages', { [field]: null }, admin, browser, operation, true)).toThrow();
    }
  });
  it('lets no browser claim or move who resolved a conversation, but shows it', () => {
    for (const operation of ['insert', 'update'] as const)
      expect(() => validateWrite('conversations', { resolved_by: tenant.userId }, tenant, true, operation)).toThrow(/server-managed/);
    expect(getResource('conversations', true).read).toContain('resolved_by');
  });
  it('A04: no browser reads, filters by or sets the closing reason of a chat', () => {
    expect(getResource('conversations', true).read).not.toContain('close_reason_id');
    for (const operation of ['insert', 'update', 'upsert'] as const)
      for (const value of [null, tenant.userId]) expect(() => validateWrite('conversations', { close_reason_id: value }, tenant, true, operation)).toThrow(/server-managed/);
    expect(() => validateQuery('conversations', { projection: 'id', filters: [{ field: 'close_reason_id', op: 'is', value: null }] }, tenant, true)).toThrow();
  });
  it('v3.4-c: no browser reads, filters by or sets the translation choice of a chat', () => {
    expect(getResource('conversations', true).read).not.toContain('auto_translate');
    for (const operation of ['insert', 'update', 'upsert'] as const)
      for (const value of [null, true, false]) expect(() => validateWrite('conversations', { auto_translate: value }, tenant, true, operation)).toThrow(/server-managed/);
    expect(() => validateQuery('conversations', { projection: 'id', filters: [{ field: 'auto_translate', op: 'is', value: null }] }, tenant, true)).toThrow();
  });
  it('keeps conversation lifecycle and SLA stamps out of browser writes while status stays writable', () => {
    for (const [field, value] of [
      ['lifecycle_state', 'resolved'],
      ['first_response_due_at', '2026-11-02T10:00:00.000Z'],
      ['first_responded_at', '2026-11-02T10:00:00.000Z'],
      ['resolved_at', '2026-11-02T10:00:00.000Z'],
      ['reopened_count', 0],
      ['reopened_at', '2026-11-02T10:00:00.000Z'],
    ] as const) {
      expect(() => validateWrite('conversations', { [field]: value }, tenant, true)).toThrow(/server-managed/);
      expect(() =>
        validateQuery('conversations', {
          operation: 'update',
          values: { status: 'closed', [field]: value },
          filters: [{ field: 'id', op: 'eq', value: '33333333-3333-4333-8333-333333333333' }],
        }, tenant, true)
      ).toThrow(/server-managed/);
    }
    // Resolve / reopen in the inbox writes status only; the lifecycle trigger moves the rest.
    for (const status of ['closed', 'open'])
      expect(() =>
        validateQuery('conversations', {
          operation: 'update',
          values: { status },
          filters: [{ field: 'id', op: 'eq', value: '33333333-3333-4333-8333-333333333333' }],
        }, tenant, true)
      ).not.toThrow();
    // The lifecycle columns stay readable.
    expect(getResource('conversations', true).read).toEqual(
      expect.arrayContaining(['lifecycle_state', 'first_response_due_at', 'first_responded_at', 'resolved_at', 'reopened_count', 'reopened_at'])
    );
  });
  it('lets a browser mark its notifications read but never choose their link or dedupe key', () => {
    expect(() => validateWrite('notifications', { read_at: '2026-11-02T10:00:00.000Z' }, tenant, true, 'update')).not.toThrow();
    for (const [field, value] of [['link', 'https://evil.example/'], ['link', '/inbox'], ['dedupe_key', 'sla_breach:x:0']] as const) {
      expect(() => validateWrite('notifications', { [field]: value }, tenant, true, 'update')).toThrow(/server-managed/);
      expect(() => validateWrite('notifications', { user_id: tenant.userId, type: 'mention', title: 'x', [field]: value }, tenant, true)).toThrow(/server-managed/);
    }
  });
  it('lets a browser archive its notifications only while INBOX_FIND_TOOLS_ENABLED is on, and change nothing else (A03)', () => {
    const archive = () => validateWrite('notifications', { archived_at: '2026-12-26T10:00:00.000Z', read_at: '2026-12-26T10:00:00.000Z' }, tenant, true, 'update');
    expect(archive).toThrow(/server-managed/);
    vi.stubEnv('INBOX_FIND_TOOLS_ENABLED', 'true');
    try {
      expect(archive).not.toThrow();
      expect(() => validateWrite('notifications', { title: 'x' }, tenant, true, 'update')).toThrow(/server-managed/);
      expect(() => validateWrite('notifications', { user_id: tenant.userId, title: 'x', archived_at: null }, tenant, true)).toThrow(/server-managed/);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('keeps knowledge documents read-only for browsers: writes go through the routes that gate the knowledge base size', () => {
    expect(() => validateWrite('ai_knowledge_documents', { title: 'FAQ', content: 'Hours 9-5' }, tenant, true, 'update')).toThrow();
    expect(() => validateWrite('ai_knowledge_documents', { title: 'x', content: 'y' }, tenant, true)).toThrow();
    for (const [field, value] of [
      ['source_id', '00000000-0000-4000-8000-000000000001'],
      ['content_hash', 'abc'],
      ['fetched_at', '2026-11-02T10:00:00.000Z'],
      ['source_url', 'https://evil.example/'],
    ] as const) {
      expect(() => validateWrite('ai_knowledge_documents', { [field]: value }, tenant, true, 'update')).toThrow();
      // Server routes (crawler, uploads) still set them.
      expect(() => validateWrite('ai_knowledge_documents', { [field]: value }, tenant, false, 'update')).not.toThrow();
    }
    // Still readable, so the UI can show where a document came from.
    expect(getResource('ai_knowledge_documents', true).read).toEqual(
      expect.arrayContaining(['source_id', 'content_hash', 'fetched_at', 'source_url'])
    );
  });
  it('keeps the Stage 2 Instagram columns out of browser writes', () => {
    const owner = { ...tenant, role: 'owner' as const };
    // The Instagram AI switch is readable like the WhatsApp one and written only by /api/ai/config.
    for (const column of ['instagram_auto_reply_enabled', 'messenger_auto_reply_enabled']) {
      expect(getResource('ai_configs', true).read).toContain(column);
      expect(() => validateWrite('ai_configs', { [column]: true }, owner, true, 'update')).toThrow();
    }
    // Webhook endpoints (and their channels) are server-only.
    expect(() => getResource('webhook_endpoints', true)).toThrow();
    expect(getResource('webhook_endpoints').columns.map((c) => c.name)).toContain('channels');
    // Instagram accounts, identities and comment events are not generic resources.
    for (const table of ['instagram_accounts', 'contact_channel_identities', 'instagram_comment_events', 'workspace_inbox_settings'])
      expect(() => getResource(table, true)).toThrow();
  });
  it('keeps the Stage 3 AI comment settings browser read-only and the approval queue off the generic API', () => {
    const owner = { ...tenant, role: 'owner' as const };
    // The switches are readable like the other AI settings; auto-approve is set only through a server route.
    for (const column of ['instagram_ai_comments_enabled', 'instagram_ai_comments_auto_approve', 'instagram_ai_comments_daily_cap']) {
      expect(getResource('ai_configs', true).read).toContain(column);
      expect(() => validateWrite('ai_configs', { [column]: true }, owner, true, 'update')).toThrow();
    }
    // Approvals go through the AI comment routes (role, CSRF, outbound intent), never the generic resource API.
    expect(() => getResource('instagram_ai_comment_queue', true)).toThrow();
    expect(() => getResource('instagram_ai_comment_queue')).toThrow();
    expect(() => resourceBySlug('instagram-ai-comment-queue')).toThrow();
  });
  it('keeps the Instagram comment actions off the generic API (igp-d)', () => {
    expect(() => getResource('instagram_comment_actions', true)).toThrow();
    expect(() => getResource('instagram_comment_actions')).toThrow();
    // v2.4-h: account insights are read through their own report route only.
    expect(() => getResource('instagram_insights_daily', true)).toThrow();
    expect(() => getResource('instagram_insights_daily')).toThrow();
    expect(() => getResource('instagram_caption_code_bindings', true)).toThrow();
    expect(() => getResource('instagram_caption_code_bindings')).toThrow();
    // Backlog 270: the posts given to the line are read through GET /api/instagram/flows/{id}/next-post only.
    expect(() => getResource('instagram_next_post_bindings', true)).toThrow();
    expect(() => getResource('instagram_next_post_bindings')).toThrow();
    // v1.3-p: which campaign added a tag is the worker's bookkeeping.
    expect(() => getResource('broadcast_failed_tags', true)).toThrow();
    expect(() => getResource('broadcast_failed_tags')).toThrow();
    // v1.4-a: cart reminder steps carry discount codes; staff see counts only.
    expect(() => getResource('storefront_session_reminders', true)).toThrow();
    expect(() => getResource('storefront_session_reminders')).toThrow();
    // v1.4-b: what a buyer looked at is never shown to staff; nudges only as counts on the settings card.
    for (const table of ['shop_product_views', 'contact_nudges']) {
      expect(() => getResource(table, true)).toThrow();
      expect(() => getResource(table)).toThrow();
    }
    // ie-a: read and saved through /api/account/send-guard only; the counted sends are the worker's.
    for (const table of ['send_guard_settings', 'send_guard_ledger']) {
      expect(() => getResource(table, true)).toThrow();
      expect(() => getResource(table)).toThrow();
    }
    // v1.4-c: only the worker and the settings route touch the store reminder rows.
    expect(() => getResource('commerce_event_followups', true)).toThrow();
    expect(() => getResource('commerce_event_followups')).toThrow();
    expect(() => resourceBySlug('instagram-comment-actions')).toThrow();
  });
  it('keeps the V1.2 website chat tables off the generic API and the conversation widget server-managed', () => {
    for (const table of ['web_widgets', 'web_visitors', 'web_chat_sessions']) {
      expect(() => getResource(table, true), table).toThrow();
      expect(() => getResource(table), table).toThrow();
      expect(() => resourceBySlug(table.replaceAll('_', '-')), table).toThrow();
    }
    expect(getResource('conversations', true).read).toContain('web_widget_id');
    const owner = { ...tenant, role: 'owner' as const };
    for (const operation of ['insert', 'update'] as const)
      expect(() => validateWrite('conversations', { web_widget_id: '33333333-3333-4333-8333-333333333333' }, owner, true, operation))
        .toThrow(/server-managed|permission/);
  });
  it('keeps the Facebook Pages (v2.3-f) off the generic API and a chat\'s Page server-managed', () => {
    expect(() => getResource('messenger_pages', true)).toThrow();
    expect(() => getResource('messenger_pages')).toThrow();
    expect(() => resourceBySlug('messenger-pages')).toThrow();
    for (const operation of ['insert', 'update'] as const)
      expect(() => validateWrite('conversations', { messenger_page_id: '33333333-3333-4333-8333-333333333333' }, { ...tenant, role: 'owner' }, true, operation))
        .toThrow(/server-managed|permission/);
  });
  it('keeps call recordings, their settings and transcripts off the generic API (v2.0-e, v2.0-e2)', () => {
    for (const table of ['whatsapp_call_recordings', 'whatsapp_call_recording_settings', 'whatsapp_call_transcripts']) {
      expect(() => getResource(table, true), table).toThrow();
      expect(() => getResource(table), table).toThrow();
      expect(() => resourceBySlug(table.replaceAll('_', '-')), table).toThrow();
    }
  });
  it('keeps the CRM values the AI proposes off the generic API: a member sees them only with the chat (v3.4-e)', () => {
    expect(() => getResource('ai_crm_proposals', true)).toThrow();
    expect(() => getResource('ai_crm_proposals')).toThrow();
  });
  it('keeps the suggestions AI heard in a call off the generic API: a member sees them only with the call (v3.4-b)', () => {
    expect(() => getResource('ai_contact_suggestions', true)).toThrow();
    expect(() => getResource('ai_contact_suggestions')).toThrow();
    expect(() => resourceBySlug('ai-contact-suggestions')).toThrow();
  });
  it('keeps voice note transcripts off the generic API (v1.5-a)', () => {
    expect(() => getResource('message_transcripts', true)).toThrow();
    expect(() => getResource('message_transcripts')).toThrow();
    expect(() => getResource('message_translations', true)).toThrow();
    expect(() => getResource('message_translations')).toThrow();
    expect(() => resourceBySlug('message-transcripts')).toThrow();
  });
  it('keeps calls and the teammates on them off the generic API (v2.0-h)', () => {
    for (const table of ['whatsapp_calls', 'whatsapp_call_bridges']) {
      expect(() => getResource(table, true), table).toThrow();
      expect(() => getResource(table), table).toThrow();
      expect(() => resourceBySlug(table.replaceAll('_', '-')), table).toThrow();
    }
    expect(JSON.stringify(getResource('conversations', true))).not.toMatch(/ring_user_ids|sdp_/);
  });
  it('keeps the Stage 4 reminders, scheduled replies and Page connection off the generic API', () => {
    // Reminders and scheduled replies are written through /api/inbox routes (role, CSRF, queue before acknowledgement,
    // outbound intent); the connection kind and Page id belong to instagram_accounts, which is not a resource either.
    for (const table of ['conversation_reminders', 'scheduled_replies', 'instagram_accounts']) {
      expect(() => getResource(table, true), table).toThrow();
      expect(() => getResource(table), table).toThrow();
    }
    expect(() => resourceBySlug('conversation-reminders')).toThrow();
    expect(() => resourceBySlug('scheduled-replies')).toThrow();
  });
  it('lets a browser read an automation channel but never set it; workspace_channels is not a resource', () => {
    expect(getResource('automations', true).read).toContain('channel');
    expect(() => validateQuery('automations', { projection: 'id,channel', filters: [{ field: 'channel', op: 'eq', value: 'instagram' }] }, tenant, true)).not.toThrow();
    const owner = { ...tenant, role: 'owner' as const };
    for (const operation of ['insert', 'update'] as const)
      expect(() => validateWrite('automations', { channel: 'instagram' }, owner, true, operation)).toThrow(/permission|server-managed/);
    // Trusted automation routes (non-browser) still set the channel on create.
    expect(() => validateWrite('automations', { name: 'Welcome', trigger_type: 'keyword_match', channel: 'instagram' }, owner)).not.toThrow();
    expect(() => getResource('workspace_channels', true)).toThrow();
    expect(() => getResource('workspace_channels')).toThrow();
    expect(() => resourceBySlug('workspace-channels')).toThrow();
  });
  it('exposes no Phase 5 inbox table through the generic browser resource API', () => {
    for (const table of [
      'conversation_notes',
      'routing_rules',
      'inbox_rules',
      // A06: the switch for keyword replies and the order of flows, through /api/flows/settings.
      'automation_settings',
      'media_objects',
      'saved_filters',
      'notification_preferences',
      'notification_email_queue',
      'workspace_inbox_settings',
      'away_message_sends',
      'quick_reply_favourites',
      // A01: each member's stars, mutes and unread marks.
      'message_stars',
      'conversation_member_state',
      // Settings redesign: own quiet hours and language, browser push devices and queue.
      'member_preferences',
      'push_subscriptions',
      'notification_push_queue',
    ]) {
      expect(() => getResource(table, true)).toThrow();
      expect(() => getResource(table)).toThrow();
      expect(() => resourceBySlug(table.replaceAll('_', '-'))).toThrow();
      expect(() =>
        validateQuery(table, { operation: 'insert', values: { id: '33333333-3333-4333-8333-333333333333' } }, tenant, true)
      ).toThrow();
    }
  });
  it('takes "AI may remove this tag" from an admin only with one line that says when, and only while its switch is on (v3.4-b)', () => {
    const admin = { ...tenant, role: 'admin' as const };
    const save = (row: Record<string, unknown>, context: Parameters<typeof validateWrite>[2] = admin) => () => validateWrite('tags', row, context, true, 'update');
    const good = { ai_may_remove: true, ai_remove_when: 'the customer no longer wants offers' };
    expect(save(good)).toThrow(/server-managed/);
    expect(save({ ai_remove_when: 'x' })).toThrow(/server-managed/);
    vi.stubEnv('AI_CONTACT_DETAILS_V2_ENABLED', 'true');
    try {
      for (const row of [good, { ai_may_remove: false, ai_remove_when: null }, { ai_may_remove: false }, { ai_remove_when: 'x'.repeat(160) }]) expect(save(row)).not.toThrow();
      for (const row of [{ ai_may_remove: true }, { ai_may_remove: true, ai_remove_when: null }, { ...good, ai_remove_when: '' }, { ...good, ai_remove_when: ' x' },
        { ...good, ai_remove_when: 'two\nlines' }, { ...good, ai_remove_when: 'x'.repeat(161) }, { ai_may_remove: 'yes' }]) expect(save(row), JSON.stringify(row)).toThrow();
      expect(save(good, tenant)).toThrow(/permission/);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('lets a browser leave archived tags out but never archive one itself', () => {
    expect(() => validateQuery('tags', { projection: 'id,name,archived_at', filters: [{ field: 'archived_at', op: 'is', value: null }] }, tenant, true)).not.toThrow();
    expect(() => validateWrite('tags', { archived_at: '2026-12-24T00:00:00Z' }, { ...tenant, role: 'owner' }, true, 'update')).toThrow(/server-managed/);
  });
  it('lets a browser read the emoji and description of a tag, and change them only through /api/tags (A07)', () => {
    const admin = { ...tenant, role: 'owner' as const };
    expect(compileSelect(validateQuery('tags', { projection: 'id,emoji,description' }, tenant, true), tenant, true).text).toMatch(/emoji[\s\S]*description/);
    for (const field of ['emoji', 'description']) for (const operation of ['insert', 'update', 'upsert'] as const)
      expect(() => validateWrite('tags', { [field]: 'x' }, admin, true, operation)).toThrow(/server-managed/);
    expect(() => validateWrite('tags', { name: 'x', color: '#112233', category: null }, admin, true, 'update')).not.toThrow();
  });
  it('lets a browser read when and by whom a contact was archived, and never write either (A07)', () => {
    expect(getResource('contacts', true).read).toEqual(expect.arrayContaining(['archived_at', 'archived_by']));
    for (const [field, value] of [['archived_at', '2026-12-27T00:00:00Z'], ['archived_at', null], ['archived_by', tenant.userId], ['archived_by', null]] as const)
      for (const operation of ['insert', 'update', 'upsert'] as const)
        expect(() => validateWrite('contacts', { [field]: value }, { ...tenant, role: 'owner' }, true, operation)).toThrow(/server-managed/);
  });
  it('rejects arbitrary resources and injected filter identifiers', () => {
    expect(() =>
      validateQuery('auth_users', { filters: [] }, tenant)
    ).toThrow();
    expect(() =>
      validateQuery(
        'contacts',
        {
          filters: [
            { field: 'id); DROP TABLE contacts;--', op: 'eq', value: 'x' },
          ],
        },
        tenant
      )
    ).toThrow();
  });
  it('rejects a different account and viewer mutations', () => {
    expect(() =>
      validateWrite(
        'contacts',
        { phone: '123', account_id: '33333333-3333-4333-8333-333333333333' },
        tenant
      )
    ).toThrow(/tenant/i);
    expect(() =>
      validateWrite('contacts', { phone: '123' }, { ...tenant, role: 'viewer' })
    ).toThrow(/permission/i);
  });
  it('rejects privilege fields and settings writes below admin', () => {
    expect(() =>
      validateWrite('profiles', { account_role: 'owner' }, tenant)
    ).toThrow();
    expect(() =>
      validateWrite('whatsapp_config', { access_token: 'secret' }, tenant)
    ).toThrow();
  });
  it('binds values and adds scope even for a lookup by id', () => {
    const spec = validateQuery(
      'contacts',
      {
        projection: 'id,name',
        filters: [
          {
            field: 'name',
            op: 'eq',
            value: "Robert'); DROP TABLE contacts;--",
          },
        ],
        limit: 20,
      },
      tenant
    );
    const sql = compileSelect(spec, tenant);
    expect(sql.text).toContain('"account_id"');
    expect(sql.text).not.toContain("Robert');");
    expect(sql.values).toContain("Robert'); DROP TABLE contacts;--");
    expect(sql.values).toContain(tenant.accountId);
  });
  it('allows validated nested contact/tag projections and bounded pagination', () => {
    const query = validateQuery(
      'contacts',
      { projection: '*,contact_tags(tags(*))', limit: 25 },
      tenant
    );
    expect(compileSelect(query, tenant).text).toContain('jsonb');
    expect(() =>
      validateQuery('contacts', { limit: 100001 }, tenant)
    ).toThrow();
  });
  it("keeps the end of a flow's pause from the browser: it can tell a masked member where the contact lives (A06)", () => {
    expect(getResource('flow_runs', true).read).not.toContain('delay_until');
    expect(() => compileSelect(validateQuery('flow_runs', { projection: 'delay_until' }, tenant, true), tenant, true)).toThrow();
    for (const query of [{ projection: 'id', orders: [{ field: 'delay_until', ascending: true }] }, { projection: 'id', filters: [{ field: 'delay_until', op: 'is', value: null }] }])
      expect(() => validateQuery('flow_runs', query as never, tenant, true)).toThrow();
  });
  it('masks all WhatsApp and AI secrets from browser wildcard projections', () => {
    for (const resource of ['whatsapp_config', 'ai_configs']) {
      const query = validateQuery(resource, { projection: '*' }, tenant, true);
      const sql = compileSelect(query, tenant, true);
      expect(sql.text).not.toMatch(
        /\."(access_token|verify_token|api_key|embeddings_api_key)"/
      );
    }
    expect(() =>
      compileSelect(
        validateQuery(
          'ai_configs',
          { projection: 'embeddings_api_key' },
          tenant,
          true
        ),
        tenant,
        true
      )
    ).toThrow();
  });
  it('denies editing another profile and identity-owned profile fields', () => {
    expect(() =>
      validateQuery(
        'profiles',
        {
          operation: 'update',
          values: { full_name: 'Spoof' },
          filters: [
            {
              field: 'id',
              op: 'eq',
              value: '33333333-3333-4333-8333-333333333333',
            },
          ],
        },
        tenant,
        true
      )
    ).toThrow(/current user/);
    expect(() =>
      validateWrite(
        'profiles',
        { email: 'spoof@example.invalid' },
        tenant,
        true
      )
    ).toThrow(/identity/);
  });
  it('rejects browser counter mutations and unexpected filter properties', () => {
    expect(() =>
      validateWrite('conversations', { unread_count: 0 }, tenant, true)
    ).toThrow(/server-managed/);
    expect(() =>
      validateQuery(
        'contacts',
        {
          filters: [
            {
              field: 'name',
              op: 'eq',
              value: 'a',
              sql: 'SELECT 1',
            } as unknown as Filter,
          ],
        },
        tenant,
        true
      )
    ).toThrow(/Unexpected/);
  });
  it('only permits the declared flow-event JSON filter key', () => {
    const query = validateQuery(
      'flow_run_events',
      {
        filters: [
          { field: 'payload->>meta_message_id', op: 'eq', value: 'wamid123' },
        ],
      },
      tenant
    );
    const sql = compileSelect(query, tenant);
    expect(sql.text).toContain('->>');
    expect(sql.values).toContain('meta_message_id');
    expect(sql.values).toContain('wamid123');
    expect(() =>
      validateQuery(
        'flow_run_events',
        {
          filters: [
            { field: 'payload->>arbitrary_secret', op: 'eq', value: 'x' },
          ],
        },
        tenant
      )
    ).toThrow();
    expect(() =>
      validateQuery(
        'flow_run_events',
        {
          filters: [
            { field: "payload->>id'); SELECT 1;--", op: 'eq', value: 'x' },
          ],
        },
        tenant
      )
    ).toThrow();
  });
});

it('keeps tasks off the generic API: their chat visibility and reminders are checked only by /api/tasks (v1.3-h)', () => {
  expect(() => getResource('tasks', true)).toThrow();
  expect(() => resourceBySlug('tasks')).toThrow();
});

it('keeps customer tickets off the generic API: their chat visibility and history are kept only by /api/tickets (v2.2-d)', () => {
  for (const table of ['tickets', 'ticket_events', 'ticket_counters']) {
    expect(() => getResource(table, true)).toThrow();
    expect(() => resourceBySlug(table)).toThrow();
  }
});
