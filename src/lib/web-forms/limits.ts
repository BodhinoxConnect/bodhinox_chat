// Burst limit per web form, all addresses together (used by the page /f/<key> and the public form APIs).
import { checkRateLimit } from '@/lib/rate-limit';
import { WEB_FORM_LIMITS } from './config';

const LIMIT = { read: 'formRead', write: 'formWrite', file: 'formFile' } as const;

/** True when allowed. `formId` is the resolved form's id, never the key a visitor typed: an unknown key makes no counter. */
export async function formBurstAllowed(scope: keyof typeof LIMIT, formId: string): Promise<boolean> {
  return (await checkRateLimit(`webforms:form:${scope}:${formId}`, WEB_FORM_LIMITS[LIMIT[scope]])).success;
}
