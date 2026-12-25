'use strict';

const platformVersion = require('zapier-platform-core').version;
const { version } = require('./package.json');
const authentication = require('./authentication');
const { addAuthHeader, handleErrors } = require('./lib/http');

const byKey = (items) => Object.fromEntries(items.map((item) => [item.key, item]));

module.exports = {
  version,
  platformVersion,
  authentication,
  // lib/http.js turns every refused request into an error itself, so the platform's own checks are off.
  flags: { skipThrowForStatus: true, throwForThrottlingEarly: false },
  beforeRequest: [addAuthHeader],
  afterResponse: [handleErrors],
  triggers: byKey(require('./triggers')),
  creates: byKey([
    require('./creates/send_message'),
    require('./creates/send_template'),
    require('./creates/create_contact'),
    require('./creates/add_tags'),
    require('./creates/remove_tags'),
    require('./creates/start_flow'),
  ]),
  searches: byKey([require('./searches/find_contact')]),
  searchOrCreates: {
    find_contact: {
      key: 'find_contact',
      display: { label: 'Find or Create Contact', description: 'Finds a contact by phone number, or creates it.' },
      search: 'find_contact',
      create: 'create_contact',
    },
  },
};
