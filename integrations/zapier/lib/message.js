'use strict';

module.exports = {
  toField: {
    key: 'to',
    label: 'To',
    type: 'string',
    required: true,
    placeholder: '+15550100000',
    helpText: "The contact's WhatsApp number with `+` and the country code. A new number becomes a contact.",
  },
  sample: {
    message_id: '00000000-0000-4000-8000-000000000030',
    whatsapp_message_id: 'wamid.SAMPLE',
    conversation_id: '00000000-0000-4000-8000-000000000002',
    contact_id: '00000000-0000-4000-8000-000000000001',
    contact_created: false,
  },
  outputFields: [
    { key: 'message_id', label: 'Message ID' },
    { key: 'whatsapp_message_id', label: 'WhatsApp Message ID' },
    { key: 'conversation_id', label: 'Conversation ID' },
    { key: 'contact_id', label: 'Contact ID' },
    { key: 'contact_created', label: 'Contact Created', type: 'boolean' },
  ],
};
