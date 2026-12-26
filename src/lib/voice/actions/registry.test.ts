// ca2-b: the fixed list of actions, without a database.
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { isArea } from '@/lib/auth/route-areas';

const facts = vi.hoisted(() => vi.fn());
vi.mock('@/lib/ai/customer-context', () => ({ buildCustomerContext: facts }));

import { isVoiceActionName, VOICE_ACTION_NAMES, voiceAction } from './registry';
import { actionSchema } from './run';

describe('voice action registry', () => {
  it.each(VOICE_ACTION_NAMES)('%s: strict input a model can be told, a known area, and no contact, workspace or phone in it', (name) => {
    const def = voiceAction(name), shape = z.toJSONSchema(def.input, { io: 'input' }) as { type: string; additionalProperties: boolean; properties: Record<string, unknown> };
    expect(name).toMatch(/^[a-z_]{1,40}$/);
    expect(isArea(def.area)).toBe(true);
    expect(shape).toMatchObject({ type: 'object', additionalProperties: false });
    expect(Object.keys(shape.properties).join()).not.toMatch(/contact|account|phone|user|conversation|value|price/);
    expect(def.input.safeParse({ contact_id: crypto.randomUUID() }).success).toBe(false);
  });
  it('knows its own names only', () => {
    expect(['create_task', 'constructor', '__proto__', 'CREATE_TASK', '', null].map(isVoiceActionName)).toEqual([true, false, false, false, false, false]);
  });
  it('customer facts are masked, also in Hindi digits, before they are cut', async () => {
    const said = async (text: string | null) => {
      facts.mockResolvedValue(text);
      return (await voiceAction('customer_facts').act({} as never, { accountId: 'a', contactId: 'c' } as never, {}, undefined)).data as { facts: string | null };
    };
    expect((await said('- Order #1042: paid, total ₹1,299\nNote: call ९८७६५ ४३२१० or 98765 43211, card 4111 1111 1111 1111, ravi@example.com')).facts)
      .toBe('- Order #1042: paid, total ₹1,299\nNote: call [phone] or [phone], card [card], [email]');
    expect((await said(`${'x'.repeat(3_994)} 98765 43210`)).facts).not.toMatch(/\d/);
    expect(await said(null)).toEqual({ facts: null });
  });
  it('takes a step of 1 to 64 safe characters', () => {
    const schema = actionSchema('create_task'), input = { title: 'x' };
    for (const step of ['a', 'call-1_2', 'x'.repeat(64)]) expect(schema.safeParse({ step, input }).success).toBe(true);
    for (const step of ['', 'a:b', 'a b', 'x'.repeat(65), 7]) expect(schema.safeParse({ step, input }).success).toBe(false);
    expect(schema.safeParse({ step: 'a', input, account_id: 'x' }).success).toBe(false);
  });
  it('a slot list needs a service and a place, or one booking, and a real day', () => {
    const { input } = voiceAction('list_slots'), id = crypto.randomUUID();
    for (const good of [{ service_id: id, location_id: id }, { appointment_id: id, from_day: '2027-02-28' }]) expect(input.safeParse(good).success).toBe(true);
    for (const bad of [{}, { service_id: id }, { appointment_id: id, service_id: id, location_id: id }, { appointment_id: id, from_day: '2027-02-30' }]) expect(input.safeParse(bad).success).toBe(false);
  });
});
