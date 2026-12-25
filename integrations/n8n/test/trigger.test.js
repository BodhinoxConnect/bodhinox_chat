'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { context } = require('./helpers');
const { BodhinoxConnectTrigger } = require('../dist/nodes/BodhinoxConnect/BodhinoxConnectTrigger.node');

const trigger = new BodhinoxConnectTrigger();
const { checkExists, create, delete: remove } = trigger.webhookMethods.default;
const URL_ = 'https://n8n.test/webhook/1';
const API = 'https://crm.test/api/v1/webhooks';

test('subscribes to one event and keeps the id and the secret', async () => {
  const ctx = context({ parameters: { event: 'order.paid', channels: ['instagram'] }, answers: [[201, { data: { id: 'w1', secret: 's' } }]] });
  assert.equal(await create.call(ctx), true);
  assert.deepEqual(ctx.requests, [['bodhinoxConnectApi', 'POST', API, { url: URL_, events: ['order.paid'] }]]);
  assert.deepEqual(ctx.data, { webhookId: 'w1', secret: 's' });
  const chat = context({ parameters: { event: 'message.received', channels: ['instagram'] }, answers: [[201, { data: { id: 'w1', secret: 's' } }]] });
  await create.call(chat);
  assert.deepEqual(chat.requests[0][3], { url: URL_, events: ['message.received'], channels: ['instagram'] });
});

test('a refused subscription shows the reason and keeps nothing', async () => {
  const ctx = context({ parameters: { event: 'deal.created' }, answers: [[400, { error: { message: 'events is not valid' } }]] });
  await assert.rejects(create.call(ctx), /events is not valid/);
  assert.deepEqual(ctx.data, {});
});

test('knows whether its subscription is still there', async () => {
  const exists = async (row, data = { webhookId: 'w1', secret: 's' }, extra = []) => {
    const ctx = context({ parameters: { event: 'order.paid' }, data, answers: [row, ...extra] });
    return [await checkExists.call(ctx), ctx.data, ctx.requests.map((r) => r[1])];
  };
  const row = (more) => [200, { data: { id: 'w1', url: URL_, events: ['order.paid'], is_active: true, ...more } }];
  assert.deepEqual(await exists(row()), [true, { webhookId: 'w1', secret: 's' }, ['GET']]);
  assert.deepEqual(await exists(row(), {}), [false, {}, []]);
  assert.deepEqual(await exists([404, {}]), [false, {}, ['GET']]);
  for (const changed of [{ url: 'https://old.test' }, { events: ['order.created'] }, { is_active: false }])
    assert.deepEqual(await exists(row(changed), undefined, [[200, { data: {} }]]), [false, {}, ['GET', 'DELETE']]);
  await assert.rejects(exists([500, 'x']), /answered 500/);
});

test('unsubscribes; one already gone counts as done', async () => {
  for (const [status, done] of [[200, true], [404, true], [500, false]]) {
    const ctx = context({ data: { webhookId: 'w1', secret: 's' }, answers: [[status, {}]] });
    assert.equal(await remove.call(ctx), done);
    assert.deepEqual(ctx.requests, [['bodhinoxConnectApi', 'DELETE', `${API}/w1`, undefined]]);
    assert.deepEqual(ctx.data, done ? {} : { webhookId: 'w1', secret: 's' });
  }
});

const deliver = async ({ secret = 's', late = false, lazy = false, drop = false, data = {} } = {}) => {
  const body = { id: 'd1', event: 'order.paid', occurred_at: '2027-01-01T00:00:00.000Z', account_id: 'a1', data: { order_id: 'o1', ...data } };
  const raw = Buffer.from(JSON.stringify(body));
  const request = lazy ? { async readRawBody() { this.rawBody = raw; } } : drop ? {} : { rawBody: raw };
  const t = Math.floor(Date.now() / 1000) - (late ? 3600 : 0);
  const sent = [];
  const response = { status(code) { sent.push(code); return this; }, send() { return this; }, end() { return this; } };
  const result = await trigger.webhook.call(context({
    data: { webhookId: 'w1', secret: 's' },
    more: {
      getRequestObject: () => request, getResponseObject: () => response, getBodyData: () => body,
      getHeaderData: () => ({ 'x-wacrm-signature': `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex')}` }),
    },
  }));
  return { result, sent };
};

test('starts the workflow with the fields of a signed delivery', async () => {
  for (const options of [{}, { lazy: true }]) {
    const { result, sent } = await deliver(options);
    assert.deepEqual(result.workflowData, [[{ json: { order_id: 'o1', id: 'd1', event: 'order.paid', occurred_at: '2027-01-01T00:00:00.000Z', event_occurred_at: '2027-01-01T00:00:00.000Z' } }]]);
    assert.deepEqual(sent, []);
  }
});

test("the event's own time wins over the delivery's, which keeps its own name", async () => {
  const { result } = await deliver({ data: { id: 'o1', occurred_at: '2026-12-31T23:55:00.000Z' } });
  const [[{ json }]] = result.workflowData;
  assert.deepEqual([json.id, json.occurred_at, json.event_occurred_at], ['d1', '2026-12-31T23:55:00.000Z', '2027-01-01T00:00:00.000Z']);
});

test('answers 401 and starts nothing for a delivery it cannot verify', async () => {
  for (const options of [{ secret: 'other' }, { late: true }, { drop: true }]) {
    const { result, sent } = await deliver(options);
    assert.deepEqual(result, { noWebhookResponse: true });
    assert.deepEqual(sent, [401]);
  }
});
