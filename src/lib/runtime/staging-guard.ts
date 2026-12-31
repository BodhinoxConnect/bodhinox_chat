import { isStaging, stagingAllowedRecipients } from './app-env';

/**
 * Staging send guard (v1.1-a). In production every check here is a no-op. In staging a WhatsApp,
 * Instagram, Messenger or email send is refused before the provider is called unless its recipient is on
 * STAGING_ALLOWED_RECIPIENTS. The error names the channel only, never the recipient.
 * dispatchOnce treats it as refused-before-provider (matched by name), so the intent is `failed`.
 */
export class StagingSendRefusedError extends Error {
  constructor(channel: string) {
    super(`Staging refuses this ${channel} send`);
    this.name = 'StagingSendRefusedError';
  }
}

export type StagingChannel = 'whatsapp' | 'instagram' | 'email' | 'instagram_comment' | 'sms' | 'messenger';

function allowed(channel: StagingChannel, recipient: string): boolean {
  const list = stagingAllowedRecipients();
  switch (channel) {
    case 'whatsapp': {
      const digits = recipient.replace(/\D/g, '');
      if (/^\+?[\d\s().-]+$/.test(recipient) && digits && list.phones.has(digits)) return true;
      return list.exact.has(recipient);
    }
    // v2.3-a: a number only, on the same phone list as WhatsApp.
    case 'sms': return /^\+?\d+$/.test(recipient) && list.phones.has(recipient.replace(/\D/g, ''));
    case 'instagram': return list.instagram.has(recipient);
    case 'messenger': return list.messenger.has(recipient);
    case 'instagram_comment': return list.instagramComments;
    case 'email': {
      const address = recipient.toLowerCase();
      const at = address.lastIndexOf('@');
      return list.emails.has(address) || (at > 0 && list.domains.has(address.slice(at + 1)));
    }
  }
}

export function assertStagingRecipient(channel: StagingChannel, recipient: string | null | undefined): void {
  if (!isStaging()) return;
  const value = recipient?.trim();
  if (!value || !allowed(channel, value)) throw new StagingSendRefusedError(channel);
}

/**
 * Staging refuses every write to a service that has no test recipient to allow-list (Meta Ads: a
 * campaign, an ad or a conversion event can spend real money or send real customer data). Production
 * no-op.
 */
export function assertStagingWriteAllowed(service: string): void {
  if (isStaging()) throw new StagingSendRefusedError(service);
}

type MailAddress = string | { address?: string | null } | null | undefined;
type MailField = MailAddress | MailAddress[];

function addresses(field: MailField): string[] {
  if (!field) return [];
  if (Array.isArray(field)) return field.flatMap(addresses);
  if (typeof field === 'string') {
    // "Name <a@b>, c@d": take the angle-bracket part when present.
    return field.split(',').map((part) => { const m = /<([^>]+)>/.exec(part); return (m ? m[1] : part).trim(); }).filter(Boolean);
  }
  return field.address ? [field.address.trim()] : [];
}

type MailData = { to?: unknown; cc?: unknown; bcc?: unknown; envelope?: unknown };

/** Every to/cc/bcc address of a nodemailer message, including an explicit SMTP envelope. */
export function stagingMailRecipients(data: MailData): string[] {
  const envelope = (data.envelope && typeof data.envelope === 'object' ? data.envelope : {}) as MailData;
  return [data.to, data.cc, data.bcc, envelope.to, envelope.cc, envelope.bcc].flatMap((f) => addresses(f as MailField));
}
