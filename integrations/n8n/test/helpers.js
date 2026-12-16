'use strict';

/** A stand-in for n8n's `this`: answers queued responses and records the requests. */
exports.context = ({ answers = [], parameters = {}, data = {}, more = {} } = {}) => {
  const requests = [];
  return {
    requests,
    data,
    getCredentials: async () => ({ apiKey: 'test-key-only', baseUrl: 'https://crm.test/' }),
    getNodeParameter: (name, fallback) => parameters[name] ?? fallback,
    getNodeWebhookUrl: () => 'https://n8n.test/webhook/1',
    getWorkflowStaticData: () => data,
    helpers: {
      async httpRequestWithAuthentication(credential, { method, url, body, qs }) {
        requests.push([credential, method, url, body ?? qs]);
        const [statusCode, answer] = answers.shift() ?? [500, 'unexpected request'];
        return { statusCode, body: answer };
      },
    },
    ...more,
  };
};
