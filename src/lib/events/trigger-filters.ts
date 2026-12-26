/**
 * The optional filters an event trigger takes, shared by rules (automations.trigger_config) and
 * flows (flows.trigger_config). Pure and client-safe.
 *
 * Each filter names one field of the event's data (src/lib/events/types.ts payload shapes); an
 * empty or absent filter matches every event of the type. Appointment triggers keep the
 * `service_ids` list they always had.
 */
import { isStoreOrderSource, STORE_ORDER_SOURCES, storeOrderTriggersOn } from '@/lib/commerce/store-order';
import type { EventTriggerType } from './types';

/** The order sources a `source` filter may name (orders_source_check; 'ai' = taken by the AI agent, since 20270228100010). */
export const EVENT_ORDER_SOURCES = ['whatsapp', 'shopify', 'woocommerce', 'manual', 'storefront', 'ai'] as const;

/**
 * The connected stores' order sources. While EXTERNAL_ORDERS_ENABLED is off no rule or flow fires for them
 * (events/dispatch.ts). While it is on, only a rule or flow whose `source` filter names that very store does: "any
 * source" never matches a store order, so nothing already saved starts messaging store buyers. They stay valid in
 * EVENT_ORDER_SOURCES either way, so saved rules and flows keep saving.
 */
export const DORMANT_ORDER_SOURCES = STORE_ORDER_SOURCES;

/** The order sources the builders offer: the stores' only while their orders can start something. */
export const selectableOrderSources = () => EVENT_ORDER_SOURCES.filter((s) => storeOrderTriggersOn() || !isStoreOrderSource(s));

/** The single-value filters of each event trigger: config key -> event data field. */
export const EVENT_TRIGGER_FILTERS: Record<EventTriggerType, readonly string[]> = {
  order_created: ['source'],
  order_paid: ['source'],
  order_shipped: ['source'],
  order_delivered: ['source'],
  // order.returned carries no source.
  order_returned: [],
  payment_received: [],
  form_submitted: ['form_id'],
  deal_stage_changed: ['pipeline_id', 'to_stage_id'],
  cart_abandoned: [],
  appointment_booked: [],
  appointment_cancelled: [],
  appointment_rescheduled: [],
  appointment_completed: [],
  appointment_no_show: [],
  payment_failed: [],
  refund_completed: [],
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isAppointmentTrigger(trigger: string): boolean {
  return trigger.startsWith('appointment_');
}

const configOf = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/**
 * Whether an event's data passes the trigger's filters. Every non-empty filter must equal the
 * event's field; `service_ids` (appointments) lists the services that start it. An order of a connected
 * store matches only a `source` filter that names the store.
 */
export function eventFiltersMatch(trigger: EventTriggerType, rawConfig: unknown, data: Record<string, unknown> | null | undefined): boolean {
  const config = configOf(rawConfig);
  const event = data ?? {};
  if (isAppointmentTrigger(trigger)) {
    const ids = config.service_ids;
    if (!Array.isArray(ids) || ids.length === 0) return true;
    return typeof event.service_id === 'string' && ids.includes(event.service_id);
  }
  if (trigger.startsWith('order_') && isStoreOrderSource(event.source) && config.source !== event.source) return false;
  return EVENT_TRIGGER_FILTERS[trigger].every((field) => {
    const want = config[field];
    if (want === undefined || want === null || want === '') return true;
    return event[field] !== undefined && event[field] !== null && String(event[field]) === String(want);
  });
}

/** The config keys of a trigger's filters that are malformed (an id that is not a uuid, an unknown source). */
export function eventFilterProblems(trigger: EventTriggerType, rawConfig: unknown): string[] {
  const config = configOf(rawConfig);
  const problems: string[] = [];
  if (isAppointmentTrigger(trigger)) {
    const ids = config.service_ids;
    if (ids !== undefined && ids !== null && (!Array.isArray(ids) || ids.length > 50
      || ids.some((v) => typeof v !== 'string' || !UUID.test(v)))) problems.push('service_ids');
    return problems;
  }
  for (const field of EVENT_TRIGGER_FILTERS[trigger]) {
    const value = config[field];
    if (value === undefined || value === null || value === '') continue;
    if (typeof value !== 'string') { problems.push(field); continue; }
    if (field === 'source' ? !(EVENT_ORDER_SOURCES as readonly string[]).includes(value) : !UUID.test(value)) problems.push(field);
  }
  // A stage filter belongs to a pipeline: a stage alone cannot be checked against its pipeline.
  if (trigger === 'deal_stage_changed' && config.to_stage_id && !config.pipeline_id) problems.push('pipeline_id');
  return problems;
}

/** The saved order source that never fires (a store's while its triggers are off), or null. */
export function dormantOrderSource(trigger: EventTriggerType, rawConfig: unknown): string | null {
  if (!EVENT_TRIGGER_FILTERS[trigger]?.includes('source')) return null;
  const source = configOf(rawConfig).source;
  return isStoreOrderSource(source) && !storeOrderTriggersOn() ? source : null;
}

/** The message variables an event trigger offers (eventVars in src/lib/events/vars.ts), for the builders. */
export function eventTriggerVars(trigger: EventTriggerType): readonly string[] {
  // The dispatcher adds the order's visible number only while store orders are on.
  return storeOrderTriggersOn() && EVENT_TRIGGER_FILTERS[trigger].includes('source')
    ? [...EVENT_TRIGGER_VARS[trigger], 'event_order_number'] : EVENT_TRIGGER_VARS[trigger];
}

/** Only what the event itself carries: the database triggers of 20261205000000 and 20270410125100, or the emitDomainEvent call. */
const EVENT_TRIGGER_VARS: Record<EventTriggerType, readonly string[]> = {
  order_created: ['event_order_id', 'event_source', 'event_status', 'event_total_minor', 'event_currency'],
  order_paid: ['event_order_id', 'event_source', 'event_status', 'event_total_minor', 'event_currency'],
  order_shipped: ['event_order_id', 'event_source', 'event_status', 'event_total_minor', 'event_currency'],
  order_delivered: ['event_order_id', 'event_source', 'event_status', 'event_total_minor', 'event_currency'],
  order_returned: ['event_order_id', 'event_return_id'],
  payment_received: ['event_payment_id', 'event_order_id', 'event_amount_minor', 'event_currency', 'event_method'],
  form_submitted: ['event_form_id', 'event_response_id'],
  deal_stage_changed: ['event_deal_id', 'event_pipeline_id', 'event_to_stage_id', 'event_stage_name', 'event_value', 'event_currency'],
  cart_abandoned: ['event_session_id', 'event_item_count'],
  appointment_booked: ['appointment_id', 'appointment_service', 'appointment_local_time'],
  appointment_cancelled: ['appointment_id', 'appointment_service', 'appointment_local_time'],
  appointment_rescheduled: ['appointment_id', 'appointment_service', 'appointment_local_time'],
  appointment_completed: ['appointment_id', 'appointment_service', 'appointment_local_time'],
  appointment_no_show: ['appointment_id', 'appointment_service', 'appointment_local_time'],
  payment_failed: ['event_payment_link_id', 'event_order_id', 'event_amount_minor', 'event_currency'],
  refund_completed: ['event_refund_id', 'event_payment_id', 'event_order_id', 'event_amount_minor', 'event_currency'],
};
