// What a person may attach in a Messenger chat (v2.3-f). Pure, the browser reads it; the server checks every send again.
// Left out because Facebook may refuse them: WebP photos (made into JPEG first), WebM, and Ogg voice notes.

/** The file types the composer offers, by message kind; all of them pass the app's own upload check (validateUpload). */
export const MESSENGER_ACCEPT = {
  image: 'image/png,image/jpeg,image/gif',
  video: 'video/mp4',
  audio: 'audio/mp4,audio/aac,audio/wav,audio/mpeg',
  document: 'application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-powerpoint,application/vnd.openxmlformats-officedocument.presentationml.presentation,text/plain',
} as const;

/** Names browsers give the same audio types (an iPhone recording is audio/x-m4a in Chrome). */
const SAME_TYPE: Readonly<Record<string, string>> = { 'audio/x-m4a': 'audio/mp4', 'audio/m4a': 'audio/mp4', 'audio/x-wav': 'audio/wav', 'audio/wave': 'audio/wav',
  'audio/vnd.wave': 'audio/wav', 'audio/x-aac': 'audio/aac', 'audio/mp3': 'audio/mpeg' };

/** The file under the type name our storage and Facebook know. */
export function messengerFile(file: File): File {
  const type = Object.hasOwn(SAME_TYPE, file.type) ? SAME_TYPE[file.type] : null;
  return type ? new File([file], file.name, { type, lastModified: file.lastModified }) : file;
}
