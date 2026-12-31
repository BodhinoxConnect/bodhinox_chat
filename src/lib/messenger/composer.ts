// What a person may attach in a Messenger chat (v2.3-f). Pure, the browser reads it; the server checks every send again.
// Left out because Facebook may refuse them: WebP photos (made into JPEG first), WebM, and Ogg voice notes.

/** The file types the composer offers, by message kind; all of them pass the app's own upload check (validateUpload). */
export const MESSENGER_ACCEPT = {
  image: 'image/png,image/jpeg,image/gif',
  video: 'video/mp4',
  audio: 'audio/mp4,audio/aac,audio/wav,audio/mpeg',
  document: 'application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-powerpoint,application/vnd.openxmlformats-officedocument.presentationml.presentation,text/plain',
} as const;

const PAGE_PROBLEM = { disconnected: 'messenger_page_disconnected', token_invalid: 'messenger_token_invalid', permission_missing: 'messenger_permission_missing' } as const;
/** Why nothing can be sent from a Page; also the key of its sentence (Inbox.messenger.failure). Null: it works, or its state is not known yet. */
export type MessengerPageProblem = (typeof PAGE_PROBLEM)[keyof typeof PAGE_PROBLEM];
export const messengerPageProblem = (status: string | undefined): MessengerPageProblem | null =>
  status !== undefined && Object.hasOwn(PAGE_PROBLEM, status) ? PAGE_PROBLEM[status as keyof typeof PAGE_PROBLEM] : null;

/** Whether a Messenger chat can be answered: 'loading' until the workspace state is there, 'off' without the channel, or what is wrong with its Page. */
export type MessengerReply = 'open' | 'loading' | 'off' | MessengerPageProblem;
export function messengerReply(state: { loading: boolean; on: boolean; pageStatus?: string }): MessengerReply {
  if (!state.on) return state.loading ? 'loading' : 'off';
  return messengerPageProblem(state.pageStatus) ?? 'open';
}

/** Names browsers give the same audio types (an iPhone recording is audio/x-m4a in Chrome). */
const SAME_TYPE: Readonly<Record<string, string>> = { 'audio/x-m4a': 'audio/mp4', 'audio/m4a': 'audio/mp4', 'audio/x-wav': 'audio/wav', 'audio/wave': 'audio/wav',
  'audio/vnd.wave': 'audio/wav', 'audio/x-aac': 'audio/aac', 'audio/mp3': 'audio/mpeg' };

/** The file under the type name our storage and Facebook know. */
export function messengerFile(file: File): File {
  const type = Object.hasOwn(SAME_TYPE, file.type) ? SAME_TYPE[file.type] : null;
  return type ? new File([file], file.name, { type, lastModified: file.lastModified }) : file;
}
