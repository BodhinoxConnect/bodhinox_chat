/** Shared by the actions of a call (ca2-b). */

/** Whose call it is. Read from the call's own row, never from a request. */
export interface ActionContext {
  accountId: string;
  callId: string;
  step: string;
  contactId: string | null;
  /** The call's own chat, else the contact's latest WhatsApp chat. */
  conversationId: string | null;
  /** Staff can see tasks in this workspace. */
  tasks: boolean;
}

export type ActionState = 'started' | 'done' | 'refused' | 'uncertain' | 'simulated';
export interface ActionEnd { state: 'done' | 'refused' | 'uncertain'; code: string }

/** The action will not be done, and asking again with the same step says the same. `code` only. */
export class ActionRefused extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'ActionRefused';
  }
}
