'use strict';

const { callData } = require('../lib/http');
const { contactIdField, contactPath } = require('../lib/contact');

module.exports = {
  key: 'start_flow',
  noun: 'Flow',
  display: { label: 'Start Flow for Contact', description: "Starts an active flow in the contact's latest conversation." },
  operation: {
    inputFields: [
      contactIdField,
      { key: 'flow_id', label: 'Flow', type: 'string', required: true, dynamic: 'flow_list.id.name', helpText: 'Only active flows are listed.' },
      {
        key: 'idempotency_key',
        label: 'Idempotency Key',
        type: 'string',
        required: false,
        helpText: 'Optional. Starts with the same key count once, for example an order number.',
      },
    ],
    perform: (z, { inputData }) =>
      callData(z, 'POST', contactPath(inputData.contact_id, '/flows'), { flow_id: inputData.flow_id },
        inputData.idempotency_key ? { 'Idempotency-Key': inputData.idempotency_key } : undefined),
    sample: {
      status: 'queued',
      contact_id: '00000000-0000-4000-8000-000000000001',
      flow_id: '00000000-0000-4000-8000-000000000006',
      conversation_id: '00000000-0000-4000-8000-000000000002',
      channel: 'whatsapp',
    },
    outputFields: [
      { key: 'status', label: 'Status' },
      { key: 'contact_id', label: 'Contact ID' },
      { key: 'flow_id', label: 'Flow ID' },
      { key: 'conversation_id', label: 'Conversation ID' },
      { key: 'channel', label: 'Channel' },
    ],
  },
};
