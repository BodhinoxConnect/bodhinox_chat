/** S11: pausing campaigns when Meta changes their template's category. Off unless exactly `true` (web and worker). */
export function campaignCategoryPauseEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.CAMPAIGN_CATEGORY_PAUSE_ENABLED === 'true';
}
