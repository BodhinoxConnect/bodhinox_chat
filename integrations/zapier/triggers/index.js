'use strict';

const { call } = require('../lib/http');
const { hookTrigger } = require('../lib/hook-trigger');

const hooks = [
  ['message_received', 'Message', 'New Message Received', 'Triggers when a contact sends you a message.', 'message.received', true],
  ['conversation_created', 'Conversation', 'New Conversation', 'Triggers when a new conversation opens.', 'conversation.created', true],
  ['conversation_assigned', 'Conversation', 'Conversation Assigned', 'Triggers when a conversation is assigned to a team member.', 'conversation.assigned', true],
  ['conversation_closed', 'Conversation', 'Conversation Closed', 'Triggers when a conversation is closed.', 'conversation.closed', true],
  ['contact_created', 'Contact', 'New Contact', 'Triggers when a contact is created.', 'contact.created'],
  ['contact_tag_added', 'Contact', 'Tag Added to Contact', 'Triggers when a tag is added to a contact.', 'contact.tag_added'],
  ['deal_created', 'Deal', 'New Deal', 'Triggers when a deal is created.', 'deal.created'],
  ['order_created', 'Order', 'New Order', 'Triggers when a store order is received.', 'order.created'],
  ['order_paid', 'Order', 'Order Paid', 'Triggers when a store order is paid.', 'order.paid'],
  ['payment_link_paid', 'Payment Link', 'Payment Link Paid', 'Triggers when a payment link you sent is paid in full.', 'payment_link.paid'],
  ['appointment_booked', 'Appointment', 'Appointment Booked', 'Triggers when an appointment is confirmed.', 'appointment.booked'],
  ['flow_completed', 'Flow', 'Flow Completed', 'Triggers when a chatbot flow finishes, with the answers it collected.', 'flow.completed', true],
  ['form_submitted', 'Form', 'Form Submitted', 'Triggers when a contact submits a form.', 'form.submitted'],
  ['broadcast_completed', 'Broadcast', 'Broadcast Completed', 'Triggers when a broadcast finishes, with its counts.', 'broadcast.completed'],
].map(([key, noun, label, description, event, channels = false]) => hookTrigger({ key, noun, label, description, event, channels }));

/** A hidden trigger that fills a dropdown, one API page at a time. */
const dropdown = (key, noun, path, toChoice, sample) => ({
  key,
  noun,
  display: { label: `List ${noun}s`, description: `Fills the ${noun.toLowerCase()} dropdown.`, hidden: true },
  operation: {
    canPaginate: true,
    perform: async (z, bundle) => {
      const cursor = bundle.meta.page ? await z.cursor.get() : null;
      if (bundle.meta.page && !cursor) return []; // the page before was the last one
      const response = await call(z, 'GET', path, { params: { limit: 100, ...(cursor && { cursor }) } });
      await z.cursor.set(response.data.meta.next_cursor || '');
      return response.data.data.map(toChoice);
    },
    sample,
  },
});

module.exports = [
  ...hooks,
  // The API matches tags by name, so the name is the value.
  dropdown('tag_list', 'Tag', '/tags', ({ name }) => ({ id: name, name }), { id: 'VIP', name: 'VIP' }),
  dropdown('flow_list', 'Flow', '/flows?status=active', ({ id, name }) => ({ id, name }), { id: '00000000-0000-4000-8000-000000000006', name: 'Welcome' }),
  dropdown('template_list', 'Template', '/templates?status=APPROVED',
    ({ name, language }) => ({ id: `${name}|${language || ''}`, name: language ? `${name} (${language})` : name }),
    { id: 'order_update|en_US', name: 'order_update (en_US)' }),
];
