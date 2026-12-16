'use strict';

const { callData } = require('../lib/http');
const { toField, sample, outputFields } = require('../lib/message');

/** A dropdown value is `name|language`. A name typed by hand has no language; the API then uses its default. */
const splitTemplate = (value) => {
  const [, name, language] = /^([^|]*)\|?(.*)$/.exec(String(value));
  return { name, ...(language && { language }) };
};

module.exports = {
  key: 'send_template',
  noun: 'Template Message',
  display: { label: 'Send WhatsApp Template Message', description: 'Sends an approved message template to a phone number.' },
  operation: {
    inputFields: [
      toField,
      { key: 'template', label: 'Template', type: 'string', required: true, dynamic: 'template_list.id.name', helpText: 'Only approved templates are listed.' },
      {
        key: 'params',
        label: 'Template Values',
        type: 'string',
        list: true,
        required: false,
        helpText: "One value for each numbered placeholder in the template's text, in that order.",
      },
    ],
    perform: (z, { inputData }) =>
      callData(z, 'POST', '/messages', {
        to: inputData.to,
        type: 'template',
        template: { ...splitTemplate(inputData.template), params: inputData.params || [] },
      }),
    sample,
    outputFields,
  },
};
