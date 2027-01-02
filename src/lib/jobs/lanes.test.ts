import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BULK_JOB_TYPES, conversationLaneKey, DEFAULT_LANE_SLOTS, idleDelayMs, jobLane, laneIdleMaxMs, laneSlots, TIMER_JOB_TYPES,
  webhookLaneKey, workerConnections, workerLanes,
} from './lanes';

describe('worker lanes', () => {
  it('puts each job type in exactly one lane; unknown types run inbound', () => {
    expect(BULK_JOB_TYPES.filter((t) => (TIMER_JOB_TYPES as readonly string[]).includes(t))).toEqual([]);
    for (const type of ['whatsapp.webhook', 'inbound.actions', 'instagram.webhook', 'messenger.webhook', 'instagram.private_reply', 'meta.page_webhook',
      'events.dispatch', 'webhooks.record_event', 'webhook.delivery', 'ai.auto_reply_retry', 'ai.voice_followup', 'ai.assess_conversation', 'api.start_flow', 'flow.replay',
      'payments.razorpay_event', 'payments.whatsapp_pay_event', 'payments.whatsapp_pay_order_status',
      'payments.whatsapp_pay_cancel', 'whatsapp.call_recording_notice', 'flow.ref_start', 'a.type_added_later']) expect(jobLane(type)).toBe('inbound');
    for (const type of ['flow.timer', 'flow.sweep', 'automation.schedule', 'automation.resume', 'inbox.sla_check', 'data.retention_sweep',
      'ai.retention_sweep', 'ai.price_refresh', 'appointments.reminder', 'commerce.browse_reminder', 'sequences.due', 'payments.reconcile_sweep', 'payments.link_reminder', 'payments.failed_check', 'commerce.cod_prepaid_offer', 'commerce.cod_followup', 'inbox.handoff_reminder', 'broadcast.ab_decide'])
      expect(jobLane(type)).toBe('timers');
    for (const type of ['broadcast.dispatch', 'workspace.export', 'instagram.profile_fetch', 'messenger.profile_fetch', 'instagram.token_sweep',
      'instagram.resubscribe', 'meta.insights_sync', 'commerce.meta_catalogue_sync', 'whatsapp.call_recording_finalize', 'whatsapp.call_transcribe', 'ai.call_details', 'ai.crm_proposals',
      'hooks.incoming', 'whatsapp.mark_read', 'commerce.store_cod_answer', 'commerce.store_cod_cancel', 'automations.health_scan', 'instagram.caption_code_poll', 'instagram.next_post_poll',
      'shopify.refund_sync', 'shopify.resubscribe', 'shopify.token_upkeep', 'shopify.cancel_check', 'whatsapp.template_delete', 'api.contacts_bulk',
      'commerce.product_pairs', 'commerce.product_pick_scan', 'commerce.product_pick', 'clevertap.push', 'clevertap.receive']) expect(jobLane(type)).toBe('bulk');
  });

  it('reads per-lane slot counts (1 to 8) and keeps the defaults inside a pool of 10', () => {
    expect(laneSlots({})).toEqual(DEFAULT_LANE_SLOTS);
    // A small pool with no slot counts set: one slot per lane; counts that are set are honoured.
    expect(laneSlots({ DB_POOL_SIZE: '5' })).toEqual({ inbound: 1, timers: 1, bulk: 1 });
    expect(laneSlots({ DB_POOL_SIZE: '5', WORKER_INBOUND_SLOTS: '2' })).toEqual({ inbound: 2, timers: 1, bulk: 2 });
    expect(laneSlots({ DB_POOL_SIZE: '9' })).toEqual(DEFAULT_LANE_SLOTS);
    expect(workerConnections(DEFAULT_LANE_SLOTS)).toBeLessThanOrEqual(10);
    expect(laneSlots({ WORKER_INBOUND_SLOTS: '4', WORKER_TIMER_SLOTS: ' 2 ', WORKER_BULK_SLOTS: '1' })).toEqual({ inbound: 4, timers: 2, bulk: 1 });
    for (const bad of ['0', '9', '-1', '1.5', 'x', '']) expect(laneSlots({ WORKER_INBOUND_SLOTS: bad }).inbound).toBe(2);
    expect(workerLanes({})).toEqual(['inbound', 'inbound', 'timers', 'bulk', 'bulk']);
    expect(workerLanes({ WORKER_CONCURRENCY: '1', WORKER_INBOUND_SLOTS: '4' })).toEqual(['all']);
    // Any other WORKER_CONCURRENCY (an older setting such as 3) uses the lanes.
    expect(workerLanes({ WORKER_CONCURRENCY: '3', WORKER_BULK_SLOTS: '1' })).toEqual(['inbound', 'inbound', 'timers', 'bulk']);
  });

  it('backs off idle polling from 250 ms to the lane maximum and resets on work', () => {
    expect([0, 1, 2, 3, 4, 5, 6, 50].map((m) => idleDelayMs(m))).toEqual([0, 250, 500, 1000, 2000, 4000, 5000, 5000]);
    expect(idleDelayMs(10, 250, laneIdleMaxMs('inbound'))).toBe(2000);
    expect(laneIdleMaxMs('bulk')).toBe(5000);
    expect(laneIdleMaxMs('timers')).toBe(5000);
  });

  it('keys a webhook delivery by its one chat, else leaves it unkeyed', () => {
    const delivery = (values: Record<string, unknown>[]) => ({ entry: [{ id: 'waba', changes: values.map((value) => ({ field: 'messages', value })) }] });
    const meta = { phone_number_id: '1001' };
    expect(webhookLaneKey(delivery([{ metadata: meta, messages: [{ from: '9199', id: 'a' }, { from: '9199', id: 'b' }] }]))).toBe('wa:1001:9199');
    expect(webhookLaneKey(delivery([{ metadata: meta, statuses: [{ recipient_id: '9199', id: 'x' }] }]))).toBe('wa:1001:9199');
    expect(webhookLaneKey(delivery([{ metadata: meta, messages: [{ from: '9199' }] }, { metadata: meta, messages: [{ from: '9188' }] }]))).toBeNull();
    expect(webhookLaneKey(delivery([{ metadata: { phone_number_id: '2002' }, messages: [{ from: '9199' }] }, { metadata: meta, statuses: [{ recipient_id: '9199' }] }]))).toBeNull();
    expect(webhookLaneKey(delivery([{ metadata: meta, messages: [{ from: 42 }] }]))).toBeNull();
    expect(webhookLaneKey(delivery([{ message_template_id: 7, event: 'APPROVED' }]))).toBeNull();
    expect(webhookLaneKey({})).toBeNull();
    expect(webhookLaneKey(delivery([{ metadata: meta, messages: [{ from: '9'.repeat(300) }] }]))).toBeNull();
    expect(conversationLaneKey('c-1')).toBe('conversation:c-1');
  });

  it('runs the phone-app inactivity check on the timers lane (v1.1-e)', () => {
    expect(jobLane('whatsapp.phone_app_inactivity')).toBe('timers');
  });

  it('runs the summary of failed automations on the timers lane (v1.3-d)', () => {
    expect(jobLane('automations.failure_summary')).toBe('timers');
  });

  it('pulls IndiaMART enquiries on the bulk lane and answers a buyer on the inbound lane (ie-g)', () => {
    expect(jobLane('indiamart.pull')).toBe('bulk');
    expect(jobLane('inbox.resolve_summary')).toBe('bulk');
    expect(jobLane('indiamart.lead_followup')).toBe('inbound');
  });

  it('adds a Facebook lead to a Google Sheet on the bulk lane (backlog 55)', () => {
    expect(jobLane('meta.lead_sheet')).toBe('bulk');
  });

  it('looks for due Instagram posts on the timers lane and makes them on the bulk lane (v3.3-d)', () => {
    expect(jobLane('instagram.posts_due')).toBe('timers');
    expect(jobLane('instagram.post_step')).toBe('bulk');
    expect(jobLane('instagram.first_comment')).toBe('bulk');
  });

  it('looks at an echo on the inbound lane, on Messenger as on Instagram: a campaign must not hold back the pause (v2.3-g)', () => {
    expect([jobLane('messenger.echo_pause'), jobLane('instagram.echo_pause')]).toEqual(['inbound', 'inbound']);
  });

  it('writes to Google Calendar on the bulk lane (v2.2-g)', () => {
    expect(jobLane('appointments.calendar_sync')).toBe('bulk');
    expect(jobLane('appointments.service_links')).toBe('bulk');
  });

  it('runs the closing-date tasks on the timers lane (v1.3-i)', () => {
    expect(jobLane('deals.closing_reminders')).toBe('timers');
    expect(jobLane('inbox.assignment_alert')).toBe('timers');
    expect(jobLane('api_keys.expiry_reminders')).toBe('timers');
  });

  it('copies a frozen segment on the bulk lane (v3.1-b)', () => {
    expect(jobLane('audience.freeze_segment')).toBe('bulk');
  });

  describe('WhatsApp calling (v2.0-a)', () => {
    afterEach(() => vi.unstubAllEnvs());
    const callDelivery = (value: Record<string, unknown>) => ({ entry: [{ id: 'waba', changes: [{ field: 'calls', value }] }] });
    const meta = { phone_number_id: '1001' };
    const callValue = { metadata: meta, calls: [{ id: 'wacid.A', from: '9199', event: 'connect' }], statuses: [{ id: 'wacid.A', status: 'ACCEPTED' }] };

    it('runs the ringing sweep on the timers lane', () => {
      expect(jobLane('whatsapp.calls_sweep')).toBe('timers');
    });

    it('leaves a calls delivery unkeyed while the switch is off, and keys it by call id when on', () => {
      vi.stubEnv('WHATSAPP_CALLING_ENABLED', '');
      expect(webhookLaneKey(callDelivery(callValue))).toBeNull();
      vi.stubEnv('WHATSAPP_CALLING_ENABLED', 'TRUE');
      expect(webhookLaneKey(callDelivery(callValue))).toBeNull();
      vi.stubEnv('WHATSAPP_CALLING_ENABLED', 'true');
      expect(webhookLaneKey(callDelivery(callValue))).toBe('wacall:1001:wacid.A');
      expect(webhookLaneKey(callDelivery({ metadata: meta, calls: [{ id: 'wacid.A' }, { id: 'wacid.B' }] }))).toBeNull();
      expect(webhookLaneKey(callDelivery({ metadata: meta, calls: [{ id: 7 }] }))).toBeNull();
    });

    it('keys message deliveries the same with the switch on or off', () => {
      const delivery = { entry: [{ id: 'waba', changes: [{ field: 'messages', value: { metadata: meta, messages: [{ from: '9199' }], statuses: [{ recipient_id: '9199' }] } }] }] };
      for (const value of ['', 'true']) {
        vi.stubEnv('WHATSAPP_CALLING_ENABLED', value);
        expect(webhookLaneKey(delivery)).toBe('wa:1001:9199');
      }
    });
  });
});
