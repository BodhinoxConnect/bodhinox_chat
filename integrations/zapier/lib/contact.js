'use strict';

const sample = {
  id: '00000000-0000-4000-8000-000000000001',
  phone: '+15550100000',
  name: 'Asha Example',
  email: 'asha@example.com',
  company: 'Example Store',
  avatar_url: null,
  tags: [{ id: '00000000-0000-4000-8000-000000000013', name: 'VIP', color: '#3b82f6' }],
  created_at: '2027-01-01T00:00:00.000Z',
  updated_at: '2027-01-01T00:00:00.000Z',
};

const outputFields = [
  { key: 'id', label: 'Contact ID' },
  { key: 'phone', label: 'Phone' },
  { key: 'name', label: 'Name' },
  { key: 'email', label: 'Email' },
  { key: 'company', label: 'Company' },
  { key: 'tags[]name', label: 'Tags' },
  { key: 'created_at', label: 'Created At', type: 'datetime' },
  { key: 'updated_at', label: 'Updated At', type: 'datetime' },
];

const phoneField = {
  key: 'phone',
  label: 'Phone',
  type: 'string',
  required: true,
  placeholder: '+15550100000',
  helpText: 'With `+` and the country code.',
};

const contactIdField = {
  key: 'contact_id',
  label: 'Contact ID',
  type: 'string',
  required: true,
  helpText: 'From a trigger or from the step **Find Contact by Phone**.',
};

const tagsField = (helpText) => ({ key: 'tags', label: 'Tags', type: 'string', list: true, required: true, dynamic: 'tag_list.id.name', helpText });

const contactPath = (id, rest = '') => `/contacts/${encodeURIComponent(id)}${rest}`;

module.exports = { sample, outputFields, phoneField, contactIdField, tagsField, contactPath };
