'use strict';

const { call, callData } = require('../lib/http');
const { sample, outputFields, phoneField, contactPath } = require('../lib/contact');

module.exports = {
  key: 'create_contact',
  noun: 'Contact',
  display: { label: 'Create or Update Contact', description: 'Creates a contact, or updates the one with this phone number.' },
  operation: {
    inputFields: [
      phoneField,
      { key: 'name', label: 'Name', type: 'string' },
      { key: 'email', label: 'Email', type: 'string' },
      { key: 'company', label: 'Company', type: 'string' },
    ],
    perform: async (z, { inputData }) => {
      const details = Object.fromEntries(['name', 'email', 'company'].filter((key) => inputData[key]).map((key) => [key, inputData[key]]));
      const response = await call(z, 'POST', '/contacts', { body: { phone: inputData.phone, ...details } });
      const contact = response.data.data;
      // 200: the number was already a contact, which the API answers unchanged.
      if (response.status !== 200 || !Object.keys(details).length) return contact;
      return callData(z, 'PATCH', contactPath(contact.id), details);
    },
    sample,
    outputFields,
  },
};
