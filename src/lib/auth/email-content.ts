import { getT } from '@/lib/i18n/translate';
import { getLocaleT } from '@/lib/i18n/email-locale';
import { intlLocale, type AppLocale } from '@/lib/i18n/locales';
import { countryName } from '@/lib/geo/country';
import { parseUserAgent } from './user-agent';

/**
 * Subjects and bodies of the account emails, read from the AuthEmails message catalogue.
 *
 * When the recipient is a known member, the caller passes their language (their own choice,
 * else their workspace's default; see userEmailLocale in service.ts). Otherwise (a new signup)
 * the email uses the build locale (NEXT_PUBLIC_APP_LOCALE), English when unset (see getT).
 */
export interface AuthEmailContent {
  subject: string;
  text: string;
}

function translator(locale?: AppLocale) {
  const t = locale ? getLocaleT(locale, 'AuthEmails') : getT('AuthEmails');
  return (key: string, values?: Record<string, string>) => t(key, values);
}

export function verificationEmail(purpose: 'verify' | 'reset', link: string, locale?: AppLocale): AuthEmailContent {
  const t = translator(locale);
  return purpose === 'reset'
    ? { subject: t('resetSubject'), text: t('resetBody', { link }) }
    : { subject: t('verifySubject'), text: t('verifyBody', { link }) };
}

export function existingAccountEmail(signIn: string, joinLink?: string, locale?: AppLocale): AuthEmailContent {
  const t = translator(locale);
  const join = joinLink ? `\n${t('existingJoin', { link: joinLink })}` : '';
  return { subject: t('existingSubject'), text: t('existingBody', { signIn, join }) };
}

export function emailChangeConfirmEmail(link: string, locale?: AppLocale): AuthEmailContent {
  const t = translator(locale);
  return { subject: t('changeConfirmSubject'), text: t('changeConfirmBody', { link }) };
}

export function emailChangeNoticeEmail(newEmail: string, locale?: AppLocale): AuthEmailContent {
  const t = translator(locale);
  return { subject: t('changeNoticeSubject'), text: t('changeNoticeBody', { newEmail }) };
}

export function workspaceReadyEmail(name: string, link: string, locale?: AppLocale): AuthEmailContent {
  const t = translator(locale);
  return { subject: t('workspaceReadySubject'), text: t('workspaceReadyBody', { name, link }) };
}

/** A03 (202): an invite to a workspace, for somebody who may have no account. The values are plain text, already cleaned. */
export function inviteEmail(invite: { workspace: string; role: string; link: string; expiresAt: Date; timeZone: string }, locale: AppLocale): AuthEmailContent {
  const t = translator(locale);
  const role = getLocaleT(locale, 'Sidebar')(invite.role === 'admin' ? 'roleAdmin' : invite.role === 'agent' ? 'roleAgent' : 'roleViewer');
  const until = new Intl.DateTimeFormat(intlLocale(locale), { dateStyle: 'long', timeZone: invite.timeZone }).format(invite.expiresAt);
  return { subject: t('inviteSubject', { workspace: invite.workspace }), text: t('inviteBody', { workspace: invite.workspace, role, link: invite.link, until }) };
}

export function deliveryTestEmail(locale?: AppLocale): AuthEmailContent {
  const t = translator(locale);
  return { subject: t('deliveryTestSubject'), text: t('deliveryTestBody') };
}

/** v1.4-q. The code stays out of the subject, which shows on a locked phone. */
export function mfaCodeEmail(code: string, locale?: AppLocale): AuthEmailContent {
  const t = translator(locale);
  return { subject: t('mfaCodeSubject'), text: t('mfaCodeBody', { code }) };
}

/** Where a sign-in came from, as the two device emails show it (v1.4-p). */
export interface SignInDetails {
  userAgent: string | null;
  at: Date;
  ip: string | null;
  country: string | null;
  workspace: string;
}
function signInValues(details: SignInDetails, locale: AppLocale | undefined, unknown: string): Record<string, string> {
  const { browser, os } = parseUserAgent(details.userAgent);
  const time = new Intl.DateTimeFormat(intlLocale(locale ?? 'en'), { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }).format(details.at);
  return {
    device: [browser, os].filter(Boolean).join(' · ') || unknown,
    time: `${time} UTC`,
    ip: details.ip ?? unknown,
    country: details.country ? countryName(locale ?? 'en', details.country) : unknown,
    workspace: details.workspace || unknown,
  };
}

export function newDeviceEmail(details: SignInDetails, blockLink: string, locale?: AppLocale): AuthEmailContent {
  const t = translator(locale);
  return { subject: t('newDeviceSubject'), text: t('newDeviceBody', { ...signInValues(details, locale, t('unknownDetail')), blockLink }) };
}

export function approveDeviceEmail(details: SignInDetails, approveLink: string, blockLink: string, locale?: AppLocale): AuthEmailContent {
  const t = translator(locale);
  return { subject: t('approveDeviceSubject'), text: t('approveDeviceBody', { ...signInValues(details, locale, t('unknownDetail')), approveLink, blockLink }) };
}
