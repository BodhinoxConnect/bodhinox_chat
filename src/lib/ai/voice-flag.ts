// v1.5-b: the AI and the keyword rules read customer voice notes while AI_VOICE_REPLIES_ENABLED is exactly "true" (web and
// worker). It also needs VOICE_TRANSCRIPTS_ENABLED and the workspace's transcripts switch. Off (the default) nothing is
// queued or read. No imports, so any module can use it.
export function voiceRepliesEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.AI_VOICE_REPLIES_ENABLED === 'true'
}
