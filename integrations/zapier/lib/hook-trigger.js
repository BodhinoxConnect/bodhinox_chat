'use strict';

const { call, callData } = require('./http');
const samples = require('./samples.json');
const { verify } = require('./signature');

/**
 * A delivery as Zapier shows it: the event's own fields beside the envelope's, and the event's own win (an order's
 * `occurred_at` is the order's time; the envelope's is always `event_occurred_at`). Only `id` is the delivery's, for deduping.
 */
const flatten = ({ id, event, occurred_at, channel, data }) =>
  ({ event, occurred_at, event_occurred_at: occurred_at, ...(channel && { channel }), ...data, id });

/** The header by any spelling: Zapier's documentation does not promise whether it adds its `Http-` prefix. */
const signatureHeader = (headers = {}) => {
  const name = Object.keys(headers).find((key) => /^(http-)?x-wacrm-signature$/i.test(key));
  return name && headers[name];
};

/**
 * False only for a delivery that is signed wrongly. One without a readable signature is accepted: the hook address itself
 * is a secret between Zapier and Bodhinox Connect. Its age is not checked: Zapier has answered 200 before this runs from
 * its own queue, so dropping a late one would lose it. Zapier dedupes on `id`, which stops a replay.
 */
const isGenuine = (bundle) => {
  const header = signatureHeader(bundle.rawRequest && bundle.rawRequest.headers);
  const secret = bundle.subscribeData && bundle.subscribeData.secret;
  const content = bundle.rawRequest && bundle.rawRequest.content;
  return !header || !secret || !content || verify(secret, header, content, undefined, Infinity);
};

const channelsField = {
  key: 'channels',
  label: 'Channels',
  list: true,
  choices: { whatsapp: 'WhatsApp', instagram: 'Instagram' },
  helpText: 'Which conversations start the Zap. Leave empty for WhatsApp only.',
};

const hookTrigger = ({ key, noun, label, description, event, channels }) => {
  const sample = flatten(samples[event]);
  return {
    key,
    noun,
    display: { label, description },
    operation: {
      type: 'hook',
      inputFields: channels ? [channelsField] : [],
      performSubscribe: async (z, bundle) => {
        const chosen = channels ? bundle.inputData.channels || [] : [];
        const { id, secret } = await callData(z, 'POST', '/webhooks', {
          url: bundle.targetUrl,
          events: [event],
          ...(chosen.length && { channels: chosen }),
        });
        return { id, secret }; // kept by Zapier as bundle.subscribeData
      },
      performUnsubscribe: async (z, bundle) => {
        await call(z, 'DELETE', `/webhooks/${encodeURIComponent(bundle.subscribeData.id)}`, { allowStatuses: [404] }); // 404: already gone
        return {};
      },
      perform: (z, bundle) => (isGenuine(bundle) ? [flatten(bundle.cleanedRequest)] : []),
      // "Test trigger" in the editor: the API's fake delivery, or the same one kept here when the API does not give it.
      performList: async (z) => {
        const response = await call(z, 'GET', `/webhooks/samples/${event}`, { allowStatuses: [404] });
        return [response.status === 200 ? flatten(response.data.data) : sample];
      },
      sample,
    },
  };
};

module.exports = { hookTrigger };
