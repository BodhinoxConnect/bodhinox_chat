// Browser tests only (scripts/e2e-server.cjs loads it): sign-in codes on WhatsApp (v1.4-r) never reach Meta. A send
// from the made-up system number is answered here and kept in a file that e2e/mfa-whatsapp.spec.ts reads. So is one voice
// note, ten silent minutes, that e2e/inbox-composer-tools.spec.ts plays through the app's own media route.
// And everything of Facebook Messenger (v2.3-f, e2e/messenger-inbox.spec.ts): the login, the Pages it shares, a Page's webhook fields and a send.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const file = path.join(os.tmpdir(), 'bodhinox-e2e', 'whatsapp-codes.jsonl');
const real = globalThis.fetch;
const NOTE = 'https://lookaside.fbsbx.com/composertools-sound';
/** The note as Meta's file server gives it: whole, or the one part asked for. */
function note(range) {
  const rate = 8000, seconds = 600;
  const wav = Buffer.alloc(44 + rate * seconds, 128);
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + rate * seconds, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate, 28); wav.writeUInt16LE(1, 32); wav.writeUInt16LE(8, 34); wav.write('data', 36); wav.writeUInt32LE(rate * seconds, 40);
  const asked = /^bytes=(\d+)-(\d*)$/.exec(range ?? '');
  if (!asked) return new Response(wav, { headers: { 'Content-Type': 'audio/wav' } });
  const start = Number(asked[1]), end = Math.min(asked[2] ? Number(asked[2]) : Infinity, wav.length - 1);
  return new Response(wav.subarray(start, end + 1), { status: 206, headers: { 'Content-Type': 'audio/wav', 'Content-Range': `bytes ${start}-${end}/${wav.length}` } });
}
/** The webhook fields of each made-up Page, as our app wrote them last. */
const pageFields = new Map();
let sends = 0;
/** Meta for a login code or token that starts with e2e-msgr-. The code is the token; its number is the start of the ids of twelve Pages. */
function messenger(url, method, token) {
  const path = url.pathname.replace(/^\/v[\d.]+\//, ''), [page, what] = path.split('/'), appId = process.env.META_APP_ID;
  if (path === 'oauth/access_token') return Response.json({ access_token: url.searchParams.get('code') });
  if (path === 'debug_token') return Response.json({ data: { is_valid: true, app_id: appId, type: 'SYSTEM_USER', scopes: ['pages_show_list', 'pages_manage_metadata', 'pages_messaging'] } });
  if (path === 'me/accounts') {
    return Response.json({ data: Array.from({ length: 12 }, (_, i) => ({ id: `${token.slice(9)}${String(i + 1).padStart(2, '0')}`, name: `E2E Page ${i + 1}`,
      access_token: 'e2e-msgr-page', tasks: i === 11 ? ['ADVERTISE'] : ['MESSAGING', 'MODERATE'] })) });
  }
  if (what === 'subscribed_apps') {
    if (method === 'GET') return Response.json({ data: pageFields.has(page) ? [{ id: appId, subscribed_fields: pageFields.get(page) }] : [] });
    if (method === 'DELETE') pageFields.delete(page);
    else pageFields.set(page, url.searchParams.get('subscribed_fields').split(','));
    return Response.json({ success: true });
  }
  if (what === 'messages' && method === 'POST') return Response.json({ recipient_id: '0', message_id: `m_e2e_${page}_${++sends}` });
  // Never on to Meta: a call this does not know fails here.
  return Response.json({ error: { code: 1, message: 'e2e: unknown call' } }, { status: 500 });
}
globalThis.fetch = async (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.startsWith('https://graph.facebook.com/')) {
    const asked = new URL(url), token = (new Headers(init?.headers).get('authorization') ?? '').replace(/^Bearer /, '');
    if ([token, asked.searchParams.get('code'), asked.searchParams.get('input_token')].some((one) => one?.startsWith('e2e-msgr-')))
      return messenger(asked, init?.method ?? 'GET', token);
  }
  if (url === NOTE) return note(new Headers(init?.headers).get('range'));
  if (/^https:\/\/graph\.facebook\.com\/v[\d.]+\/composertools-sound$/.test(url)) return Response.json({ url: NOTE, mime_type: 'audio/wav' });
  if (!/^https:\/\/graph\.facebook\.com\/v[\d.]+\/100000000000001\/messages$/.test(url)) return real(input, init);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${init.body}\n`);
  return Response.json({ messages: [{ id: 'wamid.e2e', message_status: 'accepted' }] });
};
