'use strict';

// The hosted app. Only the owner can change it, with `zapier-platform env:set`; a Zapier user never types an address.
const BASE_URL = `${(process.env.BODHINOX_BASE_URL || 'https://app.bodhinoxconnect.in').replace(/\/+$/, '')}/api/v1`;

module.exports = { BASE_URL };
