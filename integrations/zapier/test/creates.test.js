'use strict';

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { App, api, nock, run, bundle, operations } = require('./helpers');

afterEach(() => { assert.deepEqual(nock.pendingMocks(), []); nock.cleanAll(); });

const ID = '00000000-0000-4000-8000-000000000001';
const perform = (key, inputData) => run((App.creates[key] || App.searches[key]).operation.perform, bundle({ inputData }));

test('offers exactly the shared list of actions', () => {
  assert.deepEqual([...Object.values(App.creates), ...Object.values(App.searches)].map(({ key, display }) => [key, display.label]),
    operations.actions.map(({ key, label }) => [key, label]));
});

test('sends a text message once, also when the answer is an error', async () => {
  api().post('/api/v1/messages', { to: '+15550100000', type: 'text', text: 'Hi' }).reply(201, { data: { message_id: 'm1' } });
  assert.deepEqual(await perform('send_message', { to: '+15550100000', text: 'Hi' }), { message_id: 'm1' });
  // Answered once only: a second request would fail with another error.
  api().post('/api/v1/messages').reply(502, { error: { code: 'meta_error', message: 'WhatsApp did not accept it' } });
  await assert.rejects(perform('send_message', { to: '+15550100000', text: 'Hi' }), /WhatsApp did not accept it/);
});

test('sends a template by name and language, with its values in order', async () => {
  const expect = (template) => api().post('/api/v1/messages', { to: '+15550100000', type: 'template', template }).reply(201, { data: { message_id: 'm1' } });
  expect({ name: 'order_update', language: 'en_US', params: ['A1', 'today'] });
  await perform('send_template', { to: '+15550100000', template: 'order_update|en_US', params: ['A1', 'today'] });
  for (const template of ['order_update|', 'order_update']) {
    expect({ name: 'order_update', params: [] });
    await perform('send_template', { to: '+15550100000', template });
  }
});

test('creates a contact, and updates one that was there', async () => {
  const body = { phone: '+15550100000', name: 'Asha' };
  api().post('/api/v1/contacts', body).reply(201, { data: { id: ID, name: 'Asha' } });
  assert.deepEqual(await perform('create_contact', { ...body, email: '' }), { id: ID, name: 'Asha' });
  api().post('/api/v1/contacts', body).reply(200, { data: { id: ID, name: 'Old' } });
  api().patch(`/api/v1/contacts/${ID}`, { name: 'Asha' }).reply(200, { data: { id: ID, name: 'Asha' } });
  assert.deepEqual(await perform('create_contact', body), { id: ID, name: 'Asha' });
  api().post('/api/v1/contacts', { phone: '+15550100000' }).reply(200, { data: { id: ID, name: 'Old' } });
  assert.deepEqual(await perform('create_contact', { phone: '+15550100000' }), { id: ID, name: 'Old' });
});

test('adds and removes tags; the names travel in the body of the DELETE too', async () => {
  api().post(`/api/v1/contacts/${ID}/tags`, { tags: ['VIP', 'Lead'] }).reply(200, { data: { id: ID } });
  await perform('add_tags', { contact_id: ID, tags: ['VIP', 'Lead'] });
  api().delete(`/api/v1/contacts/${ID}/tags`, { tags: ['VIP'] }).matchHeader('content-type', /json/).reply(200, { data: { id: ID } });
  await perform('remove_tags', { contact_id: ID, tags: ['VIP'] });
});

test('an id cannot change the address', async () => {
  api().post('/api/v1/contacts/..%2Fwebhooks%3F/tags').reply(404, { error: { code: 'not_found', message: 'Contact not found' } });
  await assert.rejects(perform('add_tags', { contact_id: '../webhooks?', tags: ['VIP'] }), /Contact not found/);
});

test('starts a flow, with an Idempotency-Key only when one is given', async () => {
  const keys = [];
  const flows = () => api().post(`/api/v1/contacts/${ID}/flows`, { flow_id: 'f1' }).reply(202, function reply() {
    keys.push(this.req.headers['idempotency-key']);
    return { data: { status: 'queued' } };
  });
  flows();
  await perform('start_flow', { contact_id: ID, flow_id: 'f1', idempotency_key: 'order-1' });
  flows();
  await perform('start_flow', { contact_id: ID, flow_id: 'f1' });
  assert.deepEqual(keys.map(String), ['order-1', 'undefined']);
});

test('finds a contact by phone, and nothing for an unknown number', async () => {
  api().post('/api/v1/contacts/lookup', { phone: '+15550100000' }).reply(200, { data: { id: ID } });
  assert.deepEqual(await perform('find_contact', { phone: '+15550100000' }), [{ id: ID }]);
  api().post('/api/v1/contacts/lookup').reply(404, { error: { code: 'not_found', message: 'Contact not found' } });
  assert.deepEqual(await perform('find_contact', { phone: '+15550100001' }), []);
});
