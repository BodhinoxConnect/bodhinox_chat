// Shapes and limits of closing (A04 203, 229), shared by the server (close-reasons.ts, inbox-settings.ts) and the screens.
// Pure: no I/O, safe to import from client components.
export const CLOSE_REASON_MODES = ['off', 'ask', 'compulsory'] as const;
/** off: never asked; ask: can be skipped; compulsory: a member cannot close without one. */
export type CloseReasonMode = (typeof CLOSE_REASON_MODES)[number];
/** Active reasons per workspace; the table's trigger holds it, and 200 with the archived ones. */
export const MAX_CLOSE_REASONS = 20;
export const MAX_CLOSE_REASON_NAME = 40;

export interface CloseReason {
  id: string;
  name: string;
  position: number;
  archived: boolean;
}

/** auto_resolve_after_minutes: 10 minutes (the check runs every 5) to 30 days. */
export const AUTO_RESOLVE_MINUTES = { min: 10, max: 43_200 } as const;
