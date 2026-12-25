'use strict';

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { App, KEY, api, nock, run, bundle } = require('./helpers');

afterEach(() => { assert.deepEqual(nock.pendingMocks(), []); nock.cleanAll(); });

test('checks the key with /me and names the connection after the workspace', async () => {
  api().get('/api/v1/me').reply(200, { data: { account: { id: 'a', name: 'Asha Store' }, key: { id: 'k', scopes: [] } } });
  const body = await run(App.authentication.test, bundle());
  assert.equal(body.data.account.name, 'Asha Store'); // what connectionLabel reads
  assert.equal(App.authentication.connectionLabel, '{{data.account.name}}');
  assert.equal(App.authentication.fields[0].type, 'password');
});

test('a refused key is an authentication error that never repeats the key', async () => {
  for (const status of [401, 403]) {
    api().get('/api/v1/me').reply(status, { error: { code: 'unauthorized', message: 'Missing or invalid API key' } });
    await assert.rejects(run(App.authentication.test, bundle()), (error) => {
      assert.match(error.message, /Missing or invalid API key/);
      assert.match(error.message, /AuthenticationFailed/);
      assert.ok(!error.message.includes(KEY));
      return true;
    });
  }
});

test('a rate limit waits as long as the API says', async () => {
  api().get('/api/v1/me').reply(429, { error: { code: 'rate_limited', message: 'Rate limit exceeded' } }, { 'Retry-After': '7' });
  await assert.rejects(run(App.authentication.test, bundle()), (error) => {
    assert.equal(error.name, 'ThrottledError');
    assert.deepEqual(JSON.parse(error.message), { message: 'Rate limit exceeded', delay: 7 });
    return true;
  });
});

test('an error page that is not JSON still gives a plain message', async () => {
  api().get('/api/v1/me').reply(502, '<html>Bad gateway</html>');
  await assert.rejects(run(App.authentication.test, bundle()), /Bodhinox Connect answered 502/);
});
