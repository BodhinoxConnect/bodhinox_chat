'use strict';

const { BASE_URL } = require('./lib/config');

module.exports = {
  type: 'custom',
  fields: [
    {
      key: 'apiKey',
      label: 'API Key',
      type: 'password',
      required: true,
      helpText:
        'In Bodhinox Connect, an admin creates a key in **Settings > API keys** with these scopes: `contacts:read`, `contacts:write`, `messages:send`, `webhooks:manage`, `templates:read`, `flows:read`.',
    },
  ],
  test: { url: `${BASE_URL}/me` },
  connectionLabel: '{{data.account.name}}',
};
