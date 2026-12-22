// left-e: a flow step's message in a website chat: checked (prepareWebchatFlowMessage), then stored as a 'sent' bot
// message (storeWebchatFlowMessage) inside the step's outbound intent (flows/channel-send.ts), with that intent's key as
// messages.message_id. No provider call: the visitor's widget polls the row. Written as the worker, like the AI's reply
// (lib/ai/webchat-send.ts).
import { appOrigin } from '@/lib/auth/csrf'
import { getWorkerPrisma } from '@/lib/db/prisma'
import { withTenant } from '@/lib/db/tenant'
import { pauseActive } from '@/lib/inbox/pause-state'
import { NotDispatchedError } from '@/lib/jobs/dispatch'
import { mediaObjectUrl } from '@/lib/storage/client'
import { cleanUploadName, webchatFileAllowed, type WebchatFileMime } from './capabilities'
import { webchatMediaKey } from './composer-send'
import { cleanChatText } from './config'

export type WebchatFlowRefusalCode = 'flows_off' | 'not_found' | 'widget_off' | 'invalid' | 'unsupported_media' | 'paused'

/** A flow message that certainly was not stored: its intent, if one was claimed, is 'failed', never 'unknown'. */
export class WebchatFlowRefusal extends NotDispatchedError {
  constructor(readonly code: WebchatFlowRefusalCode) {
    super(`Website chat flow message refused: ${code}`)
    this.name = 'WebchatFlowRefusal'
  }
}

export type WebchatFlowContent =
  | { kind: 'text'; text: string }
  /** Shown as the frame's chips; a tap comes back as the visitor's text and is matched to its id by the worker. */
  | { kind: 'buttons'; text: string; buttons: readonly { id: string; title: string }[] }
  | { kind: 'media'; media: 'image' | 'document'; link: string; caption?: string; filename?: string }

export interface PreparedWebchatFlowMessage {
  contentType: 'text' | 'image' | 'document'
  text: string | null
  mediaUrl: string | null
  mediaType: string | null
  payload: string | null
  preview: string
}

const cleaned = (input: string): string => {
  const text = cleanChatText(input)
  if (!text) throw new WebchatFlowRefusal('invalid')
  return text
}

async function mediaRow(accountId: string, content: Extract<WebchatFlowContent, { kind: 'media' }>): Promise<PreparedWebchatFlowMessage> {
  let key: string
  try {
    key = webchatMediaKey(content.link, accountId, appOrigin(), 'flow-media')
  } catch {
    throw new WebchatFlowRefusal('unsupported_media')
  }
  const [object] = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ content_type: string; byte_size: bigint | number }[]>`
    SELECT content_type, byte_size FROM media_objects
    WHERE account_id=${accountId}::uuid AND bucket='flow-media' AND object_key=${key} AND deleted_at IS NULL`, getWorkerPrisma())
  const mime = object?.content_type?.toLowerCase().split(';')[0].trim() ?? ''
  const allowed = object ? webchatFileAllowed(mime, Number(object.byte_size), 'agent') : { ok: false as const }
  if (!allowed.ok || allowed.type !== content.media) throw new WebchatFlowRefusal('unsupported_media')
  const caption = content.caption?.trim() ? cleaned(content.caption) : null
  const base = { contentType: content.media, mediaUrl: mediaObjectUrl('flow-media', key), mediaType: mime, payload: null }
  if (content.media === 'image') return { ...base, text: caption, preview: caption ?? '[image]' }
  // The widget shows a document as its name only: a caption would be lost, so the step's text has to be its own message.
  return { ...base, text: cleanUploadName(content.filename || key.split('/').pop(), mime as WebchatFileMime), preview: '[document]' }
}

/** Everything that can refuse a flow message, before any intent exists. Throws WebchatFlowRefusal. */
export async function prepareWebchatFlowMessage(accountId: string, conversationId: string, content: WebchatFlowContent): Promise<PreparedWebchatFlowMessage> {
  let row: PreparedWebchatFlowMessage
  if (content.kind === 'media') row = await mediaRow(accountId, content)
  else {
    const text = cleaned(content.text)
    const buttons = content.kind === 'buttons' ? content.buttons.map(({ id, title }) => ({ id, title: cleaned(title) })) : []
    row = { contentType: 'text', text, mediaUrl: null, mediaType: null, preview: text,
      payload: buttons.length ? JSON.stringify({ wc: { chips: true, flow: true }, chips: buttons.map((b) => b.title), buttons }) : null }
  }
  const [chat] = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ serving: boolean }[]>`
    SELECT (w.enabled AND w.deleted_at IS NULL) AS serving
    FROM conversations c JOIN web_widgets w ON w.account_id=c.account_id AND w.id=c.web_widget_id
    WHERE c.account_id=${accountId}::uuid AND c.id=${conversationId}::uuid AND c.channel='webchat'`, getWorkerPrisma())
  if (!chat) throw new WebchatFlowRefusal('not_found')
  if (!chat.serving) throw new WebchatFlowRefusal('widget_off')
  return row
}

/**
 * Stores a prepared flow message as a 'sent' bot message, once per `key` in the chat. Called inside the step's
 * outbound intent. Under the conversation lock a team reply takes too, the widget and the pause are read again: a
 * person who answered meanwhile is never talked over.
 */
export async function storeWebchatFlowMessage(accountId: string, conversationId: string, key: string, row: PreparedWebchatFlowMessage): Promise<void> {
  await withTenant({ accountId, role: 'owner' }, async (tx) => {
    const [chat] = await tx.$queryRaw<{ serving: boolean; bot_paused: boolean; bot_paused_until: Date | null }[]>`
      SELECT (w.enabled AND w.deleted_at IS NULL) AS serving, c.bot_paused, c.bot_paused_until
      FROM conversations c JOIN web_widgets w ON w.account_id=c.account_id AND w.id=c.web_widget_id
      WHERE c.account_id=${accountId}::uuid AND c.id=${conversationId}::uuid AND c.channel='webchat'
      FOR UPDATE OF c`
    if (!chat) throw new WebchatFlowRefusal('not_found')
    if (!chat.serving) throw new WebchatFlowRefusal('widget_off')
    if (pauseActive(chat)) throw new WebchatFlowRefusal('paused')
    const inserted = await tx.$executeRaw`INSERT INTO messages(account_id,conversation_id,sender_type,sender_id,
        content_type,content_text,media_url,media_type,status,sent_at,ai_generated,message_id,interactive_payload)
      VALUES(${accountId}::uuid,${conversationId}::uuid,'bot',NULL,${row.contentType},${row.text},${row.mediaUrl},${row.mediaType},
        'sent',now(),false,${key},${row.payload}::jsonb)
      ON CONFLICT (conversation_id, message_id) DO NOTHING`
    if (!inserted) return
    await tx.$executeRaw`UPDATE conversations SET last_message_text=${row.preview}, last_message_at=now(), updated_at=now()
      WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid`
  }, getWorkerPrisma())
}
