/**
 * QUICK_REPLY_MEDIA_ENABLED (web, off unless exactly "true"): saved replies with a picture, video, file or audio of the
 * media library. Off: such replies are left out of the list and creating one is refused; stored ones are kept.
 */
export function quickReplyMediaEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.QUICK_REPLY_MEDIA_ENABLED === 'true';
}
