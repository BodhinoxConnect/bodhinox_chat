'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { verify } = require('../lib/signature');

const body = '{"id":"1","name":"आशा"}';
const sign = (t) => `t=${t},v1=${createHmac('sha256', 's3cret').update(`${t}.${body}`).digest('hex')}`;

test('accepts a right signature, with a text or a byte body', () => {
  assert.equal(verify('s3cret', sign(1000), body, 1000), true);
  assert.equal(verify('s3cret', sign(1000), Buffer.from(body), 1299), true);
});

test('refuses anything else', () => {
  const good = sign(1000);
  for (const [name, args] of Object.entries({
    'another secret': ['other', good, body, 1000],
    'no secret': ['', good, body, 1000],
    'a changed body': ['s3cret', good, `${body} `, 1000],
    'a changed time': ['s3cret', good.replace('t=1000', 't=1001'), body, 1000],
    'an old one': ['s3cret', good, body, 1301],
    'one from the future': ['s3cret', good, body, 699],
    'bad hex': ['s3cret', good.replace(/.$/, 'z'), body, 1000],
    'a short signature': ['s3cret', good.slice(0, -2), body, 1000],
    'a malformed header': ['s3cret', 'v1=abc', body, 1000],
    'no header': ['s3cret', undefined, body, 1000],
  })) assert.equal(verify(...args), false, name);
});
