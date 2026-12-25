'use strict';

const { callData } = require('../lib/http');
const { toField, sample, outputFields } = require('../lib/message');

module.exports = {
  key: 'send_message',
  noun: 'Message',
  display: { label: 'Send WhatsApp Message', description: 'Sends a text message to a contact who wrote to you in the last 24 hours.' },
  operation: {
    inputFields: [
      toField,
      {
        key: 'text',
        label: 'Message',
        type: 'text',
        required: true,
        helpText: "WhatsApp delivers free text only within 24 hours of the contact's last message. Later, use **Send WhatsApp Template Message**.",
      },
    ],
    perform: (z, { inputData }) => callData(z, 'POST', '/messages', { to: inputData.to, type: 'text', text: inputData.text }),
    sample,
    outputFields,
  },
};
