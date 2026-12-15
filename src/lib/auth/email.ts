import nodemailer, { type SendMailOptions } from 'nodemailer';
import { AuthError } from './errors';
import { isStaging } from '@/lib/runtime/app-env';
import { assertStagingRecipient, StagingSendRefusedError, stagingMailRecipients } from '@/lib/runtime/staging-guard';

export function authEmailTransport() {
  if (!process.env.SMTP_URL || !process.env.AUTH_EMAIL_FROM)
    throw new AuthError('Authentication email delivery is not configured', 503, 'email_unavailable');
  const options = { url: process.env.SMTP_URL, connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 20000 };
  const transport = nodemailer.createTransport(options);
  // Staging (APP_ENV): every to/cc/bcc must be on STAGING_ALLOWED_RECIPIENTS, checked before the message
  // is built or sent. Production adds no plugin.
  if (isStaging()) transport.use('compile', (mail, done) => {
    try {
      const recipients = stagingMailRecipients(mail.data);
      if (!recipients.length) throw new StagingSendRefusedError('email');
      for (const address of recipients) assertStagingRecipient('email', address);
      done();
    } catch (error) { done(error as Error); }
  });
  return transport;
}

export async function sendAuthEmail(message: SendMailOptions): Promise<void> {
  const transport = authEmailTransport();
  try { await transport.sendMail(message); }
  catch (error) {
    const failure = error as { code?: string; responseCode?: number };
    // Provider error messages can contain recipient or credential material.
    console.error('Authentication email delivery failed', {
      code: failure.code && /^[A-Z_]{2,30}$/.test(failure.code) ? failure.code : 'EMAIL_DELIVERY_FAILED',
      responseCode: typeof failure.responseCode === 'number' ? failure.responseCode : undefined,
    });
    throw new AuthError('Verification email could not be sent. Please try again; if the problem continues, contact the workspace owner.', 503, 'email_delivery_failed');
  } finally { transport.close(); }
}

/** Safe SMTP status for workspace owners; never return provider responses or credentials. */
export async function checkAuthEmailTransport() {
  const transport = authEmailTransport();
  try {
    await transport.verify();
    return { configured: true, connected: true };
  } catch (error) {
    const code = (error as { code?: string }).code;
    return { configured: true, connected: false, code: code && /^[A-Z_]{2,30}$/.test(code) ? code : 'EMAIL_CONNECTION_FAILED' };
  } finally { transport.close(); }
}
