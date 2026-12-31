// v3.4-b: the AI tidies contact details: it takes off a tag an admin marked "AI may remove", and reads contact details from call
// transcripts. AI_CONTACT_DETAILS_V2_ENABLED=true (exactly) on worker and web, the worker first. Off, no tag is offered to the AI or
// removed, no job is queued, a queued one ends at once, and waiting suggestions and the settings are hidden. No imports, so any module
// can use it; the screens learn it from the server (there is no NEXT_PUBLIC twin).
export function aiContactDetailsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.AI_CONTACT_DETAILS_V2_ENABLED === 'true'
}
