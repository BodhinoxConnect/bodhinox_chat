// Browser tests only (scripts/e2e-server.cjs loads it): sign-in codes on WhatsApp (v1.4-r) never reach Meta. A send
// from the made-up system number is answered here and kept in a file that e2e/mfa-whatsapp.spec.ts reads.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const file = path.join(os.tmpdir(), 'bodhinox-e2e', 'whatsapp-codes.jsonl');
const real = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!/^https:\/\/graph\.facebook\.com\/v[\d.]+\/100000000000001\/messages$/.test(url)) return real(input, init);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${init.body}\n`);
  return Response.json({ messages: [{ id: 'wamid.e2e', message_status: 'accepted' }] });
};
