'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { existsSync } = require('node:fs');
const { join } = require('node:path');
const { Tournament } = require('@n8n/tournament');
const { Expression, Workflow } = require('n8n-workflow');
const { context } = require('./helpers');
const manifest = require('../package.json');
const shared = require('../../operations.json');
const { BodhinoxConnectApi } = require('../dist/credentials/BodhinoxConnectApi.credentials');
const module_ = require('../dist/nodes/BodhinoxConnect/BodhinoxConnect.node');
const { BodhinoxConnectTrigger } = require('../dist/nodes/BodhinoxConnect/BodhinoxConnectTrigger.node');

const node = new module_.BodhinoxConnect();
const options = node.description.properties.filter((p) => p.name === 'operation').flatMap((p) => p.options);
const requestOf = (key) => options.find((o) => o.value === key).routing.request;

/** n8n's `=text {{js}}` values, worked out the way n8n does for these simple ones. */
const evaluate = (value, scope) => {
  if (Array.isArray(value)) return value.map((v) => evaluate(v, scope));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, evaluate(v, scope)]));
  if (typeof value !== 'string' || value[0] !== '=') return value;
  const run = (code) => new Function(...Object.keys(scope), `return (${code})`)(...Object.values(scope));
  const whole = /^=\{\{((?:(?!\}\}).)*)\}\}$/.exec(value);
  return whole ? run(whole[1]) : value.slice(1).replace(/\{\{(.*?)\}\}/g, (_m, code) => run(code));
};
const bodyOf = (key, $parameter) => JSON.parse(JSON.stringify(evaluate(requestOf(key).body, { $parameter })));

test('package.json points at files that are built', () => {
  for (const file of [...manifest.n8n.nodes, ...manifest.n8n.credentials, 'dist/nodes/BodhinoxConnect/bodhinox.svg'])
    assert.ok(existsSync(join(__dirname, '..', file)), file);
  assert.ok(manifest.keywords.includes('n8n-community-node-package'));
});

test('the credential hides the key, sends it as a Bearer token and checks it with /me', async () => {
  const credential = new BodhinoxConnectApi();
  assert.equal(credential.properties.find((p) => p.name === 'apiKey').typeOptions.password, true);
  const $credentials = { apiKey: 'k', baseUrl: 'https://crm.test//' };
  assert.deepEqual((await credential.authenticate($credentials, { url: '/me', headers: { a: '1' } })).headers, { a: '1', Authorization: 'Bearer k' });
  assert.equal(evaluate(credential.test.request.baseURL, { $credentials }) + credential.test.request.url, 'https://crm.test/api/v1/me');
  assert.equal(evaluate(node.description.requestDefaults.baseURL, { $credentials }), 'https://crm.test/api/v1');
});

test('never sends the key to an address that is not https', async () => {
  for (const baseUrl of ['http://crm.test', 'crm.test', '', undefined, ' http://x/?https://'])
    await assert.rejects(new BodhinoxConnectApi().authenticate({ apiKey: 'k', baseUrl }, { url: '/me' }), /must start with https/, String(baseUrl));
});

test('offers exactly the shared actions, with their method and path', () => {
  const key = (a, b) => a[0].localeCompare(b[0]);
  assert.deepEqual(
    options.map((o) => [o.value, o.name, requestOf(o.value).method, evaluate(requestOf(o.value).url, { $parameter: { contactId: 'ID' } })]).sort(key),
    shared.actions.map((a) => [a.key, a.label, a.method, a.path.replace('{id}', 'ID')]).sort(key));
  assert.equal(evaluate(requestOf('add_tags').url, { $parameter: { contactId: '../webhooks?' } }), '/contacts/..%2Fwebhooks%3F/tags');
});

test('offers exactly the shared events, with channels where they apply', () => {
  const [event, channels] = new BodhinoxConnectTrigger().description.properties;
  assert.deepEqual(event.options.map((o) => o.value).sort(), shared.triggers.map((t) => t.event).sort());
  assert.deepEqual([...channels.displayOptions.show.event].sort(), shared.triggers.filter((t) => t.channels).map((t) => t.event).sort());
});

test('builds the bodies the API expects', () => {
  assert.deepEqual(bodyOf('send_message', { to: '+1', text: 'Hi' }), { to: '+1', type: 'text', text: 'Hi' });
  assert.deepEqual(bodyOf('send_template', { to: '+1', template: 'order|en_US' }), { to: '+1', type: 'template', template: { name: 'order', language: 'en_US' } });
  assert.deepEqual(bodyOf('send_template', { to: '+1', template: 'order|' }).template, { name: 'order' });
  assert.deepEqual(bodyOf('create_contact', { phone: '+1', name: 'Asha', email: '', company: '' }), { phone: '+1', name: 'Asha' });
  for (const key of ['add_tags', 'remove_tags']) {
    assert.deepEqual(bodyOf(key, { tags: ['VIP', 'Lead'] }), { tags: ['VIP', 'Lead'] });
    assert.deepEqual(bodyOf(key, { tags: 'VIP' }), { tags: ['VIP'] });
  }
  assert.deepEqual(bodyOf('start_flow', { flowId: 'f1' }), { flow_id: 'f1' });
  assert.deepEqual(bodyOf('find_contact', { phone: '+1' }), { phone: '+1' });
});

test('sends numbers from an expression as text', async () => {
  assert.deepEqual(bodyOf('send_message', { to: 15550100000, text: 42 }), { to: '15550100000', type: 'text', text: '42' });
  assert.equal(bodyOf('send_template', { to: 15550100000, template: 'order|' }).to, '15550100000');
  assert.deepEqual(bodyOf('create_contact', { phone: 15550100000, name: 7 }), { phone: '15550100000', name: '7' });
  assert.deepEqual(bodyOf('find_contact', { phone: 15550100000 }), { phone: '15550100000' });
  assert.deepEqual(bodyOf('add_tags', { tags: [2027] }), { tags: ['2027'] });
  const there = context({ parameters: { company: 7 }, answers: [[200, { data: { id: 'c1' } }]] });
  await module_.updateExisting.call(there, [], { statusCode: 200, body: { data: { id: 'c1' } } });
  assert.deepEqual(there.requests[0][3], { company: '7' });
});

// n8n registers its expression evaluator when it starts; since n8n-workflow 3.7 the library has none of its own.
Expression.registerLegacyEvaluator(Tournament);

test('fills the template values as text, with an expression in one item worked out by n8n itself', async () => {
  const sendTemplate = options.find((o) => o.value === 'send_template').routing;
  assert.deepEqual(sendTemplate.send.preSend, [module_.addTemplateValues]);
  const fill = async (templateValues) => {
    const parameters = { templateValues };
    const workflow = new Workflow({
      nodes: [{ id: '1', name: 'Send', type: 'x', typeVersion: 1, position: [0, 0], parameters }], connections: {}, active: false,
      nodeTypes: { getByNameAndVersion: () => ({ description: { properties: [] } }) },
    });
    // As getNodeParameter does in n8n: the expression engine is given the stored value, so it reads every item.
    const resolve = (value) => workflow.expression.getParameterValue(value, null, 0, 0, 'Send', [{ json: { order: 1042 } }], 'manual', {});
    const request = { url: '/messages', body: { to: '+1', type: 'template', template: { name: 'order' } } };
    const sent = await module_.addTemplateValues.call({ getNodeParameter: (name) => resolve(parameters[name]) }, request);
    assert.deepEqual([sent.url, sent.body.to, sent.body.template.name], ['/messages', '+1', 'order']);
    return sent.body.template.params;
  };
  assert.deepEqual(await fill(['Asha', 12.5, '={{ $json.order }}', 'No. {{ 1 }}']), ['Asha', '12.5', '1042', 'No. {{ 1 }}']);
  assert.deepEqual(await fill('={{ [$json.order, null] }}'), ['1042', '']);
  assert.deepEqual(await fill([]), []);
});

test('updates a contact that was there, and only then', async () => {
  const run = (ctx, statusCode) => module_.updateExisting.call(ctx, [], { statusCode, body: { data: { id: 'c1', name: 'Old' } } });
  const made = context({ parameters: { name: 'Asha' } });
  assert.deepEqual(await run(made, 201), [{ json: { id: 'c1', name: 'Old' } }]);
  assert.deepEqual(await run(context(), 200), [{ json: { id: 'c1', name: 'Old' } }]);
  assert.deepEqual(made.requests, []);
  const there = context({ parameters: { name: 'Asha', email: '' }, answers: [[200, { data: { id: 'c1', name: 'Asha' } }]] });
  assert.deepEqual(await run(there, 200), [{ json: { id: 'c1', name: 'Asha' } }]);
  assert.deepEqual(there.requests, [['bodhinoxConnectApi', 'PATCH', 'https://crm.test/api/v1/contacts/c1', { name: 'Asha' }]]);
});

test('an unknown number finds nothing; another error is shown', async () => {
  const find = (statusCode, body) => module_.foundContact.call(context(), [], { statusCode, body });
  assert.deepEqual(await find(200, { data: { id: 'c1' } }), [{ json: { id: 'c1' } }]);
  assert.deepEqual(await find(404, { error: { message: 'Contact not found' } }), []);
  await assert.rejects(find(403, { error: { message: 'Missing scope' } }), /Missing scope/);
  await assert.rejects(find(502, '<html>'), /answered 502/);
});

test('sends an Idempotency-Key only when one is given', async () => {
  const add = (idempotencyKey) => module_.addIdempotencyKey.call(context({ parameters: { idempotencyKey } }), { url: '/x', headers: { a: '1' } });
  assert.deepEqual((await add('order-1')).headers, { a: '1', 'Idempotency-Key': 'order-1' });
  assert.deepEqual((await add('')).headers, { a: '1' });
});

test('dropdowns read every page', async () => {
  const { getTags, getFlows, getTemplates } = node.methods.loadOptions;
  const tags = context({ answers: [[200, { data: [{ id: '1', name: 'VIP' }], meta: { next_cursor: 'c2' } }], [200, { data: [{ id: '2', name: 'Lead' }], meta: { next_cursor: null } }]] });
  assert.deepEqual(await getTags.call(tags), [{ name: 'VIP', value: 'VIP' }, { name: 'Lead', value: 'Lead' }]);
  assert.deepEqual(tags.requests.map((r) => r[3]), [{ limit: 100 }, { limit: 100, cursor: 'c2' }]);
  const flows = context({ answers: [[200, { data: [{ id: 'f1', name: 'Welcome' }], meta: { next_cursor: null } }]] });
  assert.deepEqual(await getFlows.call(flows), [{ name: 'Welcome', value: 'f1' }]);
  const templates = context({ answers: [[200, { data: [{ name: 'hello', language: 'en_US' }, { name: 'bye', language: null }], meta: { next_cursor: null } }]] });
  assert.deepEqual(await getTemplates.call(templates), [{ name: 'hello (en_US)', value: 'hello|en_US' }, { name: 'bye', value: 'bye|' }]);
  assert.deepEqual([flows.requests[0][3].status, templates.requests[0][3].status], ['active', 'APPROVED']);
});
