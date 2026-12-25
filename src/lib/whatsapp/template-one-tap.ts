/** Refuses a one-tap login code while TEMPLATE_ONE_TAP_ENABLED is off (v3.1-d). Called beside validateTemplatePayload. */
import { getT } from '@/lib/i18n/translate';
import { templateOneTapEnabled } from './template-organise-flag';
import type { TemplatePayload } from './template-validators';

const t = getT('Validation.templates');

export function assertOneTapAllowed(payload: Pick<TemplatePayload, 'auth_options'>): void {
  if (payload.auth_options?.otp_type === 'ONE_TAP' && !templateOneTapEnabled()) throw new Error(t('authOneTapOff'));
}
