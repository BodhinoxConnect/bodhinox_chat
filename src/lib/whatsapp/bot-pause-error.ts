/** Thrown when an agent has paused bot replies on the conversation. Its own module so tests that mock bot-pause keep the class. */
export class BotRepliesPausedError extends Error {
  constructor() {
    super('Bot replies are paused by an agent; resume them in the inbox')
    this.name = 'BotRepliesPausedError'
  }
}

/**
 * v1.1-i: the contact opted out and the workspace's opt-out strength stops this automated send (contacts/send-suppression).
 * Raised before any provider call. A kind of paused bot, so the AI and flow handlers already end quietly.
 */
export class ConsentSuppressedError extends BotRepliesPausedError {
  readonly reason: 'opted_out' | 'marketing_off' = 'opted_out'
  constructor() {
    super()
    this.message = 'Contact opted out'
    this.name = 'ConsentSuppressedError'
  }
}

/**
 * S10b: the workspace switched marketing messages off (contacts/marketing-off). Raised before any provider call. It keeps the
 * name ConsentSuppressedError, so every sender already ends quietly: nothing sent, nothing to reconcile, no retry.
 */
export class MarketingOffError extends ConsentSuppressedError {
  override readonly reason = 'marketing_off'
  constructor(message = 'Marketing messages are switched off for this workspace') {
    super()
    this.message = message
  }
}

/** By name, so a test or bundle with a second copy of the class still matches. */
export const isConsentSuppressed = (error: unknown): error is ConsentSuppressedError => error instanceof Error && error.name === 'ConsentSuppressedError'

/** The reason to store for such a refusal: the caller's own word for an opt-out, or that marketing messages are off. */
export const suppressedReason = <T extends string>(error: unknown, optedOut: T): T | 'marketing_off' =>
  isConsentSuppressed(error) && error.reason === 'marketing_off' ? 'marketing_off' : optedOut
