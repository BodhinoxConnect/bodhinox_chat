// v3.0-b: INBOX_FILTERS_V2_ENABLED (web only, exactly 'true', default off) opens the extra chat list filters:
// last message dates, got a campaign, a contact custom field, who replied last, the Blocked view, and "notes only"
// inside a chat. Off: the list ignores the new parameters, the Blocked view matches nothing and is not offered, a bulk
// action on a query that carries them is refused, and no response has a new key. The worker never reads it.
export function inboxFiltersV2Enabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.INBOX_FILTERS_V2_ENABLED === 'true';
}
