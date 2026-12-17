/**
 * The two status page emails (v1.4-n), plain text. The words around are translated; what staff typed is quoted exactly as typed.
 * Only the incident title, which cannot hold a line break (database check), goes into a subject. Server-only.
 */
import { appOrigin } from '@/lib/auth/csrf';
import { getLocaleT } from '@/lib/i18n/email-locale';
import { isAppLocale, type AppLocale } from '@/lib/i18n/locales';
import type { Impact, Phase, StatusComponent } from './model';
import { confirmToken, unsubscribeToken } from './tokens';

export interface StatusMail { to: string; subject: string; text: string; headers?: Record<string, string> }
export interface StatusEmailUpdate { title: string; components: StatusComponent[]; impact: Impact; phase: Phase; body: string }
export interface StatusRecipient { id: string; email: string; locale: string }

const localeOf = (value: string): AppLocale => (isAppLocale(value) ? value : 'en');

export function confirmEmail(to: StatusRecipient): StatusMail {
  const t = getLocaleT(localeOf(to.locale), 'StatusEmails');
  return {
    to: to.email, subject: t('confirmSubject'),
    text: [t('confirmIntro'), '', t('confirmLink', { link: `${appOrigin()}/status/confirm?t=${confirmToken(to.id)}` }), '', t('confirmIgnore')].join('\n'),
  };
}

export function incidentEmail(to: StatusRecipient, update: StatusEmailUpdate): StatusMail {
  const locale = localeOf(to.locale);
  const t = getLocaleT(locale, 'StatusEmails');
  const page = getLocaleT(locale, 'StatusPage');
  const token = unsubscribeToken(to.id);
  const phase = page(`phases.${update.phase}`);
  return {
    to: to.email,
    subject: t('incidentSubject', { phase, title: update.title }),
    text: [
      update.title, '',
      t('phase', { phase }),
      t('impact', { impact: page(`states.${update.impact}`) }),
      t('components', { components: update.components.map((c) => page(`components.${c}`)).join(', ') }),
      '', update.body, '',
      t('seeStatus', { link: `${appOrigin()}/status` }),
      t('unsubscribe', { link: `${appOrigin()}/status/unsubscribe?t=${token}` }),
    ].join('\n'),
    // One-click unsubscribe (RFC 8058): the mail provider posts to this address itself.
    headers: {
      'List-Unsubscribe': `<${appOrigin()}/api/public/status/unsubscribe?t=${token}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    },
  };
}
