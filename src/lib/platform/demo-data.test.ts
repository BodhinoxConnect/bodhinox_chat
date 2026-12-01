import { describe, expect, it } from 'vitest';
import { DEMO_TABLES, demoId, demoPhone, demoRows } from './demo-data';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const OWNER = '33333333-3333-4333-8333-333333333333';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('demo sample data', () => {
  it('gives each row a stable id per workspace, never shared with another workspace', () => {
    expect(demoId(A, 'contact:0')).toMatch(UUID);
    expect(demoId(A, 'contact:0')).toBe(demoId(A, 'contact:0'));
    expect(demoId(A, 'contact:0')).not.toBe(demoId(B, 'contact:0'));
    expect(demoId(A, 'contact:0')).not.toBe(demoId(A, 'contact:1'));
  });

  it('is the same rows every time (only times follow now), all in this workspace, with unique ids', () => {
    const first = demoRows(A, OWNER, new Date('2026-12-01T10:00:00Z'));
    const later = demoRows(A, OWNER, new Date('2027-03-01T10:00:00Z'));
    const ids = DEMO_TABLES.flatMap((t) => first[t].map((r) => r.id));
    expect(new Set(ids).size).toBe(ids.length);
    expect(DEMO_TABLES.flatMap((t) => later[t].map((r) => r.id))).toEqual(ids);
    for (const t of DEMO_TABLES) for (const row of first[t]) expect(row.account_id, t).toBe(A);
    expect(Object.fromEntries(DEMO_TABLES.map((t) => [t, first[t].length]))).toMatchObject({
      contacts: 12, conversations: 6, messages: 15, message_templates: 3, broadcasts: 1, broadcast_recipients: 10,
      deals: 5, shop_products: 4, orders: 3,
    });
  });

  it('uses only fictional numbers and reserved example.com addresses', () => {
    expect(demoPhone(1)).toBe('+12025550101');
    for (const c of demoRows(A, OWNER, new Date()).contacts) {
      expect(c.phone).toMatch(/^\+120255501\d{2}$/);
      expect(c.email).toMatch(/@example\.com$/);
    }
  });

  it('keeps every reference inside the sample (deals, recipients, orders point at sample rows)', () => {
    const rows = demoRows(A, OWNER, new Date());
    const contacts = new Set(rows.contacts.map((c) => c.id));
    for (const r of [...rows.deals, ...rows.broadcast_recipients, ...rows.orders, ...rows.conversations]) expect(contacts.has(r.contact_id as string)).toBe(true);
    const conversations = new Set(rows.conversations.map((c) => c.id));
    for (const m of rows.messages) expect(conversations.has(m.conversation_id as string)).toBe(true);
  });
});
