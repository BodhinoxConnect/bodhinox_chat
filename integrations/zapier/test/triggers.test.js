'use strict';

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { App, api, nock, run, bundle, operations } = require('./helpers');
const samples = require('../lib/samples.json');

afterEach(() => { assert.deepEqual(nock.pendingMocks(), []); nock.cleanAll(); });

const key = (event) => event.replace('.', '_');
const TARGET = 'https://hooks.zapier.com/hooks/standard/1/abc/';
const SECRET = 'test-secret-only';
const signed = (envelope, { secret = SECRET, at = Math.floor(Date.now() / 1000), header = 'Http-X-Wacrm-Signature' } = {}) => {
  const content = JSON.stringify(envelope);
  const v1 = createHmac('sha256', secret).update(`${at}.${content}`).digest('hex');
  return bundle({
    subscribeData: { id: 'w1', secret: SECRET },
    cleanedRequest: envelope,
    rawRequest: { method: 'POST', content, headers: { 'Content-Type': 'application/json', [header]: `t=${at},v1=${v1}` } },
  });
};

test('offers exactly the shared list of events', () => {
  const visible = Object.values(App.triggers).filter((t) => !t.display.hidden).map((t) => t.key);
  assert.deepEqual(visible, operations.triggers.map((t) => key(t.event)));
  assert.deepEqual(Object.keys(samples), operations.triggers.map((t) => t.event));
});

for (const { event, channels } of operations.triggers) {
  const { operation } = App.triggers[key(event)];
  const envelope = samples[event];

  test(`${event}: subscribes, delivers, samples and unsubscribes`, async () => {
    api().post('/api/v1/webhooks', { url: TARGET, events: [event] }).reply(201, { data: { id: 'w1', secret: SECRET, url: TARGET } });
    assert.deepEqual(await run(operation.performSubscribe, bundle({ targetUrl: TARGET })), { id: 'w1', secret: SECRET });

    const [item, ...rest] = await run(operation.perform, signed(envelope));
    assert.deepEqual(rest, []);
    assert.equal(item.id, envelope.id);
    for (const [field, value] of Object.entries(envelope.data)) assert.deepEqual(item[field], value);

    api().get(`/api/v1/webhooks/samples/${event}`).reply(200, { data: { ...envelope, id: 'from-api' } });
    assert.equal((await run(operation.performList, bundle()))[0].id, 'from-api');
    api().get(`/api/v1/webhooks/samples/${event}`).reply(404, { error: { code: 'not_found', message: 'Unknown webhook event' } });
    assert.deepEqual(await run(operation.performList, bundle()), [operation.sample]);

    for (const status of [200, 404]) {
      api().delete('/api/v1/webhooks/w1').reply(status, status === 200 ? { data: { id: 'w1', deleted: true } } : { error: { code: 'not_found', message: 'Webhook not found' } });
      await run(operation.performUnsubscribe, bundle({ subscribeData: { id: 'w1', secret: SECRET } }));
    }
  });

  test(`${event}: ${channels ? 'passes the chosen channels on' : 'has no channel choice'}`, async () => {
    assert.equal(operation.inputFields.length, channels ? 1 : 0);
    if (!channels) return;
    api().post('/api/v1/webhooks', { url: TARGET, events: [event], channels: ['instagram'] }).reply(201, { data: { id: 'w1', secret: SECRET } });
    await run(operation.performSubscribe, bundle({ targetUrl: TARGET, inputData: { channels: ['instagram'] } }));
  });
}

test('drops a delivery that is signed wrongly, whatever the header is called', async () => {
  const { perform } = App.triggers.message_received.operation;
  const envelope = samples['message.received'];
  for (const header of ['X-Wacrm-Signature', 'Http-X-Wacrm-Signature', 'x-wacrm-signature', 'http-x-wacrm-signature']) {
    assert.equal((await run(perform, signed(envelope, { header }))).length, 1, header);
    assert.deepEqual(await run(perform, signed(envelope, { header, secret: 'other' })), [], header);
  }
  // Zapier may run this long after it accepted the delivery: a late one still counts, if signed rightly.
  const at = Math.floor(Date.now() / 1000) - 3600;
  assert.equal((await run(perform, signed(envelope, { at }))).length, 1);
  assert.deepEqual(await run(perform, signed(envelope, { at, secret: 'other' })), []);
  // No readable signature: accepted, the address is the secret.
  assert.equal((await run(perform, bundle({ cleanedRequest: envelope }))).length, 1);
});

test("the event's own time wins over the delivery's, which keeps its own name", async () => {
  const envelope = samples['order.paid'];
  const [item] = await run(App.triggers.order_paid.operation.perform, signed({
    ...envelope, id: 'd1', occurred_at: '2027-01-01T00:05:00.000Z', data: { ...envelope.data, id: 'o1', occurred_at: '2027-01-01T00:00:00.000Z' },
  }));
  assert.deepEqual([item.id, item.event, item.occurred_at, item.event_occurred_at],
    ['d1', 'order.paid', '2027-01-01T00:00:00.000Z', '2027-01-01T00:05:00.000Z']);
});

test('a refused subscription shows the reason', async () => {
  api().post('/api/v1/webhooks').reply(400, { error: { code: 'bad_request', message: 'events is not valid' } });
  await assert.rejects(run(App.triggers.deal_created.operation.performSubscribe, bundle({ targetUrl: TARGET })), /events is not valid/);
});

test('dropdowns follow the cursor and stop after the last page', async () => {
  const cases = {
    tag_list: ['/api/v1/tags', {}, { id: '1', name: 'VIP' }, { id: 'VIP', name: 'VIP' }],
    flow_list: ['/api/v1/flows', { status: 'active' }, { id: 'f1', name: 'Welcome' }, { id: 'f1', name: 'Welcome' }],
    template_list: ['/api/v1/templates', { status: 'APPROVED' }, { id: '1', name: 'hello', language: 'en_US' }, { id: 'hello|en_US', name: 'hello (en_US)' }],
  };
  for (const [name, [path, query, row, choice]] of Object.entries(cases)) {
    // The cursor store is Zapier's own service; here it is a variable.
    let stored;
    const page = (n) => run(async (z, b) => {
      z.cursor = { get: async () => stored, set: async (value) => { stored = value; } };
      return App.triggers[name].operation.perform(z, b);
    }, bundle({ meta: { page: n } }));
    api().get(path).query({ ...query, limit: 100 }).reply(200, { data: [row], meta: { next_cursor: 'c2' } });
    assert.deepEqual(await page(0), [choice]);
    api().get(path).query({ ...query, limit: 100, cursor: 'c2' }).reply(200, { data: [row], meta: { next_cursor: null } });
    assert.deepEqual(await page(1), [choice]);
    assert.deepEqual(await page(2), []);
  }
});
