// The deal steps the AI may take in one pipeline (v3.4-d), as the browser and the server see them. No server imports.

export const MAX_DEAL_MOVES = 20
/** As many as one prompt offers (D1 to D6), so a saved step is never left out. */
export const DEAL_MOVES_PER_STAGE = 6
export const MAX_DEAL_MOVE_WHEN = 160

export interface DealMoveRule { from_stage_id: string; to_stage_id: string; when: string }
