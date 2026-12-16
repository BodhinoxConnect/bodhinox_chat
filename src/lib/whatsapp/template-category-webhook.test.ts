// template_category_update (Meta's reference payloads): the completed change stores the new
// category on this WABA's rows and tells owners and admins; the advance notice changes nothing and
// tells them when the template will move; malformed or unknown categories change nothing.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DataClient } from '@/lib/data/types';

const h = vi.hoisted(() => ({ notifyCategory: vi.fn(async () => ({ inApp: [], emailQueued: [] })) }));
vi.mock('@/lib/notifications/emit', () => ({ notifyTemplateCategory: h.notifyCategory, notifyTemplateRejected: vi.fn() }));
vi.mock('@/lib/webhooks/deliver', () => ({ dispatchWebhookEvent: vi.fn() }));

import { handleTemplateWebhookChange, isTemplateWebhookField } from './template-webhook';

const WABA = '102290129340398';
const ROW = { id: '33333333-3333-4333-8333-333333333333', account_id: '11111111-1111-4111-8111-111111111111', name: 'welcome_template' };

/** message_templates: .update().eq().or().select() and .select().eq().or(), recording each call. */
function db(rows: Record<string, unknown>[] = [ROW]) {
  const calls: { op: string; payload?: unknown; eq?: [string, unknown]; or?: string; neq?: [string, unknown]; columns?: string }[] = [];
  const chain = (call: (typeof calls)[number]) => {
    const result = { data: rows, error: null };
    const node = {
      eq(column: string, value: unknown) { call.eq = [column, value]; return node; },
      neq(column: string, value: unknown) { call.neq = [column, value]; return node; },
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
    expect(calls).toEqual([expect.objectContaining({ op: 'update', payload: { category: 'Marketing', waba_id: WABA },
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

// Against stored rows, so the order of the two writes counts.
describe('delivery time limit when the category changes (TEMPLATE_TTL_ENABLED)', () => {
  const store = (row: Record<string, unknown>) => ({
    from: () => ({
      update(payload: Record<string, unknown>) {
        let match = true;
        const apply = () => { if (match) Object.assign(row, payload); return { data: match ? [{ ...row }] : [], error: null }; };
        const node = {
          eq: () => node,
          neq(column: string, value: unknown) { match = row[column] !== value; return node; },
          or: () => node,
          select: () => node,
          then(resolve: (v: ReturnType<typeof apply>) => unknown) { return Promise.resolve(apply()).then(resolve); },
        };
        return node;
      },
    }),
  }) as unknown as DataClient;
  const categoryChange = { field: 'template_category_update', wabaId: WABA, entryTime: 1, value: { message_template_id: 1, previous_category: 'AUTHENTICATION', new_category: 'UTILITY' } };
  const status = (message_template_category?: string) => ({ field: 'message_template_status_update', wabaId: WABA, value: { event: 'PENDING', message_template_id: 1, message_template_category } });
  beforeEach(() => { vi.stubEnv('TEMPLATE_TTL_ENABLED', 'true'); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('clears it once; a repeated webhook keeps a limit set since', async () => {
    const row: Record<string, unknown> = { category: 'Authentication', message_send_ttl_seconds: 60 };
    await handleTemplateWebhookChange(categoryChange, store(row));
    expect(row).toMatchObject({ category: 'Utility', message_send_ttl_seconds: null });
    row.message_send_ttl_seconds = 3600;
    await handleTemplateWebhookChange(categoryChange, store(row));
    expect(row).toMatchObject({ category: 'Utility', message_send_ttl_seconds: 3600 });
  });

  it('clears it on a status update only when that names another category', async () => {
    const row: Record<string, unknown> = { category: 'Utility', message_send_ttl_seconds: 300 };
    await handleTemplateWebhookChange(status(), store(row));
    await handleTemplateWebhookChange(status('UTILITY'), store(row));
    expect(row.message_send_ttl_seconds).toBe(300);
    await handleTemplateWebhookChange(status('MARKETING'), store(row));
    expect(row).toMatchObject({ category: 'Marketing', message_send_ttl_seconds: null });
  });

  it('touches nothing with the switch off', async () => {
    vi.stubEnv('TEMPLATE_TTL_ENABLED', '');
    const row: Record<string, unknown> = { category: 'Utility', message_send_ttl_seconds: 300 };
    await handleTemplateWebhookChange(status('MARKETING'), store(row));
    expect(row).toMatchObject({ category: 'Marketing', message_send_ttl_seconds: 300 });
  });
});
