// template_category_update (Meta's reference payloads): the completed change stores the new
// category on this WABA's rows and tells owners and admins; the advance notice changes nothing and
// tells them when the template will move; malformed or unknown categories change nothing.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DataClient } from '@/lib/data/types';

const h = vi.hoisted(() => ({ notifyCategory: vi.fn(async () => ({ inApp: [], emailQueued: [] })) }));
vi.mock('@/lib/notifications/emit', () => ({ notifyTemplateCategory: h.notifyCategory, notifyTemplateRejected: vi.fn() }));
vi.mock('@/lib/webhooks/deliver', () => ({ dispatchWebhookEvent: vi.fn() }));

import { handleTemplateWebhookChange, isTemplateWebhookField } from './template-webhook';

const WABA = '102290129340398';
const ROW = { id: '33333333-3333-4333-8333-333333333333', account_id: '11111111-1111-4111-8111-111111111111', name: 'welcome_template' };

/** message_templates: .update().eq().or().select() and .select().eq().or(), recording each call. */
function db(rows: Record<string, unknown>[] = [ROW]) {
  const calls: { op: string; payload?: unknown; eq?: [string, unknown]; or?: string; columns?: string }[] = [];
  const chain = (call: (typeof calls)[number]) => {
    const result = { data: rows, error: null };
    const node = {
      eq(column: string, value: unknown) { call.eq = [column, value]; return node; },
      or(filter: string) { call.or = filter; return node; },
      select(columns: string) { call.columns = columns; return node; },
      then(resolve: (v: typeof result) => unknown) { return Promise.resolve(result).then(resolve); },
    };
    return node;
  };
  const client = {
    from(table: string) {
      expect(table).toBe('message_templates');
      return {
        update(payload: unknown) { const call = { op: 'update', payload }; calls.push(call); return chain(call); },
        select(columns: string) { const call = { op: 'select', columns }; calls.push(call); return chain(call); },
      };
    },
  };
  return { client: client as unknown as DataClient, calls };
}

beforeEach(() => vi.clearAllMocks());

describe('template_category_update', () => {
  it('is a template webhook field', () => {
    expect(isTemplateWebhookField('template_category_update')).toBe(true);
  });

  it('stores a completed change on this WABA only and notifies', async () => {
    const { client, calls } = db();
    await handleTemplateWebhookChange({
      field: 'template_category_update', wabaId: WABA, entryTime: 1746169200,
      value: { message_template_id: 278077987957091, message_template_name: 'welcome_template', message_template_language: 'en-US',
        previous_category: 'UTILITY', new_category: 'MARKETING' },
    }, client);
    expect(calls).toEqual([expect.objectContaining({ op: 'update', payload: { category: 'Marketing', message_send_ttl_seconds: null, waba_id: WABA },
      eq: ['meta_template_id', '278077987957091'], or: `waba_id.eq.${WABA},waba_id.is.null` })]);
    expect(h.notifyCategory).toHaveBeenCalledWith(ROW, { from: 'Utility', to: 'Marketing', effectiveAt: null, eventKey: '1746169200' });
  });

  it('only notifies on the advance notice, with the date it takes effect', async () => {
    const { client, calls } = db();
    await handleTemplateWebhookChange({
      field: 'template_category_update', wabaId: WABA, entryTime: 1746082800,
      value: { message_template_id: 278077987957091, message_template_name: 'welcome_template', message_template_language: 'en-US',
        new_category: 'UTILITY', correct_category: 'MARKETING', category_update_timestamp: 1746169200 },
    }, client);
    expect(calls.map((c) => c.op)).toEqual(['select']);
    expect(h.notifyCategory).toHaveBeenCalledWith(ROW,
      { from: 'Utility', to: 'Marketing', effectiveAt: new Date(1746169200 * 1000), eventKey: '1746082800' });
  });

  it('changes nothing for a missing id, an unknown category or an unknown template', async () => {
    const empty = db([]);
    await handleTemplateWebhookChange({ field: 'template_category_update', wabaId: WABA, value: { new_category: 'MARKETING' } }, empty.client);
    await handleTemplateWebhookChange({ field: 'template_category_update', wabaId: WABA, value: { message_template_id: 1, new_category: 'Promo <b>' } }, empty.client);
    await handleTemplateWebhookChange({ field: 'template_category_update', wabaId: WABA, value: null }, empty.client);
    expect(empty.calls).toEqual([]);
    await handleTemplateWebhookChange({ field: 'template_category_update', wabaId: WABA, value: { message_template_id: 1, new_category: 'UTILITY' } }, empty.client);
    expect(empty.calls).toHaveLength(1);
    expect(h.notifyCategory).not.toHaveBeenCalled();
  });
});
