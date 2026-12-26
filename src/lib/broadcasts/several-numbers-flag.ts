/**
 * One campaign from several WhatsApp numbers (backlog 74): the switch and what the browser needs (no server imports here); the
 * rest is lib/broadcasts/several-numbers (reading) and number-choice (choosing and moving).
 *
 * CAMPAIGN_MULTI_NUMBER_ENABLED (web and worker): exactly "true". There is no build variable: the wizard asks
 * GET /api/broadcasts/personalise. Off: the wizard and the campaign page show nothing new and a create request with several
 * numbers is refused. Turned off later, a campaign that has several keeps them (broadcasts.number_mode decides, not the switch).
 */
export function campaignMultiNumberEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.CAMPAIGN_MULTI_NUMBER_ENABLED === 'true';
}

/** split: evenly over `ids`, which contain the campaign's main number. own: the number of each person's latest chat, else the main one. */
export type NumberChoice = { mode: 'split'; ids: string[] } | { mode: 'own' };
/** Also 'moved': one number at first, whose remaining people a member moved to another. */
export type NumberMode = NumberChoice['mode'] | 'moved';
export const MAX_CAMPAIGN_NUMBERS = 20;
