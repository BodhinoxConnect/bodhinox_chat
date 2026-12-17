'use strict';

const { call } = require('../lib/http');
const { sample, outputFields, phoneField } = require('../lib/contact');

module.exports = {
  key: 'find_contact',
  noun: 'Contact',
  display: { label: 'Find Contact by Phone', description: 'Finds a contact by exact phone number.' },
  operation: {
    inputFields: [phoneField],
    perform: async (z, { inputData }) => {
      const response = await call(z, 'POST', '/contacts/lookup', { body: { phone: inputData.phone }, allowStatuses: [404] });
      return response.status === 404 ? [] : [response.data.data];
    },
    sample,
    outputFields,
  },
};
