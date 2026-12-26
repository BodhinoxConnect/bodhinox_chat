// ca2-b: the fixed list of actions, without a database.
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { isArea } from '@/lib/auth/route-areas';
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
