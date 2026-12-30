// P3 row 10a (Rules into Flows, engine half): the pure pieces. The flag
// gate, the start keys (30-second throttle and date occurrence), the trigger
// matching, the yearly date rule, the publish rules for event flows (send
// and end: no waiting step; a WhatsApp date flow needs a template) and the
// channel table. The database half is rules-into-flows.integration.test.ts.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  contactEventMatches, dateStartKey, dateTriggerSettings, eventStartKey, EVENT_THROTTLE_MS, flowTriggerGatedOff,
  handleFlowContactEvent, handleFlowDateStart, handleFlowDateSweep, queueFlowContactEvent, queueFlowMessageEvent, rulesIntoFlowsEnabled,
  scheduleFlowDateSweeps, yearlyMonthDays,
} from './contact-event-start';
import { addCalendarDays, flowDateDaysBeforeEnabled } from './date-days-before';
import { handleFlowScheduleStart, queueFlowScheduleSlots, scheduleStartKey, scheduleTimeZone } from './schedule-start';
import { contactEventOptions } from './contact-event-origin';
import { eventFlowIssues, validateFlowForActivation } from './validate';
import { EVENT_RUN_TRIGGERS, FLOW_TRIGGER_TYPES, RULES_INTO_FLOWS_TRIGGERS, isEventRunTrigger } from './types';
import { triggerAvailableOn } from '@/lib/channels/capabilities';

const CONTACT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const FLOW = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const TAG = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const AGENT = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

afterEach(() => { vi.unstubAllEnvs(); });

describe('the AUTOMATION_RULES_INTO_FLOWS_ENABLED flag', () => {
  it('is off unless exactly "true", and gates only the Rules-into-Flows triggers', () => {
    for (const value of [undefined, '', 'false', '1', 'TRUE ']) {
      expect(rulesIntoFlowsEnabled({ AUTOMATION_RULES_INTO_FLOWS_ENABLED: value })).toBe(false);
    }
    expect(rulesIntoFlowsEnabled({ AUTOMATION_RULES_INTO_FLOWS_ENABLED: 'true' })).toBe(true);
    for (const type of RULES_INTO_FLOWS_TRIGGERS) {
      expect(flowTriggerGatedOff(type, {})).toBe(true);
      expect(flowTriggerGatedOff(type, { AUTOMATION_RULES_INTO_FLOWS_ENABLED: 'true' })).toBe(false);
    }
    for (const type of ['keyword', 'tag_added', 'order_received', 'contact_created']) expect(flowTriggerGatedOff(type, {})).toBe(false);
    // Backlog 348: the payment triggers follow their own switch.
    for (const type of ['payment_failed', 'refund_completed']) {
      expect(flowTriggerGatedOff(type, { AUTOMATION_RULES_INTO_FLOWS_ENABLED: 'true' })).toBe(true);
      expect(flowTriggerGatedOff(type, { PAYMENT_EVENT_TRIGGERS_ENABLED: 'true' })).toBe(false);
    }
    expect(flowTriggerGatedOff('payment_received', {})).toBe(false);
  });

  it('with the flag off: nothing is queued, handled, swept or started (no database touched)', async () => {
    vi.stubEnv('AUTOMATION_RULES_INTO_FLOWS_ENABLED', '');
    const tx = { $executeRaw: vi.fn() };
    await queueFlowContactEvent(tx as never, { accountId: FLOW, contactId: CONTACT, eventId: TAG, event: { type: 'tag_removed', tagId: TAG } });
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(await handleFlowContactEvent(FLOW, { kind: 'tag_removed', contactId: CONTACT, eventId: TAG, tagId: TAG, at: 1 })).toBe(0);
    expect(await scheduleFlowDateSweeps()).toBe(0);
    expect(await handleFlowDateSweep(FLOW)).toBe(0);
    expect(await handleFlowDateStart(FLOW, { flowId: FLOW, contactId: CONTACT, occurrence: '2026-12-08' })).toBe('unavailable');
    await queueFlowMessageEvent({ accountId: FLOW, contactId: CONTACT, conversationId: TAG, messageId: 'wamid.x' });
    expect(await queueFlowScheduleSlots(FLOW, new Date(0), new Date(60_000))).toBe(0);
    expect(await handleFlowScheduleStart(FLOW, { flowId: FLOW, contactId: CONTACT, slot: '2026-12-08T09:00:00.000Z' })).toBe('unavailable');
  });

  it('with the flag on: a malformed job payload is refused before any lookup', async () => {
    vi.stubEnv('AUTOMATION_RULES_INTO_FLOWS_ENABLED', 'true');
    await expect(handleFlowContactEvent(FLOW, { kind: 'drop', contactId: CONTACT, eventId: TAG, at: 1 })).rejects.toThrow('kind');
    await expect(handleFlowContactEvent(FLOW, { kind: 'tag_removed', contactId: 'x', eventId: TAG, tagId: TAG, at: 1 })).rejects.toThrow();
    await expect(handleFlowContactEvent(FLOW, { kind: 'field_changed', contactId: CONTACT, eventId: TAG, field: 'password_hash', at: 1 }))
      .rejects.toThrow('field');
    await expect(handleFlowContactEvent(FLOW, { kind: 'tag_removed', contactId: CONTACT, eventId: TAG, tagId: TAG, at: -5 })).rejects.toThrow('time');
    await expect(handleFlowDateStart(FLOW, { flowId: FLOW, contactId: CONTACT, occurrence: "2026-12-08'; --" })).rejects.toThrow('occurrence');
    // A message event needs its conversation.
    await expect(handleFlowContactEvent(FLOW, { kind: 'message_received', contactId: CONTACT, eventId: TAG, at: 1 })).rejects.toThrow('conversation');
    for (const slot of ['2026-12-08', '2026-12-08T09:00:30.000Z', "x'; --"]) {
      await expect(handleFlowScheduleStart(FLOW, { flowId: FLOW, contactId: CONTACT, slot })).rejects.toThrow('schedule');
    }
  });
});

describe('start keys', () => {
  it('one event start per contact, flow and 30-second bucket', () => {
    const at = 1_700_000_010_000;
    const key = eventStartKey('tag_removed', CONTACT, at, FLOW);
    expect(key).toBe(`event:tag_removed:${CONTACT}:${Math.floor(at / EVENT_THROTTLE_MS)}:${FLOW}`);
    expect(eventStartKey('tag_removed', CONTACT.toUpperCase(), at + 5_000, FLOW)).toBe(key);
    expect(eventStartKey('tag_removed', CONTACT, at + EVENT_THROTTLE_MS, FLOW)).not.toBe(key);
    expect(eventStartKey('field_changed', CONTACT, at, FLOW)).not.toBe(key);
    expect(key.length).toBeLessThanOrEqual(200);
  });

  it('one date start per contact and local date', () => {
    expect(dateStartKey(CONTACT, '2026-12-08')).toBe(`date:${CONTACT}:2026-12-08`);
  });

  it('one scheduled start per contact and occurrence', () => {
    const key = scheduleStartKey(CONTACT.toUpperCase(), '2026-12-08T09:00:00.000Z');
    expect(key).toBe(`schedule:${CONTACT}:2026-12-08T09:00:00.000Z`);
    expect(key.length).toBeLessThanOrEqual(200);
  });

  it('a schedule runs in its own time zone, else AUTOMATION_TIMEZONE, else UTC', () => {
    expect(scheduleTimeZone({ timezone: 'Asia/Kolkata' })).toBe('Asia/Kolkata');
    vi.stubEnv('AUTOMATION_TIMEZONE', 'Europe/Berlin');
    expect(scheduleTimeZone({ timezone: 'Not/AZone' })).toBe('Europe/Berlin');
    vi.stubEnv('AUTOMATION_TIMEZONE', '');
    expect(scheduleTimeZone({})).toBe('UTC');
  });
});

describe('trigger matching', () => {
  it('matches the chosen tag or field only, and an assignment to anyone or to the chosen member', () => {
    expect(contactEventMatches('tag_removed', { tag_id: TAG.toUpperCase() }, { tagId: TAG })).toBe(true);
    expect(contactEventMatches('tag_removed', { tag_id: AGENT }, { tagId: TAG })).toBe(false);
    expect(contactEventMatches('tag_removed', {}, { tagId: TAG })).toBe(false);
    expect(contactEventMatches('field_changed', { field: 'email' }, { field: 'email' })).toBe(true);
    expect(contactEventMatches('field_changed', { field: 'name' }, { field: 'email' })).toBe(false);
    expect(contactEventMatches('conversation_assigned', {}, { agentId: AGENT })).toBe(true);
    expect(contactEventMatches('conversation_assigned', { agent_id: AGENT }, { agentId: AGENT })).toBe(true);
    expect(contactEventMatches('conversation_assigned', { agent_id: TAG }, { agentId: AGENT })).toBe(false);
    expect(contactEventMatches('message_received', {}, {})).toBe(true);
  });

  it('a yearly date keeps a 29 February date on 28 February in other years', () => {
    expect(yearlyMonthDays('2027-02-28')).toEqual(['02-28', '02-29']);
    expect(yearlyMonthDays('2028-02-28')).toEqual(['02-28']);
    expect(yearlyMonthDays('2028-02-29')).toEqual(['02-29']);
    expect(yearlyMonthDays('2026-12-08')).toEqual(['12-08']);
  });

  it('reads date settings with a 09:00 default and refuses malformed ones', () => {
    expect(dateTriggerSettings({ field_id: TAG })).toEqual({ fieldId: TAG, yearly: false, hour: 9, daysBefore: 0 });
    expect(dateTriggerSettings({ field_id: TAG, yearly: true, hour: 0 })).toEqual({ fieldId: TAG, yearly: true, hour: 0, daysBefore: 0 });
    for (const bad of [{}, { field_id: 'x' }, { field_id: TAG, hour: 24 }, { field_id: TAG, hour: 1.5 }, { field_id: TAG, hour: '9' }]) {
      expect(dateTriggerSettings(bad)).toBeNull();
    }
  });

  it('days before (backlog 73): 1 to 365, and anything else is malformed, never "on the day"', () => {
    for (const days_before of [1, 7, 365]) expect(dateTriggerSettings({ field_id: TAG, days_before })?.daysBefore).toBe(days_before);
    for (const days_before of [0, -7, 366, 1.5, '7', null, NaN]) expect(dateTriggerSettings({ field_id: TAG, days_before })).toBeNull();
    expect(['true', ' true ', 'TRUE', '1', '', undefined].map((v) => flowDateDaysBeforeEnabled({ FLOW_DATE_DAYS_BEFORE_ENABLED: v })))
      .toEqual([true, true, false, false, false, false]);
  });

  it('adds calendar days over month ends, 29 February and the turn of the year', () => {
    expect(addCalendarDays('2026-12-27', 7)).toBe('2027-01-03');
    expect(addCalendarDays('2027-02-27', 1)).toBe('2027-02-28');
    expect(addCalendarDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(addCalendarDays('2027-03-01', 365)).toBe('2028-02-29');
    expect(addCalendarDays('2026-12-08', 0)).toBe('2026-12-08');
  });

  it('passes on only a well-formed originating event id (the loop guard)', () => {
    expect(contactEventOptions({ _contact_event_id: TAG })).toEqual({ eventId: TAG });
    expect(contactEventOptions({ _contact_event_id: 'x' })).toEqual({});
    expect(contactEventOptions({})).toEqual({});
  });
});

describe('the channel table', () => {
  it('declares the four triggers; the date trigger on WhatsApp only', () => {
    for (const type of EVENT_RUN_TRIGGERS) {
      expect(FLOW_TRIGGER_TYPES).toContain(type);
      expect(isEventRunTrigger(type)).toBe(true);
      expect(triggerAvailableOn(type, 'whatsapp')).toBe(true);
    }
    expect(triggerAvailableOn('tag_removed', 'instagram')).toBe(true);
    expect(triggerAvailableOn('field_changed', 'instagram')).toBe(true);
    expect(triggerAvailableOn('conversation_assigned', 'instagram')).toBe(true);
    expect(triggerAvailableOn('contact_date', 'instagram')).toBe(false);
    for (const type of ['message_received', 'button_reply', 'schedule'] as const) expect(triggerAvailableOn(type, 'instagram')).toBe(true);
    expect(isEventRunTrigger('tag_added')).toBe(false);
    // A tap starts an ordinary chat run, like a keyword.
    expect(isEventRunTrigger('button_reply')).toBe(false);
    expect(isEventRunTrigger('message_received')).toBe(true);
    expect(isEventRunTrigger('schedule')).toBe(true);
  });
});

describe('publish rules for event flows', () => {
  const n = (node_key: string, node_type: string, config: Record<string, unknown>) => ({ node_key, node_type, config });
  const wa = (trigger_type: string, trigger_config: Record<string, unknown> = {}) => ({
    id: FLOW, name: 'Event', trigger_type, trigger_config, entry_node_id: 'start', channel_scope: 'whatsapp',
  }) as Parameters<typeof validateFlowForActivation>[0];
  const errors = (issues: ReturnType<typeof eventFlowIssues>) => issues.filter((i) => i.severity === 'error');

  it('refuses every waiting step and a Smart delay: an event flow sends and ends', () => {
    const nodes = [
      n('start', 'start', { next_node_key: 'ask' }),
      n('ask', 'collect_input', { prompt_text: 'Name?', var_key: 'name', next_node_key: 'wait' }),
      n('wait', 'smart_delay', { next_node_key: 'buttons' }),
      n('buttons', 'send_buttons', { body: 'Pick', buttons: [], next_node_key: 'end' }),
      n('end', 'end', {}),
    ];
    const refused = errors(eventFlowIssues(wa('tag_removed'), nodes));
    expect(refused.map((i) => i.node_key)).toEqual(['ask', 'wait', 'buttons']);
    // The same flow on a chat trigger is not an event flow.
    expect(eventFlowIssues(wa('keyword'), nodes)).toEqual([]);
  });

  it('a WhatsApp date flow needs a template (error); the other event flows get a hint (warning); Instagram neither', () => {
    const sendOnly = [n('start', 'start', { next_node_key: 'msg' }), n('msg', 'send_message', { text: 'Hi', next_node_key: 'end' }), n('end', 'end', {})];
    expect(errors(eventFlowIssues(wa('contact_date'), sendOnly))).toHaveLength(1);
    const hint = eventFlowIssues(wa('field_changed'), sendOnly);
    expect(hint).toHaveLength(1);
    expect(hint[0].severity).toBe('warning');
    expect(eventFlowIssues({ ...wa('tag_removed'), channel_scope: 'instagram' }, sendOnly)).toEqual([]);
    // A scheduled WhatsApp flow needs a template; a message_received flow answers inside the window.
    expect(errors(eventFlowIssues(wa('schedule'), sendOnly))).toHaveLength(1);
    expect(eventFlowIssues(wa('message_received'), sendOnly)).toEqual([]);
    expect(errors(eventFlowIssues(wa('message_received'), [n('start', 'start', { next_node_key: 'ask' }),
      n('ask', 'collect_input', { prompt_text: 'Name?', var_key: 'name', next_node_key: 'end' }), n('end', 'end', {})]))).toHaveLength(1);
    const withTemplate = [n('start', 'start', { next_node_key: 'tpl' }), n('tpl', 'send_template', { template_name: 'x', next_node_key: 'end' }), n('end', 'end', {})];
    expect(eventFlowIssues(wa('contact_date'), withTemplate)).toEqual([]);
    // A template with quick-reply buttons waits for a tap: refused too.
    const tapping = [n('start', 'start', { next_node_key: 'tpl' }), n('tpl', 'send_template', { template_name: 'x', buttons: [{ id: 'a' }], next_node_key: 'end' }), n('end', 'end', {})];
    expect(errors(eventFlowIssues(wa('contact_date'), tapping)).map((i) => i.node_key)).toEqual(['tpl']);
  });

  it('checks each trigger config at publish', () => {
    const nodes = [n('start', 'start', { next_node_key: 'end' }), n('end', 'end', {})];
    const fields = (flow: ReturnType<typeof wa>) => validateFlowForActivation(flow, nodes)
      .filter((i) => i.severity === 'error' && i.scope === 'trigger').map((i) => i.field);
    expect(fields(wa('tag_removed'))).toEqual(['trigger_config.tag_id']);
    expect(fields(wa('tag_removed', { tag_id: TAG }))).toEqual([]);
    expect(fields(wa('field_changed', { field: 'password_hash' }))).toEqual(['trigger_config.field']);
    expect(fields(wa('field_changed', { field: `custom:${TAG}` }))).toEqual([]);
    expect(fields(wa('conversation_assigned', { agent_id: 'x' }))).toEqual(['trigger_config.agent_id']);
    expect(fields(wa('conversation_assigned', {}))).toEqual([]);
    expect(fields(wa('contact_date', { field_id: TAG, hour: 25 }))).toEqual(['trigger_config.hour']);
    expect(fields(wa('contact_date', {}))).toEqual(['trigger_config.field_id']);
    expect(fields(wa('contact_date', { field_id: TAG, hour: 8, yearly: true }))).toEqual([]);
    // Backlog 73: a wrong number is always refused, days before only while the switch is off.
    const before = (days_before: unknown, dateDaysBefore?: boolean) => validateFlowForActivation(wa('contact_date', { field_id: TAG, days_before }), nodes, { dateDaysBefore })
      .filter((i) => i.scope === 'trigger').map((i) => [i.field, i.severity]);
    expect(before(7, true)).toEqual([]);
    for (const off of [false, undefined]) expect(before(7, off)).toEqual([['trigger_config.days_before', 'error']]);
    for (const bad of [0, 366, 1.5, '7', null]) expect(before(bad, true)).toEqual([['trigger_config.days_before', 'error']]);
    expect(fields(wa('button_reply', {}))).toEqual(['trigger_config.reply_ids']);
    expect(fields(wa('button_reply', { reply_ids: ['x'.repeat(257)] }))).toEqual(['trigger_config.reply_ids']);
    expect(fields(wa('button_reply', { reply_ids: Array.from({ length: 21 }, (_, i) => `b${i}`) }))).toEqual(['trigger_config.reply_ids']);
    expect(fields(wa('button_reply', { reply_ids: ['yes', 'more_info'] }))).toEqual([]);
    expect(fields(wa('message_received', {}))).toEqual([]);
    const all = { type: 'all' };
    expect(fields(wa('schedule', { schedule: '0 9 * * 1', audience: all }))).toEqual([]);
    expect(fields(wa('schedule', { schedule: '0 9 * * 1', timezone: 'Asia/Kolkata', audience: { type: 'segment', segmentId: TAG }, once_per_contact: true }))).toEqual([]);
    expect(fields(wa('schedule', { schedule: 'every day', audience: all }))).toEqual(['trigger_config.schedule']);
    expect(fields(wa('schedule', { schedule: '0 9 * * 1', timezone: 'Mars/Base', audience: all }))).toEqual(['trigger_config.timezone']);
    expect(fields(wa('schedule', { schedule: '0 9 * * 1' }))).toEqual(['trigger_config.audience']);
    expect(fields(wa('schedule', { schedule: '0 9 * * 1', audience: all, once_per_contact: 'yes' }))).toEqual(['trigger_config.once_per_contact']);
  });
});
