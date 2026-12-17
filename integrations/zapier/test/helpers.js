'use strict';

const nock = require('nock');
const zapier = require('zapier-platform-core');
const App = require('..');

nock.disableNetConnect();

const KEY = 'test-key-only';

module.exports = {
  App,
  KEY,
  nock,
  /** The API, answering only requests that carry the key. */
  api: () => nock('https://app.bodhinoxconnect.in', { reqheaders: { authorization: `Bearer ${KEY}` } }),
  run: zapier.createAppTester(App),
  bundle: (more = {}) => ({ authData: { apiKey: KEY }, inputData: {}, ...more }),
  operations: require('../../operations.json'),
};
