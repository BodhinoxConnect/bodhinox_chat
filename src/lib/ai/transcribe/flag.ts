// The voice note transcript switch (v1.5-a): VOICE_TRANSCRIPTS_ENABLED=true on web and worker. Off (unset or anything
// else) nothing is queued, written out, shown or searched. No imports, so settings, inbox list and search can use it.
export function voiceTranscriptsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.VOICE_TRANSCRIPTS_ENABLED === 'true';
}
