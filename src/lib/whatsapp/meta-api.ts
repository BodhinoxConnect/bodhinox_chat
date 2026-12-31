import { leaseFetch as fetch } from '@/lib/jobs/lease'
import { INTERACTIVE_LIMITS } from './interactive-limits'
import { PRODUCT_CAROUSEL_LIMITS } from '@/lib/commerce/product-carousel'
import type { InteractiveButtonAction, InteractiveMedia } from './interactive'
export { INTERACTIVE_LIMITS } from './interactive-limits'
import { WHATSAPP_GRAPH_BASE as META_API_BASE } from './graph-version'
export { WHATSAPP_GRAPH_VERSION as META_API_VERSION } from './graph-version'
/**
 * Meta WhatsApp Cloud API helpers.
 *
 * Every function takes a single options object (named parameters) instead
 * of positional arguments. This was a deliberate choice after the same
 * swapped-args bug was found four times in a row with the positional form
 * (e.g. `(accessToken, phoneNumberId)` vs `(phoneNumberId, accessToken)`).
 * With named params, a typo surfaces immediately as a TypeScript error
 * instead of a runtime rejection from Meta.
 */

import { metaContacts, type ContactCard } from './contact-cards'
import { isBusinessScopedUserId } from './wa-identity'
import type { UsernameNow } from './username'
import { assertStagingRecipient } from '@/lib/runtime/staging-guard'
import { getT } from '@/lib/i18n/translate'

const ti = getT('Validation.interactive')


export interface MetaSendResult {
  messageId: string
  /** Set when the message went out through the Marketing Messages endpoint (v1.4-e). */
  route?: 'marketing_api'
  /** A template message Meta accepted but holds back to check the reactions first (backlog 70 b). Absent = not held. */
  held?: true
}

/** Meta's `messages[0].message_status` for a held template message; else "accepted", or no such field (template and portfolio pacing pages). */
const HELD_MESSAGE_STATUS = 'held_for_quality_assessment'

export interface MetaPhoneInfo {
  id: string
  display_phone_number: string
  verified_name?: string
  quality_rating?: string
}

/** Keep quality available even when Meta no longer exposes a legacy messaging tier. */
export async function getPhoneNumberHealth(args: VerifyPhoneNumberArgs): Promise<MetaPhoneInfo & { whatsapp_business_manager_messaging_limit?: string }> {
  const info = await verifyPhoneNumber(args);
  const response = await fetch(`${META_API_BASE}/${args.phoneNumberId}?fields=whatsapp_business_manager_messaging_limit`, {
    headers: { Authorization: `Bearer ${args.accessToken}` }, signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  const tier = response?.ok ? await response.json().catch(() => null) : null;
  return { ...info, ...(typeof tier?.whatsapp_business_manager_messaging_limit === 'string'
    ? { whatsapp_business_manager_messaging_limit: tier.whatsapp_business_manager_messaging_limit } : {}) };
}

/**
 * Sets the number's ice breakers: up to 4 prompts a customer can tap when
 * opening a new chat. A tap arrives as an ordinary text message with the
 * prompt's text, so flows match it with an exact keyword.
 */
export async function setIceBreakers(args: { phoneNumberId: string; accessToken: string; prompts: string[] }): Promise<void> {
  const response = await fetch(`${META_API_BASE}/${args.phoneNumberId}/conversational_automation`, {
    method: 'POST',
    signal: AbortSignal.timeout(15_000),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${args.accessToken}` },
    body: JSON.stringify({ prompts: args.prompts }),
  })
  if (!response.ok) await throwMetaError(response, `Meta API error: ${response.status}`)
}

interface MetaErrorResponse {
  error?: {
    message?: string
    code?: number
    error_subcode?: number
    type?: string
    fbtrace_id?: string
    /** WhatsApp-specific envelope — `details` is the human-readable part. */
    error_data?: { messaging_product?: string; details?: string }
  }
}

/**
 * A Graph API failure with Meta's structured envelope preserved.
 *
 * `message` stays what it always was (Meta's `error.message`, or the
 * caller's fallback when the body wasn't JSON) so every existing
 * `err.message` consumer keeps working. The extra fields are what
 * `meta-error-explain.ts` needs to say *why* a call failed and which
 * setting to check — and what a user has to quote to Meta support
 * (`fbtrace_id`). Issue #505.
 */
export class MetaApiError extends Error {
  readonly code: number | null
  readonly subcode: number | null
  readonly type: string | null
  readonly fbtraceId: string | null
  readonly httpStatus: number
  /** `error.error_data.details` — WhatsApp endpoints put the useful text here. */
  readonly details: string | null

  constructor(
    message: string,
    fields: {
      code?: number | null
      subcode?: number | null
      type?: string | null
      fbtraceId?: string | null
      httpStatus: number
      details?: string | null
    },
  ) {
    super(message)
    this.name = 'MetaApiError'
    this.code = fields.code ?? null
    this.subcode = fields.subcode ?? null
    this.type = fields.type ?? null
    this.fbtraceId = fields.fbtraceId ?? null
    this.httpStatus = fields.httpStatus
    this.details = fields.details ?? null
  }
}

/**
 * Read a failed Graph response into a MetaApiError without throwing.
 * Consumes the body — call at most once per response.
 */
export async function readMetaError(response: Response, fallback: string): Promise<MetaApiError> {
  let message = fallback
  let envelope: MetaErrorResponse['error'] | undefined
  try {
    const data = (await response.json()) as MetaErrorResponse
    envelope = data.error
    if (envelope?.message) message = envelope.message
  } catch {
    // response body wasn't JSON — keep the fallback
  }
  return new MetaApiError(message, {
    code: typeof envelope?.code === 'number' ? envelope.code : null,
    subcode: typeof envelope?.error_subcode === 'number' ? envelope.error_subcode : null,
    type: envelope?.type ?? null,
    fbtraceId: envelope?.fbtrace_id ?? null,
    httpStatus: response.status,
    details: envelope?.error_data?.details ?? null,
  })
}

export async function throwMetaError(response: Response, fallback: string): Promise<never> {
  throw await readMetaError(response, fallback)
}

/** Meta refused the access token itself: code 190 (expired or revoked) or HTTP 401. */
export function isTokenError(error: unknown): error is MetaApiError {
  return error instanceof MetaApiError && (error.code === 190 || error.httpStatus === 401)
}

type SendTokenErrorReporter = (phoneNumberId: string) => Promise<unknown>
let sendTokenErrorReporter: SendTokenErrorReporter | null = null

/** Test hook: replace (or with null, restore) what a token error on a send reports to. */
export function setSendTokenErrorReporter(reporter: SendTokenErrorReporter | null): void {
  sendTokenErrorReporter = reporter
}

/**
 * A send from `phoneNumberId` was refused for its token: mark that number's health
 * (health_error='token') and alert the workspace's admins now, instead of at the next
 * six-hourly health sync. Best effort: it never throws, so the send's own error (and
 * its outbound intent handling) is unchanged. Loaded lazily: health-sync imports this module.
 */
export async function reportSendTokenError(phoneNumberId: string): Promise<void> {
  try {
    const report = sendTokenErrorReporter ?? (await import('./health-sync')).recordSendTokenError
    await report(phoneNumberId)
  } catch {
    console.warn('[meta-api] token error on send not recorded')
  }
}

/** throwMetaError for a send from `phoneNumberId`: a token error also marks that number's health. */
async function throwSendError(phoneNumberId: string, response: Response, fallback: string): Promise<never> {
  const error = await readMetaError(response, fallback)
  if (isTokenError(error)) await reportSendTokenError(phoneNumberId)
  throw error
}

// ============================================================
// Phone number / account
// ============================================================

export interface VerifyPhoneNumberArgs {
  phoneNumberId: string
  accessToken: string
}

/**
 * Verify a Meta phone number ID by fetching its public metadata
 * (display_phone_number, verified_name, quality_rating).
 */
export async function verifyPhoneNumber(
  args: VerifyPhoneNumberArgs
): Promise<MetaPhoneInfo> {
  const { phoneNumberId, accessToken } = args
  const url = `${META_API_BASE}/${phoneNumberId}?fields=id,display_phone_number,verified_name,quality_rating`
  const response = await fetch(url, {
    signal: AbortSignal.timeout(15_000),
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  return response.json()
}

// ============================================================
// Cloud API registration (subscription for inbound webhooks)
// ============================================================
//
// Saving a phone_number_id + access_token to whatsapp_config is NOT
// enough to receive inbound events from Meta. Two extra calls are
// required:
//
//   POST /{phone_number_id}/register
//     Subscribes the number for THIS app's webhook. Requires a
//     6-digit 2FA PIN the user previously set in Meta WhatsApp
//     Manager → Two-step verification. Without /register, inbound
//     events are routed to whichever app last claimed the number
//     (often the one that did Embedded Signup) — so a second user
//     adding a second number under the same WABA silently loses
//     every inbound message.
//
//   POST /{waba_id}/subscribed_apps
//     Subscribes the WABA itself to this app. Required exactly
//     once per WABA, but idempotent so calling on every save is
//     safe and cheap.
//
// Both calls are no-ops when already done — Meta returns success +
// the helpers below treat that as success.

export interface RegisterPhoneNumberArgs {
  phoneNumberId: string
  accessToken: string
  /**
   * 6-digit PIN the user set in Meta WhatsApp Manager →
   * Two-step verification. If 2FA is not enabled on the number,
   * Meta rejects /register with a clear error and the user is
   * pointed at the right setting in the UI.
   */
  pin: string
}

export interface RegisterPhoneNumberResult {
  success: boolean
  /**
   * True when Meta indicated the number was already registered to
   * THIS app — same outcome as a fresh registration from the
   * caller's POV, surfaced separately for logging clarity.
   */
  alreadyRegistered: boolean
}

/**
 * Register a phone number for inbound webhook events.
 *
 * Errors that should be surfaced verbatim to the user:
 *   * Missing / wrong PIN  → "Two-step verification PIN required..."
 *   * No 2FA enabled       → "Two-factor authentication is not on..."
 *   * Number on other app  → "Number is registered to another app..."
 */
export async function registerPhoneNumber(
  args: RegisterPhoneNumberArgs
): Promise<RegisterPhoneNumberResult> {
  const { phoneNumberId, accessToken, pin } = args
  const url = `${META_API_BASE}/${phoneNumberId}/register`
  const response = await fetch(url, {
    signal: AbortSignal.timeout(15_000),
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ messaging_product: 'whatsapp', pin }),
  })

  if (response.ok) {
    return { success: true, alreadyRegistered: false }
  }

  // Meta returns an error envelope with a code. Code 133005 + the
  // text "already registered" appears when the number is already
  // subscribed to this app — that's success from the caller's
  // perspective, surface it as such.
  const error = await readMetaError(response, `Meta API error: ${response.status}`)
  if (/already.*registered/i.test(error.message)) {
    return { success: true, alreadyRegistered: true }
  }
  throw error
}

export interface SubscribeWabaToAppArgs {
  wabaId: string
  accessToken: string
}

/**
 * Subscribe the WABA to this Meta app's webhook. Idempotent — Meta
 * returns success even when the subscription already exists.
 */
export async function subscribeWabaToApp(
  args: SubscribeWabaToAppArgs
): Promise<void> {
  const { wabaId, accessToken } = args
  if (!META_NUMERIC_ID.test(wabaId)) throw new Error(tc('wabaIdInvalid'))
  const url = `${META_API_BASE}/${wabaId}/subscribed_apps`
  const response = await fetch(url, {
    signal: AbortSignal.timeout(15_000),
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
}

/**
 * A `paging.next` link, only when it points back at the Graph API: the
 * request carries the access token, so it must never follow a link to any
 * other host.
 */
function graphNextPage(link: unknown): string | undefined {
  return typeof link === 'string' && link.startsWith(`${META_API_BASE}/`) ? link : undefined
}

export interface ListWabaPhoneNumbersArgs {
  wabaId: string
  accessToken: string
}

export interface WabaPhoneNumber {
  id: string
  display_phone_number?: string
  verified_name?: string
}

/**
 * List the phone numbers that live under a WABA.
 *
 * Used by POST /api/whatsapp/config to prove the Phone Number ID the
 * user typed actually belongs to the WABA ID they typed. A mismatch
 * used to save fine and surface days later as "the webhook never
 * fires" — the WABA that got subscribed wasn't the one owning the
 * number (issue #505). Follows `paging.next` a few pages in case a
 * WABA holds more numbers than one page returns.
 */
export async function listWabaPhoneNumbers(
  args: ListWabaPhoneNumbersArgs
): Promise<WabaPhoneNumber[]> {
  const { wabaId, accessToken } = args
  if (!META_NUMERIC_ID.test(wabaId)) throw new Error(tc('wabaIdInvalid'))
  const out: WabaPhoneNumber[] = []
  let url: string | undefined =
    `${META_API_BASE}/${wabaId}/phone_numbers?fields=id,display_phone_number,verified_name&limit=100`
  for (let page = 0; url && page < 5; page++) {
    const response = await fetch(url, {
    signal: AbortSignal.timeout(15_000),
      headers: { Authorization: `Bearer ${accessToken}` },
    })
    if (!response.ok) {
      await throwMetaError(response, `Meta API error: ${response.status}`)
    }
    const data = (await response.json()) as {
      data?: WabaPhoneNumber[]
      paging?: { next?: string }
    }
    out.push(...(data.data ?? []))
    url = graphNextPage(data.paging?.next)
  }
  return out
}

export interface GetSubscribedAppsArgs {
  wabaId: string
  accessToken: string
}

export interface SubscribedApp {
  whatsapp_business_api_data?: {
    id?: string
    name?: string
    link?: string
  }
}

/**
 * Diagnostic — fetch the list of apps currently subscribed to this
 * WABA. The UI uses this to confirm OUR app is in the list when
 * the user clicks Verify Registration.
 */
export async function getSubscribedApps(
  args: GetSubscribedAppsArgs
): Promise<SubscribedApp[]> {
  const { wabaId, accessToken } = args
  const url = `${META_API_BASE}/${wabaId}/subscribed_apps`
  const response = await fetch(url, {
    signal: AbortSignal.timeout(15_000),
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = (await response.json()) as { data?: SubscribedApp[] }
  return data.data ?? []
}

/**
 * Stop this app receiving webhooks for a WABA:
 * DELETE /{waba_id}/subscribed_apps (Subscribed Apps API,
 * https://developers.facebook.com/documentation/business-messaging/whatsapp/reference/whatsapp-business-account/subscribed-apps-api).
 * Used when an admin disconnects the workspace's last number on that WABA.
 * Throws MetaApiError on failure.
 */
export async function unsubscribeWabaFromApp(args: { wabaId: string; accessToken: string }): Promise<void> {
  const { wabaId, accessToken } = args
  const response = await fetch(`${META_API_BASE}/${encodeURIComponent(wabaId)}/subscribed_apps`, {
    signal: AbortSignal.timeout(10_000),
    method: 'DELETE',
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  if (!response.ok) await throwMetaError(response, `Meta API error: ${response.status}`)
}

/**
 * Release a number from the Cloud API: POST /{phone_number_id}/deregister
 * (https://developers.facebook.com/documentation/business-messaging/whatsapp/business-phone-numbers/registration).
 * The number stops working on the API until it is registered again; Meta allows
 * 10 deregister requests per number in a 72-hour window (error 133016).
 * Only on an admin's explicit request. Throws MetaApiError on failure.
 */
export async function deregisterPhoneNumber(args: { phoneNumberId: string; accessToken: string }): Promise<void> {
  const { phoneNumberId, accessToken } = args
  const response = await fetch(`${META_API_BASE}/${encodeURIComponent(phoneNumberId)}/deregister`, {
    signal: AbortSignal.timeout(10_000),
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  if (!response.ok) await throwMetaError(response, `Meta API error: ${response.status}`)
}

// ============================================================
// WhatsApp Business app coexistence
// ============================================================

/**
 * Whether a number is on the WhatsApp Business app and Cloud API together
 * (Meta: is_on_biz_app true and platform_type CLOUD_API after onboarding).
 */
export async function getPhoneNumberCoexistence(
  args: { phoneNumberId: string; accessToken: string }
): Promise<{ isOnBizApp: boolean; platformType: string | null }> {
  const url = `${META_API_BASE}/${args.phoneNumberId}?fields=is_on_biz_app,platform_type`
  const response = await fetch(url, {
    signal: AbortSignal.timeout(15_000),
    headers: { Authorization: `Bearer ${args.accessToken}` },
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = (await response.json()) as { is_on_biz_app?: unknown; platform_type?: unknown }
  return {
    isOnBizApp: data.is_on_biz_app === true,
    platformType: typeof data.platform_type === 'string' ? data.platform_type : null,
  }
}

export type SmbAppDataSyncType = 'smb_app_state_sync' | 'history'

/**
 * Ask Meta to send a coexistence number's WhatsApp Business app contacts
 * (smb_app_state_sync) or chat history (history) as webhooks. Meta accepts each
 * once per onboarding, within 24 hours of it. Returns Meta's request id (kept for
 * support), or null when Meta sent none.
 */
export async function requestSmbAppDataSync(
  args: { phoneNumberId: string; accessToken: string; syncType: SmbAppDataSyncType }
): Promise<{ requestId: string | null }> {
  const url = `${META_API_BASE}/${args.phoneNumberId}/smb_app_data`
  const response = await fetch(url, {
    signal: AbortSignal.timeout(15_000),
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${args.accessToken}` },
    body: JSON.stringify({ messaging_product: 'whatsapp', sync_type: args.syncType }),
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = (await response.json().catch(() => ({}))) as { request_id?: unknown }
  const requestId = typeof data.request_id === 'string' ? data.request_id.slice(0, 200) : null
  return { requestId }
}

// ============================================================
// Sending
// ============================================================

/**
 * Address a send at either a phone number or a business-scoped user ID.
 *
 * Meta uses two mutually-exclusive fields: `to` (+ `recipient_type`)
 * for a phone number, and `recipient` for a BSUID or parent BSUID
 * (issue #519). Every send helper below routes its `to` argument
 * through this, so callers hand over whichever identifier they hold and
 * don't have to know which field Meta wants.
 *
 * The two are never ambiguous: a sanitized phone number is digits only,
 * and a BSUID always carries a two-letter prefix and a dot.
 */
function recipientFields(to: string): Record<string, unknown> {
  assertStagingRecipient('whatsapp', to)
  return isBusinessScopedUserId(to)
    ? { recipient: to.trim() }
    : { recipient_type: 'individual', to }
}

export interface SendTextMessageArgs {
  phoneNumberId: string
  accessToken: string
  to: string
  text: string
  /** Meta's message_id of the message being replied to. Adds a `context` field
   *  so WhatsApp renders the new message as a reply with a quote preview. */
  contextMessageId?: string
  /** true asks WhatsApp to show a preview of the first link (`preview_url`). Otherwise the field is not sent. */
  linkPreview?: boolean
}

/**
 * Send a free-form WhatsApp text message.
 * Only works inside the 24-hour customer service window.
 */
export async function sendTextMessage(
  args: SendTextMessageArgs
): Promise<MetaSendResult> {
  const { phoneNumberId, accessToken, to, text, contextMessageId, linkPreview } = args
  const url = `${META_API_BASE}/${phoneNumberId}/messages`
  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    ...recipientFields(to),
    type: 'text',
    text: { body: text, ...(linkPreview === true ? { preview_url: true } : {}) },
  }
  if (contextMessageId) {
    body.context = { message_id: contextMessageId }
  }
  const response = await fetch(url, {
    signal: AbortSignal.timeout(15_000),
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    await throwSendError(phoneNumberId, response, `Meta API error: ${response.status}`)
  }
  const data = await response.json()
  return { messageId: data.messages[0].id }
}

/** Asks the customer to share a location, or to fill in Meta's address form (India only). */
export async function sendInteractiveRequest(args: {
  phoneNumberId: string
  accessToken: string
  to: string
  bodyText: string
  request: 'location' | 'address'
}): Promise<MetaSendResult> {
  const { phoneNumberId, accessToken, to, bodyText, request } = args
  validateInteractiveBody(bodyText)
  const interactive = request === 'location'
    ? { type: 'location_request_message', body: { text: bodyText }, action: { name: 'send_location' } }
    : { type: 'address_message', body: { text: bodyText }, action: { name: 'address_message', parameters: { country: 'IN' } } }
  const response = await fetch(`${META_API_BASE}/${phoneNumberId}/messages`, {
    signal: AbortSignal.timeout(15_000),
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ messaging_product: 'whatsapp', ...recipientFields(to), type: 'interactive', interactive }),
  })
  if (!response.ok) {
    await throwSendError(phoneNumberId, response, `Meta API error: ${response.status}`)
  }
  const data = await response.json()
  return { messageId: data.messages[0].id }
}

export type MediaKind = 'image' | 'video' | 'document' | 'audio'

/** Location is a separate message; Meta does not support location interactive headers. */
export async function sendLocationMessage(args: {
  phoneNumberId: string
  accessToken: string
  to: string
  location: Extract<InteractiveMedia, { type: 'location' }>
  contextMessageId?: string
}): Promise<MetaSendResult> {
  const { phoneNumberId, accessToken, to, location, contextMessageId } = args
  if (!Number.isFinite(location.latitude) || location.latitude < -90 || location.latitude > 90 ||
      !Number.isFinite(location.longitude) || location.longitude < -180 || location.longitude > 180) {
    throw new Error('Invalid location coordinates')
  }
  const response = await fetch(`${META_API_BASE}/${phoneNumberId}/messages`, {
    signal: AbortSignal.timeout(15_000),
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({
      messaging_product: 'whatsapp', ...recipientFields(to), type: 'location',
      location: { latitude: location.latitude, longitude: location.longitude,
        ...(location.name ? { name: location.name } : {}), ...(location.address ? { address: location.address } : {}) },
      ...(contextMessageId ? { context: { message_id: contextMessageId } } : {}),
    }),
  })
  if (!response.ok) await throwSendError(phoneNumberId, response, `Meta API error: ${response.status}`)
  const data = await response.json()
  return { messageId: data.messages[0].id }
}

/** Contact cards (A02). Only inside the 24-hour customer service window. */
export async function sendContactsMessage(args: {
  phoneNumberId: string
  accessToken: string
  to: string
  contacts: readonly ContactCard[]
  contextMessageId?: string
}): Promise<MetaSendResult> {
  const { phoneNumberId, accessToken, to, contacts, contextMessageId } = args
  const response = await fetch(`${META_API_BASE}/${phoneNumberId}/messages`, {
    signal: AbortSignal.timeout(15_000),
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({
      messaging_product: 'whatsapp', ...recipientFields(to), type: 'contacts', contacts: metaContacts(contacts),
      ...(contextMessageId ? { context: { message_id: contextMessageId } } : {}),
    }),
  })
  if (!response.ok) await throwSendError(phoneNumberId, response, `Meta API error: ${response.status}`)
  const data = await response.json()
  return { messageId: data.messages[0].id }
}

export interface SendMediaMessageArgs {
  phoneNumberId: string
  accessToken: string
  to: string
  kind: MediaKind | 'sticker'
  /** Public URL Meta fetches at send time. */
  link: string
  /** Optional caption — Meta caps at 1024 chars. Documents + images + videos accept it; audio does NOT. */
  caption?: string
  /** Document-only. Shown in the recipient's chat as the file name. Ignored for image/video/audio. */
  filename?: string
  /** Audio only: true sends a voice message (OGG with OPUS), which WhatsApp reports as "played". Otherwise the field is not sent. */
  voice?: boolean
  contextMessageId?: string
}

/**
 * Send an image, video, document, audio (voice note) or sticker via a public URL.
 *
 * Used by the Flows engine's `send_media` node and the inbox composer's
 * agent-initiated media sends. Mirrors `sendTextMessage` — single fetch,
 * throws on non-2xx, returns Meta's message id.
 *
 * Audio is special-cased: Meta rejects `caption` and `filename` on audio
 * messages, so we send `{ link }` only. WhatsApp auto-renders an
 * OGG/Opus file as a playable voice note (waveform) rather than a file
 * attachment.
 */
export async function sendMediaMessage(
  args: SendMediaMessageArgs,
): Promise<MetaSendResult> {
  const { phoneNumberId, accessToken, to, kind, link, caption, filename, voice, contextMessageId } = args
  if (!link) throw new Error('sendMediaMessage requires a link.')
  const url = `${META_API_BASE}/${phoneNumberId}/messages`

  // Audio and stickers accept neither caption nor filename per Meta's spec —
  // adding either yields a 400. image/video/document accept a caption; only
  // document accepts a filename.
  const media: Record<string, unknown> = { link }
  if (caption && kind !== 'audio' && kind !== 'sticker') media.caption = caption
  if (kind === 'audio' && voice === true) media.voice = true
  if (kind === 'document' && filename) media.filename = filename

  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    ...recipientFields(to),
    type: kind,
    [kind]: media,
  }
  if (contextMessageId) body.context = { message_id: contextMessageId }

  const response = await fetch(url, {
    signal: AbortSignal.timeout(15_000),
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    await throwSendError(phoneNumberId, response, `Meta API error: ${response.status}`)
  }
  const data = await response.json()
  return { messageId: data.messages[0].id }
}

import type { MessageTemplate } from '@/types'
import {
  buildSendComponents,
  type SendTimeParams,
} from './template-send-builder'

export interface SendTemplateMessageArgs {
  phoneNumberId: string
  accessToken: string
  to: string
  templateName: string
  language?: string
  /**
   * Legacy body-only params. Kept for backward compat with callers
   * that haven't migrated to the structured `template` + `messageParams`
   * pair below. New callers should pass `template` so media headers
   * and URL buttons land on the send.
   */
  params?: string[]
  /**
   * The template row from message_templates. When provided, the helper
   * builds the full components array (header + body + buttons) via
   * buildSendComponents — that's the only way image/video/document
   * headers and URL-with-variable buttons actually reach the recipient.
   */
  template?: MessageTemplate
  /**
   * Structured per-send values. Body variables go in `body`; header
   * text variables in `headerText`; media overrides in
   * `headerMediaUrl` / `headerMediaId`; URL/COPY_CODE button values
   * in `buttonParams` keyed by index.
   */
  messageParams?: SendTimeParams
  /** Meta's message_id of the message being replied to. */
  contextMessageId?: string
  /**
   * Send through Meta's Marketing Messages endpoint instead of `/messages` (marketing templates only).
   * Set only by marketing-route.ts, which decides when; Meta falls back to normal delivery itself.
   */
  marketing?: { activitySharing: boolean }
}

/**
 * Send a pre-approved WhatsApp message template. Required outside
 * the 24-hour window and for any first-touch messaging.
 *
 * Caller paths:
 *   - Legacy: pass `params: string[]` (body only). Same behaviour as
 *     before this helper learned about media + buttons.
 *   - Structured: pass `template` (and optionally `messageParams`).
 *     The full components array is built from the row so media
 *     headers + URL buttons land correctly.
 */
export async function sendTemplateMessage(
  args: SendTemplateMessageArgs
): Promise<MetaSendResult> {
  const {
    phoneNumberId,
    accessToken,
    to,
    templateName,
    language = 'en_US',
    params,
    template,
    messageParams,
    contextMessageId,
    marketing,
  } = args
  const url = `${META_API_BASE}/${phoneNumberId}/${marketing ? 'marketing_messages' : 'messages'}`

  const templatePayload: Record<string, unknown> = {
    name: templateName,
    language: { code: language },
  }

  if (template) {
    const components = buildSendComponents(template, {
      // Every structured value (location, OTP code, offer expiry,
      // carousel cards, …) passes through unchanged.
      ...messageParams,
      // Legacy callers pass body values in `params`; fold them into
      // `messageParams.body` so the new path covers them too.
      body: messageParams?.body ?? params,
    })
    if (components.length > 0) {
      templatePayload.components = components
    }
  } else if (params && params.length > 0) {
    // Legacy body-only path — no template row available.
    templatePayload.components = [
      {
        type: 'body',
        parameters: params.map((p) => ({ type: 'text', text: String(p) })),
      },
    ]
  }

  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    ...recipientFields(to),
    type: 'template',
    template: templatePayload,
  }
  if (contextMessageId) {
    body.context = { message_id: contextMessageId }
  }
  if (marketing) {
    body.product_policy = 'CLOUD_API_FALLBACK'
    body.message_activity_sharing = marketing.activitySharing
  }

  const response = await fetch(url, {
    signal: AbortSignal.timeout(15_000),
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    await throwSendError(phoneNumberId, response, `Meta API error: ${response.status}`)
  }
  const data = await response.json()
  const [message] = data.messages
  return {
    messageId: message.id,
    ...(marketing ? { route: 'marketing_api' as const } : {}),
    ...(message.message_status === HELD_MESSAGE_STATUS ? { held: true as const } : {}),
  }
}

// ============================================================
// Resumable Upload (media handles for template headers)
// ============================================================
//
// Creating a message template with a media HEADER (image/video/
// document) requires an `example.header_handle` — Meta does NOT accept
// a plain public URL at creation time. The handle comes from the
// two-step Resumable Upload API, which is keyed on the Meta APP id (not
// the phone number / WABA):
//
//   1. POST /{app_id}/uploads?file_name&file_length&file_type&access_token
//        → { id: "upload:<session>" }
//   2. POST /{id}  (Authorization: OAuth <token>, file_offset: 0, raw bytes)
//        → { h: "<handle>" }
//
// See https://developers.facebook.com/docs/graph-api/guides/upload

export interface UploadResumableMediaArgs {
  /** Meta App id (env META_APP_ID) — resumable upload is app-scoped. */
  appId: string
  accessToken: string
  fileName: string
  mimeType: string
  bytes: Uint8Array
}

/**
 * Upload a file via the Resumable Upload API and return the media
 * handle to use as `example.header_handle` when creating/editing a
 * template with a media header.
 */
export async function uploadResumableMedia(
  args: UploadResumableMediaArgs,
): Promise<{ handle: string }> {
  const { appId, accessToken, fileName, mimeType, bytes } = args

  // Step 1 — open an upload session.
  const startParams = new URLSearchParams({
    file_name: fileName,
    file_length: String(bytes.byteLength),
    file_type: mimeType,
    access_token: accessToken,
  })
  const startRes = await fetch(
    `${META_API_BASE}/${appId}/uploads?${startParams.toString()}`,
    { method: 'POST' },
  )
  if (!startRes.ok) {
    await throwMetaError(startRes, `Resumable upload start failed: ${startRes.status}`)
  }
  const startData = (await startRes.json()) as { id?: string }
  if (!startData.id) {
    throw new Error('Resumable upload did not return a session id.')
  }

  // Step 2 — upload the bytes. Note the `OAuth` auth scheme (not Bearer)
  // and the file_offset header, both required by this endpoint.
  const uploadRes = await fetch(`${META_API_BASE}/${startData.id}`, {
    method: 'POST',
    headers: {
      Authorization: `OAuth ${accessToken}`,
      file_offset: '0',
    },
    // Uint8Array is a valid BodyInit at runtime; cast around the
    // lib.dom ArrayBufferLike-vs-ArrayBuffer generic mismatch.
    body: bytes as unknown as BodyInit,
  })
  if (!uploadRes.ok) {
    await throwMetaError(uploadRes, `Resumable upload failed: ${uploadRes.status}`)
  }
  const uploadData = (await uploadRes.json()) as { h?: string }
  if (!uploadData.h) {
    throw new Error('Resumable upload did not return a file handle.')
  }
  return { handle: uploadData.h }
}

// ============================================================
// Template submission (Business Management API)
// ============================================================

import type { MetaTemplateSubmitPayload } from './template-components'

export interface SubmitMessageTemplateArgs {
  wabaId: string
  accessToken: string
  payload: MetaTemplateSubmitPayload
}

export interface SubmitMessageTemplateResult {
  id: string
  status: string
  category?: string
}

/**
 * Submit a message template to Meta for approval.
 *
 * Returns Meta's assigned template id + initial status (typically
 * PENDING). Caller persists `id` as `meta_template_id` so the
 * upcoming edit/delete flows can scope to this exact template (and
 * language variant) via `hsm_id`, rather than nuking every variant
 * with the same name.
 *
 * 429s from Meta (rate limit: 100 creates/hour/WABA) surface as a
 * regular `Error('Meta API error: 429')`. The route handler
 * distinguishes 429 and shows a more actionable toast.
 */
export async function submitMessageTemplate(
  args: SubmitMessageTemplateArgs
): Promise<SubmitMessageTemplateResult> {
  const { wabaId, accessToken, payload } = args
  const url = `${META_API_BASE}/${wabaId}/message_templates`
  const response = await fetch(url, {
    signal: AbortSignal.timeout(15_000),
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(payload),
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = await response.json()
  if (!data?.id) {
    throw new Error('Meta accepted the template but returned no id.')
  }
  return {
    id: String(data.id),
    status: typeof data.status === 'string' ? data.status : 'PENDING',
    category: typeof data.category === 'string' ? data.category : undefined,
  }
}

export interface EditMessageTemplateArgs {
  /** Meta's template id (stored locally as `meta_template_id`). */
  metaTemplateId: string
  accessToken: string
  /** Send the full components array — Meta replaces, not patches. */
  components: MetaTemplateSubmitPayload['components']
  /** Optional — only certain category transitions are allowed by Meta. */
  category?: MetaTemplateSubmitPayload['category']
  /** Delivery time limit; absent leaves Meta's as it is. */
  messageSendTtlSeconds?: number
}

export interface EditMessageTemplateResult {
  success: boolean
}

/**
 * Edit an existing (APPROVED or REJECTED) message template.
 *
 * Meta caps edits at 10 per 30 days (and 1 per 24h for APPROVED
 * templates). Every edit re-triggers review, so the status flips
 * back to PENDING until Meta approves the new components.
 *
 * Note: PENDING / DISABLED / IN_APPEAL templates cannot be edited
 * — the route handler enforces that before calling here.
 */
export async function editMessageTemplate(
  args: EditMessageTemplateArgs
): Promise<EditMessageTemplateResult> {
  const { metaTemplateId, accessToken, components, category, messageSendTtlSeconds } = args
  const body: Record<string, unknown> = { components }
  if (category) body.category = category
  if (typeof messageSendTtlSeconds === 'number') body.message_send_ttl_seconds = messageSendTtlSeconds
  const response = await fetch(`${META_API_BASE}/${metaTemplateId}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
  const data = await response.json().catch(() => ({}))
  return { success: data?.success !== false }
}

type TemplateCallArgs = { metaTemplateId: string; accessToken: string }

/** Ask Meta to end a template's pause. False when Meta answers that it did not; the caller reads the status afterwards. */
export async function unpauseMessageTemplate({ metaTemplateId, accessToken }: TemplateCallArgs): Promise<boolean> {
  const response = await fetch(`${META_API_BASE}/${metaTemplateId}/unpause`, {
    signal: AbortSignal.timeout(15_000),
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  if (!response.ok) await throwMetaError(response, `Meta API error: ${response.status}`)
  const data = await response.json().catch(() => null)
  return data?.success !== false
}

/** One template's status as Meta has it now. */
export async function readTemplateStatus({ metaTemplateId, accessToken }: TemplateCallArgs): Promise<{ status: string; rejectedReason: unknown }> {
  const response = await fetch(`${META_API_BASE}/${metaTemplateId}?fields=status,rejected_reason`, {
    signal: AbortSignal.timeout(15_000),
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  if (!response.ok) await throwMetaError(response, `Meta API error: ${response.status}`)
  const data = await response.json()
  if (typeof data?.status !== 'string') throw new Error('Meta gave no template status')
  return { status: data.status, rejectedReason: data.rejected_reason }
}

export interface DeleteMessageTemplateArgs {
  wabaId: string
  accessToken: string
  name: string
  /**
   * Without `hsm_id`, Meta deletes EVERY language variant of the
   * template with this `name`. Pass the row's `meta_template_id`
   * to scope to a single variant.
   */
  metaTemplateId?: string
}

/**
 * Delete a message template on Meta. Pass `metaTemplateId` to scope
 * to a single language variant — otherwise Meta nukes every variant
 * sharing the same `name`.
 */
export async function deleteMessageTemplate(
  args: DeleteMessageTemplateArgs
): Promise<void> {
  const { wabaId, accessToken, name, metaTemplateId } = args
  const params = new URLSearchParams({ name })
  if (metaTemplateId) params.set('hsm_id', metaTemplateId)
  const url = `${META_API_BASE}/${wabaId}/message_templates?${params.toString()}`
  const response = await fetch(url, {
    signal: AbortSignal.timeout(15_000),
    method: 'DELETE',
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  // Treat a 404 as a no-op — the template is already gone on Meta's
  // side, and we still want the local row removed.
  if (response.status === 404) return
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
}

// ============================================================
// Reactions
// ============================================================

export interface SendReactionMessageArgs {
  phoneNumberId: string
  accessToken: string
  to: string
  /** Meta's message_id of the message being reacted to. */
  targetMessageId: string
  /** Single emoji, or empty string to remove an existing reaction. */
  emoji: string
}

/**
 * Send a reaction (or removal) to a previously-exchanged message.
 * Empty `emoji` removes the reaction per Meta's spec.
 */
export async function sendReactionMessage(
  args: SendReactionMessageArgs
): Promise<MetaSendResult> {
  const { phoneNumberId, accessToken, to, targetMessageId, emoji } = args
  const url = `${META_API_BASE}/${phoneNumberId}/messages`
  const response = await fetch(url, {
    signal: AbortSignal.timeout(15_000),
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      ...recipientFields(to),
      type: 'reaction',
      reaction: { message_id: targetMessageId, emoji },
    }),
  })
  if (!response.ok) {
    await throwSendError(phoneNumberId, response, `Meta API error: ${response.status}`)
  }
  const data = await response.json()
  return { messageId: data.messages[0].id }
}

// ============================================================
// Typing indicator (rides on the read receipt)
// ============================================================

export interface SendTypingIndicatorArgs {
  phoneNumberId: string
  accessToken: string
  /** Meta's wamid of the INBOUND message we're about to answer — must
   *  come from a received-message webhook, not one of our own sends. */
  messageId: string
}

/**
 * v1.3-q: mark an inbound message as read (blue ticks), with no typing indicator. Meta marks the
 * earlier messages of that chat as read too.
 *   https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/mark-message-as-read
 */
export async function markMessageRead(args: {
  phoneNumberId: string
  accessToken: string
  /** Meta's wamid of the customer's message. */
  messageId: string
}): Promise<void> {
  const response = await fetch(`${META_API_BASE}/${args.phoneNumberId}/messages`, {
    signal: AbortSignal.timeout(15_000),
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${args.accessToken}`,
    },
    body: JSON.stringify({ messaging_product: 'whatsapp', status: 'read', message_id: args.messageId }),
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
}

/**
 * Mark an inbound message as read AND show "typing…" to the customer.
 *
 * One request does both: Meta's typing indicator is a field on the
 * read-status update. The indicator clears after 25 seconds or as soon
 * as the business sends a message, whichever comes first, so there is
 * nothing to cancel. Meta asks that it only be shown when a reply is
 * actually coming.
 *   https://developers.facebook.com/docs/whatsapp/cloud-api/typing-indicators
 *
 * Returns nothing — the endpoint answers `{ success: true }` and mints
 * no message id. Callers should treat it as best-effort: a failure here
 * must never block the reply that follows.
 */
export async function sendTypingIndicator(
  args: SendTypingIndicatorArgs
): Promise<void> {
  const { phoneNumberId, accessToken, messageId } = args
  const url = `${META_API_BASE}/${phoneNumberId}/messages`
  const response = await fetch(url, {
    signal: AbortSignal.timeout(15_000),
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      status: 'read',
      message_id: messageId,
      typing_indicator: { type: 'text' },
    }),
  })
  if (!response.ok) {
    await throwMetaError(response, `Meta API error: ${response.status}`)
  }
}

// ============================================================
// Interactive (button replies + list messages)
// ============================================================
//
// Meta's two flavours of interactive message — used by the Flows
// engine to drive scripted chatbot menus. Caller passes plain
// JS values; helpers shape the Meta payload and enforce Meta's
// limits BEFORE the network call so the failure mode is a
// developer-facing error rather than a customer-facing one.

/**
 * Meta limits for interactive messages, hard-coded so violations
 * fail at build/save time rather than as a 400 from the Meta API
 * mid-conversation. See:
 *   https://developers.facebook.com/docs/whatsapp/cloud-api/messages/interactive-reply-buttons-messages
 *   https://developers.facebook.com/docs/whatsapp/cloud-api/messages/interactive-list-messages
 */

export interface InteractiveButton {
  /** Stable id sent back in the webhook when tapped (≤ 256 chars). */
  id: string
  /** Visible label (≤ 20 chars per Meta). */
  title: string
  action?: InteractiveButtonAction
}

export interface SendInteractiveButtonsArgs {
  phoneNumberId: string
  accessToken: string
  to: string
  /** The body text — what the customer reads above the buttons. */
  bodyText: string
  /** Optional plain-text header (≤ 60 chars). */
  headerText?: string
  media?: Exclude<InteractiveMedia, { type: 'location' }>
  /** Optional grey footer line under the buttons (≤ 60 chars). */
  footerText?: string
  /** 1–3 buttons. Validated against Meta's limits before sending. */
  buttons: InteractiveButton[]
  /** Meta's message_id of the message being replied to (quote preview). */
  contextMessageId?: string
}

/**
 * Send an interactive message with up to 3 inline reply buttons. The
 * customer taps one and Meta delivers a webhook with
 * `messages[0].interactive.button_reply.id` set to the matching button.id.
 *
 * Validation throws BEFORE the network call so misconfigured flows
 * fail at save time, not during a live conversation.
 */
export async function sendInteractiveButtons(
  args: SendInteractiveButtonsArgs
): Promise<MetaSendResult> {
  const {
    phoneNumberId, accessToken, to,
    bodyText, headerText, footerText, buttons, contextMessageId, media,
  } = args
  validateInteractiveBody(bodyText)
  validateInteractiveHeaderFooter(headerText, footerText)
  if (media && headerText?.trim()) throw new Error('Media headers cannot include text headers')
  const urlButtons = buttons.filter(b => b.action?.type === 'url')
  if (urlButtons.length && (buttons.length !== 1 || urlButtons.length !== 1)) {
    throw new Error('A URL button must be sent alone')
  }
  const urlAction = urlButtons[0]?.action
  if (urlAction?.type === 'url') {
    let parsed: URL
    try { parsed = new URL(urlAction.url) } catch { throw new Error('Invalid button URL') }
    if (!['https:', 'http:'].includes(parsed.protocol)) throw new Error('Invalid button URL')
  }
  if (buttons.length < 1 || buttons.length > INTERACTIVE_LIMITS.maxButtons) {
    throw new Error(
      ti('buttonCount', { max: INTERACTIVE_LIMITS.maxButtons, got: buttons.length })
    )
  }
  const seenButtonIds = new Set<string>()
  for (const btn of buttons) {
    if (!btn.id) throw new Error(ti('buttonMissingId'))
    // Duplicate button ids make the tapped-button webhook ambiguous —
    // Meta rejects them, and the pre-flight validator (interactive.ts)
    // rejects them too, so guard here to keep the two paths in step.
    if (seenButtonIds.has(btn.id)) {
      throw new Error(ti('duplicateButtonId', { id: btn.id }))
    }
    seenButtonIds.add(btn.id)
    if (!btn.title) throw new Error(ti('buttonMissingTitle', { id: btn.id }))
    if (btn.title.length > INTERACTIVE_LIMITS.buttonTitleMaxLength) {
      throw new Error(
        ti('buttonTitleTooLong', { title: btn.title, max: INTERACTIVE_LIMITS.buttonTitleMaxLength })
      )
    }
  }

  const interactive: Record<string, unknown> = {
    type: 'button',
    body: { text: bodyText },
    action: {
      buttons: buttons.map((b) => ({
        type: 'reply',
        reply: { id: b.id, title: b.title },
      })),
    },
  }
  if (urlAction?.type === 'url') {
    interactive.type = 'cta_url'
    interactive.action = { name: 'cta_url', parameters: { display_text: buttons[0].title, url: urlAction.url } }
  }
  if (headerText) interactive.header = { type: 'text', text: headerText }
  if (media) interactive.header = {
    type: media.type,
    [media.type]: { link: media.url, ...(media.type === 'document' && media.filename ? { filename: media.filename } : {}) },
  }
  if (footerText) interactive.footer = { text: footerText }

  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    ...recipientFields(to),
    type: 'interactive',
    interactive,
  }
  if (contextMessageId) body.context = { message_id: contextMessageId }

  const url = `${META_API_BASE}/${phoneNumberId}/messages`
  const response = await fetch(url, {
    signal: AbortSignal.timeout(15_000),
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    await throwSendError(phoneNumberId, response, `Meta API error: ${response.status}`)
  }
  const data = await response.json()
  return { messageId: data.messages[0].id }
}

export interface InteractiveListRow {
  /** Stable id sent back in the webhook when tapped (≤ 200 chars). */
  id: string
  /** Visible row title (≤ 24 chars per Meta). */
  title: string
  /** Optional secondary line shown under the title (≤ 72 chars). */
  description?: string
}

export interface InteractiveListSection {
  /** Optional section header shown above its rows. */
  title?: string
  rows: InteractiveListRow[]
}

export interface SendInteractiveListArgs {
  phoneNumberId: string
  accessToken: string
  to: string
  bodyText: string
  /** Label of the tap-to-expand button on the message bubble. */
  buttonLabel: string
  headerText?: string
  footerText?: string
  /**
   * 1–10 rows TOTAL across all sections. Meta caps the *total*, not
   * per-section. Validation enforces this before send.
   */
  sections: InteractiveListSection[]
  contextMessageId?: string
}

/**
 * Send an interactive message with a tap-to-expand list of selectable
 * rows. Use when there are more options than the 3-button limit allows.
 * Webhook arrives with `messages[0].interactive.list_reply.id` set to
 * the matching row.id.
 */
export async function sendInteractiveList(
  args: SendInteractiveListArgs
): Promise<MetaSendResult> {
  const {
    phoneNumberId, accessToken, to,
    bodyText, buttonLabel, headerText, footerText, sections, contextMessageId,
  } = args
  validateInteractiveBody(bodyText)
  validateInteractiveHeaderFooter(headerText, footerText)
  if (!buttonLabel) throw new Error(ti('listRequiresButtonLabel'))
  if (buttonLabel.length > INTERACTIVE_LIMITS.buttonTitleMaxLength) {
    throw new Error(
      ti('listButtonLabelTooLong', { label: buttonLabel, max: INTERACTIVE_LIMITS.buttonTitleMaxLength })
    )
  }
  if (sections.length < 1 || sections.length > INTERACTIVE_LIMITS.maxListSections) {
    throw new Error(
      ti('listSectionCount', { max: INTERACTIVE_LIMITS.maxListSections, got: sections.length })
    )
  }
  const totalRows = sections.reduce((sum, s) => sum + s.rows.length, 0)
  if (totalRows < 1 || totalRows > INTERACTIVE_LIMITS.maxListRowsTotal) {
    throw new Error(
      ti('listRowCount', { max: INTERACTIVE_LIMITS.maxListRowsTotal, got: totalRows })
    )
  }
  const seenIds = new Set<string>()
  for (const section of sections) {
    for (const row of section.rows) {
      if (!row.id) throw new Error(ti('listRowMissingId'))
      if (seenIds.has(row.id)) {
        throw new Error(ti('duplicateRowId', { id: row.id }))
      }
      seenIds.add(row.id)
      if (!row.title) throw new Error(ti('listRowMissingTitle', { id: row.id }))
      if (row.title.length > INTERACTIVE_LIMITS.listRowTitleMaxLength) {
        throw new Error(
          ti('listRowTitleTooLong', { title: row.title, max: INTERACTIVE_LIMITS.listRowTitleMaxLength })
        )
      }
      if (
        row.description &&
        row.description.length > INTERACTIVE_LIMITS.listRowDescriptionMaxLength
      ) {
        throw new Error(
          ti('listRowDescriptionTooLong', { id: row.id, max: INTERACTIVE_LIMITS.listRowDescriptionMaxLength })
        )
      }
    }
  }

  const interactive: Record<string, unknown> = {
    type: 'list',
    body: { text: bodyText },
    action: {
      button: buttonLabel,
      sections: sections.map((s) => ({
        ...(s.title ? { title: s.title } : {}),
        rows: s.rows.map((r) => ({
          id: r.id,
          title: r.title,
          ...(r.description ? { description: r.description } : {}),
        })),
      })),
    },
  }
  if (headerText) interactive.header = { type: 'text', text: headerText }
  if (footerText) interactive.footer = { text: footerText }

  const body: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    ...recipientFields(to),
    type: 'interactive',
    interactive,
  }
  if (contextMessageId) body.context = { message_id: contextMessageId }

  const url = `${META_API_BASE}/${phoneNumberId}/messages`
  const response = await fetch(url, {
    signal: AbortSignal.timeout(15_000),
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    await throwSendError(phoneNumberId, response, `Meta API error: ${response.status}`)
  }
  const data = await response.json()
  return { messageId: data.messages[0].id }
}

function validateInteractiveBody(bodyText: string): void {
  if (!bodyText) throw new Error(ti('bodyRequired'))
  if (bodyText.length > INTERACTIVE_LIMITS.bodyMaxLength) {
    throw new Error(
      ti('bodyTooLong', { max: INTERACTIVE_LIMITS.bodyMaxLength })
    )
  }
}

function validateInteractiveHeaderFooter(
  headerText: string | undefined,
  footerText: string | undefined,
): void {
  if (headerText && headerText.length > INTERACTIVE_LIMITS.headerTextMaxLength) {
    throw new Error(
      ti('headerTooLong', { max: INTERACTIVE_LIMITS.headerTextMaxLength })
    )
  }
  if (footerText && footerText.length > INTERACTIVE_LIMITS.footerMaxLength) {
    throw new Error(
      ti('footerTooLong', { max: INTERACTIVE_LIMITS.footerMaxLength })
    )
  }
}

// ============================================================
// Media
// ============================================================

export interface GetMediaUrlArgs {
  mediaId: string
  accessToken: string
  signal?: AbortSignal
}

/**
 * Resolve a media ID to Meta's (short-lived, authenticated) CDN URL
 * plus the MIME type. Step one of the media-proxy flow.
 *
 * `fileSize` is Meta's `file_size` (bytes) and is what lets the
 * inbound mirror (issue #466) reject a file the `chat-media` bucket
 * would refuse WITHOUT downloading it first — a 90 MB document costs
 * nothing to skip here and a full transfer to skip after the fact.
 * Null when Meta omits the field or sends something non-numeric.
 */
export async function getMediaUrl(
  args: GetMediaUrlArgs
): Promise<{ url: string; mimeType: string; fileSize: number | null }> {
  const { mediaId, accessToken, signal } = args
  const response = await fetch(`${META_API_BASE}/${mediaId}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal,
  })
  if (!response.ok) {
    await throwMetaError(response, `Media fetch failed: ${response.status}`)
  }
  const data = await response.json()
  if (!data.url) throw new Error('Media URL not found in Meta response')
  // Meta documents file_size as a number but has been observed sending
  // it as a numeric string; Number() handles both and NaN-guards junk.
  const size = Number(data.file_size)
  return {
    url: data.url,
    mimeType: data.mime_type || 'application/octet-stream',
    fileSize: Number.isFinite(size) && size >= 0 ? size : null,
  }
}

export interface DownloadMediaArgs {
  downloadUrl: string
  accessToken: string
  /** One `bytes=a-b` range to ask for. */
  range?: string
}

/**
 * Fetch the binary bytes for a media URL obtained from getMediaUrl.
 * Step two of the media-proxy flow.
 */
export async function downloadMedia(
  args: DownloadMediaArgs
): Promise<{ buffer: Buffer; contentType: string; contentRange?: string }> {
  const { downloadUrl, accessToken, range } = args
  const response = await fetch(downloadUrl, {
    headers: { Authorization: `Bearer ${accessToken}`, ...(range ? { Range: range } : {}) },
  })
  const contentRange = response.status === 206 ? response.headers.get('content-range') : null
  // A refused or unclear part: the whole file, as without a range.
  if (range && response.status !== 200 && !/^bytes \d+-\d+\/\d+$/.test(contentRange ?? '')) {
    await response.body?.cancel()
    return downloadMedia({ downloadUrl, accessToken })
  }
  if (!response.ok) {
    throw new Error(`Media download failed: ${response.status}`)
  }
  const contentType =
    response.headers.get('content-type') || 'application/octet-stream'
  const buffer = Buffer.from(await response.arrayBuffer())
  return { buffer, contentType, ...(contentRange ? { contentRange } : {}) }
}

// ============================================================
// WhatsApp Flows (forms)
// ============================================================
//
// A form is a Meta Flow owned by the WABA: create it, upload its Flow JSON,
// publish it, then send it as an interactive `flow` message. Neither tokens
// nor request bodies are logged here; errors carry only Meta's envelope.

const tf = getT('Validation.forms')

/** Meta caps the flow CTA button at 30 characters. */
export const FLOW_CTA_MAX_LENGTH = 30

/** Meta's Flow categories (the same values a form row stores). */
export type MetaFlowCategory =
  | 'SIGN_UP' | 'SIGN_IN' | 'APPOINTMENT_BOOKING' | 'LEAD_GENERATION'
  | 'CONTACT_US' | 'CUSTOMER_SUPPORT' | 'SURVEY' | 'OTHER'

export interface MetaFlowValidationError {
  error?: string
  error_type?: string
  message?: string
  line_start?: number
  line_end?: number
  column_start?: number
  column_end?: number
  pointers?: unknown[]
}

async function flowRequest(
  url: string,
  accessToken: string,
  init: { method: string; body?: BodyInit; json?: unknown },
): Promise<Record<string, unknown>> {
  const headers: Record<string, string> = { Authorization: `Bearer ${accessToken}` }
  let body = init.body
  if (init.json !== undefined) {
    headers['Content-Type'] = 'application/json'
    body = JSON.stringify(init.json)
  }
  const response = await fetch(url, { method: init.method, headers, body, signal: AbortSignal.timeout(20_000) })
  if (!response.ok) await throwMetaError(response, `Meta API error: ${response.status}`)
  const data = await response.json().catch(() => ({}))
  return data && typeof data === 'object' ? (data as Record<string, unknown>) : {}
}

function flowValidationErrors(value: unknown): MetaFlowValidationError[] {
  return Array.isArray(value)
    ? (value.filter((e) => e && typeof e === 'object') as MetaFlowValidationError[])
    : []
}

export interface CreateFlowArgs {
  wabaId: string
  accessToken: string
  name: string
  categories: MetaFlowCategory[]
  /** Only for endpoint-backed forms; must be HTTPS. */
  endpointUri?: string
}

/** Creates an empty draft Flow on the WABA and returns Meta's flow id. */
export async function createFlow(args: CreateFlowArgs): Promise<{ id: string }> {
  const { wabaId, accessToken, name, categories, endpointUri } = args
  const data = await flowRequest(`${META_API_BASE}/${wabaId}/flows`, accessToken, {
    method: 'POST',
    json: { name, categories, ...(endpointUri ? { endpoint_uri: endpointUri } : {}) },
  })
  if (!data.id) throw new Error('Meta created the flow but returned no id.')
  return { id: String(data.id) }
}

export interface UpdateFlowMetadataArgs {
  flowId: string
  accessToken: string
  name?: string
  categories?: MetaFlowCategory[]
  endpointUri?: string
}

/** Renames a flow or changes its categories or endpoint. Only the given fields are sent. */
export async function updateFlowMetadata(args: UpdateFlowMetadataArgs): Promise<void> {
  const { flowId, accessToken, name, categories, endpointUri } = args
  const json: Record<string, unknown> = {}
  if (name !== undefined) json.name = name
  if (categories !== undefined) json.categories = categories
  if (endpointUri !== undefined) json.endpoint_uri = endpointUri
  await flowRequest(`${META_API_BASE}/${flowId}`, accessToken, { method: 'POST', json })
}

export interface UploadFlowJsonArgs {
  flowId: string
  accessToken: string
  flowJson: unknown
}

/**
 * Replaces the flow's Flow JSON. Meta answers 200 even when the JSON is
 * invalid; the problems come back as `validation_errors` and block publish.
 */
export async function uploadFlowJson(
  args: UploadFlowJsonArgs,
): Promise<{ validation_errors: MetaFlowValidationError[] }> {
  const { flowId, accessToken, flowJson } = args
  const form = new FormData()
  form.append('file', new Blob([JSON.stringify(flowJson)], { type: 'application/json' }), 'flow.json')
  form.append('name', 'flow.json')
  form.append('asset_type', 'FLOW_JSON')
  const data = await flowRequest(`${META_API_BASE}/${flowId}/assets`, accessToken, { method: 'POST', body: form })
  return { validation_errors: flowValidationErrors(data.validation_errors) }
}

export interface FlowIdArgs {
  flowId: string
  accessToken: string
}

/** Publishes a draft flow. Irreversible: a published flow can only be deprecated. */
export async function publishFlow(args: FlowIdArgs): Promise<void> {
  await flowRequest(`${META_API_BASE}/${args.flowId}/publish`, args.accessToken, { method: 'POST' })
}

/** Deprecates a published flow so it can no longer be sent. */
export async function deprecateFlow(args: FlowIdArgs): Promise<void> {
  await flowRequest(`${META_API_BASE}/${args.flowId}/deprecate`, args.accessToken, { method: 'POST' })
}

/** Deletes a draft flow. A flow Meta no longer has (404) counts as deleted. */
export async function deleteFlow(args: FlowIdArgs): Promise<void> {
  const response = await fetch(`${META_API_BASE}/${args.flowId}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${args.accessToken}` },
    signal: AbortSignal.timeout(20_000),
  })
  if (response.status === 404) return
  if (!response.ok) await throwMetaError(response, `Meta API error: ${response.status}`)
}

export interface GetFlowArgs extends FlowIdArgs {
  /** Defaults to status, validation_errors and preview. */
  fields?: Array<'status' | 'validation_errors' | 'preview'>
}

export interface MetaFlowInfo {
  /** DRAFT, PUBLISHED, DEPRECATED, BLOCKED or THROTTLED. */
  status: string
  validation_errors: MetaFlowValidationError[]
  preview_url?: string
}

/** Reads a flow's status, validation errors and its web preview link. */
export async function getFlow(args: GetFlowArgs): Promise<MetaFlowInfo> {
  const fields = (args.fields ?? ['status', 'validation_errors', 'preview'])
    .map((field) => (field === 'preview' ? 'preview.invalidate(false)' : field))
  const params = new URLSearchParams({ fields: fields.join(',') })
  const data = await flowRequest(`${META_API_BASE}/${args.flowId}?${params.toString()}`, args.accessToken, { method: 'GET' })
  const preview = data.preview && typeof data.preview === 'object' ? (data.preview as { preview_url?: unknown }) : null
  return {
    status: typeof data.status === 'string' ? data.status : 'DRAFT',
    validation_errors: flowValidationErrors(data.validation_errors),
    ...(typeof preview?.preview_url === 'string' ? { preview_url: preview.preview_url } : {}),
  }
}

/** One entity of a flow's health_status: the flow, its WhatsApp Business Account, a phone number or the app. */
export interface MetaFlowHealthEntity {
  entityType: string
  id: string | null
  canSendMessage: string
  errors: Array<{ code: number | null; description: string | null; solution: string | null }>
}

export interface MetaFlowHealth {
  status: string
  /** The WhatsApp Business Account that owns the flow, when Meta returns it. */
  wabaId: string | null
  /** AVAILABLE, LIMITED or BLOCKED; null when Meta returned no health status. */
  canSendMessage: string | null
  entities: MetaFlowHealthEntity[]
}

const metaText = (value: unknown): string | null => (typeof value === 'string' && value ? value.slice(0, 500) : null)

/** Whether Meta lets a flow be sent, and why not: GET /{flow-id}?fields=status,health_status,whatsapp_business_account. */
export async function getFlowHealth(args: GetFlowArgs): Promise<MetaFlowHealth> {
  const data = await flowRequest(`${META_API_BASE}/${args.flowId}?fields=status,health_status,whatsapp_business_account`,
    args.accessToken, { method: 'GET' })
  const health = (data.health_status ?? {}) as { can_send_message?: unknown; entities?: unknown }
  const waba = data.whatsapp_business_account as { id?: unknown } | undefined
  const entities = Array.isArray(health.entities) ? health.entities.slice(0, 20) : []
  return {
    status: typeof data.status === 'string' ? data.status : 'UNKNOWN',
    wabaId: metaText(waba?.id),
    canSendMessage: metaText(health.can_send_message),
    entities: entities.map((raw) => {
      const e = (raw ?? {}) as Record<string, unknown>
      const errors = Array.isArray(e.errors) ? e.errors.slice(0, 10) : []
      return {
        entityType: metaText(e.entity_type) ?? 'UNKNOWN',
        id: metaText(e.id),
        canSendMessage: metaText(e.can_send_message) ?? 'UNKNOWN',
        errors: errors.map((x) => {
          const er = (x ?? {}) as Record<string, unknown>
          return {
            code: typeof er.error_code === 'number' ? er.error_code : null,
            description: metaText(er.error_description),
            solution: metaText(er.possible_solution),
          }
        }),
      }
    }),
  }
}

/** The Meta app an access token was issued for (GET /app): a flow can only be sent with a token of its own app. */
export async function getTokenApp(accessToken: string): Promise<{ id: string | null; name: string | null }> {
  const data = await flowRequest(`${META_API_BASE}/app?fields=id,name`, accessToken, { method: 'GET' })
  return { id: metaText(data.id), name: metaText(data.name) }
}

/** How Meta sees a phone number (mode, platform, status): a number outside LIVE Cloud API mode cannot send flows. */
export async function getPhoneNumberState(args: { phoneNumberId: string; accessToken: string }): Promise<Record<string, string | null>> {
  if (!META_NUMERIC_ID.test(args.phoneNumberId)) throw new Error(tc('wabaIdInvalid'))
  const fields = ['account_mode', 'platform_type', 'status', 'code_verification_status', 'name_status', 'display_phone_number']
  const data = await flowRequest(`${META_API_BASE}/${args.phoneNumberId}?fields=${fields.join(',')}`, args.accessToken, { method: 'GET' })
  return Object.fromEntries(fields.map((f) => [f, metaText(data[f])]))
}

/** The flows of a WhatsApp Business Account (first 100): id, name and status only. */
export async function listWabaFlows(args: { wabaId: string; accessToken: string }): Promise<{ id: string; name: string | null; status: string | null }[]> {
  if (!META_NUMERIC_ID.test(args.wabaId)) throw new Error(tc('wabaIdInvalid'))
  const data = await flowRequest(`${META_API_BASE}/${args.wabaId}/flows?fields=id,name,status&limit=100`, args.accessToken, { method: 'GET' })
  const rows = Array.isArray(data.data) ? data.data : []
  return rows.map((r) => r as Record<string, unknown>).filter((r) => typeof r.id === 'string')
    .map((r) => ({ id: r.id as string, name: metaText(r.name), status: metaText(r.status) }))
}

/** The WhatsApp Business Accounts a business owns (first 100), by id. */
export async function listBusinessWabaIds(args: { businessId: string; accessToken: string }): Promise<string[]> {
  if (!META_NUMERIC_ID.test(args.businessId)) throw new Error(tc('wabaIdInvalid'))
  const data = await flowRequest(`${META_API_BASE}/${args.businessId}/owned_whatsapp_business_accounts?fields=id&limit=100`, args.accessToken, { method: 'GET' })
  const rows = Array.isArray(data.data) ? data.data : []
  return rows.map((r) => (r as { id?: unknown }).id).filter((id): id is string => typeof id === 'string')
}

/** The phone number ids of a WhatsApp Business Account (first 100), to check a number really belongs to it. */
export async function getWabaPhoneNumberIds(args: { wabaId: string; accessToken: string }): Promise<string[]> {
  if (!META_NUMERIC_ID.test(args.wabaId)) throw new Error(tc('wabaIdInvalid'))
  const data = await flowRequest(`${META_API_BASE}/${args.wabaId}/phone_numbers?fields=id&limit=100`, args.accessToken, { method: 'GET' })
  const rows = Array.isArray(data.data) ? data.data : []
  return rows.map((r) => (r as { id?: unknown }).id).filter((id): id is string => typeof id === 'string')
}

export interface SendFlowMessageArgs {
  phoneNumberId: string
  accessToken: string
  to: string
  flowId: string
  /** Name the flow by its name instead of flowId (Meta resolves it inside the sending number's account). */
  flowName?: string
  /** Our one-time token; Meta echoes it back with the submission. */
  flowToken: string
  /** CTA button text, at most 30 characters. */
  cta: string
  body: string
  header?: string
  footer?: string
  /** First screen to open. */
  screen: string
  /** Initial data for the first screen; that screen must declare these keys. */
  data?: Record<string, unknown>
  /** `draft` sends an unpublished flow (testing only). */
  mode?: 'published' | 'draft'
}

/** Sends a flow as an interactive message. Only inside the 24-hour window. */
export async function sendFlowMessage(args: SendFlowMessageArgs): Promise<{ whatsapp_message_id: string }> {
  const { phoneNumberId, accessToken, to, flowId, flowName, flowToken, cta, body, header, footer, screen, data, mode } = args
  validateInteractiveBody(body)
  validateInteractiveHeaderFooter(header, footer)
  if (!cta.trim()) throw new Error(tf('ctaRequired'))
  if (cta.length > FLOW_CTA_MAX_LENGTH) throw new Error(tf('ctaTooLong', { max: FLOW_CTA_MAX_LENGTH }))
  const parameters: Record<string, unknown> = {
    flow_message_version: '3',
    flow_token: flowToken,
    ...(flowName ? { flow_name: flowName } : { flow_id: flowId }),
    flow_cta: cta,
    flow_action: 'navigate',
    flow_action_payload: { screen, ...(data && Object.keys(data).length > 0 ? { data } : {}) },
  }
  if (mode === 'draft') parameters.mode = 'draft'
  const interactive: Record<string, unknown> = {
    type: 'flow',
    ...(header ? { header: { type: 'text', text: header } } : {}),
    body: { text: body },
    ...(footer ? { footer: { text: footer } } : {}),
    action: { name: 'flow', parameters },
  }
  const result = await flowRequest(`${META_API_BASE}/${phoneNumberId}/messages`, accessToken, {
    method: 'POST',
    json: { messaging_product: 'whatsapp', ...recipientFields(to), type: 'interactive', interactive },
  }).catch(async (error: unknown) => {
    if (isTokenError(error)) await reportSendTokenError(phoneNumberId)
    throw error
  })
  const messages = result.messages as Array<{ id?: unknown }> | undefined
  const id = messages?.[0]?.id
  if (typeof id !== 'string') throw new Error('Meta accepted the flow message but returned no id.')
  return { whatsapp_message_id: id }
}

/**
 * Registers the number's business public key (PEM) so Meta can encrypt flow
 * data exchanged with our endpoint. Only the public key ever leaves the server.
 */
export async function setBusinessEncryptionKey(args: {
  phoneNumberId: string
  accessToken: string
  publicKeyPem: string
}): Promise<void> {
  const body = new URLSearchParams({ business_public_key: args.publicKeyPem })
  await flowRequest(`${META_API_BASE}/${args.phoneNumberId}/whatsapp_business_encryption`, args.accessToken, {
    method: 'POST',
    body,
  })
}

// ============================================================
// Embedded Signup (Tech Provider) and business profile
// ============================================================

/**
 * Exchange an Embedded Signup authorization code for a business
 * integration system user token. Server only: the app secret and the
 * returned token never reach the browser and must never be logged.
 * The code is single use, so a retry needs a fresh FB.login.
 */
export async function exchangeEmbeddedSignupCode(args: {
  appId: string
  appSecret: string
  code: string
}): Promise<{ accessToken: string }> {
  const params = new URLSearchParams({ client_id: args.appId, client_secret: args.appSecret, code: args.code })
  const response = await fetch(`${META_API_BASE}/oauth/access_token?${params.toString()}`, {
    signal: AbortSignal.timeout(15_000),
  })
  if (!response.ok) await throwMetaError(response, `Meta API error: ${response.status}`)
  const data = (await response.json()) as { access_token?: unknown }
  if (typeof data.access_token !== 'string' || !data.access_token) {
    throw new Error('Meta did not return an access token for the signup code.')
  }
  return { accessToken: data.access_token }
}

/** The editable fields of a number's WhatsApp business profile, as Meta returns them. */
export interface MetaBusinessProfile {
  about?: string
  address?: string
  description?: string
  email?: string
  websites?: string[]
  vertical?: string
  profile_picture_url?: string
}

const BUSINESS_PROFILE_FIELDS = 'about,address,description,email,profile_picture_url,websites,vertical'

export async function getBusinessProfile(args: {
  phoneNumberId: string
  accessToken: string
}): Promise<MetaBusinessProfile> {
  const response = await fetch(
    `${META_API_BASE}/${args.phoneNumberId}/whatsapp_business_profile?fields=${BUSINESS_PROFILE_FIELDS}`,
    { signal: AbortSignal.timeout(15_000), headers: { Authorization: `Bearer ${args.accessToken}` } },
  )
  if (!response.ok) await throwMetaError(response, `Meta API error: ${response.status}`)
  const data = (await response.json()) as { data?: MetaBusinessProfile[] }
  return data.data?.[0] ?? {}
}

/** Fields to change; `profile_picture_handle` comes from uploadResumableMedia. */
export interface BusinessProfileUpdate {
  about?: string
  address?: string
  description?: string
  email?: string
  websites?: string[]
  vertical?: string
  profile_picture_handle?: string
}

export async function updateBusinessProfile(args: {
  phoneNumberId: string
  accessToken: string
  profile: BusinessProfileUpdate
}): Promise<void> {
  const response = await fetch(`${META_API_BASE}/${args.phoneNumberId}/whatsapp_business_profile`, {
    method: 'POST',
    signal: AbortSignal.timeout(15_000),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${args.accessToken}` },
    body: JSON.stringify({ messaging_product: 'whatsapp', ...args.profile }),
  })
  if (!response.ok) await throwMetaError(response, `Meta API error: ${response.status}`)
}

// ============================================================
// The number's own username (A06, 107)
// ============================================================

type UsernameArgs = { phoneNumberId: string; accessToken: string }

const usernameState = (status: unknown): UsernameNow['state'] =>
  status === 'approved' ? 'active' : status === 'reserved' ? 'reserved' : null

/** The number's username at Meta. Meta leaves `username` out when it has none. */
export async function getNumberUsername(args: UsernameArgs): Promise<UsernameNow> {
  const response = await fetch(`${META_API_BASE}/${args.phoneNumberId}/username`, {
    signal: AbortSignal.timeout(15_000), headers: { Authorization: `Bearer ${args.accessToken}` },
  })
  if (!response.ok) await throwMetaError(response, `Meta API error: ${response.status}`)
  const data = (await response.json()) as { username?: unknown; status?: unknown }
  return typeof data.username === 'string' && data.username
    ? { username: data.username, state: usernameState(data.status) }
    : { username: null, state: 'none' }
}

/** The names Meta keeps for the business that owns the number. */
export async function getUsernameSuggestions(args: UsernameArgs): Promise<string[]> {
  const response = await fetch(`${META_API_BASE}/${args.phoneNumberId}/username_suggestions`, {
    signal: AbortSignal.timeout(15_000), headers: { Authorization: `Bearer ${args.accessToken}` },
  })
  if (!response.ok) await throwMetaError(response, `Meta API error: ${response.status}`)
  const { data } = (await response.json()) as { data?: { username_suggestions?: unknown[] }[] }
  return (data ?? []).flatMap((entry) => entry.username_suggestions ?? []).filter((name) => typeof name === 'string')
}

/**
 * Asks Meta for this username, once. Never sends `transfer_action`, so a name is never taken from another number.
 * Null: Meta said yes without a state we know; the caller reads the name again.
 */
export async function setNumberUsername(args: UsernameArgs & { username: string }): Promise<UsernameNow['state']> {
  const response = await fetch(`${META_API_BASE}/${args.phoneNumberId}/username`, {
    method: 'POST',
    signal: AbortSignal.timeout(15_000),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${args.accessToken}` },
    body: JSON.stringify({ username: args.username }),
  })
  if (!response.ok) await throwMetaError(response, `Meta API error: ${response.status}`)
  return usernameState(((await response.json()) as { status?: unknown }).status)
}

// ============================================================
// Commerce: catalogues, products and commerce settings
// ============================================================

const tc = getT('Validation.commerce')

/** Meta's limits for product list messages. */
export const PRODUCT_MESSAGE_LIMITS = {
  maxProducts: 30,
  maxSections: 10,
  sectionTitleMaxLength: 24,
} as const

/** A product as Meta's catalogue API returns it (the fields we request). */
export interface MetaCatalogProduct {
  id: string
  retailer_id: string
  name: string
  description?: string
  /** Meta's formatted price, e.g. "₹1,234.00" (parse with parseMoney in lib/commerce/money). */
  price?: string
  currency?: string
  image_url?: string
  url?: string
  availability?: string
  /** 'published' or 'staging'; staging products are not shown to customers. */
  visibility?: string
}

export interface MetaCatalogProductsPage {
  products: MetaCatalogProduct[]
  /** Cursor for the next page, or null on the last page. */
  after: string | null
}

const CATALOG_PRODUCT_FIELDS = 'id,retailer_id,name,description,price,currency,image_url,url,availability,visibility'
const META_NUMERIC_ID = /^\d{1,32}$/

/** One page (up to 100) of a catalogue's products. Pass `after` from the previous page. */
export async function getCatalogProducts(args: {
  catalogId: string
  accessToken: string
  after?: string | null
  limit?: number
}): Promise<MetaCatalogProductsPage> {
  if (!META_NUMERIC_ID.test(args.catalogId)) throw new Error(tc('catalogIdInvalid'))
  const params = new URLSearchParams({
    fields: CATALOG_PRODUCT_FIELDS,
    limit: String(Math.min(Math.max(Math.trunc(args.limit ?? 100), 1), 100)),
  })
  if (args.after) params.set('after', args.after)
  const response = await fetch(`${META_API_BASE}/${args.catalogId}/products?${params.toString()}`, {
    signal: AbortSignal.timeout(20_000),
    headers: { Authorization: `Bearer ${args.accessToken}` },
  })
  if (!response.ok) await throwMetaError(response, `Meta API error: ${response.status}`)
  const data = (await response.json()) as {
    data?: MetaCatalogProduct[]
    paging?: { cursors?: { after?: string }; next?: string }
  }
  const products = (data.data ?? []).filter(
    (p) => p && typeof p.id === 'string' && typeof p.retailer_id === 'string' && typeof p.name === 'string',
  )
  // Meta also returns an `after` cursor on the last page; `next` is present only when more exist.
  const after = data.paging?.next ? (data.paging.cursors?.after ?? null) : null
  return { products, after }
}

/** One catalogue item update: absolute values, so sending it twice changes nothing. */
export interface MetaCatalogItemUpdate {
  /** The item's retailer_id (our variant SKU). */
  retailerId: string
  /** Feed format, e.g. "1234.00 INR". */
  price?: string
  availability?: 'in stock' | 'out of stock'
}

/** Most updates Meta accepts in one items_batch call. */
export const CATALOG_BATCH_MAX = 1000

/**
 * Updates price and/or availability of existing catalogue items (Catalog Batch
 * API, items_batch, PRODUCT_ITEM, method UPDATE). Meta applies the batch
 * asynchronously and returns batch handles; per-item problems are reported
 * there, not as an HTTP error. The token needs catalog_management on the
 * catalogue. Only ids, prices and availability are sent.
 */
export async function updateCatalogItems(args: {
  catalogId: string
  accessToken: string
  items: MetaCatalogItemUpdate[]
}): Promise<{ handles: string[] }> {
  if (!META_NUMERIC_ID.test(args.catalogId)) throw new Error(tc('catalogIdInvalid'))
  if (!args.items.length || args.items.length > CATALOG_BATCH_MAX) throw new Error('Invalid catalogue batch size')
  const requests = args.items.map((item) => ({
    method: 'UPDATE',
    data: {
      id: item.retailerId,
      ...(item.price ? { price: item.price } : {}),
      ...(item.availability ? { availability: item.availability } : {}),
    },
  }))
  const response = await fetch(`${META_API_BASE}/${args.catalogId}/items_batch`, {
    method: 'POST',
    signal: AbortSignal.timeout(20_000),
    headers: { Authorization: `Bearer ${args.accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ item_type: 'PRODUCT_ITEM', requests }),
  })
  if (!response.ok) await throwMetaError(response, `Meta API error: ${response.status}`)
  const data = (await response.json().catch(() => ({}))) as { handles?: unknown }
  return { handles: Array.isArray(data.handles) ? data.handles.filter((h): h is string => typeof h === 'string') : [] }
}

/** A whole catalogue item as the Catalog Batch API takes it (store plan Phase 4, full sync). */
export interface MetaCatalogItemData {
  /** retailer_id (our variant SKU). */
  id: string
  title: string
  description: string
  availability: 'in stock' | 'out of stock'
  condition: 'new'
  /** Feed format, e.g. "1234.00 INR". */
  price: string
  link: string
  image_link: string
  brand?: string
  item_group_id?: string
  color?: string
  size?: string
}

/** How much of the Graph rate budget a business has used (X-Business-Use-Case-Usage). */
export interface MetaUsage {
  /** The highest of call_count, total_cputime and total_time, in percent. */
  percent: number
  /** Meta's estimate of minutes until calls are accepted again (0 when not throttled). */
  regainMinutes: number
}

/** Reads X-Business-Use-Case-Usage ({ "<business id>": [{ call_count, total_cputime, total_time, estimated_time_to_regain_access }] }). */
export function parseBusinessUsage(header: string | null | undefined): MetaUsage | null {
  if (!header) return null
  let parsed: unknown
  try { parsed = JSON.parse(header) } catch { return null }
  if (!parsed || typeof parsed !== 'object') return null
  let percent = 0
  let regainMinutes = 0
  let seen = false
  for (const entries of Object.values(parsed as Record<string, unknown>)) {
    if (!Array.isArray(entries)) continue
    for (const entry of entries as Record<string, unknown>[]) {
      if (!entry || typeof entry !== 'object') continue
      seen = true
      for (const key of ['call_count', 'total_cputime', 'total_time']) {
        const value = Number(entry[key])
        if (Number.isFinite(value)) percent = Math.max(percent, value)
      }
      const regain = Number(entry.estimated_time_to_regain_access)
      if (Number.isFinite(regain)) regainMinutes = Math.max(regainMinutes, regain)
    }
  }
  return seen ? { percent, regainMinutes } : null
}

/**
 * Creates or updates whole catalogue items (items_batch, PRODUCT_ITEM). One
 * method per call: an UPDATE never creates (allow_upsert false), so the caller
 * always knows which calls can make a new item. Meta applies the batch
 * asynchronously; the returned handle is polled with checkCatalogBatchStatus.
 * The token needs catalog_management on the catalogue.
 */
export async function sendCatalogItemsBatch(args: {
  catalogId: string
  accessToken: string
  method: 'CREATE' | 'UPDATE'
  items: MetaCatalogItemData[]
}): Promise<{ handles: string[]; usage: MetaUsage | null }> {
  if (!META_NUMERIC_ID.test(args.catalogId)) throw new Error(tc('catalogIdInvalid'))
  if (!args.items.length || args.items.length > CATALOG_BATCH_MAX) throw new Error('Invalid catalogue batch size')
  const response = await fetch(`${META_API_BASE}/${args.catalogId}/items_batch`, {
    method: 'POST',
    signal: AbortSignal.timeout(30_000),
    headers: { Authorization: `Bearer ${args.accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      item_type: 'PRODUCT_ITEM',
      allow_upsert: false,
      requests: args.items.map((data) => ({ method: args.method, data })),
    }),
  })
  if (!response.ok) await throwMetaError(response, `Meta API error: ${response.status}`)
  const data = (await response.json().catch(() => ({}))) as { handles?: unknown }
  return {
    handles: Array.isArray(data.handles) ? data.handles.filter((h): h is string => typeof h === 'string' && h.length > 0 && h.length <= 500) : [],
    usage: parseBusinessUsage(response.headers.get('x-business-use-case-usage')),
  }
}

/** What Meta says about one batch handle. `status` is null when Meta does not know the handle. */
export interface MetaBatchStatus {
  /** 'started' | 'finished' | 'error' | 'canceled' (lower case), or null. */
  status: string | null
  /** retailer_ids Meta refused in this batch. */
  invalidIds: string[]
  /** True when Meta reported more errors than it listed, so a refused item may be missing from invalidIds. */
  errorsTruncated: boolean
}

/** Reads the outcome of an items_batch handle. A read: safe to repeat. Meta's error texts are not returned. */
export async function checkCatalogBatchStatus(args: {
  catalogId: string
  accessToken: string
  handle: string
}): Promise<MetaBatchStatus> {
  if (!META_NUMERIC_ID.test(args.catalogId)) throw new Error(tc('catalogIdInvalid'))
  const params = new URLSearchParams({ handle: args.handle, load_ids_of_invalid_requests: 'true' })
  const response = await fetch(`${META_API_BASE}/${args.catalogId}/check_batch_request_status?${params.toString()}`, {
    signal: AbortSignal.timeout(20_000),
    headers: { Authorization: `Bearer ${args.accessToken}` },
  })
  if (!response.ok) await throwMetaError(response, `Meta API error: ${response.status}`)
  const body = (await response.json().catch(() => ({}))) as { data?: unknown }
  const entry = (Array.isArray(body.data) ? body.data[0] : null) as Record<string, unknown> | null
  if (!entry || typeof entry !== 'object') return { status: null, invalidIds: [], errorsTruncated: false }
  const ids = new Set<string>()
  if (Array.isArray(entry.ids_of_invalid_requests)) for (const id of entry.ids_of_invalid_requests) if (typeof id === 'string') ids.add(id)
  const errors = Array.isArray(entry.errors) ? entry.errors as Record<string, unknown>[] : []
  for (const error of errors) if (error && typeof error.id === 'string') ids.add(error.id)
  const total = Number(entry.errors_total_count)
  return {
    status: typeof entry.status === 'string' ? entry.status.toLowerCase() : null,
    invalidIds: [...ids],
    errorsTruncated: Number.isFinite(total) && total > ids.size,
  }
}

/** The catalogue item with this retailer_id, or null when the catalogue has none. A read: safe to repeat. */
export async function findCatalogItem(args: {
  catalogId: string
  accessToken: string
  retailerId: string
}): Promise<{ id: string } | null> {
  if (!META_NUMERIC_ID.test(args.catalogId)) throw new Error(tc('catalogIdInvalid'))
  const params = new URLSearchParams({
    fields: 'id,retailer_id',
    filter: JSON.stringify({ retailer_id: { eq: args.retailerId } }),
    limit: '5',
  })
  const response = await fetch(`${META_API_BASE}/${args.catalogId}/products?${params.toString()}`, {
    signal: AbortSignal.timeout(20_000),
    headers: { Authorization: `Bearer ${args.accessToken}` },
  })
  if (!response.ok) await throwMetaError(response, `Meta API error: ${response.status}`)
  const body = (await response.json().catch(() => ({}))) as { data?: { id?: unknown; retailer_id?: unknown }[] }
  const match = (Array.isArray(body.data) ? body.data : []).find((p) => p && p.retailer_id === args.retailerId && typeof p.id === 'string')
  return match ? { id: match.id as string } : null
}

/** The catalogues owned by a WhatsApp Business Account. */
export async function getWabaCatalogs(args: {
  wabaId: string
  accessToken: string
}): Promise<{ id: string; name: string }[]> {
  if (!META_NUMERIC_ID.test(args.wabaId)) throw new Error(tc('wabaIdInvalid'))
  const out: { id: string; name: string }[] = []
  let url: string | undefined = `${META_API_BASE}/${args.wabaId}/product_catalogs?fields=id,name&limit=100`
  for (let page = 0; url && page < 5; page++) {
    const response: Response = await fetch(url, {
      signal: AbortSignal.timeout(15_000),
      headers: { Authorization: `Bearer ${args.accessToken}` },
    })
    if (!response.ok) await throwMetaError(response, `Meta API error: ${response.status}`)
    const data = (await response.json()) as { data?: { id?: unknown; name?: unknown }[]; paging?: { next?: string } }
    for (const row of data.data ?? []) {
      if (typeof row.id === 'string') out.push({ id: row.id, name: typeof row.name === 'string' ? row.name : '' })
    }
    url = graphNextPage(data.paging?.next)
  }
  return out
}

/** Shows or hides the catalogue and the cart for a number. */
export async function setCommerceSettings(args: {
  phoneNumberId: string
  accessToken: string
  isCatalogVisible: boolean
  isCartEnabled: boolean
}): Promise<void> {
  const params = new URLSearchParams({
    is_catalog_visible: String(args.isCatalogVisible),
    is_cart_enabled: String(args.isCartEnabled),
  })
  const response = await fetch(`${META_API_BASE}/${args.phoneNumberId}/whatsapp_commerce_settings?${params.toString()}`, {
    method: 'POST',
    signal: AbortSignal.timeout(15_000),
    headers: { Authorization: `Bearer ${args.accessToken}` },
  })
  if (!response.ok) await throwMetaError(response, `Meta API error: ${response.status}`)
}

interface CommerceSendBase {
  phoneNumberId: string
  accessToken: string
  to: string
}

function requireCatalogId(catalogId: string): void {
  if (!META_NUMERIC_ID.test(catalogId ?? '')) throw new Error(tc('catalogIdInvalid'))
}

function requireRetailerId(retailerId: string | undefined): string {
  const id = (retailerId ?? '').trim()
  if (!id || id.length > 200) throw new Error(tc('retailerIdRequired'))
  return id
}

async function postInteractive(args: CommerceSendBase, interactive: Record<string, unknown>): Promise<MetaSendResult> {
  const response = await fetch(`${META_API_BASE}/${args.phoneNumberId}/messages`, {
    signal: AbortSignal.timeout(15_000),
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${args.accessToken}` },
    body: JSON.stringify({ messaging_product: 'whatsapp', ...recipientFields(args.to), type: 'interactive', interactive }),
  })
  if (!response.ok) await throwSendError(args.phoneNumberId, response, `Meta API error: ${response.status}`)
  const data = await response.json()
  return { messageId: data.messages[0].id }
}

/** A single product from a catalogue. Body and footer are optional. */
export async function sendProductMessage(args: CommerceSendBase & {
  catalogId: string
  productRetailerId: string
  bodyText?: string
  footerText?: string
}): Promise<MetaSendResult> {
  requireCatalogId(args.catalogId)
  const productRetailerId = requireRetailerId(args.productRetailerId)
  if (args.bodyText) validateInteractiveBody(args.bodyText)
  validateInteractiveHeaderFooter(undefined, args.footerText)
  return postInteractive(args, {
    type: 'product',
    ...(args.bodyText ? { body: { text: args.bodyText } } : {}),
    ...(args.footerText ? { footer: { text: args.footerText } } : {}),
    action: { catalog_id: args.catalogId, product_retailer_id: productRetailerId },
  })
}

export interface ProductListSection {
  title: string
  productRetailerIds: string[]
}

/**
 * Several products in sections. Header text and body are required; at most 30
 * products across at most 10 sections, and every section needs a title when
 * there is more than one.
 */
export async function sendProductListMessage(args: CommerceSendBase & {
  catalogId: string
  headerText: string
  bodyText: string
  footerText?: string
  sections: ProductListSection[]
}): Promise<MetaSendResult> {
  requireCatalogId(args.catalogId)
  if (!args.headerText?.trim()) throw new Error(tc('headerRequired'))
  validateInteractiveHeaderFooter(args.headerText, args.footerText)
  validateInteractiveBody(args.bodyText)
  const sections = args.sections ?? []
  if (sections.length < 1 || sections.length > PRODUCT_MESSAGE_LIMITS.maxSections) {
    throw new Error(tc('sectionCount', { max: PRODUCT_MESSAGE_LIMITS.maxSections }))
  }
  const total = sections.reduce((sum, s) => sum + (s.productRetailerIds?.length ?? 0), 0)
  if (total > PRODUCT_MESSAGE_LIMITS.maxProducts || sections.some((s) => !s.productRetailerIds?.length)) {
    throw new Error(tc('productCount', { max: PRODUCT_MESSAGE_LIMITS.maxProducts }))
  }
  const wire = sections.map((section) => {
    const title = (section.title ?? '').trim()
    if (sections.length > 1 && !title) throw new Error(tc('sectionTitleRequired'))
    if (title.length > PRODUCT_MESSAGE_LIMITS.sectionTitleMaxLength) {
      throw new Error(tc('sectionTitleTooLong', { max: PRODUCT_MESSAGE_LIMITS.sectionTitleMaxLength }))
    }
    return {
      ...(title ? { title } : {}),
      product_items: section.productRetailerIds.map((id) => ({ product_retailer_id: requireRetailerId(id) })),
    }
  })
  return postInteractive(args, {
    type: 'product_list',
    header: { type: 'text', text: args.headerText },
    body: { text: args.bodyText },
    ...(args.footerText ? { footer: { text: args.footerText } } : {}),
    action: { catalog_id: args.catalogId, sections: wire },
  })
}

/**
 * Two to ten different products of one catalogue as swipeable cards (v3.0-h). Body required; Meta
 * allows no header, footer or buttons.
 * https://developers.facebook.com/documentation/business-messaging/whatsapp/catalogs/interactive-product-carousel-messages
 */
export async function sendProductCarouselMessage(args: CommerceSendBase & {
  catalogId: string
  bodyText: string
  productRetailerIds: string[]
}): Promise<MetaSendResult> {
  requireCatalogId(args.catalogId)
  if (!args.bodyText?.trim()) throw new Error(ti('bodyRequired'))
  validateInteractiveBody(args.bodyText)
  const ids = (args.productRetailerIds ?? []).map(requireRetailerId)
  const { minCards: min, maxCards: max } = PRODUCT_CAROUSEL_LIMITS
  if (ids.length < min || ids.length > max || new Set(ids).size !== ids.length) {
    throw new Error(tc('carouselCount', { min, max }))
  }
  return postInteractive(args, {
    type: 'carousel',
    body: { text: args.bodyText },
    action: {
      cards: ids.map((id, i) => ({
        card_index: i,
        type: 'product',
        action: { product_retailer_id: id, catalog_id: args.catalogId },
      })),
    },
  })
}

/** The number's whole catalogue, optionally with one product as the thumbnail. */
export async function sendCatalogMessage(args: CommerceSendBase & {
  bodyText: string
  footerText?: string
  thumbnailProductRetailerId?: string
}): Promise<MetaSendResult> {
  validateInteractiveBody(args.bodyText)
  validateInteractiveHeaderFooter(undefined, args.footerText)
  const thumbnail = args.thumbnailProductRetailerId ? requireRetailerId(args.thumbnailProductRetailerId) : null
  return postInteractive(args, {
    type: 'catalog_message',
    body: { text: args.bodyText },
    ...(args.footerText ? { footer: { text: args.footerText } } : {}),
    action: {
      name: 'catalog_message',
      ...(thumbnail ? { parameters: { thumbnail_product_retailer_id: thumbnail } } : {}),
    },
  })
}

// ---------------------------------------------------------------------------
// WhatsApp Pay (India, Razorpay gateway): the native order_details bubble.

/**
 * Sends an `order_details` interactive message (the "Review and pay" bubble).
 * `interactive` is built by src/lib/payments/whatsapp-pay/payload.ts; only
 * inside the 24-hour customer service window.
 */
export async function sendOrderDetailsMessage(args: {
  phoneNumberId: string
  accessToken: string
  to: string
  interactive: Record<string, unknown>
}): Promise<MetaSendResult> {
  const { phoneNumberId, accessToken, to, interactive } = args
  const response = await fetch(`${META_API_BASE}/${phoneNumberId}/messages`, {
    signal: AbortSignal.timeout(15_000),
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ messaging_product: 'whatsapp', ...recipientFields(to), type: 'interactive', interactive }),
  })
  if (!response.ok) {
    await throwSendError(phoneNumberId, response, `Meta API error: ${response.status}`)
  }
  const data = await response.json()
  return { messageId: data.messages[0].id }
}

export type PaymentConfigurationStatus = 'active' | 'needs_connecting' | 'needs_testing'

const PAYMENT_CONFIGURATION_STATUS: Record<string, PaymentConfigurationStatus> = {
  active: 'active',
  needs_connecting: 'needs_connecting',
  needs_testing: 'needs_testing',
}

/** The first object anywhere in `value` whose configuration_name equals `name` (depth-limited). */
function findPaymentConfiguration(value: unknown, name: string, depth = 0): Record<string, unknown> | null {
  if (depth > 6 || !value || typeof value !== 'object') return null
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findPaymentConfiguration(item, name, depth + 1)
      if (found) return found
    }
    return null
  }
  const record = value as Record<string, unknown>
  if (record.configuration_name === name) return record
  for (const child of Object.values(record)) {
    const found = findPaymentConfiguration(child, name, depth + 1)
    if (found) return found
  }
  return null
}

/**
 * Looks up one WhatsApp payment configuration on a WABA. The envelope is
 * parsed defensively (flat object or data[].payment_configurations[]): null
 * when no configuration with this name is in the body; status null when it is
 * found but its status is not one we know. A non-OK response throws MetaApiError.
 */
export async function getPaymentConfiguration(args: {
  wabaId: string
  accessToken: string
  name: string
}): Promise<{ status: PaymentConfigurationStatus | null; provider: string | null } | null> {
  const response = await fetch(`${META_API_BASE}/${args.wabaId}/payment_configuration/${encodeURIComponent(args.name)}`, {
    signal: AbortSignal.timeout(15_000),
    headers: { Authorization: `Bearer ${args.accessToken}` },
  })
  if (!response.ok) await throwMetaError(response, `Meta API error: ${response.status}`)
  const body: unknown = await response.json()
  const found = findPaymentConfiguration(body, args.name)
  if (!found) return null
  const status = typeof found.status === 'string' ? PAYMENT_CONFIGURATION_STATUS[found.status.trim().toLowerCase()] : undefined
  return { status: status ?? null, provider: typeof found.provider_name === 'string' ? found.provider_name : null }
}

/** One WhatsApp Pay request as Meta's payment lookup reports it. Ids, amounts and statuses only: Meta's error objects are dropped. */
export interface MetaPaymentLookup {
  referenceId: string
  status: 'pending' | 'captured' | 'unknown'
  /** Amount in paise, only when Meta's offset is 100. */
  amountMinor: number | null
  currency: string | null
  transactions: Array<{
    /** The gateway order id (transaction.id). */
    orderId: string | null
    /** The gateway payment id (transaction.pg_transaction_id). */
    paymentId: string | null
    status: 'success' | 'pending' | 'failed' | 'unknown'
    method: string | null
  }>
}

const LOOKUP_ID = /^[A-Za-z0-9_]{1,64}$/

const lookupId = (value: unknown): string | null => {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return LOOKUP_ID.test(trimmed) ? trimmed : null
}

/**
 * Looks up one WhatsApp Pay request (GET /{phone}/payments/{configuration}/{reference}).
 * The body is parsed defensively: null when no entry carries this reference id.
 * A non-OK response throws MetaApiError.
 */
export async function getPaymentStatus(args: {
  phoneNumberId: string
  accessToken: string
  configurationName: string
  referenceId: string
}): Promise<MetaPaymentLookup | null> {
  const response = await fetch(
    `${META_API_BASE}/${args.phoneNumberId}/payments/${encodeURIComponent(args.configurationName)}/${encodeURIComponent(args.referenceId)}`,
    { signal: AbortSignal.timeout(15_000), headers: { Authorization: `Bearer ${args.accessToken}` } },
  )
  if (!response.ok) await throwMetaError(response, `Meta API error: ${response.status}`)
  const body: unknown = await response.json().catch(() => null)
  const payments = body && typeof body === 'object' && Array.isArray((body as Record<string, unknown>).payments)
    ? ((body as Record<string, unknown>).payments as unknown[]) : []
  const entry = payments.find((p): p is Record<string, unknown> =>
    Boolean(p) && typeof p === 'object' && (p as Record<string, unknown>).reference_id === args.referenceId)
  if (!entry) return null
  const status = entry.status === 'pending' || entry.status === 'captured' ? entry.status : 'unknown'
  const amount = entry.amount && typeof entry.amount === 'object' ? (entry.amount as Record<string, unknown>) : null
  const amountMinor = amount && amount.offset === 100 && typeof amount.value === 'number' && Number.isSafeInteger(amount.value) && amount.value > 0
    ? amount.value : null
  const currency = typeof entry.currency === 'string' && /^[A-Z]{3}$/.test(entry.currency) ? entry.currency : null
  const transactions = (Array.isArray(entry.transactions) ? entry.transactions : [])
    .filter((t): t is Record<string, unknown> => Boolean(t) && typeof t === 'object')
    .slice(0, 50)
    .map((t) => {
      const method = t.method && typeof t.method === 'object' ? (t.method as Record<string, unknown>).type : null
      return {
        orderId: lookupId(t.id),
        paymentId: lookupId(t.pg_transaction_id),
        status: (t.status === 'success' || t.status === 'pending' || t.status === 'failed' ? t.status : 'unknown') as MetaPaymentLookup['transactions'][number]['status'],
        method: typeof method === 'string' && /^[a-z_]{1,32}$/.test(method) ? method : null,
      }
    })
  return { referenceId: args.referenceId, status, amountMinor, currency, transactions }
}

/**
 * Sends an `order_status` interactive message for a WhatsApp Pay request
 * (processing, shipped, completed, canceled). Meta reports a bad transition
 * asynchronously (2046 / 2047) on the returned message id.
 */
export async function sendOrderStatusMessage(args: {
  phoneNumberId: string
  accessToken: string
  to: string
  referenceId: string
  status: 'processing' | 'partially_shipped' | 'shipped' | 'completed' | 'canceled'
  bodyText: string
  description?: string | null
}): Promise<MetaSendResult> {
  const { phoneNumberId, accessToken, to, referenceId, status, bodyText, description } = args
  const interactive = {
    type: 'order_status',
    body: { text: bodyText },
    action: {
      name: 'review_order',
      parameters: {
        reference_id: referenceId,
        order: { status, ...(description ? { description: description.slice(0, 120) } : {}) },
      },
    },
  }
  const response = await fetch(`${META_API_BASE}/${phoneNumberId}/messages`, {
    signal: AbortSignal.timeout(15_000),
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ messaging_product: 'whatsapp', ...recipientFields(to), type: 'interactive', interactive }),
  })
  if (!response.ok) {
    await throwSendError(phoneNumberId, response, `Meta API error: ${response.status}`)
  }
  const data = await response.json()
  return { messageId: data.messages[0].id }
}

export interface UserBlockResult {
  httpStatus: number
  /** Meta lists the customer among the added (or, for an unblock, removed) users. */
  applied: boolean
  /** The error Meta gave for this customer, if any. */
  userErrorCode: number | null
  /** The error of the whole request, if any. */
  errorCode: number | null
}

/**
 * Blocks or unblocks one customer on one number (Meta's block users API). Meta answers a refused customer with an
 * error status and the reason in the body, so every JSON answer is returned; only a network error, a timeout or an
 * answer that is not JSON throws, and then nobody knows whether it took effect.
 *   https://developers.facebook.com/documentation/business-messaging/whatsapp/block-users
 */
export async function setWhatsAppUserBlock(args: {
  phoneNumberId: string
  accessToken: string
  /** The customer's number, with the leading +. */
  user: string
  block: boolean
}): Promise<UserBlockResult> {
  const response = await fetch(`${META_API_BASE}/${args.phoneNumberId}/block_users`, {
    signal: AbortSignal.timeout(15_000),
    method: args.block ? 'POST' : 'DELETE',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${args.accessToken}` },
    body: JSON.stringify({ messaging_product: 'whatsapp', block_users: [{ user: args.user }] }),
  })
  type User = { input?: unknown; wa_id?: unknown; errors?: { code?: unknown }[] }
  const body = (await response.json()) as {
    error?: { code?: unknown }
    block_users?: { added_users?: User[]; removed_users?: User[]; failed_users?: User[] }
  } | null
  const digits = (value: unknown) => String(value ?? '').replace(/\D/g, '')
  const ours = (user: User) => [user.input, user.wa_id].some((value) => digits(value) === digits(args.user))
  const list = (users: User[] | undefined) => (Array.isArray(users) ? users : [])
  const code = (value: unknown) => (typeof value === 'number' ? value : null)
  const done = list(args.block ? body?.block_users?.added_users : body?.block_users?.removed_users)
  return {
    httpStatus: response.status,
    applied: done.some(ours),
    // We name one customer, so the only refusal is theirs.
    userErrorCode: code(list(body?.block_users?.failed_users)[0]?.errors?.[0]?.code),
    errorCode: code(body?.error?.code),
  }
}
