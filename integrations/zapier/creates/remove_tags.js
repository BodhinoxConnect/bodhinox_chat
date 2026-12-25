'use strict';

const { callData } = require('../lib/http');
const { sample, outputFields, contactIdField, tagsField, contactPath } = require('../lib/contact');

module.exports = {
  key: 'remove_tags',
  noun: 'Contact',
  display: { label: 'Remove Tags From Contact', description: "Removes tags and keeps the contact's other tags." },
  operation: {
    inputFields: [contactIdField, tagsField('Pick tags or type names. A tag the contact does not carry is ignored.')],
    perform: (z, { inputData }) => callData(z, 'DELETE', contactPath(inputData.contact_id, '/tags'), { tags: inputData.tags }),
    sample,
    outputFields,
  },
};
