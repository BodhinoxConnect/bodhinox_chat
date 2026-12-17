import { assertStagingRecipient } from '@/lib/runtime/staging-guard';
import { WHATSAPP_GRAPH_BASE } from '@/lib/whatsapp/graph-version';
import { otpTemplateLanguage } from './mfa-whatsapp-config';

/**
 * Sends one sign-in code from the Bodhinox number with the approved copy-code AUTHENTICATION template. One request,
 * never repeated here. 'unclear': Meta may have sent it (timeout, server error, an answer that cannot be read).
 * Not sendTemplateMessage: that belongs to a workspace's number and records its health.
 * Logs a status and Meta's numeric code only: never the number, the code, the token or Meta's text.
 */
export async function sendWhatsAppCode(phone: string, code: string): Promise<'sent' | 'refused' | 'unclear'> {
  const failed = (outcome: 'refused' | 'unclear', status: number | null, metaCode: unknown = null) => {
    console.error('[mfa] whatsapp code not accepted', { outcome, status, code: typeof metaCode === 'number' ? metaCode : null });
    return outcome;
  };
  try {
    assertStagingRecipient('whatsapp', phone);
  } catch {
    return failed('refused', null);
  }
  const parameters = [{ type: 'text', text: code }];
  try {
    const response = await fetch(`${WHATSAPP_GRAPH_BASE}/${process.env.SYSTEM_WHATSAPP_PHONE_NUMBER_ID}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.SYSTEM_WHATSAPP_TOKEN?.trim()}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: phone,
        type: 'template',
        template: {
          name: process.env.SYSTEM_WHATSAPP_OTP_TEMPLATE,
          language: { code: otpTemplateLanguage() },
          // Meta wants the code twice: in the text and on the copy-code button.
          components: [
            { type: 'body', parameters },
            { type: 'button', sub_type: 'url', index: '0', parameters },
          ],
        },
      }),
    });
    const answer = await response.json().catch(() => null) as
      { messages?: { id?: unknown; message_status?: unknown }[]; error?: { code?: unknown } } | null;
    const message = answer?.messages?.[0];
    if (response.ok && typeof message?.id === 'string' && message.id && (message.message_status ?? 'accepted') === 'accepted')
      return 'sent';
    return failed(response.status >= 400 && response.status < 500 ? 'refused' : 'unclear', response.status, answer?.error?.code);
  } catch {
    return failed('unclear', null);
  }
}
