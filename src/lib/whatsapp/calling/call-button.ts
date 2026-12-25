/**
 * The call button in templates (left-a) may be sent to Meta only while calling hours are switched on. Checked in the two
 * submit routes, because template-validators.ts is shared with the browser. A saved draft may keep the button.
 */
import { getT } from '@/lib/i18n/translate';
import type { TemplateButton } from '@/types';
import { callHoursEnabled } from './flag';

const t = getT('Validation.templates');

export function assertVoiceCallButtonAllowed(buttons: readonly TemplateButton[] | null | undefined): void {
  if (!callHoursEnabled() && buttons?.some((button) => button.type === 'VOICE_CALL')) throw new Error(t('voiceCallButtonOff'));
}
