// What POST /api/whatsapp/send checks on the server before a contact card, a sticker or a voice message goes out (A02,
// 244 and 226), while INBOX_WHATSAPP_EXTRAS_ENABLED is on. Nothing here is logged.
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { loadPhoneMask, PHONE_MASKED_MESSAGE } from '@/lib/inbox/masking-apply';
import { whatsappExtrasEnabled } from '@/lib/inbox/whatsapp-extras';
import { isMovingWebpHead } from '@/lib/media/resize-image';
import { getMediaHead } from '@/lib/storage/server';
import { sniffWebchatFile } from '@/lib/webchat/capabilities';
import { parseContactCardInputs, type ContactCard, type ContactCardInput } from './contact-cards';
import { isValidE164, sanitizePhoneForMeta } from './phone-utils';
import { SendMessageError, type SendMessageParams } from './send-message';

/** Meta's limits for a sticker, by whether it moves. */
export const STICKER_MAX_BYTES = { still: 100 * 1024, moving: 500 * 1024 } as const;

/** The checked parts of a send; empty for every other message and while the switch is off. */
export async function extraSendParams(
  member: TenantContext,
  body: { message_type?: unknown; contacts?: unknown; media_url?: unknown; voice?: unknown },
): Promise<Pick<SendMessageParams, 'contactCards' | 'voice'>> {
  if (!whatsappExtrasEnabled()) return {};
  if (body.message_type === 'contacts') return { contactCards: await contactCards(member, body.contacts) };
  if (body.message_type === 'sticker') await checkSticker(member, body.media_url);
  if (body.message_type === 'audio' && body.voice === true && await isVoiceRecording(member, body.media_url)) return { voice: true };
  return {};
}

async function contactCards(member: TenantContext, value: unknown): Promise<ContactCard[]> {
  const inputs = parseContactCardInputs(value);
  if (!inputs) throw new SendMessageError('contacts_invalid',
    'contacts needs 1 to 5 cards: { contact_id }, or { name, phone, company, email } with a name and an international phone number or an email', 400);
  const ids = inputs.flatMap((input) => (input.contact_id === undefined ? [] : [input.contact_id]));
  const saved = ids.length ? await savedContacts(member, ids) : new Map<string, ContactCard>();
  return inputs.map((input: ContactCardInput) => {
    if (input.contact_id === undefined) return input.card;
    const card = saved.get(input.contact_id);
    if (!card) throw new SendMessageError('contact_not_found', 'Contact not found', 404);
    if (!card.phones.length) throw new SendMessageError('contact_no_phone', 'This contact has no phone number to share', 400);
    return card;
  });
}

/** Name and number of the member's saved contacts, read as the member (row-level security), so another workspace's id is not found. */
async function savedContacts(member: TenantContext, ids: string[]): Promise<Map<string, ContactCard>> {
  return withTenant(member, async (tx) => {
    // The card would show the member the whole number (and send it to anyone they choose).
    if (await loadPhoneMask(tx, member)) throw new SendMessageError('phone_masked', PHONE_MASKED_MESSAGE, 403);
    const rows = await tx.$queryRaw<{ id: string; name: string | null; phone: string; on_whatsapp: boolean }[]>`
      SELECT ct.id::text AS id, ct.name, ct.phone, EXISTS (SELECT 1 FROM conversations c JOIN messages m
          ON m.account_id=c.account_id AND m.conversation_id=c.id AND m.sender_type='customer'
        WHERE c.account_id=ct.account_id AND c.contact_id=ct.id AND c.channel='whatsapp') AS on_whatsapp
      FROM contacts ct WHERE ct.account_id=${member.accountId}::uuid AND ct.id=ANY(${ids}::uuid[])`;
    return new Map(rows.map((row) => {
      const digits = sanitizePhoneForMeta(row.phone ?? '');
      const phones = isValidE164(digits) ? [{ phone: `+${digits}`, ...(row.on_whatsapp ? { wa_id: digits } : {}) }] : [];
      return [row.id, { name: row.name?.trim().slice(0, 100) || `+${digits}`, phones }];
    }));
  });
}

/** A sticker is a WebP file in this workspace's own storage that the member may read, by its first bytes, within Meta's size. */
async function checkSticker(member: TenantContext, url: unknown): Promise<void> {
  const file = await getMediaHead(member, url).catch(() => {
    throw new SendMessageError('internal', 'Could not read the sticker file', 503);
  });
  if (!file || file.contentType !== 'image/webp' || sniffWebchatFile(file.head) !== 'image/webp')
    throw new SendMessageError('sticker_invalid', 'A sticker must be a WebP file uploaded to this workspace', 400);
  if (file.size > STICKER_MAX_BYTES[isMovingWebpHead(file.head) ? 'moving' : 'still'])
    throw new SendMessageError('sticker_too_large', 'A sticker can be at most 100 KB, or 500 KB when it moves', 400);
}

/**
 * Whether the file is what WhatsApp takes as a voice message: OGG with OPUS, one channel. Anything else, and a file that
 * cannot be read now, goes as plain audio, as before.
 */
async function isVoiceRecording(member: TenantContext, url: unknown): Promise<boolean> {
  const head = (await getMediaHead(member, url).catch(() => null))?.head;
  if (!head) return false;
  const text = (from: number, to: number) => String.fromCharCode(...head.subarray(from, to));
  return text(0, 4) === 'OggS' && text(28, 36) === 'OpusHead' && head[37] === 1;
}
