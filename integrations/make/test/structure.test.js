'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readdirSync, readFileSync } = require('node:fs');
const { join } = require('node:path');

const ROOT = join(__dirname, '..', 'app');
const shared = require('../../operations.json');
const files = readdirSync(ROOT, { recursive: true }).map(String).filter((file) => file.endsWith('.json')).map((file) => file.replaceAll('\\', '/'));
const read = (file) => JSON.parse(readFileSync(join(ROOT, file), 'utf8'));
const folder = (name) => files.filter((file) => file.startsWith(`${name}/`)).map(read);
const requests = (part) => [part.communication].flat().filter((request) => request.url);

const base = read('base.json');
const connection = read('connection.json');
const webhook = read('webhook.json');
const modules = folder('modules');
const rpcs = folder('rpcs');

test('every file is JSON and holds nothing that looks like a key', () => {
  assert.equal(files.length, 14);
  for (const file of files) {
    read(file);
    assert.doesNotMatch(readFileSync(join(ROOT, file), 'utf8'), /wacrm_live_|whsec_|Bearer (?!\{\{)/, file);
  }
});

test('the key comes from the connection and stays out of the logs', () => {
  assert.equal(base.headers.authorization, 'Bearer {{connection.apiKey}}');
  assert.match(base.baseUrl, /^https:\/\/[^/]+\/api\/v1$/);
  assert.equal(connection.parameters.find((p) => p.name === 'apiKey').type, 'password');
  assert.equal(connection.communication.url, `${base.baseUrl}/me`);
  for (const part of [base, connection.communication, webhook.attach]) assert.ok(part.log.sanitize.includes('request.headers.authorization'));
  assert.ok(webhook.attach.log.sanitize.includes('response.body.data.secret'));
});

test('every module and list uses the connection and an address under the base', () => {
  for (const part of [...modules, ...rpcs]) {
    assert.equal(part.connection, connection.name, part.name);
    for (const request of requests(part)) assert.match(request.url, /^\/[a-z]/, part.name);
  }
  for (const request of [webhook.attach, webhook.detach]) assert.match(request.url, /^\/webhooks/);
});

test('modules are the shared actions, with their method and path, and one trigger', () => {
  const key = (a, b) => a[0].localeCompare(b[0]);
  const actions = modules.filter((m) => m.type !== 'instant_trigger');
  const path = (url) => url.replace(/\{\{encodeURL\([^)]*\)\}\}/, '{id}');
  assert.deepEqual(actions.map((m) => [m.name, m.label, requests(m)[0].method, path(requests(m)[0].url)]).sort(key),
    shared.actions.map((a) => [a.key, a.label, a.method, a.path]).sort(key));
  assert.deepEqual(modules.filter((m) => m.type === 'instant_trigger').map((m) => m.webhook), [webhook.name]);
});

test('lists read the shared addresses and every page', () => {
  const address = ({ communication: { url, qs } }) => {
    const query = Object.entries(qs).filter(([name]) => name !== 'limit').map((pair) => pair.join('='));
    return url + (query.length ? `?${query}` : '');
  };
  assert.deepEqual(rpcs.map(address).sort(), shared.dropdowns.map((d) => d.path).sort());
  for (const rpc of rpcs) assert.equal(rpc.communication.pagination.qs.cursor, '{{body.meta.next_cursor}}');
  const used = [...JSON.stringify(modules).matchAll(/rpc:\/\/(\w+)/g)].map((match) => match[1]);
  assert.deepEqual([...new Set(used)].sort(), rpcs.map((rpc) => rpc.name).sort());
});

test('the webhook offers the shared events, subscribes to one and removes it by its saved id', () => {
  const { options } = webhook.parameters.find((p) => p.name === 'event');
  assert.deepEqual(options.map((o) => ({ event: o.value, channels: Boolean(o.nested) })), shared.triggers);
  assert.deepEqual([webhook.attach.method, webhook.attach.url, webhook.attach.body.url, webhook.attach.body.events],
    ['POST', '/webhooks', '{{webhook.url}}', ['{{parameters.event}}']]);
  assert.equal(webhook.attach.response.data.id, '{{body.data.id}}');
  assert.deepEqual([webhook.detach.method, webhook.detach.url], ['DELETE', '/webhooks/{{webhook.id}}']);
});

test('a template name without a language does not become the language', () => {
  const { language } = requests(modules.find((m) => m.name === 'send_template'))[0].body.template;
  assert.match(language, /get\(split\(parameters\.template, '\|'\), 2\)/);
  assert.doesNotMatch(language, /last\(/);
});

test('a send that may have gone out stops instead of being run again', () => {
  for (const name of ['send_message', 'send_template', 'start_flow'])
    assert.equal(requests(modules.find((m) => m.name === name))[0].response.error.type, 'RuntimeError', name);
});
