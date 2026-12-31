// v1.2-e: a sample is a real delivery with fake data: same envelope, same signature, same builders.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DataClient } from '@/lib/data/types';

vi.mock('@/lib/billing/feature-gate', () => ({ planIncludes: async () => true }));
vi.mock('@/lib/jobs/queue', () => ({ enqueueJob: vi.fn(async () => 'job') }));

import { enqueueJob } from '@/lib/jobs/queue';
import { dispatchWebhookEvent } from './deliver';
import { WEBHOOK_EVENT_SCOPE, WEBHOOK_EVENTS } from './events';
import { buildSampleEnvelope, WEBHOOK_SAMPLE_DATA } from './samples';
import { buildSignatureHeader, verifySignatureHeader } from './sign';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const db = {
  from: (table: string) => {
    const b: Record<string, unknown> = {};
    return Object.assign(b, {
      select: () => b, eq: () => b, maybeSingle: async () => ({ data: { channel: 'whatsapp' }, error: null }),
      contains: async () => ({ data: table === 'webhook_endpoints' ? [{ id: 'w', url: 'https://a.test', secret: 's', channels: ['whatsapp', 'instagram'] }] : [], error: null }),
    });
  },
} as unknown as DataClient;

beforeEach(() => vi.mocked(enqueueJob).mockClear());
afterEach(() => vi.unstubAllEnvs());

describe('webhook samples', () => {
  it('has one for every event and no other', () => {
    expect(Object.keys(WEBHOOK_SAMPLE_DATA).sort()).toEqual([...WEBHOOK_EVENTS].sort());
  });

  it.each(WEBHOOK_EVENTS)('%s: the envelope of a real delivery, signed the same way', async (event) => {
    const sample = buildSampleEnvelope(event, ACCOUNT);
    await dispatchWebhookEvent(db, ACCOUNT, event, sample.data);
    const body = vi.mocked(enqueueJob).mock.calls[0][1].payload as string;
    const real = JSON.parse(body);
    expect(Object.keys(sample)).toEqual(Object.keys(real));
    expect({ ...real, id: sample.id, occurred_at: sample.occurred_at }).toEqual(JSON.parse(JSON.stringify(sample)));
    expect('channel' in sample).toBe(WEBHOOK_EVENT_SCOPE[event] !== 'workspace');
    const text = JSON.stringify(sample), now = Math.floor(Date.now() / 1000);
    expect(verifySignatureHeader(buildSignatureHeader(text, 'whsec_test', now), text, 'whsec_test', now)).toBe(true);
  });

  it('the contact events show usernames and archived_at only while CONTACT_TOOLS_ENABLED and CONTACT_ARCHIVE_ENABLED are on (A07)', () => {
    for (const event of ['contact.created', 'contact.updated', 'contact.tag_added', 'contact.tag_removed'] as const) {
      vi.stubEnv('CONTACT_TOOLS_ENABLED', '');
      const before = buildSampleEnvelope(event, ACCOUNT).data as { contact: object };
      expect(before).toBe(WEBHOOK_SAMPLE_DATA[event]);
      expect(before.contact).not.toHaveProperty('wa_username');
      vi.stubEnv('CONTACT_TOOLS_ENABLED', 'true');
      expect(buildSampleEnvelope(event, ACCOUNT).data).toEqual({ ...before, contact: { ...before.contact, wa_username: 'asha.sample', instagram_usernames: ['asha_sample'] } });
      vi.stubEnv('CONTACT_TOOLS_ENABLED', '');
      vi.stubEnv('CONTACT_ARCHIVE_ENABLED', 'true');
      expect(buildSampleEnvelope(event, ACCOUNT).data).toEqual({ ...before, contact: { ...before.contact, archived_at: null } });
      vi.stubEnv('CONTACT_ARCHIVE_ENABLED', '');
    }
    expect(buildSampleEnvelope('deal.created', ACCOUNT).data).not.toHaveProperty('contact');
  });

  it('message.received and conversation.created show a source only while WEBHOOK_SOURCE_ENABLED is on (v3.2-d)', () => {
    const today = {
      'message.received': '{"conversation_id":"00000000-0000-4000-8000-000000000002","contact_id":"00000000-0000-4000-8000-000000000001","whatsapp_message_id":"wamid.SAMPLE","content_type":"text","content_text":"Hello, this is a sample message"}',
      'conversation.created': '{"conversation_id":"00000000-0000-4000-8000-000000000002","contact_id":"00000000-0000-4000-8000-000000000001"}',
    };
    for (const event of ['message.received', 'conversation.created'] as const) {
      vi.stubEnv('WEBHOOK_SOURCE_ENABLED', '');
      expect(JSON.stringify(buildSampleEnvelope(event, ACCOUNT).data)).toBe(today[event]);
      vi.stubEnv('WEBHOOK_SOURCE_ENABLED', 'true');
      expect(JSON.stringify(buildSampleEnvelope(event, ACCOUNT).data)).toBe(`${today[event].slice(0, -1)},"source":{"ad_id":"120200000000000001",`
        + '"ad_name":"Sample ad","product_id":"SKU-SAMPLE-1","chat_link_id":"00000000-0000-4000-8000-000000000031"}}');
    }
    expect(buildSampleEnvelope('deal.created', ACCOUNT).data).not.toHaveProperty('source');
    expect(buildSampleEnvelope('instagram.comment_received', ACCOUNT).channel).toBe('instagram');
  });

  it('carries only made-up ids, numbers and addresses', () => {
    const text = JSON.stringify(WEBHOOK_SAMPLE_DATA);
    for (const uuid of text.match(/[0-9a-f]{8}-[0-9a-f-]{27}/g) ?? []) expect(uuid).toMatch(/^00000000-0000-4000-8000-0000000000\d\d$/);
    expect(new Set(text.match(/\+\d{8,}/g))).toEqual(new Set(['+15550100000']));
    expect(text).not.toMatch(/whsec_|wacrm_live|EAA[A-Za-z0-9]{10}|https?:/);
  });

  it('CRM samples follow the contact: the removed tag is off it, the added one on it', () => {
    const tags = (event: 'contact.tag_added' | 'contact.tag_removed') => (WEBHOOK_SAMPLE_DATA[event].contact as { tags: { name: string }[] }).tags;
    expect(tags('contact.tag_added').map((tag) => tag.name)).toEqual(['VIP']);
    expect(tags('contact.tag_removed')).toEqual([]);
  });
});
