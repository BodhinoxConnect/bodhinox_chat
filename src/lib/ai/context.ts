import type { DataClient } from '@/lib/data/types'
import type { ChatMessage } from './types'
import { aiContextMessageLimit } from './defaults'
import { isTypedStoryReply } from '@/lib/instagram/ai-readable'
import { isContactCards } from '@/lib/whatsapp/contact-cards'
import { VOICE_NOTE_PREFIX } from './voice-note'

interface DbMessage {
  sender_type: 'customer' | 'agent' | 'bot'
  content_text: string | null
  content_type?: string
  interactive_payload?: unknown
  ai_generated?: boolean | null
  /** Read only for a history with voice notes. */
  id?: string
  created_at?: string | Date
}

export interface ContextOptions {
  /** Also show the customer's written-out voice notes of this workspace (v1.5-b, AI_VOICE_REPLIES_ENABLED). */
  voiceAccountId?: string
  /**
   * For the auto-reply: leave out a voice note after the last typed message that was not handed to the AI reply yet. Its own
   * follow-up answers it, so this reply must not answer it too.
   */
  claimedOnly?: boolean
  /** Only what was written after this moment. */
  since?: Date
}

const MAX_MESSAGE_CHARACTERS = 4000
/** Tells the model the customer is answering one of the business's Instagram stories (it cannot see the story). */
export const STORY_REPLY_PREFIX = '[Reply to our Instagram story] '
const MAX_CONTEXT_MESSAGES = 50

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {}
}

/** Read only customer-visible labels; never serialize actions, IDs or media. */
function visibleText(message: DbMessage): string {
  const text = typeof message.content_text === 'string' ? message.content_text.trim() : ''
  // Contact cards (A02) hold a stranger's text and nothing to answer.
  if (isContactCards(message.interactive_payload)) return ''
  // An Instagram story reply the customer typed words into; an emoji reaction to a story is left out.
  if (message.content_type === 'story_reply') {
    return message.sender_type === 'customer' && isTypedStoryReply(message.content_type, text)
      ? `${STORY_REPLY_PREFIX}${text}`.slice(0, MAX_MESSAGE_CHARACTERS) : ''
  }
  // The AI's own answer that went out as the caption of a picture or document (v1.5-e).
  if (message.sender_type === 'bot' && message.ai_generated === true && (message.content_type === 'image' || message.content_type === 'document')) {
    return text.slice(0, MAX_MESSAGE_CHARACTERS)
  }
  if (message.content_type && !['text', 'interactive', 'interactive_reply', 'template'].includes(message.content_type)) return ''
  if (message.sender_type === 'customer' || message.content_type !== 'interactive') return text.slice(0, MAX_MESSAGE_CHARACTERS)
  const payload = record(message.interactive_payload)
  const parts: string[] = []
  const add = (value: unknown) => {
    if (typeof value === 'string' && value.trim()) parts.push(value.trim().slice(0, MAX_MESSAGE_CHARACTERS))
  }
  add(payload.header)
  add(payload.body || text)
  add(payload.footer)
  if (Array.isArray(payload.buttons)) {
    const labels = payload.buttons.slice(0, 10).map(button => record(button).title).filter((label): label is string => typeof label === 'string')
    if (labels.length) add(`Options: ${labels.map(label => label.slice(0, 200)).join(', ')}`)
  }
  add(payload.button_label)
  if (Array.isArray(payload.sections)) {
    for (const section of payload.sections.slice(0, 10)) {
      const group = record(section)
      add(group.title)
      if (Array.isArray(group.rows)) {
        for (const row of group.rows.slice(0, 10)) {
          const option = record(row)
          add(option.title)
          add(option.description)
        }
      }
    }
  }
  return parts.join('\n').slice(0, MAX_MESSAGE_CHARACTERS)
}

/**
 * The history with the customer's ready voice notes as text. A note handed to the AI reply stands where it was handed over:
 * a reply sent while it was still being written out did not answer it, so it must not come before that reply.
 */
async function withVoiceNotes(accountId: string, rows: DbMessage[], claimedOnly: boolean): Promise<DbMessage[]> {
  const notes = rows.filter(m => m.sender_type === 'customer' && m.content_type === 'audio' && m.id)
  if (!notes.length) return rows
  const { readyTranscripts } = await import('./voice-transcripts')
  const ready = await readyTranscripts(accountId, notes.map(m => m.id as string))
  const lastTyped = rows.findLastIndex(m => m.sender_type === 'customer' && m.content_type !== 'audio' && visibleText(m) !== '')
  return rows.map((message, index) => {
    const at = new Date(message.created_at ?? 0).getTime()
    const note = message.sender_type === 'customer' && message.content_type === 'audio' ? ready.get(message.id ?? '') : undefined
    if (!note || (claimedOnly && !note.claimedAt && index > lastTyped)) return { message, at }
    return {
      message: { ...message, content_type: 'text', content_text: `${VOICE_NOTE_PREFIX}${note.text}` },
      at: Math.max(at, note.claimedAt?.getTime() ?? 0),
    }
  }).sort((a, b) => a.at - b.at).map(row => row.message)
}

/** Recent visible chat history, chronological and bounded for the model. */
export async function buildConversationContext(
  db: DataClient,
  conversationId: string,
  limit: number = aiContextMessageLimit(),
  options: ContextOptions = {},
): Promise<ChatMessage[]> {
  const boundedLimit = Number.isFinite(limit) ? Math.max(1, Math.min(MAX_CONTEXT_MESSAGES, Math.floor(limit))) : aiContextMessageLimit()
  let query = db
    .from('messages')
    .select(`${options.voiceAccountId ? 'id, created_at, ' : ''}sender_type, content_type, content_text, interactive_payload, ai_generated`)
    .eq('conversation_id', conversationId)
    // v1.1-r: a deleted message is empty and must not use up one of the limited slots.
    .is('deleted_by_customer_at', null).is('deleted_in_phone_app_at', null)
  if (options.since) query = query.gt('created_at', options.since.toISOString())
  const { data, error } = await query
    .order('created_at', { ascending: false }).order('arrival_sequence', { ascending: false })
    .limit(boundedLimit)

  if (error) throw error

  const page = ((data ?? []) as DbMessage[]).reverse()
  const rows = options.voiceAccountId ? await withVoiceNotes(options.voiceAccountId, page, options.claimedOnly === true) : page
  return rows.flatMap(message => {
    const content = visibleText(message)
    return content ? [{ role: message.sender_type === 'customer' ? 'user' as const : 'assistant' as const, content }] : []
  })
}
