'use strict';

const { callData } = require('../lib/http');
const { sample, outputFields, contactIdField, tagsField, contactPath } = require('../lib/contact');

module.exports = {
  key: 'add_tags',
  noun: 'Contact',
  display: { label: 'Add Tags to Contact', description: "Adds tags and keeps the contact's other tags." },
  operation: {
    inputFields: [contactIdField, tagsField('Pick tags or type names. A tag that does not exist yet is created.')],
    perform: (z, { inputData }) => callData(z, 'POST', contactPath(inputData.contact_id, '/tags'), { tags: inputData.tags }),
    sample,
    outputFields,
  },
};
