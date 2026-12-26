/** Refusals of the ticket field and saved view APIs (v2.2-e), as a code the browser words itself. */
import type { ChoicesProblem } from '@/lib/contacts/custom-field-types';

export type TicketConfigErrorCode = 'name_required' | 'name_too_long' | 'name_taken' | 'invalid_type' | ChoicesProblem | 'limit' | 'invalid' | 'not_found';

export class TicketConfigError extends Error {
  constructor(readonly code: TicketConfigErrorCode) {
    super(code);
    this.name = 'TicketConfigError';
  }
  get status(): number {
    return this.code === 'not_found' ? 404 : this.code === 'name_taken' || this.code === 'limit' ? 409 : 400;
  }
}
