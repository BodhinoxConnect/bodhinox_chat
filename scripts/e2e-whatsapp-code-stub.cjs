// Browser tests only (scripts/e2e-server.cjs loads it): sign-in codes on WhatsApp (v1.4-r) never reach Meta. A send
// from the made-up system number is answered here and kept in a file that e2e/mfa-whatsapp.spec.ts reads. So is one voice
// note, ten silent minutes, that e2e/inbox-composer-tools.spec.ts plays through the app's own media route.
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
globalThis.fetch = async (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url === NOTE) return note(new Headers(init?.headers).get('range'));
  if (/^https:\/\/graph\.facebook\.com\/v[\d.]+\/composertools-sound$/.test(url)) return Response.json({ url: NOTE, mime_type: 'audio/wav' });
  if (!/^https:\/\/graph\.facebook\.com\/v[\d.]+\/100000000000001\/messages$/.test(url)) return real(input, init);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${init.body}\n`);
  return Response.json({ messages: [{ id: 'wamid.e2e', message_status: 'accepted' }] });
};
