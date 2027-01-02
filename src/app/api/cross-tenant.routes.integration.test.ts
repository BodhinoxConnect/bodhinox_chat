/// <reference types="vite/client" />
// Phase 15 (design 1.2.3): tenant A calls the highest-risk tenant-owned id routes with tenant B's
// ids through the real route handlers, session, membership and CSRF checks. Pass = 403/404 (400
// only where the case says the route validates the body before loading the record) and B's rows
// unchanged. A coverage check lists dynamic routes that are neither mapped nor exempt; the list is
// pinned in KNOWN_UNMAPPED so the gap is visible and cannot grow silently.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { disconnectDatabases } from '@/lib/db/prisma';
import { FEATURE_PERMISSIONS } from '@/lib/auth/permissions';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest,
  type FixtureRole, type TenantFixture, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { encrypt } from '@/lib/whatsapp/encryption';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
// The date calendar's setup publishes a form on Meta: the positive control publishes against these, never the network.
const { wpCalls } = vi.hoisted(() => ({ wpCalls: [] as unknown[][] }));
// Invites to be co-author on Instagram (A06 112): the positive control reads its own, never the network.
vi.mock('@/lib/instagram/graph', async (original) => ({
  ...(await original<typeof import('@/lib/instagram/graph')>()),
  listCollabInvites: async () => ({ invites: [], more: false }),
  answerCollabInvite: async () => { throw new Error('never reached with a foreign account or role'); },
}));
vi.mock('@/lib/whatsapp/meta-api', async (original) => ({
  ...(await original<typeof import('@/lib/whatsapp/meta-api')>()),
  createFlow: async () => ({ id: `p15-flow-${randomUUID()}` }),
  updateFlowMetadata: async () => undefined,
  uploadFlowJson: async () => ({ validation_errors: [] }),
  publishFlow: async () => undefined,
  getFlow: async () => ({ status: 'PUBLISHED' }),
  // An admin's number disconnect tells Meta (best effort): never the network here.
  unsubscribeWabaFromApp: async () => undefined,
  deregisterPhoneNumber: async () => undefined,
  // A number's WhatsApp username (A06): the positive control reads one.
  getNumberUsername: async () => ({ username: null, state: 'none' }),
  getUsernameSuggestions: async () => [],
  setNumberUsername: async () => { throw new Error('never reached with a foreign number or role'); },
  // WhatsApp Pay re-check and cancel (v2.1-b): counted, never the network.
  getPaymentStatus: async (...args: unknown[]) => { wpCalls.push(['lookup', args]); return null; },
  sendOrderStatusMessage: async (...args: unknown[]) => { wpCalls.push(['status', args]); return { messageId: `wamid.p15.${randomUUID()}` }; },
}));

const routeModules = import.meta.glob('/src/app/api/**/route.ts');
const databases = fixtureDatabaseUrls();

type Extra = Record<'task' | 'ticket' | 'ticketView' | 'ticketField' | 'list' | 'segment' | 'team' | 'paymentLink' | 'media' | 'note' | 'attribute' | 'schedule'
  | 'savedFilter' | 'form' | 'mediaKey' | 'igTemplate' | 'igAccount' | 'igPost' | 'customField' | 'dealNote' | 'shopProduct' | 'aiAgent' | 'rewritePrompt' | 'voiceMessage' | 'aiSource' | 'savedReport' | 'autoDiscount' | 'review' | 'collection' | 'post'
  | 'platformImport' | 'metaSyncVariant'
  | 'variant' | 'customerGroup' | 'priceList' | 'discountRule' | 'giftRule' | 'emailCampaign' | 'purchaseOrder' | 'purchaseOrderLine'
  | 'redirect' | 'referral' | 'stockLocation' | 'reviewIntent' | 'supportConversation' | 'supportDraft' | 'supportAttachment' | 'webWidget' | 'webPopup'
  | 'webConversation' | 'whatsappPayRequest' | 'call' | 'recordedCall' | 'outboundCall' | 'bridgedCall' | 'bridge' | 'bridgeInvite' | 'incomingHook' | 'chatLink' | 'crmLog' | 'webForm' | 'emailToolPush' | 'smsTemplate' | 'smsMessage' | 'emailToolLabel' | 'indiamartLead' | 'externalBooking' | 'productQuestion' | 'customRole' | 'closeReason' | 'inboxRule' | 'messengerPage' | 'aiSuggestion' | 'crmProposal' | 'contactView' | 'contactAddress' | 'clevertap', string>;
type Ids = TenantFixture & { extra: Extra };

type Case = {
  /** Route folder under src/app/api, e.g. "teams/[id]". */
  route: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  params: (b: Ids) => Record<string, string>;
  query?: (b: Ids) => string;
  body?: (a: Ids, b: Ids) => unknown;
  /** Caller role in tenant A (default owner). */
  as?: FixtureRole;
  /** The route validates the body before it loads the record, so 400 is an accepted refusal. */
  validatesBodyFirst?: true;
  /** Environment set only while this case runs (e.g. a feature that answers without a query while off). */
  env?: Record<string, string>;
};

const INSTAGRAM_ON = {
  INSTAGRAM_ENABLED: 'true', INSTAGRAM_APP_ID: '1000000001', INSTAGRAM_APP_SECRET: 'tenancy-test-secret',
  INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'tenancy-test-verify',
};

// Ignore replies under comments (igp-a): the settings route answers 503 unless this switch is on too, before any lookup.
const THREAD_REPLIES_ON = { ...INSTAGRAM_ON, INSTAGRAM_IGNORE_THREAD_REPLIES_ENABLED: 'true' };

// Facebook Messenger (v2.3-f): every route answers 404 while it is off or not configured, before any lookup.
const MESSENGER_ON = {
  MESSENGER_ENABLED: 'true', META_APP_ID: '1000000001', META_APP_SECRET_PRIMARY: 'tenancy-test-secret', MESSENGER_LOGIN_CONFIG_ID: '1000000002',
  META_PAGE_WEBHOOK_VERIFY_TOKEN: 'tenancy-test-verify',
};
// Spam and Block on WhatsApp (spam-a): the routes answer 404 while their switch is off, before any lookup.
const SPAM_ON = { WHATSAPP_SPAM_PROTECTION_ENABLED: 'true' }, BLOCK_ON = { WHATSAPP_BLOCK_USERS_ENABLED: 'true' };
// Website pop-ups (v2.2-f) answer 404 while either switch is off, before any lookup.
const POPUPS_ON = { WEBCHAT_ENABLED: 'true', WEBCHAT_POPUPS_ENABLED: 'true' };
// Khaga Support routes answer 404 support_disabled while the switch is off, before any lookup.
const MEMBER_LIMITS_ON = { MEMBER_AI_LIMITS_ENABLED: 'true' };
const SUPPORT_ON = { KHAGA_SUPPORT_ENABLED: 'true' };
// WhatsApp Pay routes answer 404 whatsapp_pay_disabled while the switch is off, before any lookup.
const WHATSAPP_PAY_ON = { WHATSAPP_PAY_ENABLED: 'true' };
// Rules into Flows (V1 P3 row 10b): Copy to a flow answers 404 while the switch is off, before any lookup.
const RULES_INTO_FLOWS_ON = { AUTOMATION_RULES_INTO_FLOWS_ENABLED: 'true' };
// Website chat (V1.2): every /api/webchat route answers 404 while the switch is off, before any lookup.
const WEBCHAT_ON = { WEBCHAT_ENABLED: 'true' };
// A/B test results (v1.4-l): the route answers 404 while the switch is off.
const AB_TEST_ON = { CAMPAIGN_AB_TEST_ENABLED: 'true' };
const COST_CAP_ON = { CAMPAIGN_COST_CAP_ENABLED: 'true' };
const DAILY_LIMIT_ON = { CAMPAIGN_DAILY_LIMIT_ENABLED: 'true' };
const MULTI_NUMBER_ON = { CAMPAIGN_MULTI_NUMBER_ENABLED: 'true' };
const ORGANISE_ON = { CAMPAIGN_ORGANISE_ENABLED: 'true' };
const HELD_ON = { CAMPAIGN_HELD_ENABLED: 'true' };
const CLICK_DETAILS_ON = { CLICK_DETAILS_ENABLED: 'true' };
const PAYMENT_GROUPS_ON = { CAMPAIGN_PAYMENT_RESULTS_ENABLED: 'true' };
const AUDIENCE_TOOLS_ON = { AUDIENCE_TOOLS_ENABLED: 'true' };
// Answering calls (v2.0-b): every /api/calls route answers 404 while the switch is off, before any lookup.
const CALLING_ON = { WHATSAPP_CALLING_ENABLED: 'true' };
// Calling the customer (v2.0-c): its routes answer 404 unless both switches are on, before any lookup.
const CALLING_OUTBOUND_ON = { ...CALLING_ON, WHATSAPP_CALLING_OUTBOUND_ENABLED: 'true' };
// Calling hours (left-a): the route answers 404 unless both switches are on, before any lookup.
const CALL_HOURS_ON = { ...CALLING_ON, WHATSAPP_CALL_HOURS_ENABLED: 'true' };
// Call recording (v2.0-e): every recording route answers 404 while either switch is off, before any lookup.
const RECORDING_ON = { ...CALLING_ON, WHATSAPP_CALL_RECORDING_ENABLED: 'true' };
// What the AI heard in a call (v3.4-b): the decision answers 404 while the switch is off, before any lookup.
/** v3.4-e. The CRM's own switch and keys too: a proposal of a CRM that is off is not found for anybody. */
const CRM_WRITE_ON = { AI_CRM_WRITE_ENABLED: 'true', CRM_HUBSPOT_ENABLED: 'true', CRM_HUBSPOT_CLIENT_ID: 'cid', CRM_HUBSPOT_CLIENT_SECRET: 'test-only-secret' };
const AI_DETAILS_ON = { AI_CONTACT_DETAILS_V2_ENABLED: 'true' };
// Scoring rules for leads (v3.4-a): a save answers 404 while the switch is off.
const HOT_LEADS_ON = { AI_HOT_LEADS_ENABLED: 'true' };
// The deal steps the AI may take (v3.4-d): a save answers 404 while the switch is off.
const DEAL_STEPS_ON = { AI_DEAL_STAGES_ENABLED: 'true' };
// Joining a live call (v2.0-h): its routes answer 404 unless both switches are on and a relay is configured, before any lookup.
const BRIDGE_ON = {
  ...CALLING_ON, WHATSAPP_CALL_BRIDGE_ENABLED: 'true',
  WHATSAPP_CALL_TURN_URLS: 'turn:turn.example.invalid:3478', WHATSAPP_CALL_TURN_SECRET: 'tenancy-test-turn-secret',
};
// Incoming webhook links (v1.2-d): every settings route answers 404 while the switch is off, before any lookup.
const API_LOGS_ON = { API_LOGS_ENABLED: 'true' };
const AI_REWRITE_ON = { AI_REWRITE_ENABLED: 'true' };
// Voice note transcripts (v1.5-a): the route answers 404 while the switch is off, before any lookup.
const VOICE_TRANSCRIPTS_ON = { VOICE_TRANSCRIPTS_ENABLED: 'true', AI_TRANSCRIBE_PROVIDER: 'openai', AI_TRANSCRIBE_API_KEY: 'test-only-key' };
const CRM_ON = { CRM_HUBSPOT_ENABLED: 'true', CRM_HUBSPOT_CLIENT_ID: 'test-client', CRM_HUBSPOT_CLIENT_SECRET: 'tenancy-test-secret' };
const RICH_REPLIES_ON = { AI_RICH_REPLIES_ENABLED: 'true' };
// Inbox writing tools (A02): files in saved replies and template stars answer 404 while the switch is off.
const FLOW_MANAGE_ON = { FLOW_MANAGE_TOOLS_ENABLED: 'true' };
const FLOW_FILES_ON = { FLOW_FILES_ENABLED: 'true' };
const USERNAME_ON = { WHATSAPP_USERNAME_ENABLED: 'true' };
const COLLAB_ON = { ...INSTAGRAM_ON, INSTAGRAM_COLLAB_INVITES_ENABLED: 'true' };
const CLOSE_TOOLS_ON = { INBOX_CLOSE_TOOLS_ENABLED: 'true' };
const INBOX_RULES_ON = { INBOX_RULES_ENABLED: 'true' };
const COMPOSER_ON = { INBOX_COMPOSER_TOOLS_ENABLED: 'true' };
const TYPING_ON = { INBOX_CUSTOMER_TYPING_ENABLED: 'true' };
const INCOMING_HOOKS_ON = { INCOMING_HOOKS_ENABLED: 'true' };
const CUSTOM_ROLES_ON = { CUSTOM_ROLES_ENABLED: 'true' };
const SHOPIFY_CANCEL_ON = { EXTERNAL_ORDERS_ENABLED: 'true', DUPLICATE_ORDERS_ENABLED: 'true', SHOPIFY_ORDER_CANCEL_ENABLED: 'true' };
const EXTERNAL_BOOKINGS_ON = { EXTERNAL_BOOKINGS_ENABLED: 'true' };
const CHAT_LINKS_ON = { CHAT_SOURCE_TRACKING_ENABLED: 'true' };
// Tasks on leads (v1.3-h): /api/tasks answers 404 while the switch is off, before any lookup.
const TASKS_ON = { TASKS_ON_LEADS_ENABLED: 'true' };
// Customer tickets (v2.2-d): likewise.
const TICKETS_ON = { CUSTOMER_TICKETS_ENABLED: 'true' };
const CONTACT_TOOLS_ON = { CONTACT_TOOLS_ENABLED: 'true' };
const CONTACT_ARCHIVE_ON = { CONTACT_ARCHIVE_ENABLED: 'true' };
const CONTACT_ADDRESSES_ON = { CONTACT_ADDRESSES_ENABLED: 'true' };
// v2.4-f and v2.4-j: both answer 404 to everyone while their switch is off, so their cases run with it on.
const WEB_FORMS_ON = { WEB_FORMS_ENABLED: 'true' };
const HIDE_MESSAGE_ON = { HIDE_MESSAGE_ENABLED: 'true' };
// A01: stars, mute and mark unread for me answer 404 to everyone while their switch is off.
const CHAT_TOOLS_ON = { INBOX_CHAT_TOOLS_ENABLED: 'true' };
// A03: shared views and the inbox layout. The view of each workspace in these tests is a shared one.
const FIND_TOOLS_ON = { INBOX_FIND_TOOLS_ENABLED: 'true' };
// v3.0-h: answers 404 to everyone while its switch is off.
const PRODUCT_INQUIRY_ON = { PRODUCT_INQUIRY_ENABLED: 'true' };
// v2.4-a: the comment catch-up routes answer 503 unless both switches are on, before any lookup.
const CATCHUP_ON = { ...INSTAGRAM_ON, IG_COMMENT_CATCHUP_ENABLED: 'true' };
const COMMENT_SELLING_ON = { ...INSTAGRAM_ON, IG_COMMENT_SELLING_ENABLED: 'true' };
const CAPTION_CODE_ON = { ...INSTAGRAM_ON, IG_CAPTION_CODE_ENABLED: 'true' };
// Chat export v2 (v3.0-f): 404 to everyone while the switch is off; a request also needs storage to be configured (nothing is stored here).
const CHAT_EXPORT_ON = { CHAT_EXPORT_V2_ENABLED: 'true' };
const CHAT_EXPORT_QUEUE_ON = { ...CHAT_EXPORT_ON, S3_ENDPOINT: 'https://s3.example.test', S3_BUCKET: 'test-only', S3_ACCESS_KEY_ID: 'test-only', S3_SECRET_ACCESS_KEY: 'test-only' };
const P15_ADDRESS = { name: 'p15 taken over', phone: '+919800000015', line1: '1 MG Road', city: 'Pune', postal_code: '411001', country: 'IN' };
const BRIDGE_SDP = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=fingerprint:sha-256 AA:BB\r\n';

const id = (key: keyof TenantFixture) => (b: Ids) => ({ id: b[key] as string });
const extra = (key: keyof Extra) => (b: Ids) => ({ id: b.extra[key] });
const popupOf = (b: Ids) => ({ id: b.extra.webWidget, popupId: b.extra.webPopup });
const rid = (resource: string) => (b: Ids) => ({ id: b.ids[resource] });

export const CASES: Case[] = [
  // Khaga Support: another workspace's support thread is not found; nothing is read, written or handed off.
  { route: 'support/conversations/[id]', method: 'PATCH', params: extra('supportConversation'), body: () => ({ action: 'handoff' }), env: SUPPORT_ON },
  { route: 'support/conversations/[id]/messages', method: 'POST', params: extra('supportConversation'), body: () => ({ message: 'p15 taken over' }), env: SUPPORT_ON },
  // Web forms (v2.4-f): another workspace's form is not found; its name, status and drafts stay as they are.
  { route: 'web-forms/[id]', method: 'GET', params: extra('webForm'), env: WEB_FORMS_ON },
  { route: 'web-forms/[id]', method: 'PATCH', params: extra('webForm'), body: () => ({ name: 'p15 taken over' }), env: WEB_FORMS_ON },
  { route: 'web-forms/[id]', method: 'DELETE', params: extra('webForm'), env: WEB_FORMS_ON },
  { route: 'web-forms/[id]/responses', method: 'GET', params: extra('webForm'), env: WEB_FORMS_ON },
  // Backlog 186: the alerts of a form.
  { route: 'web-forms/[id]/alerts', method: 'GET', params: extra('webForm'), env: { ...WEB_FORMS_ON, FORM_ALERTS_ENABLED: 'true' } },
  { route: 'web-forms/[id]/alerts', method: 'PUT', params: extra('webForm'), body: () => ({ on: false, ratingField: null, ratingMax: null }), env: { ...WEB_FORMS_ON, FORM_ALERTS_ENABLED: 'true' } },
  // Hide a message from the team (v2.4-j): another workspace's message is not found and keeps hidden_at NULL.
  { route: 'inbox/messages/[messageId]/hide', method: 'POST', params: (b) => ({ messageId: b.messageId }), env: HIDE_MESSAGE_ON },
  { route: 'inbox/messages/[messageId]/hide', method: 'DELETE', params: (b) => ({ messageId: b.messageId }), env: HIDE_MESSAGE_ON },
  // Asked about this product (v3.0-h): another workspace's product question is not found.
  { route: 'inbox/messages/[messageId]/product', method: 'GET', params: (b) => ({ messageId: b.extra.productQuestion }), env: PRODUCT_INQUIRY_ON },
  // Run on recent comments (v2.4-a): another workspace's flow is not found before any Meta call; A's own non-Instagram
  // flow answers 409 flow_not_eligible, so the positive control is not a 404.
  { route: 'instagram/flows/[id]/comment-catchup', method: 'GET', params: rid('flows'), env: CATCHUP_ON },
  { route: 'instagram/flows/[id]/comment-catchup', method: 'POST', params: rid('flows'), body: () => ({}), env: CATCHUP_ON },
  // v2.4-d: another workspace's flow is not_found.
  { route: 'instagram/flows/[id]/caption-code', method: 'GET', params: rid('flows'), env: CAPTION_CODE_ON },
  // Backlog 270: another workspace's flow is not_found.
  { route: 'instagram/flows/[id]/next-post', method: 'GET', params: rid('flows'), env: COMMENT_SELLING_ON },
  // Contacts and conversations
  { route: 'contacts/[id]/tags', method: 'POST', params: id('contactId'), body: (a) => ({ tag_id: a.ids.tags }) },
  { route: 'contacts/[id]/tags', method: 'DELETE', params: id('contactId'), body: (_a, b) => ({ tag_id: b.ids.tags }) },
  // While Instagram is off the list answers { enabled:false } with no query for any id, so the case runs with it on.
  { route: 'contacts/[id]/identities', method: 'GET', params: id('contactId'), env: INSTAGRAM_ON },
  { route: 'contacts/[id]/erase', method: 'POST', params: id('contactId') },
  // WhatsApp consent: another workspace's contact is not found and keeps its consent.
  { route: 'contacts/[id]/consent', method: 'POST', params: id('contactId'), body: () => ({ state: 'opted_out' }) },
  { route: 'contacts/[id]/consent', method: 'POST', params: id('contactId'), body: () => ({ state: 'opted_in' }), as: 'agent' },
  { route: 'contacts/[id]/consent', method: 'POST', params: id('contactId'), body: () => ({ state: 'opted_out', channel: 'instagram' }), as: 'agent' },
  { route: 'contacts/[id]/consent', method: 'POST', params: id('contactId'), body: () => ({ state: 'opted_out', channel: 'sms' }), as: 'agent' },
  // The consent history answers 404 to everyone while its switch is off, so the case runs with it on.
  { route: 'contacts/[id]/consent/events', method: 'GET', params: id('contactId'), env: { CONSENT_STATUS_V2_ENABLED: 'true' } },
  // Contact profile: another workspace's contact is not found, its fields, owner and values stay as they are.
  // Archive (A07): another workspace's contact is not found and stays where it is.
  { route: 'contacts/[id]/archive', method: 'POST', params: id('contactId'), body: () => ({ archived: true }), env: CONTACT_ARCHIVE_ON, as: 'agent' },
  { route: 'contacts/[id]/archive', method: 'POST', params: id('contactId'), body: () => ({ archived: false }), env: CONTACT_ARCHIVE_ON, as: 'agent' },
  // Saved addresses (A07): another workspace's contact and address are not found; nothing is read, added, changed or deleted.
  { route: 'contacts/[id]/addresses', method: 'GET', params: id('contactId'), env: CONTACT_ADDRESSES_ON },
  { route: 'contacts/[id]/addresses', method: 'POST', params: id('contactId'), body: () => P15_ADDRESS, env: CONTACT_ADDRESSES_ON, as: 'agent' },
  { route: 'contacts/[id]/addresses/[addressId]', method: 'PUT', params: (b) => ({ id: b.contactId, addressId: b.extra.contactAddress }), body: () => P15_ADDRESS,
    env: CONTACT_ADDRESSES_ON, as: 'agent' },
  { route: 'contacts/[id]/addresses/[addressId]', method: 'DELETE', params: (b) => ({ id: b.contactId, addressId: b.extra.contactAddress }), env: CONTACT_ADDRESSES_ON, as: 'agent' },
  { route: 'contacts/[id]', method: 'GET', params: id('contactId') },
  { route: 'contacts/[id]', method: 'PATCH', params: id('contactId'), body: () => ({ field: 'city', value: 'p15 taken over' }), as: 'agent' },
  { route: 'contacts/[id]', method: 'PATCH', params: id('contactId'), body: () => ({ field: 'blocked', value: true }) },
  { route: 'contacts/[id]', method: 'PATCH', params: id('contactId'), body: (a) => ({ field: 'owner_id', value: a.users.owner.userId }) },
  { route: 'contacts/[id]', method: 'PATCH', params: id('contactId'), body: (_a, b) => ({ customFieldId: b.extra.customField, value: 'Growth' }) },
  // Custom fields: another workspace's field cannot be renamed, re-choiced or deleted.
  { route: 'custom-fields/[id]', method: 'PATCH', params: extra('customField'), body: () => ({ name: 'p15 taken over', choices: ['A', 'B'] }) },
  { route: 'custom-fields/[id]', method: 'DELETE', params: extra('customField') },
  // Saved Instagram templates: another workspace's template cannot be edited or deleted.
  { route: 'instagram/message-templates/[id]', method: 'PATCH', params: extra('igTemplate'), env: INSTAGRAM_ON,
    body: () => ({ name: 'p15 taken over', kind: 'button', payload: { text: 'x', buttons: [{ type: 'reply', title: 'Hi' }] } }) },
  { route: 'instagram/message-templates/[id]', method: 'DELETE', params: extra('igTemplate'), env: INSTAGRAM_ON },
  // Facebook Pages for Messenger (v2.3-f): another workspace's Page is not_found. The stored token is no real one, so Meta is not asked.
  { route: 'messenger/pages/[id]/health', method: 'POST', params: extra('messengerPage'), env: MESSENGER_ON },
  { route: 'messenger/pages/[id]', method: 'DELETE', params: extra('messengerPage'), env: MESSENGER_ON },
  // Automation settings of an Instagram account (igp-a): another workspace's account is not_found.
  { route: 'instagram/accounts/[id]/settings', method: 'GET', params: extra('igAccount'), env: THREAD_REPLIES_ON },
  { route: 'instagram/accounts/[id]/settings', method: 'PATCH', params: extra('igAccount'), env: THREAD_REPLIES_ON,
    body: () => ({ ignore_thread_replies: false }) },
  { route: 'instagram/accounts/[id]/settings', method: 'PATCH', params: extra('igAccount'), env: { ...THREAD_REPLIES_ON, INSTAGRAM_OWNER_LIMITS_ENABLED: 'true' },
    body: () => ({ dm_hourly_limit: 5 }) },
  { route: 'instagram/accounts/[id]/settings', method: 'PATCH', params: extra('igAccount'), env: { ...INSTAGRAM_ON, IG_PUBLIC_REPLY_V2_ENABLED: 'true' },
    body: () => ({ public_reply_min_wordings: 5 }) },
  { route: 'instagram/accounts/[id]/settings', method: 'PATCH', params: extra('igAccount'),
    env: { ...INSTAGRAM_ON, INSTAGRAM_COMMENT_MODERATION_ENABLED: 'true', INSTAGRAM_COMMENT_AUTO_HIDE_ENABLED: 'true' },
    body: () => ({ auto_hide_links: true, auto_hide_words: ['taken over'], auto_hide_ai_spam: true, auto_hide_hourly_limit: 1000 }) },
  // Instagram posts (v3.3-d): another workspace's post is not_found, whatever its state.
  { route: 'instagram/posts/[id]', method: 'GET', params: extra('igPost'), env: INSTAGRAM_ON },
  { route: 'instagram/posts/[id]', method: 'PATCH', params: extra('igPost'), env: INSTAGRAM_ON, body: () => ({ version: 1, status: 'cancelled' }) },
  { route: 'instagram/posts/[id]/resolve', method: 'POST', params: extra('igPost'), env: INSTAGRAM_ON, body: () => ({ outcome: 'drop' }) },
  // A06 (112): another workspace's account has no invites to read or answer; Meta is never asked.
  { route: 'instagram/accounts/[id]/collaboration-invites', method: 'GET', params: extra('igAccount'), env: COLLAB_ON },
  { route: 'instagram/accounts/[id]/collaboration-invites', method: 'POST', params: extra('igAccount'), env: COLLAB_ON, body: () => ({ media_id: '1', accept: true }) },
  { route: 'conversations/[id]/notes', method: 'GET', params: id('conversationId') },
  { route: 'conversations/[id]/notes', method: 'POST', params: id('conversationId'), body: () => ({ body: 'p15 cross-tenant note' }) },
  { route: 'conversations/[id]/notes/[noteId]', method: 'PATCH', params: (b) => ({ id: b.conversationId, noteId: b.extra.note }), body: () => ({ body: 'p15 edit' }) },
  { route: 'conversations/[id]/notes/[noteId]', method: 'DELETE', params: (b) => ({ id: b.conversationId, noteId: b.extra.note }) },
  { route: 'conversations/[id]/ad-referral', method: 'GET', params: id('conversationId') },
  // Spam and Block on WhatsApp (spam-a) name the conversation in the body or query.
  { route: 'inbox/spam', method: 'POST', params: () => ({}), env: SPAM_ON, as: 'agent', body: (_a, b) => ({ conversation_id: b.conversationId, action: 'mark' }) },
  { route: 'inbox/spam', method: 'POST', params: () => ({}), env: SPAM_ON, body: (_a, b) => ({ conversation_id: b.conversationId, action: 'unmark' }) },
  { route: 'inbox/whatsapp-block', method: 'GET', params: () => ({}), env: BLOCK_ON, as: 'agent', query: (b) => `conversation_id=${b.conversationId}` },
  { route: 'inbox/whatsapp-block', method: 'POST', params: () => ({}), env: BLOCK_ON, body: (_a, b) => ({ conversation_id: b.conversationId, action: 'block' }) },
  { route: 'inbox/whatsapp-block', method: 'POST', params: () => ({}), env: BLOCK_ON, body: (_a, b) => ({ conversation_id: b.conversationId, action: 'unblock' }) },
  // Inbox More menu: another workspace's conversation cannot be marked unread or exported.
  { route: 'conversations/[id]/unread', method: 'POST', params: id('conversationId'), body: () => ({ unread: true }) },
  // A02: the customer of another workspace's chat never sees typing.
  { route: 'conversations/[id]/typing', method: 'POST', params: id('conversationId'), env: TYPING_ON },
  { route: 'conversations/[id]/auto-translate', method: 'PUT', params: id('conversationId'), body: () => ({ auto_translate: true }), env: { AI_AUTO_TRANSLATE_ENABLED: 'true' }, as: 'agent' },
  { route: 'conversations/[id]/unread', method: 'POST', params: id('conversationId'), body: () => ({ unread: false }), as: 'agent' },
  // A05: nothing can be listed or started in another workspace's chat, also not A's own flow.
  { route: 'conversations/[id]/start', method: 'GET', params: id('conversationId'), env: { INBOX_START_AUTOMATION_ENABLED: 'true' }, as: 'agent' },
  { route: 'conversations/[id]/start', method: 'POST', params: id('conversationId'), body: (a) => ({ kind: 'flow', id: a.ids.flows, request_id: randomUUID() }), env: { INBOX_START_AUTOMATION_ENABLED: 'true' }, as: 'agent' },
  // v3.0-a: another workspace's conversation cannot be resolved, archived or taken out of the archive.
  { route: 'conversations/[id]/resolve', method: 'POST', params: id('conversationId'), env: { RESOLVE_HANDBACK_ENABLED: 'true' } },
  { route: 'conversations/[id]/archive', method: 'POST', params: id('conversationId'), body: () => ({ archived: false }), env: { INBOX_ARCHIVE_ENABLED: 'true' } },
  // A01 225: another workspace's chat can be neither cleared nor deleted.
  { route: 'conversations/[id]/erase', method: 'POST', params: id('conversationId'), body: () => ({ action: 'clear' }), env: { INBOX_CHAT_DELETE_ENABLED: 'true' } },
  { route: 'conversations/[id]/erase', method: 'POST', params: id('conversationId'), body: () => ({ action: 'delete' }), env: { INBOX_CHAT_DELETE_ENABLED: 'true' } },
  // Pinned chats (decision D1): another workspace's conversation cannot be pinned or unpinned, even by a viewer.
  { route: 'conversations/[id]/pin', method: 'PUT', params: id('conversationId') },
  { route: 'conversations/[id]/pin', method: 'DELETE', params: id('conversationId'), as: 'viewer' },
  // A01: nor muted, marked unread or starred.
  { route: 'conversations/[id]/mute', method: 'PUT', params: id('conversationId'), env: CHAT_TOOLS_ON },
  { route: 'conversations/[id]/mute', method: 'DELETE', params: id('conversationId'), as: 'viewer', env: CHAT_TOOLS_ON },
  { route: 'conversations/[id]/files', method: 'GET', params: id('conversationId'), as: 'viewer', env: CHAT_TOOLS_ON },
  { route: 'conversations/[id]/unread-for-me', method: 'PUT', params: id('conversationId'), env: CHAT_TOOLS_ON },
  { route: 'conversations/[id]/unread-for-me', method: 'DELETE', params: id('conversationId'), as: 'viewer', env: CHAT_TOOLS_ON },
  { route: 'inbox/messages/[messageId]/star', method: 'PUT', params: (b) => ({ messageId: b.messageId }), env: CHAT_TOOLS_ON },
  { route: 'inbox/messages/[messageId]/star', method: 'DELETE', params: (b) => ({ messageId: b.messageId }), as: 'viewer', env: CHAT_TOOLS_ON },
  { route: 'conversations/[id]/export', method: 'GET', params: id('conversationId') },
  { route: 'conversations/[id]/export', method: 'GET', params: id('conversationId'), query: () => 'format=txt', env: CHAT_EXPORT_ON, as: 'agent' },
  { route: 'conversations/[id]/exports', method: 'POST', params: id('conversationId'), body: () => ({ format: 'csv' }), env: CHAT_EXPORT_QUEUE_ON, as: 'agent' },
  // Deal team notes (Sales pipeline): another workspace's deal is not found; its notes cannot be read, added to or deleted.
  { route: 'deals/[id]', method: 'GET', params: rid('deals') },
  { route: 'pipelines/[id]/board', method: 'GET', params: rid('pipelines') },
  { route: 'pipelines/[id]/deals', method: 'GET', params: rid('pipelines'), query: (b) => `stage=${b.ids.pipeline_stages}` },
  { route: 'pipelines/[id]/ai-moves', method: 'GET', params: rid('pipelines') },
  { route: 'pipelines/[id]/ai-moves', method: 'PUT', params: rid('pipelines'), body: () => ({ moves: [] }), env: DEAL_STEPS_ON },
  { route: 'contacts/[id]/summary', method: 'GET', params: id('contactId') },
  { route: 'contacts/[id]/summary', method: 'GET', params: id('contactId'), env: CONTACT_TOOLS_ON, as: 'agent' },
  { route: 'contacts/[id]/payments', method: 'GET', params: id('contactId') },
  { route: 'contacts/[id]/timeline', method: 'GET', params: id('contactId') },
  // Needs review: another workspace's uncertain send can be neither marked sent nor sent again.
  { route: 'needs-review/[id]/resolve', method: 'POST', params: extra('reviewIntent'), body: () => ({ action: 'was_sent' }) },
  { route: 'needs-review/[id]/resolve', method: 'POST', params: extra('reviewIntent'), body: () => ({ action: 'send_again' }) },
  { route: 'deals/[id]/notes', method: 'GET', params: rid('deals') },
  { route: 'deals/[id]/notes', method: 'POST', params: rid('deals'), body: () => ({ body: 'p15 cross-tenant deal note' }) },
  { route: 'deals/[id]/notes', method: 'POST', params: rid('deals'), body: () => ({ body: 'p15 cross-tenant deal note' }), as: 'agent' },
  { route: 'deals/[id]/notes/[noteId]', method: 'DELETE', params: (b) => ({ id: b.ids.deals, noteId: b.extra.dealNote }) },
  // Orders and payments
  { route: 'commerce/orders/[id]', method: 'GET', params: id('orderId') },
  { route: 'commerce/orders/[id]', method: 'PATCH', params: id('orderId'), body: () => ({ status: 'cancelled' }) },
  { route: 'commerce/orders/[id]/events', method: 'GET', params: id('orderId') },
  { route: 'commerce/orders/[id]/dispatch', method: 'POST', params: id('orderId'), body: () => ({}) },
  { route: 'commerce/orders/[id]/deliver', method: 'POST', params: id('orderId'), body: () => ({}) },
  { route: 'commerce/orders/[id]/cancel-refund', method: 'POST', params: id('orderId'), body: () => ({ reason: 'p15' }) },
  { route: 'commerce/orders/[id]/cancel-in-shopify', method: 'POST', params: id('orderId'), body: () => ({}), env: SHOPIFY_CANCEL_ON },
  { route: 'commerce/orders/[id]/offline-payment', method: 'POST', params: id('orderId'), body: () => ({ amount: '10.00', method: 'cash', client_request_id: randomUUID() }) },
  { route: 'commerce/orders/[id]/returns', method: 'GET', params: id('orderId') },
  // GST tax invoice: another workspace's order cannot be read, edited or invoiced.
  { route: 'commerce/orders/[id]/tax-invoice', method: 'GET', params: id('orderId') },
  { route: 'commerce/orders/[id]/tax-invoice', method: 'PUT', params: id('orderId'), body: () => ({ gstin: '29AABCU9603R1ZJ', legal_name: 'p15 tamper' }) },
  { route: 'commerce/orders/[id]/tax-invoice', method: 'POST', params: id('orderId'), body: () => ({}) },
  { route: 'commerce/orders/[id]/edit', method: 'GET', params: id('orderId') },
  { route: 'commerce/orders/[id]/edit', method: 'POST', params: id('orderId'),
    body: () => ({ expected_version: 0, lines: [{ variant_id: randomUUID(), qty: 1 }], reason: 'p15 tamper', client_request_id: randomUUID() }) },
  { route: 'commerce/orders/[id]/edit/[editId]/balance-link', method: 'POST', params: (b) => ({ id: b.orderId, editId: randomUUID() }) },
  { route: 'commerce/orders/[id]/shipment', method: 'GET', params: id('orderId') },
  { route: 'commerce/orders/[id]/shipment/pickup', method: 'POST', params: id('orderId') },
  { route: 'payments/links/[id]', method: 'GET', params: extra('paymentLink') },
  { route: 'payments/links/[id]', method: 'POST', params: extra('paymentLink'), body: () => ({ action: 'cancel' }) },
  // WhatsApp Pay (v2.1-a): another workspace's conversation or number is not found and nothing is written or sent.
  { route: 'payments/whatsapp-pay/requests', method: 'POST', params: () => ({}), env: WHATSAPP_PAY_ON, as: 'agent',
    body: (_a, b) => ({ amount: '499', currency: 'INR', message: 'p15 pay', conversation_id: b.conversationId, client_request_id: randomUUID() }) },
  { route: 'payments/whatsapp-pay/configs', method: 'PUT', params: () => ({}), env: WHATSAPP_PAY_ON,
    body: (_a, b) => ({ whatsapp_config_id: b.whatsappConfigId, enabled: false, configuration_name: 'p15-pay', goods_type: 'digital-goods',
      importer_name: 'p15', importer_address: { address_line1: '1 Road', city: 'Pune', zone_code: 'MH', postal_code: '411001', country_code: 'IN' } }) },
  { route: 'payments/whatsapp-pay/eligibility', method: 'GET', params: () => ({}), env: WHATSAPP_PAY_ON, as: 'agent',
    query: (b) => `conversation_id=${b.conversationId}` },
  // WhatsApp Pay (v2.1-b): another workspace's request id is not found; nothing is written and Meta and Razorpay are not called.
  { route: 'payments/whatsapp-pay/requests/[id]', method: 'GET', params: extra('whatsappPayRequest'), env: WHATSAPP_PAY_ON, as: 'agent' },
  { route: 'payments/whatsapp-pay/requests/[id]', method: 'POST', params: extra('whatsappPayRequest'), env: WHATSAPP_PAY_ON, as: 'agent',
    body: () => ({ action: 'cancel' }) },
  { route: 'payments/whatsapp-pay/requests/[id]', method: 'POST', params: extra('whatsappPayRequest'), env: WHATSAPP_PAY_ON, as: 'agent',
    body: () => ({ action: 'recheck' }) },
  // Catalogue: another workspace's product cannot be duplicated.
  { route: 'commerce/shop/products/[id]/duplicate', method: 'POST', params: extra('shopProduct'), body: () => ({}) },
  // Automatic discounts: another workspace's rule cannot be changed or removed.
  { route: 'commerce/auto-discounts/[id]', method: 'PATCH', params: extra('autoDiscount'),
    body: () => ({ expected_version: 1, name: 'p15 changed', kind: 'percent_off_over', percent_bps: 5000, min_subtotal_minor: 0, active: true }) },
  { route: 'commerce/auto-discounts/[id]', method: 'DELETE', params: extra('autoDiscount') },
  // Collections: another workspace's collection cannot be read, changed or deleted.
  { route: 'commerce/shop/collections/[id]', method: 'GET', params: extra('collection') },
  { route: 'commerce/shop/collections/[id]', method: 'PATCH', params: extra('collection'), body: () => ({ title: 'p15 changed' }) },
  { route: 'commerce/shop/collections/[id]', method: 'DELETE', params: extra('collection') },
  // Shop articles: another workspace's article cannot be read, saved or removed.
  { route: 'commerce/posts/[id]', method: 'GET', params: extra('post') },
  { route: 'commerce/posts/[id]', method: 'PUT', params: extra('post'), body: () => ({ title: 'p15 changed', version: 1 }) },
  { route: 'commerce/posts/[id]', method: 'DELETE', params: extra('post') },
  // Shop files: another workspace's library file cannot be deleted or hidden from here either.
  { route: 'commerce/shop-files/[id]', method: 'DELETE', params: extra('media') },
  // Store imports: another workspace's queued Shopify / WooCommerce import cannot be cancelled.
  { route: 'commerce/shop/platform-import/[id]/cancel', method: 'POST', params: extra('platformImport') },
  // Full Meta catalogue sync: another workspace's uncertain item cannot be reconciled (the caller's own answers 409: no catalogue linked).
  { route: 'commerce/shop/meta-sync/[id]/reconcile', method: 'POST', params: extra('metaSyncVariant') },
  // Product reviews: another workspace's review cannot be published or hidden.
  { route: 'commerce/reviews/[id]', method: 'PATCH', params: extra('review'), body: () => ({ status: 'hidden' }) },
  // Store plan Phase 8: another workspace's group, price list, rule, campaign, referral code, redirect, location,
  // purchase order or bundle is not found and unchanged. Bodies name the caller's own rows, so a refusal is the id lookup.
  { route: 'commerce/customer-groups/[id]', method: 'DELETE', params: extra('customerGroup') },
  { route: 'commerce/customer-groups/[id]/members', method: 'POST', params: extra('customerGroup'), body: (a) => ({ contact_id: a.contactId }) },
  { route: 'commerce/customer-groups/[id]/members', method: 'DELETE', params: extra('customerGroup'), body: (a) => ({ contact_id: a.contactId }) },
  { route: 'commerce/price-lists/[id]', method: 'PATCH', params: extra('priceList'),
    body: (a) => ({ expected_version: 1, name: 'p15 changed', group_id: a.extra.customerGroup, active: true, prices: [] }) },
  { route: 'commerce/price-lists/[id]', method: 'DELETE', params: extra('priceList') },
  { route: 'commerce/discount-rules/[id]', method: 'PATCH', params: extra('discountRule'),
    body: (a) => ({ expected_version: 1, name: 'p15 changed', kind: 'percent', value: 500, product_id: a.extra.shopProduct, combinable: true, active: true }) },
  { route: 'commerce/discount-rules/[id]', method: 'DELETE', params: extra('discountRule') },
  { route: 'commerce/gift-rules/[id]', method: 'PATCH', params: extra('giftRule'),
    body: (a) => ({ expected_version: 1, name: 'p15 changed', min_subtotal_minor: 2000, gift_variant_id: a.extra.variant, active: true }) },
  { route: 'commerce/gift-rules/[id]', method: 'DELETE', params: extra('giftRule') },
  { route: 'commerce/email-campaigns/[id]', method: 'GET', params: extra('emailCampaign') },
  { route: 'commerce/email-campaigns/[id]', method: 'PATCH', params: extra('emailCampaign'), body: () => ({ name: 'p15 changed', subject: 'p15 subject', body: 'p15 body' }) },
  { route: 'commerce/email-campaigns/[id]/send', method: 'POST', params: extra('emailCampaign'), body: () => ({}) },
  { route: 'commerce/email-campaigns/[id]/cancel', method: 'POST', params: extra('emailCampaign'), body: () => ({}) },
  { route: 'commerce/referrals/[id]', method: 'PATCH', params: extra('referral'), body: () => ({ active: false }) },
  { route: 'commerce/redirects/[id]', method: 'DELETE', params: extra('redirect') },
  { route: 'commerce/stock-locations/[id]', method: 'PATCH', params: extra('stockLocation'), body: () => ({ name: 'p15 renamed' }) },
  { route: 'commerce/purchase-orders/[id]', method: 'GET', params: extra('purchaseOrder') },
  { route: 'commerce/purchase-orders/[id]', method: 'PUT', params: extra('purchaseOrder'),
    body: (a) => ({ supplier_name: 'p15 supplier', lines: [{ variant_id: a.extra.variant, qty_ordered: 5 }] }) },
  { route: 'commerce/purchase-orders/[id]/status', method: 'POST', params: extra('purchaseOrder'), body: () => ({ action: 'cancel' }) },
  { route: 'commerce/purchase-orders/[id]/receive', method: 'POST', params: extra('purchaseOrder'),
    body: (a) => ({ request_key: `p15-${randomUUID()}`, lines: [{ line_id: a.extra.purchaseOrderLine, quantity: 1 }] }) },
  { route: 'commerce/shop/products/[id]/bundle', method: 'PUT', params: extra('shopProduct'), body: () => ({ parts: [] }) },
  // Appointments
  { route: 'appointments/[id]', method: 'GET', params: id('appointmentId') },
  // Batch 3: another workspace's booking has no deal options; another workspace's contact has no bookings card.
  { route: 'appointments/[id]/deals', method: 'GET', params: id('appointmentId') },
  { route: 'tasks/[id]', method: 'PATCH', params: extra('task'), body: () => ({ title: 'p15 taken over', status: 'done' }), env: TASKS_ON },
  { route: 'tickets/[id]', method: 'GET', params: extra('ticket'), env: TICKETS_ON },
  { route: 'tickets/[id]', method: 'PATCH', params: extra('ticket'), body: () => ({ subject: 'p15 taken over', status: 'closed' }), env: TICKETS_ON },
  { route: 'tickets/views/[id]', method: 'PATCH', params: extra('ticketView'), body: () => ({ name: 'p15 taken over' }), env: TICKETS_ON },
  { route: 'tickets/views/[id]', method: 'DELETE', params: extra('ticketView'), env: TICKETS_ON },
  { route: 'contacts/views/[id]', method: 'PATCH', params: extra('contactView'), body: () => ({ name: 'p15 taken over' }), env: CONTACT_TOOLS_ON },
  { route: 'contacts/views/[id]', method: 'DELETE', params: extra('contactView'), env: CONTACT_TOOLS_ON },
  { route: 'contacts/views', method: 'PUT', params: () => ({}), body: (_a, b) => ({ ids: [b.extra.contactView] }), env: CONTACT_TOOLS_ON },
  { route: 'tags/[id]', method: 'PATCH', params: rid('tags'), body: () => ({ name: 'p15 taken over', emoji: '😀', description: 'p15' }), env: CONTACT_TOOLS_ON },
  { route: 'tags/[id]', method: 'DELETE', params: rid('tags'), env: CONTACT_TOOLS_ON },
  { route: 'tags/bulk', method: 'GET', params: () => ({}), query: (b) => `ids=${b.ids.tags}`, env: CONTACT_TOOLS_ON },
  // The own tag beside the foreign one must stay too: the request is refused as a whole.
  { route: 'tags/bulk', method: 'POST', params: () => ({}), body: (a, b) => ({ ids: [a.ids.tags, b.ids.tags], action: { type: 'delete' } }), env: CONTACT_TOOLS_ON },
  { route: 'tags/bulk', method: 'POST', params: () => ({}), body: (_a, b) => ({ ids: [b.ids.tags], action: { type: 'update', color: '#000000' } }), env: CONTACT_TOOLS_ON },
  { route: 'tickets/fields/[id]', method: 'PATCH', params: extra('ticketField'), body: () => ({ name: 'p15 taken over' }), env: TICKETS_ON },
  { route: 'tickets/fields/[id]', method: 'DELETE', params: extra('ticketField'), env: TICKETS_ON },
  { route: 'appointments/contact/[contactId]', method: 'GET', params: (b) => ({ contactId: b.contactId }) },
  { route: 'appointments/[id]', method: 'PATCH', params: id('appointmentId'), body: () => ({ action: 'cancel', reason: 'staff', expected_version: 1 }) },
  { route: 'appointments/services/[id]', method: 'PATCH', params: rid('appointment_services'), body: () => ({ name: 'p15 tamper' }) },
  { route: 'appointments/locations/[id]', method: 'PATCH', params: rid('appointment_locations'), body: () => ({ name: 'p15 tamper' }) },
  // ie-g: another workspace's IndiaMART enquiry is not found, and stays as it is (it needs no switch).
  { route: 'integrations/indiamart/leads/[id]', method: 'DELETE', params: extra('indiamartLead') },
  // Broadcasts
  { route: 'broadcasts/[id]/schedule', method: 'PATCH', params: id('broadcastId'), body: () => ({ scheduledAt: new Date(Date.now() + 86400000).toISOString() }) },
  { route: 'broadcasts/[id]/schedule', method: 'DELETE', params: id('broadcastId') },
  // Backlog 79: the limit of another workspace's number cannot be set.
  { route: 'broadcasts/daily-limit', method: 'PUT', params: () => ({}), body: (_a, b) => ({ whatsappConfigId: b.whatsappConfigId, perDay: 5 }), env: DAILY_LIMIT_ON },
  { route: 'broadcasts/[id]/pause', method: 'POST', params: id('broadcastId'), body: () => ({}) },
  { route: 'broadcasts/[id]/numbers', method: 'GET', params: id('broadcastId'), env: MULTI_NUMBER_ON },
  { route: 'broadcasts/[id]/numbers', method: 'POST', params: id('broadcastId'), body: (a, b) => ({ from: b.whatsappConfigId, to: a.whatsappConfigId }), env: MULTI_NUMBER_ON },
  // Batch 7: another workspace's campaign cannot be cancelled or segmented, and its draft cannot be read, replaced or removed.
  { route: 'broadcasts/[id]/cancel-remaining', method: 'POST', params: id('broadcastId'), body: () => ({}) },
  { route: 'broadcasts/[id]/segment', method: 'POST', params: id('broadcastId'), body: () => ({ result: 'failed' }) },
  // Automatic-retry summary (Batch D): another workspace's campaign is not found.
  { route: 'broadcasts/[id]/retries', method: 'GET', params: id('broadcastId') },
  // Backlog 70 b: messages Meta holds of another workspace's campaign.
  { route: 'broadcasts/[id]/held', method: 'GET', params: id('broadcastId'), env: HELD_ON },
  { route: 'broadcasts/[id]/fallback', method: 'GET', params: id('broadcastId') },
  { route: 'broadcasts/[id]/ab-results', method: 'GET', params: id('broadcastId'), env: AB_TEST_ON },
  // Backlog 313 b: clicks per button of another workspace's campaign.
  { route: 'broadcasts/[id]/button-clicks', method: 'GET', params: id('broadcastId'), env: CLICK_DETAILS_ON },
  { route: 'broadcasts/[id]/ab-release', method: 'POST', params: id('broadcastId'), body: () => ({ version: 'A' }), env: AB_TEST_ON },
  { route: 'broadcasts/[id]/cost-cap', method: 'GET', params: id('broadcastId'), env: COST_CAP_ON },
  { route: 'broadcasts/[id]/cost-cap', method: 'PATCH', params: id('broadcastId'), body: () => ({ capMinor: 100000 }), env: COST_CAP_ON },
  { route: 'broadcasts/[id]/archive', method: 'POST', params: id('broadcastId'), env: ORGANISE_ON },
  { route: 'broadcasts/[id]/archive', method: 'DELETE', params: id('broadcastId'), env: ORGANISE_ON },
  { route: 'broadcasts/[id]/labels', method: 'PUT', params: id('broadcastId'), body: () => ({ labels: ['p15'] }), env: ORGANISE_ON },
  { route: 'broadcasts/[id]/orders', method: 'GET', params: id('broadcastId'), env: ORGANISE_ON },
  { route: 'broadcasts/[id]/payment-groups', method: 'GET', params: id('broadcastId'), env: PAYMENT_GROUPS_ON },
  { route: 'broadcasts/drafts/[id]', method: 'GET', params: id('broadcastId') },
  { route: 'broadcasts/drafts/[id]', method: 'PUT', params: id('broadcastId'),
    body: () => ({ name: 'p15 taken over', channel: 'whatsapp', audience: { type: 'all' } }) },
  { route: 'broadcasts/drafts/[id]', method: 'DELETE', params: id('broadcastId') },
  { route: 'whatsapp/broadcast/[id]/resume', method: 'POST', params: id('broadcastId'), body: () => ({}) },
  { route: 'whatsapp/broadcast/[id]/reconcile', method: 'GET', params: id('broadcastId') },
  // Flows and automations
  { route: 'flows/[id]', method: 'GET', params: rid('flows') },
  { route: 'flows/[id]', method: 'PUT', params: rid('flows'), body: () => ({ name: 'p15 tamper' }) },
  { route: 'flows/[id]', method: 'DELETE', params: rid('flows') },
  { route: 'flows/[id]/duplicate', method: 'POST', params: rid('flows'), body: () => ({}) },
  // P3 row 3: a copy to the other channel reads the source the same way.
  { route: 'flows/[id]/duplicate', method: 'POST', params: rid('flows'), body: () => ({ channel_scope: 'instagram' }) },
  { route: 'flows/[id]/activate', method: 'POST', params: rid('flows'), body: () => ({ status: 'active' }) },
  { route: 'flows/[id]/runs', method: 'GET', params: rid('flows') },
  // V1 P3 row 9: the step drill-down (counts and run ids) of another workspace's flow.
  { route: 'flows/[id]/node-stats/[nodeKey]', method: 'GET', params: (b) => ({ id: b.ids.flows, nodeKey: 'start' }) },
  { route: 'flows/[id]/versions', method: 'GET', params: rid('flows') },
  { route: 'automations/[id]', method: 'GET', params: rid('automations') },
  { route: 'automations/[id]', method: 'PATCH', params: rid('automations'), body: () => ({ name: 'p15 tamper' }) },
  { route: 'automations/[id]', method: 'DELETE', params: rid('automations') },
  { route: 'automations/[id]/duplicate', method: 'POST', params: rid('automations'), body: () => ({}) },
  // V1 P3 row 10b: Copy to a flow reads only the caller's rule (the switch on, so the route really looks).
  { route: 'automations/[id]/copy-to-flow', method: 'POST', params: rid('automations'), body: () => ({ request_id: randomUUID() }), env: RULES_INTO_FLOWS_ON },
  { route: 'automations/[id]/copy-to-flow', method: 'POST', params: rid('automations'), body: () => ({ request_id: randomUUID() }), env: RULES_INTO_FLOWS_ON, as: 'agent' },
  // Lists and segments
  { route: 'lists/[id]', method: 'DELETE', params: extra('list') },
  { route: 'lists/[id]/members', method: 'POST', params: extra('list'), body: (a) => ({ add: [a.contactId] }) },
  { route: 'lists/[id]/contacts', method: 'GET', params: extra('list') },
  { route: 'segments/[id]', method: 'PATCH', params: extra('segment'), body: () => ({ name: 'p15 tamper' }) },
  { route: 'segments/[id]', method: 'DELETE', params: extra('segment') },
  { route: 'segments/[id]/contacts', method: 'GET', params: extra('segment') },
  { route: 'segments/[id]/freeze', method: 'POST', params: extra('segment'), env: AUDIENCE_TOOLS_ON },
  // Media
  { route: 'media/library/[id]', method: 'DELETE', params: extra('media') },
  // Account settings
  { route: 'account/webhooks/[id]', method: 'PATCH', params: id('webhookEndpointId'), body: () => ({ is_active: false }) },
  { route: 'account/webhooks/[id]', method: 'DELETE', params: id('webhookEndpointId') },
  { route: 'account/webhooks/[id]/deliveries', method: 'GET', params: id('webhookEndpointId') },
  { route: 'account/webhooks/[id]/resend', method: 'POST', params: id('webhookEndpointId'), body: () => ({ delivery_id: 'evt-1' }), env: API_LOGS_ON },
  // Incoming webhook links (v1.2-d): another workspace's link is not found, keeps its address and shows no receipts.
  { route: 'chat-links/[id]', method: 'GET', params: extra('chatLink'), env: CHAT_LINKS_ON },
  { route: 'chat-links/[id]', method: 'PATCH', params: extra('chatLink'), body: () => ({ name: 'x' }), env: CHAT_LINKS_ON },
  { route: 'conversations/[id]/chat-link', method: 'GET', params: id('conversationId'), env: CHAT_LINKS_ON },
  // v2.1-d: one row of the CRM log, sent again.
  { route: 'integrations/crm/[provider]/log/[id]/retry', method: 'POST', params: (b) => ({ provider: 'hubspot', id: b.extra.crmLog }), env: CRM_ON },
  // v2.1-h: the CRM details of another workspace's contact are not found, and nothing is queued for it.
  { route: 'contacts/[id]/crm', method: 'GET', params: id('contactId'), env: CRM_ON },
  { route: 'contacts/[id]/crm/[provider]/refresh', method: 'POST', params: (b) => ({ id: b.contactId, provider: 'hubspot' }), body: () => ({ auto: false }), env: CRM_ON },
  { route: 'contacts/[id]/crm/[provider]/add', method: 'POST', params: (b) => ({ id: b.contactId, provider: 'hubspot' }), env: CRM_ON },
  { route: 'account/incoming-hooks/[id]', method: 'PATCH', params: extra('incomingHook'), body: () => ({ enabled: false }), env: INCOMING_HOOKS_ON },
  { route: 'sms/templates/[id]', method: 'DELETE', params: extra('smsTemplate'), env: { SMS_ENABLED: 'true' } },
  { route: 'account/incoming-hooks/[id]', method: 'DELETE', params: extra('incomingHook'), env: INCOMING_HOOKS_ON },
  { route: 'account/incoming-hooks/[id]/receipts', method: 'GET', params: extra('incomingHook'), env: INCOMING_HOOKS_ON },
  { route: 'account/incoming-hooks/[id]/regenerate', method: 'POST', params: extra('incomingHook'), env: INCOMING_HOOKS_ON },
  { route: 'appointments/external-connections/[id]', method: 'PATCH', params: extra('externalBooking'), body: () => ({ enabled: false }), env: EXTERNAL_BOOKINGS_ON },
  { route: 'appointments/external-connections/[id]', method: 'DELETE', params: extra('externalBooking'), env: EXTERNAL_BOOKINGS_ON },
  { route: 'account/api-keys/[id]', method: 'DELETE', params: id('apiKeyId') },
  { route: 'account/api-keys/[id]/renew', method: 'POST', params: id('apiKeyId'), body: () => ({ expiresInDays: null }), env: { API_KEY_EXPIRY_ENABLED: 'true' } },
  { route: 'account/members/[id]', method: 'PATCH', params: (b) => ({ id: b.users.agent.userId }), body: () => ({ role: 'viewer' }) },
  { route: 'account/members/[id]', method: 'DELETE', params: (b) => ({ id: b.users.agent.userId }) },
  // Custom roles (v3.2-a): B's role is neither changed, deleted nor given to A's own member, and B's member gets none.
  { route: 'account/roles/[id]', method: 'PUT', params: extra('customRole'), body: () => ({ name: 'p15 taken over' }), env: CUSTOM_ROLES_ON },
  { route: 'account/roles/[id]', method: 'DELETE', params: extra('customRole'), env: CUSTOM_ROLES_ON },
  { route: 'account/members/[id]', method: 'PATCH', params: (b) => ({ id: b.users.agent.userId }), body: (a) => ({ custom_role_id: a.extra.customRole }), env: CUSTOM_ROLES_ON },
  { route: 'account/members/[id]/channels', method: 'PUT', params: (b) => ({ id: b.users.agent.userId }),
    body: () => ({ mode: 'selected', whatsapp: [], instagram: [] }) },
  { route: 'workspace-attributes/[key]', method: 'DELETE', params: (b) => ({ key: b.extra.attribute }) },
  { route: 'teams/[id]', method: 'PUT', params: extra('team'), body: () => ({ name: 'p15 tamper' }) },
  { route: 'teams/[id]', method: 'DELETE', params: extra('team') },
  // v3.4-b: another workspace's suggestion is not found. The list of its contact is 200 and empty: its own test below.
  ...(['use', 'dismiss'] as const).map((action): Case => ({ route: 'contacts/[id]/ai-suggestions/[suggestionId]', method: 'POST',
    params: (b) => ({ id: b.contactId, suggestionId: b.extra.aiSuggestion }), body: () => ({ action, current: null }), env: AI_DETAILS_ON, as: 'agent' })),
  // v3.4-e: a CRM value the AI proposed in another workspace's chat.
  { route: 'ai/crm-proposals', method: 'GET', params: () => ({}), query: (b) => `conversation=${b.conversationId}`, env: CRM_WRITE_ON, as: 'agent' },
  ...(['accept', 'dismiss', 'undo'] as const).map((action): Case => ({ route: 'ai/crm-proposals/[id]', method: 'POST',
    params: extra('crmProposal'), body: () => ({ action }), env: CRM_WRITE_ON, as: 'agent' })),
  // Quick replies, templates, knowledge, forms, numbers
  { route: 'quick-replies/[id]', method: 'PATCH', params: rid('quick_replies'), body: () => ({ title: 'p15 tamper' }) },
  { route: 'quick-replies/[id]', method: 'DELETE', params: rid('quick_replies') },
  // A06: another workspace's flow gets no place in the caller's order and no star.
  { route: 'flows/settings', method: 'PUT', params: () => ({}), body: (_a, b) => ({ flow_order: [b.ids.flows], previous_order: [] }), env: FLOW_MANAGE_ON },
  { route: 'flows/favourites', method: 'PUT', params: () => ({}), body: (_a, b) => ({ flow_id: b.ids.flows, favourite: true }), env: FLOW_MANAGE_ON },
  // A06: another workspace's flow is not saved to a file, alone or beside the caller's own.
  { route: 'flows/export', method: 'POST', params: () => ({}), body: (a, b) => ({ flow_ids: [a.ids.flows, b.ids.flows] }), env: FLOW_FILES_ON },
  // A04: another workspace's closing reason is not found, and its chat cannot be closed with one.
  { route: 'inbox/close-reasons/[id]', method: 'PATCH', params: extra('closeReason'), body: () => ({ name: 'p15 tamper', archived: true }), env: CLOSE_TOOLS_ON },
  { route: 'conversations/[id]/resolve', method: 'POST', params: id('conversationId'), body: (a) => ({ close_reason_id: a.extra.closeReason }), env: CLOSE_TOOLS_ON },
  // A04: another workspace's inbox rule is neither changed, turned on nor deleted.
  { route: 'inbox/rules/[id]', method: 'PATCH', params: extra('inboxRule'), body: () => ({ name: 'p15 tamper', enabled: true }), env: INBOX_RULES_ON },
  { route: 'inbox/rules/[id]', method: 'DELETE', params: extra('inboxRule'), env: INBOX_RULES_ON },
  // A02: another workspace's library file, in the caller's own reply; another workspace's template, starred.
  { route: 'quick-replies', method: 'POST', params: () => ({}), body: (_a, b) => ({ title: 'p15 tamper', file_ids: [b.extra.media] }), env: COMPOSER_ON },
  { route: 'whatsapp/templates/state', method: 'PUT', params: () => ({}), body: (_a, b) => ({ template_id: b.ids.message_templates, starred: true }), env: COMPOSER_ON },
  { route: 'whatsapp/templates/[id]', method: 'DELETE', params: rid('message_templates') },
  { route: 'whatsapp/templates/[id]/duplicate', method: 'POST', params: rid('message_templates'), body: () => ({}) },
  { route: 'whatsapp/templates/[id]/events', method: 'GET', params: rid('message_templates') },
  { route: 'whatsapp/templates/[id]/unpause', method: 'POST', params: rid('message_templates'), env: { TEMPLATE_UNPAUSE_ENABLED: 'true' } },
  { route: 'ai/knowledge/[id]', method: 'GET', params: rid('ai_knowledge_documents') },
  { route: 'ai/knowledge/[id]', method: 'PATCH', params: rid('ai_knowledge_documents'), body: () => ({ title: 'p15 tamper' }) },
  { route: 'ai/knowledge/[id]', method: 'DELETE', params: rid('ai_knowledge_documents') },
  { route: 'ai/agents/[id]', method: 'GET', params: extra('aiAgent') },
  { route: 'ai/agents/[id]', method: 'PATCH', params: extra('aiAgent'), body: () => ({ name: 'p15 tamper' }) },
  { route: 'ai/agents/[id]', method: 'DELETE', params: extra('aiAgent') },
  { route: 'ai/agents/[id]/duplicate', method: 'POST', params: extra('aiAgent'), body: () => ({}) },
  // Where an agent answers: another workspace's agent is not found, even with the caller's own number.
  { route: 'ai/agents/[id]/accounts', method: 'GET', params: extra('aiAgent') },
  { route: 'ai/agents/[id]/accounts', method: 'PUT', params: extra('aiAgent'), body: (a) => ({ channel: 'whatsapp', account_id: a.whatsappConfigId, on: false }) },
  // What an agent may send (v1.5-d): the body names the caller's own saved message, so only the agent is foreign.
  { route: 'ai/agents/[id]/assets', method: 'GET', params: extra('aiAgent'), env: RICH_REPLIES_ON },
  { route: 'ai/agents/[id]/assets', method: 'PUT', params: extra('aiAgent'), env: RICH_REPLIES_ON,
    body: (a) => ({ assets: [{ kind: 'saved_message', ref_id: a.ids.quick_replies, when_to_use: 'p15 tamper' }] }) },
  { route: 'ai/assist/rewrite/prompts/[id]', method: 'PATCH', params: extra('rewritePrompt'), env: AI_REWRITE_ON, body: () => ({ label: 'p15 tamper', instruction: 'Tampered' }) },
  { route: 'ai/assist/rewrite/prompts/[id]', method: 'DELETE', params: extra('rewritePrompt'), env: AI_REWRITE_ON },
  { route: 'inbox/transcripts/[messageId]', method: 'POST', params: (b) => ({ messageId: b.extra.voiceMessage }), env: VOICE_TRANSCRIPTS_ON },
  { route: 'ai/knowledge/sources/[id]', method: 'GET', params: extra('aiSource') },
  { route: 'ai/knowledge/sources/[id]', method: 'POST', params: extra('aiSource'), body: () => ({}) },
  { route: 'ai/knowledge/sources/[id]', method: 'PATCH', params: extra('aiSource'), body: () => ({ min_role: 'admin' }) },
  { route: 'ai/knowledge/sources/[id]', method: 'PUT', params: extra('aiSource'), body: () => ({ title: 'p15 tamper', content: 'Tampered text' }) },
  { route: 'ai/knowledge/sources/[id]', method: 'DELETE', params: extra('aiSource') },
  { route: 'whatsapp/forms/[id]', method: 'GET', params: extra('form') },
  { route: 'whatsapp/forms/[id]', method: 'DELETE', params: extra('form') },
  { route: 'whatsapp/forms/[id]/responses', method: 'GET', params: extra('form') },
  { route: 'whatsapp/forms/[id]/alerts', method: 'GET', params: extra('form'), env: { FORM_ALERTS_ENABLED: 'true' } },
  { route: 'whatsapp/forms/[id]/alerts', method: 'PUT', params: extra('form'), body: () => ({ on: false, ratingField: null, ratingMax: null }), env: { FORM_ALERTS_ENABLED: 'true' } },
  // Backlog 180: the report of a form.
  { route: 'whatsapp/forms/[id]/report', method: 'GET', params: extra('form'), env: { FORM_REPORTS_ENABLED: 'true' } },
  { route: 'whatsapp/numbers/[id]', method: 'PATCH', params: id('whatsappConfigId'), body: () => ({ display_name: 'p15 tamper' }) },
  { route: 'whatsapp/numbers/[id]', method: 'DELETE', params: id('whatsappConfigId') },
  { route: 'whatsapp/numbers/[id]/marketing-route', method: 'GET', params: id('whatsappConfigId'), env: { WHATSAPP_MARKETING_API_ENABLED: 'true' } },
  { route: 'whatsapp/numbers/[id]/marketing-route', method: 'PUT', params: id('whatsappConfigId'), env: { WHATSAPP_MARKETING_API_ENABLED: 'true' }, body: () => ({ enabled: true }) },
  { route: 'whatsapp/numbers/[id]/marketing-route', method: 'POST', params: id('whatsappConfigId'), env: { WHATSAPP_MARKETING_API_ENABLED: 'true' } },
  // A06 (107): another workspace's number has no username to read or set; Meta is never asked.
  { route: 'whatsapp/numbers/[id]/username', method: 'GET', params: id('whatsappConfigId'), env: USERNAME_ON },
  { route: 'whatsapp/numbers/[id]/username', method: 'PUT', params: id('whatsappConfigId'), env: USERNAME_ON, body: () => ({ username: 'p15.tamper' }) },
  // P3 row 11: another workspace's number has no date calendar to read or set up (nothing is made for either).
  { route: 'whatsapp/numbers/[id]/date-calendar', method: 'GET', params: id('whatsappConfigId') },
  { route: 'whatsapp/numbers/[id]/date-calendar', method: 'POST', params: id('whatsappConfigId'), as: 'agent' },
  // Inbox and reports
  { route: 'inbox/saved-filters/[id]', method: 'PATCH', params: extra('savedFilter'), body: () => ({ name: 'p15 tamper' }) },
  { route: 'inbox/saved-filters/[id]', method: 'DELETE', params: extra('savedFilter') },
  { route: 'inbox/saved-filters/[id]', method: 'PATCH', params: extra('savedFilter'), body: () => ({ is_default: true, folder: 'p15 tamper' }), env: FIND_TOOLS_ON },
  { route: 'inbox/saved-filters/[id]', method: 'DELETE', params: extra('savedFilter'), env: FIND_TOOLS_ON },
  { route: 'analytics/reports/schedules/[id]', method: 'PATCH', params: extra('schedule'), body: () => ({ paused: true }) },
  { route: 'analytics/reports/schedules/[id]', method: 'DELETE', params: extra('schedule') },
  // Saved analytics reports (admins and owners): another workspace's report is never read, exported, changed or scheduled.
  { route: 'analytics/saved-reports/[id]', method: 'PATCH', params: extra('savedReport'),
    body: () => ({ name: 'p15 taken over', metrics: ['new'], group: 'day', channel: 'all', preset: '7d', format: 'csv' }) },
  { route: 'analytics/saved-reports/[id]', method: 'DELETE', params: extra('savedReport') },
  { route: 'analytics/saved-reports/[id]/duplicate', method: 'POST', params: extra('savedReport') },
  { route: 'analytics/saved-reports/[id]/preview', method: 'GET', params: extra('savedReport') },
  { route: 'analytics/saved-reports/[id]/export', method: 'GET', params: extra('savedReport'), query: () => 'format=csv' },
  { route: 'analytics/saved-reports/[id]/schedule', method: 'PUT', params: extra('savedReport'),
    body: (a) => ({ cadence: 'weekly', hour_local: 9, minute_local: 30, recipients: [a.users.owner.userId] }) },
  { route: 'analytics/saved-reports/[id]/schedule', method: 'DELETE', params: extra('savedReport') },
  // Khaga Support: a thread, its messages and rating, page-note drafts and draft files are the
  // workspace's (and drafts the author's) alone. Reading a file (attachments/[id] GET) needs object
  // storage, so it is covered with storage mocked in src/lib/support/support-files.integration.test.ts.
  { route: 'support/conversations/[id]', method: 'GET', params: extra('supportConversation'), env: SUPPORT_ON },
  { route: 'support/conversations/[id]', method: 'PATCH', params: extra('supportConversation'), body: () => ({ action: 'seen' }), env: SUPPORT_ON },
  { route: 'support/conversations/[id]/messages', method: 'POST', params: extra('supportConversation'), body: () => ({ message: 'p15 tamper' }), env: SUPPORT_ON },
  { route: 'support/conversations/[id]/csat', method: 'POST', params: extra('supportConversation'), body: () => ({ rating: 'bad' }), env: SUPPORT_ON },
  { route: 'support/drafts/[id]', method: 'PATCH', params: extra('supportDraft'), body: () => ({ note: 'p15 tamper' }), env: SUPPORT_ON },
  { route: 'support/drafts/[id]', method: 'DELETE', params: extra('supportDraft'), env: SUPPORT_ON },
  { route: 'support/attachments/[id]', method: 'DELETE', params: extra('supportAttachment'), env: SUPPORT_ON },
  // Website chat widgets (V1.2 w1): admin-only, another workspace's widget is not found.
  { route: 'webchat/widgets/[id]', method: 'GET', params: extra('webWidget'), env: WEBCHAT_ON },
  { route: 'webchat/widgets/[id]', method: 'PATCH', params: extra('webWidget'), body: () => ({ enabled: false }), env: WEBCHAT_ON },
  { route: 'webchat/widgets/[id]', method: 'DELETE', params: extra('webWidget'), env: WEBCHAT_ON },
  // V1.2 wave 3: the install check of a widget (w4) and the Website visit facts of a web chat (w3).
  { route: 'webchat/widgets/[id]/duplicate', method: 'POST', params: extra('webWidget'), env: WEBCHAT_ON },
  { route: 'webchat/widgets/[id]/install-check', method: 'GET', params: extra('webWidget'), env: WEBCHAT_ON },
  // v1.5-j: a widget's page agents (admin), behind WEBCHAT_AI_ENABLED.
  { route: 'webchat/widgets/[id]/agent-rules', method: 'GET', params: extra('webWidget'), env: { ...WEBCHAT_ON, WEBCHAT_AI_ENABLED: 'true' } },
  { route: 'webchat/widgets/[id]/agent-rules', method: 'PUT', params: extra('webWidget'), body: () => ({ rules: [] }), env: { ...WEBCHAT_ON, WEBCHAT_AI_ENABLED: 'true' } },
  // v2.2-f: a widget's pop-ups and their leads (admin), behind WEBCHAT_POPUPS_ENABLED.
  { route: 'webchat/widgets/[id]/popups', method: 'GET', params: extra('webWidget'), env: POPUPS_ON },
  { route: 'webchat/widgets/[id]/popups', method: 'POST', params: extra('webWidget'), env: POPUPS_ON, body: (a) => ({ name: 'p15 tamper', kind: 'timed', enabled: true,
    whatsapp_config_id: a.whatsappConfigId, content: { headline: 'x', body: '', button_label: '', badge: '', fine_print: '', collect_phone: false },
    rules: { pages: { mode: 'all', patterns: [] }, devices: 'all', after_seconds: 5, scroll_percent: null, repeat_days: 7 }, message_text: 'x', reply_text: 'x' }) },
  { route: 'webchat/widgets/[id]/popups/[popupId]', method: 'GET', params: popupOf, env: POPUPS_ON },
  { route: 'webchat/widgets/[id]/popups/[popupId]', method: 'PATCH', params: popupOf, body: () => ({ enabled: false }), env: POPUPS_ON },
  { route: 'webchat/widgets/[id]/popups/[popupId]', method: 'DELETE', params: popupOf, env: POPUPS_ON },
  { route: 'webchat/widgets/[id]/popups/[popupId]/leads', method: 'GET', params: popupOf, env: POPUPS_ON },
  { route: 'webchat/conversations/[id]/visit', method: 'GET', params: extra('webConversation'), env: WEBCHAT_ON, as: 'viewer' },
  // v2.0-b: claim (the only route that returns a call's SDP offer) and its release; no Meta call.
  { route: 'calls/[id]/claim', method: 'POST', params: extra('call'), env: CALLING_ON, as: 'agent' },
  { route: 'calls/[id]/claim', method: 'DELETE', params: extra('call'), env: CALLING_ON, as: 'agent' },
  // v2.0-c: the only route that returns Meta's SDP answer (to the member who placed the call), and a number's permission
  // settings (database only).
  { route: 'calls/[id]/session', method: 'GET', params: extra('outboundCall'), env: CALLING_OUTBOUND_ON },
  { route: 'whatsapp/numbers/[id]/calling/permissions', method: 'PUT', params: id('whatsappConfigId'), env: CALLING_OUTBOUND_ON,
    body: () => ({ auto_request: true, template_name: null, template_language: null }) },
  // left-a: the number's calling hours and missed-call message (database only).
  { route: 'whatsapp/numbers/[id]/calling/hours', method: 'PUT', params: id('whatsappConfigId'), env: CALL_HOURS_ON,
    body: () => ({ mode: 'always', week: {}, missed_call: { enabled: false, text: null, template_name: null, template_language: null } }) },
  // v2.0-e: the recording of a call. GET streams from object storage (not configured here): another workspace's call id is
  // not_found in src/lib/calls/recordings.integration.test.ts. The settings route has no id in its path.
  { route: 'calls/[id]/recording', method: 'POST', params: extra('call'), body: () => ({ mime_type: 'audio/webm' }), env: RECORDING_ON, as: 'agent' },
  { route: 'calls/[id]/recording', method: 'DELETE', params: extra('call'), env: RECORDING_ON },
  { route: 'calls/[id]/recording/complete', method: 'POST', params: extra('call'), body: () => ({}), env: RECORDING_ON, as: 'agent' },
  // v2.0-e2: the written text of a recorded call.
  { route: 'calls/[id]/transcript', method: 'GET', params: extra('recordedCall'), env: RECORDING_ON, as: 'agent' },
  { route: 'calls/[id]/transcript', method: 'POST', params: extra('recordedCall'), env: RECORDING_ON, as: 'agent' },
  // v2.0-h: send a ringing call to a teammate (calling switch); a teammate joins a live call (bridge switch). No Meta call.
  { route: 'calls/[id]/redirect', method: 'POST', params: extra('call'), body: () => ({ take: true }), env: CALLING_ON },
  { route: 'calls/[id]/targets', method: 'GET', params: extra('call'), env: CALLING_ON, as: 'agent' },
  { route: 'calls/[id]/bridge', method: 'POST', params: extra('bridgedCall'), body: (a) => ({ user_id: a.users.agent.userId }), env: BRIDGE_ON },
  { route: 'calls/[id]/bridge/handover', method: 'POST', params: extra('bridgedCall'), env: BRIDGE_ON },
  { route: 'calls/bridges/[bridgeId]/session', method: 'GET', params: (b) => ({ bridgeId: b.extra.bridge }), env: BRIDGE_ON },
  { route: 'calls/bridges/[bridgeId]/ice', method: 'POST', params: (b) => ({ bridgeId: b.extra.bridge }), env: BRIDGE_ON },
  { route: 'calls/bridges/[bridgeId]/join', method: 'POST', params: (b) => ({ bridgeId: b.extra.bridgeInvite }), body: () => ({ sdp_offer: BRIDGE_SDP }), env: BRIDGE_ON },
  { route: 'calls/bridges/[bridgeId]/answer', method: 'POST', params: (b) => ({ bridgeId: b.extra.bridge }), body: () => ({ sdp_answer: BRIDGE_SDP }), env: BRIDGE_ON },
  { route: 'calls/bridges/[bridgeId]/live', method: 'POST', params: (b) => ({ bridgeId: b.extra.bridgeInvite }), env: BRIDGE_ON },
  { route: 'calls/bridges/[bridgeId]/leave', method: 'POST', params: (b) => ({ bridgeId: b.extra.bridge }), env: BRIDGE_ON },
];

/**
 * Mutation cases that refuse even on the caller's own fresh rows, for a state reason (not the tenant
 * lookup); the positive control expects exactly this status. Any other own-row 403/404 fails it.
 */
export const OWN_ROW_REFUSALS: Record<string, { status: number; reason: string }> = {
  // The fixture call is ringing and has no recording. The owner paths, and another workspace refused on an accepted call
  // and on a finished recording, are in src/lib/calls/recordings.integration.test.ts.
  'POST calls/[id]/recording': { status: 404, reason: 'a ringing call cannot be recorded' },
  'DELETE calls/[id]/recording': { status: 404, reason: 'the fixture call has no recording' },
  'POST calls/[id]/recording/complete': { status: 404, reason: 'the fixture call has no recording' },
  'POST support/conversations/[id]/csat': {
    status: 409,
    reason: 'the fixture thread is still with the team (not solved), so a rating is csat_not_open; rating a solved thread once is in support.integration.test.ts',
  },
  'POST commerce/orders/[id]/edit/[editId]/balance-link': {
    status: 404,
    reason: 'the fixture order has no edit, so an unknown edit id is not found for its own workspace too; the owner path (and another workspace refused) is in order-edits.integration.test.ts',
  },
  'POST commerce/orders/[id]/cancel-in-shopify': {
    status: 404,
    reason: 'the fixture order is not from a connected store; the owner path (and another workspace refused) is in order-cancel.integration.test.ts',
  },
  'POST commerce/orders/[id]/shipment/pickup': {
    status: 404,
    reason: 'the fixture order has no shipment, so there is no pickup to request for its own workspace either; the owner path (and another workspace refused) is in shipments.integration.test.ts',
  },
};

/** Dynamic routes outside tenant-session id semantics, with the reason. */
export const EXEMPT: Record<string, string> = {
  'auth/[action]': 'pre-session auth endpoints',
  'chat-exports/[id]/download': 'needs a finished export, which needs object storage; another member\'s and another workspace\'s export is not_found: src/lib/inbox/chat-export.integration.test.ts',
  'contacts/[id]/ai-suggestions': 'answers 200 with an empty list for another workspace\'s contact, like the call list: its own test below',
  'announcements/[id]/dismiss': 'platform announcement id, not a tenant resource; the dismissal row belongs to the caller (RLS: account and user)',
  'invitations/[token]/peek': 'invitation token, not a tenant id',
  'hooks/in/[token]': 'public webhook link: the secret token picks the workspace, no session (incoming-hooks.integration.test.ts)',
  'hooks/clevertap/[key]': 'public webhook: the key names the workspace and the secret in the header must be its own, no session (clevertap.integration.test.ts)',
  'hooks/bookings/[provider]/[token]': 'public booking-app address: the secret token picks the workspace, no session (external-bookings.integration.test.ts)',
  'invitations/[token]/redeem': 'invitation token, not a tenant id',
  'crm/[resource]': 'data gateway: covered resource by resource in cross-tenant.contracts.integration.test.ts',
  'crm/actions/[operation]': 'fixed RPCs: covered in cross-tenant.contracts.integration.test.ts',
  'payments/razorpay/webhook/[accountId]': 'signature-authenticated webhook: worker-db route test',
  'payments/payu/webhook/[accountId]': 'signature-authenticated webhook: worker-db route test',
  'fulfilment/tracking/[accountId]': 'signature-authenticated webhook: worker-db route test',
  'integrations/woocommerce/webhook/[storeId]': 'signature-authenticated webhook: worker-db route test',
  'integrations/sms/webhook/[connectionId]': 'signature-authenticated webhook: worker-db route test',
  'integrations/woocommerce/cart/[storeId]': 'signature-authenticated cart snapshots, no session: woocommerce/cart.integration.test.ts',
  'integrations/crm/[provider]': 'fixed CRM name, not an id; the workspace comes from the session: crm.integration.test.ts',
  'integrations/crm/[provider]/connect': 'fixed CRM name, not an id; the workspace comes from the session: crm.integration.test.ts',
  'integrations/crm/[provider]/callback': 'fixed CRM name, not an id; the workspace comes from the session: crm.integration.test.ts',
  'integrations/crm/[provider]/fields': 'fixed CRM name, not an id; the workspace comes from the session: crm.integration.test.ts',
  'integrations/crm/[provider]/backfill': 'fixed CRM name, not an id; the workspace comes from the session: crm-backfill.integration.test.ts',
  'integrations/crm/[provider]/log': 'fixed CRM name, not an id; the workspace comes from the session: crm.integration.test.ts',
  'integrations/couriers/[provider]': 'fixed courier name (delhivery or shipway), not an id; the workspace comes from the session: couriers.integration.test.ts',
  'integrations/couriers/[provider]/test': 'fixed courier name (delhivery or shipway), not an id; the workspace comes from the session: couriers.integration.test.ts',
  'whatsapp/forms/endpoint/[accountId]': 'Meta-encrypted data exchange endpoint, key per account',
  'commerce/reviews/import/[id]/publish': 'needs REVIEW_TOOLS_ENABLED; another workspace\'s file is not_found: src/lib/commerce/review-tools.integration.test.ts',
  'reports/shared/[shareId]': 'public share link (token-authorized)',
  'reports/shared/[shareId]/info': 'public share link (token-authorized)',
  'instagram/flows/[id]/comment-catchup/[runId]/start': 'needs a preview run, which needs Meta; another workspace\'s flow or run is not_found: src/lib/instagram/comment-catchup.integration.test.ts (keeps workspaces apart)',
};
const EXEMPT_PREFIXES = ['public/', 'platform/', 'v1/'];

/**
 * Dynamic routes with no case yet (the visible gap, published in the release evidence). New routes
 * must be added to CASES or EXEMPT; this list may only shrink.
 */
export const KNOWN_UNMAPPED = [
  'account/export/[id]/download',
  'account/invitations/[id]',
  'account/support-grants/[id]',
  // Admin read of the AI activity log; getReplyEvent scopes by account_id and RLS (reply-events.integration.test.ts).
  'ai/activity/[id]',
  'ai/assess/conversation/[id]',
  'ai/assess/conversation/[id]/refresh',
  'ai/assist/suggestions/[id]/decision',
  'ai/autoreply/[conversationId]',
  'ai/insights/[id]',
  'ai/unanswered/[id]',
  'analytics/reports/[id]/download',
  'analytics/reports/[id]/shares',
  'analytics/reports/[id]/shares/[shareId]',
  'appointments/[id]/meeting',
  'appointments/booking-pages/[id]',
  'appointments/exceptions/[id]',
  'appointments/messages/[id]/resolve',
  'appointments/staff/[id]',
  'appointments/tasks/[id]',
  'billing/invoices/[id]',
  'commerce/catalogs/[id]',
  'commerce/catalogs/[id]/sync',
  'commerce/coupons/[id]',
  'commerce/documents/[id]',
  'commerce/events/[id]/resolve',
  'commerce/inventory/[variantId]/adjust',
  'commerce/inventory/[variantId]/threshold',
  'commerce/orders/[id]/feedback',
  'commerce/orders/[id]/shipment/awb',
  'commerce/orders/[id]/shipment/label',
  'commerce/payment-exceptions/[id]/resolve',
  'commerce/returns/[id]',
  'commerce/shipment-exceptions/[id]',
  'commerce/shipping-rates/[id]',
  'commerce/shop/categories/[id]',
  'commerce/shop/products/[id]',
  'commerce/shop/products/[id]/archive',
  'commerce/shop/products/[id]/publish',
  'commerce/shop/products/[id]/variants',
  'commerce/shop/products/[id]/variants/[variantId]',
  'commerce/storefront-links/[id]',
  'contacts/[id]/identities/link',
  'contacts/[id]/identities/unlink',
  'flows/[id]/dry-run',
  'flows/[id]/number',
  'flows/[id]/runs/[runId]',
  'flows/[id]/runs/[runId]/replay',
  'flows/[id]/runs/cancel',
  'flows/[id]/runs/migrate',
  'flows/[id]/versions/[versionId]',
  'inbox/reminders/[id]',
  'inbox/routing-rules/[id]',
  // Reminder and scheduled-reply ids: a row of another member or workspace is notFound; proved by src/lib/inbox/follow-ups.integration.test.ts.
  'inbox/scheduled-replies/[id]',
  'instagram/accounts/[id]',
  // Comment moderation (igp-d): another workspace's account or action is not_found, proved by comment-moderation.integration.test.ts.
  'instagram/accounts/[id]/comment-actions',
  'instagram/accounts/[id]/comment-actions/[actionId]',
  'instagram/accounts/[id]/comments',
  'instagram/accounts/[id]/comment-rules',
  'instagram/accounts/[id]/comment-rules/[ruleId]',
  // Another workspace's account or rule is not_found: src/lib/instagram/tools.integration.test.ts.
  'instagram/accounts/[id]/comment-rules/[ruleId]/convert',
  'instagram/accounts/[id]/health',
  // Another workspace's account is not_found: tools.integration.test.ts (starters), media-picker.integration.test.ts (media).
  'instagram/accounts/[id]/ice-breakers',
  // Reads Instagram for the caller's own account (no positive control here): comment-keywords.integration.test.ts covers B's id -> not_found.
  'instagram/accounts/[id]/keyword-suggestions',
  'instagram/accounts/[id]/media',
  // Persistent menu: another workspace's account id answers not_found, proved by persistent-menu.integration.test.ts.
  'instagram/accounts/[id]/persistent-menu',
  // Reads the file from storage (no positive control here); another workspace's file is not_found: scheduled-posts.integration.test.ts.
  'instagram/posts/media/[id]',
  // Calls Instagram for the caller's own account (no positive control here); tenancy.integration.test.ts covers B's id -> not_found.
  'instagram/accounts/[id]/posts',
  // Decides a draft of the caller's own workspace; ai-comments.integration.test.ts covers workspace B's session -> not_found and the agent -> forbidden.
  'instagram/ai-comments/[id]',
  'meta-ads/conversions/[id]/resolve',
  'meta-ads/leads/[id]',
  // Another workspace's change id is not_found for both (a read or a dismiss of the caller's own changes only): src/lib/meta-ads/manage.integration.test.ts.
  'meta-ads/manage/changes/[id]/dismiss',
  'meta-ads/manage/changes/[id]/recheck',
  'payments/customer-payments/[id]/refund',
  'payments/refunds/[id]',
  'whatsapp/forms/[id]/duplicate',
  // Calls Meta for the caller's own form (no positive control here); findForm answers 404 for another workspace's id.
  'whatsapp/forms/[id]/meta-check',
  'whatsapp/forms/[id]/publish',
  'whatsapp/forms/[id]/responses/export',
  'whatsapp/media/[mediaId]',
  'whatsapp/numbers/[id]/profile',
  // v2.0-a: answers 404 while WHATSAPP_CALLING_ENABLED is off (no positive control here); getNumberConfig answers
  // not_found for another workspace's number before Meta is called: calling/settings.integration.test.ts.
  'whatsapp/numbers/[id]/calling',
  // v2.0-b: call Meta (no positive control here); another workspace's call id is not_found before Meta:
  // src/lib/calls/calls.integration.test.ts.
  'calls/[id]/answer',
  'calls/[id]/reject',
  'calls/[id]/hangup',
  // v2.0-e: takes raw bytes, not JSON; another workspace's call id is not_found: src/lib/calls/recordings.integration.test.ts.
  'calls/[id]/recording/chunks/[index]',
  // v2.0-h: calls Meta (no positive control here); another workspace's bridge is not_found before Meta:
  // src/lib/calls/bridge.integration.test.ts.
  'calls/bridges/[bridgeId]/hangup',
  // Stage 5 (ManyChat parity). Each has a dedicated cross-workspace test:
  // node stats: stage5-engine.integration.test.ts (another workspace's flow reads as null).
  'flows/[id]/node-stats',
  // left-c: 404 while DM_VARIATIONS_ENABLED is off (no positive control here); src/lib/flows/wordings.integration.test.ts.
  'flows/[id]/wording-stats',
  // Labels and member capacity: inbox-organisation.integration.test.ts.
  'inbox/labels/[id]',
  'inbox/labels/[id]/conversations/[conversationId]',
  'account/members/[id]/capacity',
  // Off by default; needs the password step-up. Another workspace's member is the same 404 as an unknown one, and
  // nothing is written: src/lib/auth/member-phones.integration.test.ts.
  'account/members/[id]/login-phone',
  // Folders: folders.integration.test.ts; conversion event types: conversion-events.integration.test.ts.
  'flows/folders/[id]',
  'flows/[id]/folder',
  'account/conversion-events/[id]',
  // Sequences, their messages and subscribers: sequences.integration.test.ts.
  'sequences/[id]',
  'sequences/[id]/messages',
  'sequences/[id]/messages/[messageId]',
  'sequences/[id]/subscribers',
  // Who handled a chat: another workspace's or a hidden chat answers 404 (handling-history.integration.test.ts).
  'conversations/[id]/handling',
];

function dynamicRoutes(): string[] {
  return Object.keys(routeModules)
    .map((path) => path.replace(/^\/src\/app\/api\//, '').replace(/\/route\.ts$/, ''))
    .filter((route) => route.includes('['))
    .sort();
}

describe('[TEN-01][SEC-03] cross-tenant route coverage', () => {
  it('every dynamic route is mapped, exempt, or a pinned known gap', () => {
    const mapped = new Set(CASES.map((c) => c.route));
    const unmapped = dynamicRoutes().filter((route) => !mapped.has(route) && !Object.hasOwn(EXEMPT, route)
      && !EXEMPT_PREFIXES.some((prefix) => route.startsWith(prefix)));
    // New dynamic routes must be covered; a newly mapped route must leave KNOWN_UNMAPPED.
    expect(unmapped.filter((route) => !KNOWN_UNMAPPED.includes(route))).toEqual([]);
    expect(KNOWN_UNMAPPED.filter((route) => !unmapped.includes(route))).toEqual([]);
  });

  it('every case points at a real route file and method', async () => {
    const problems: string[] = [];
    for (const c of CASES) {
      const loader = routeModules[`/src/app/api/${c.route}/route.ts`];
      if (!loader) { problems.push(`missing ${c.route}`); continue; }
      const mod = (await loader()) as Record<string, unknown>;
      if (typeof mod[c.method] !== 'function') problems.push(`${c.method} ${c.route}`);
    }
    expect(problems).toEqual([]);
  }, 120000);
});

const TABLES = ['contacts', 'ai_contact_suggestions', 'ai_crm_proposals', 'ai_lead_rules', 'ai_deal_moves', 'conversations', 'messages', 'tags', 'contact_tags', 'orders', 'appointments', 'appointment_services',
  'appointment_locations', 'broadcasts', 'broadcast_recipients', 'broadcast_variants', 'broadcast_ab_holdouts', 'broadcast_drafts', 'flows', 'flow_nodes', 'flow_runs', 'automations', 'automation_steps',
  'contact_lists', 'contact_list_members', 'segments', 'teams', 'payment_links', 'media_objects', 'conversation_notes',
  'workspace_attributes', 'report_schedules', 'analytics_saved_reports', 'saved_filters', 'whatsapp_forms', 'webhook_endpoints', 'api_keys',
  'account_memberships', 'quick_replies', 'message_templates', 'template_member_state', 'ai_knowledge_documents', 'whatsapp_config', 'accounts',
  'instagram_message_templates', 'instagram_accounts', 'custom_fields', 'contact_custom_values', 'contact_activity',
  'deal_notes', 'shop_reviews', 'shop_posts', 'shop_products', 'shop_variants', 'shop_collections', 'shop_platform_imports', 'shop_meta_sync_items', 'ai_agents', 'ai_agent_assets', 'ai_agent_files',
  'ai_knowledge_sources', 'shop_auto_discounts', 'shop_customer_groups', 'shop_customer_group_members', 'shop_price_lists',
  'shop_price_list_prices', 'shop_discount_rules', 'shop_gift_rules', 'shop_email_campaigns', 'shop_referral_codes', 'shop_redirects',
  'stock_locations', 'purchase_orders', 'purchase_order_lines', 'shop_bundle_parts', 'member_preferences',
  'support_conversations', 'support_messages', 'support_attachments', 'support_drafts', 'incoming_hooks', 'incoming_hook_receipts', 'chat_links',
  'crm_connections', 'crm_record_links', 'crm_sync_log', 'crm_backfill_runs', 'web_forms', 'web_form_drafts',
  'clevertap_connections', 'clevertap_outbox', 'clevertap_deletions', 'clevertap_receipts',
  'email_tool_connections', 'email_tool_pushes', 'sms_connections', 'sms_senders', 'sms_templates', 'sms_messages', 'sms_opt_out_links', 'sms_kept_opt_outs', 'message_fallbacks', 'message_fallback_steps', 'order_message_fallbacks', 'indiamart_connections', 'indiamart_leads', 'tickets', 'ticket_events', 'ticket_counters',
  'ticket_fields', 'ticket_field_values', 'ticket_views', 'ticket_settings', 'ticket_customer_notices',
  'calendar_connections', 'appointment_calendar_events',
  'shop_customer_addresses', 'external_booking_connections', 'account_roles', 'campaign_number_limits', 'conversation_close_reasons', 'inbox_rules', 'messenger_pages', 'automation_settings', 'instagram_scheduled_posts', 'instagram_scheduled_post_media', 'contact_views', 'ai_member_limits', 'ai_workspace_settings'];

async function existingTables(): Promise<string[]> {
  const rows = await fixtureOwnerPool().query<{ t: string }>(
    "SELECT table_name AS t FROM information_schema.tables WHERE table_schema='public' AND table_name = ANY($1::text[])", [TABLES]);
  return rows.rows.map((r) => r.t).sort();
}

async function snapshot(accountId: string, tables: string[]): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  for (const table of tables) {
    const column = table === 'accounts' ? 'id' : 'account_id';
    const rows = await fixtureOwnerPool().query(`SELECT to_jsonb(t) AS row FROM ${table} t WHERE t.${column}=$1::uuid ORDER BY to_jsonb(t)::text`, [accountId]);
    out[table] = rows.rows.map((r) => r.row);
  }
  return out;
}

/** Tenant-owned rows the base fixture does not make, created as owner for the route cases. */
async function addExtras(t: TenantFixture, tag: string): Promise<Extra> {
  const pool = fixtureOwnerPool();
  const one = async (sql: string, values: unknown[]) => String((await pool.query<{ id: string }>(`${sql} RETURNING id`, values)).rows[0].id);
  const u = t.users.owner.userId, a = t.accountId;
  const mediaKey = `account-${a}/library/${randomUUID()}.png`;
  const emailToolLabel = `p15 mailchimp ${tag} ${randomUUID()}`;
  // v2.3-a: an SMS connection, a sender, a template and one sent SMS; the lists must show only the caller's own.
  await pool.query("INSERT INTO sms_connections(account_id,provider,credentials_enc,account_sid,region,dlt_entity_id) VALUES($1,'exotel','test-only','p15','in','1234567890123')", [a]);
  const smsSender = await one('INSERT INTO sms_senders(account_id,header,"use") VALUES($1,$2,\'service\')', [a, 'PFTEEN']);
  const smsTemplate = await one("INSERT INTO sms_templates(account_id,name,body,dlt_template_id,category,sender_id) VALUES($1,$2,'Hello','1107160000000012345','service_implicit',$3)",
    [a, `p15 sms ${tag}`, smsSender]);
  const smsMessage = await one("INSERT INTO sms_messages(account_id,template_id,source,intent_key,status) VALUES($1,$2,'test',$3,'accepted')", [a, smsTemplate, `sms:${randomUUID()}`]);
  await pool.query("INSERT INTO sms_opt_out_links(account_id,contact_id,code) VALUES($1,$2,$3)", [a, t.contactId, randomUUID().replaceAll('-', '').slice(0, 10)]);
  // v2.3-d: a backup with its step and an order message's rule: no route may change another workspace's.
  const fallback = await one(`INSERT INTO message_fallbacks(account_id,source_kind,source_key,source_id,contact_id,rule,state) VALUES($1,'campaign',$2,$3,$4,'{}','done')`,
    [a, `broadcast:${t.broadcastId}:${randomUUID()}`, t.broadcastId, t.contactId]);
  await pool.query("INSERT INTO message_fallback_steps(account_id,fallback_id,channel,state,sms_message_id) VALUES($1,$2,'sms','accepted',$3)", [a, fallback, smsMessage]);
  await pool.query("INSERT INTO order_message_fallbacks(account_id,kind,rule) VALUES($1,'dispatched','{}')", [a]);
  // A stop kept for the number of a contact that is gone: no route may change another workspace's.
  await pool.query("INSERT INTO sms_kept_opt_outs(account_id,number_code,opted_out_at) VALUES($1,sha256($2::bytea),now())", [a, tag]);
  // The campaign has a backup SMS (v2.3-d), so its route has something to answer.
  await pool.query('UPDATE broadcasts SET fallback_rule=$2 WHERE id=$1', [t.broadcastId, JSON.stringify({ steps: [{ channel: 'sms', template_id: a, values: {} }], on_marketing_limit: false, marketing: false })]);
  // v3.3-d: a scheduled Instagram post with its file: no route may read or change another workspace's.
  const igAccount = await one(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,connected_by_user_id,connection_kind)
      VALUES($1,$2,$3,$5,$4,'unified')`, [a, randomUUID().replace(/\D/g, ''), `p15_${tag}`, u, encrypt('synthetic')]);
  const igPost = await one("INSERT INTO instagram_scheduled_posts(account_id,instagram_account_id,kind,caption,status,scheduled_at,created_by_user_id) VALUES($1,$2,'picture',$3,'scheduled',now()+interval '1 day',$4)",
    [a, igAccount, `p15 post ${tag}`, u]);
  const igPostFile = randomUUID();
  await pool.query("INSERT INTO instagram_scheduled_post_media(id,account_id,post_id,position,media_kind,object_key,content_type,byte_size) VALUES($1,$2,$3,0,'picture',$4,'image/jpeg',10)",
    [igPostFile, a, igPost, `account-${a}/posts/${igPostFile}`]);
  // Makes the workspace's campaign an A/B campaign, so its results route has something to answer.
  await one("INSERT INTO broadcast_variants(account_id,broadcast_id,position,template_name) VALUES($1,$2,0,$3)", [a, t.broadcastId, `p15 version ${tag}`]);
  // ... whose held back people wait for a choice (v1.4-m).
  await pool.query("INSERT INTO broadcast_ab_holdouts(account_id,broadcast_id,hold_percent,metric,wait_hours,split_at,state) VALUES($1,$2,20,'read',4,0,'needs_choice')", [a, t.broadcastId]);
  const groupId = await one('INSERT INTO shop_customer_groups(account_id,name,created_by) VALUES($1,$2,$3)', [a, `p15 group ${tag}`, u]);
  const poId = await one("INSERT INTO purchase_orders(account_id,supplier_name,currency,created_by) VALUES($1,$2,'INR',$3)", [a, `p15 supplier ${tag}`, u]);
  const webWidget = await one('INSERT INTO web_widgets(account_id,name,public_key) VALUES($1,$2,$3)',
    [a, `p15 widget ${tag}`, `wk_${randomUUID().replace(/-/g, '').slice(0, 24)}`]);
  return {
    task: await one("INSERT INTO tasks(account_id,kind,title,conversation_id,about_chat,created_by) VALUES($1,'manual',$2,$3,true,$4)", [a, `p15 task ${tag}`, t.conversationId, u]),
    ticket: await one('INSERT INTO tickets(account_id,number,subject,contact_id,conversation_id,created_by) VALUES($1,1,$2,$3,$4,$5)', [a, `p15 ticket ${tag}`, t.contactId, t.conversationId, u]),
    contactView: await one('INSERT INTO contact_views(account_id,user_id,name,view) VALUES($1,$2,$3,$4)', [a, u, `p15 contact view ${tag}`,
      JSON.stringify({ filters: { consent: 'opted_in' }, sort: { key: 'name', dir: 'asc' }, columns: ['tags'], layout: 'table' })]),
    ticketView: await one("INSERT INTO ticket_views(account_id,user_id,name,filters) VALUES($1,$2,$3,'{\"overdue\":true}')", [a, u, `p15 view ${tag}`]),
    ticketField: await one("INSERT INTO ticket_fields(account_id,name,field_type) VALUES($1,$2,'text')", [a, `p15 field ${tag}`]),
    list: await one('INSERT INTO contact_lists(account_id,user_id,name) VALUES($1,$2,$3)', [a, u, `p15 list ${tag}`]),
    segment: await one('INSERT INTO segments(account_id,user_id,name,filter) VALUES($1,$2,$3,$4::jsonb)', [a, u, `p15 segment ${tag}`,
      JSON.stringify({ conditions: [{ field: 'tags', op: 'has_any', tagIds: [t.ids.tags] }] })]),
    messengerPage: await one("INSERT INTO messenger_pages(account_id,page_id,page_name,page_token_enc,connected_by_user_id) VALUES($1,$2,$3,'enc',$4)",
      [a, String(Date.now()) + String(Math.floor(Math.random() * 1e6)), `p15 page ${tag}`, u]),
    customRole: await one("INSERT INTO account_roles(account_id,name,base_role) VALUES($1,$2,'agent')", [a, `p15 role ${tag}`]),
    team: await one('INSERT INTO teams(account_id,name) VALUES($1,$2)', [a, `p15 team ${tag}`]),
    paymentLink: await one("INSERT INTO payment_links(account_id,provider,reference_id,amount_minor,currency,order_id,contact_id,status) VALUES($1,'razorpay',$2,1000,'INR',$3,$4,'created')",
      [a, `p15${randomUUID().replaceAll('-', '')}`.slice(0, 32), t.orderId, t.contactId]),
    media: await one("INSERT INTO media_objects(account_id,uploaded_by,object_key,bucket,content_type,byte_size,original_name,in_library) VALUES($1,$2,$3,'chat-media','image/png',10,'p15.png',true)",
      [a, u, mediaKey]),
    mediaKey,
    note: await one('INSERT INTO conversation_notes(account_id,conversation_id,author_id,body) VALUES($1,$2,$3,$4)', [a, t.conversationId, u, `p15 note ${tag}`]),
    attribute: (await pool.query('INSERT INTO workspace_attributes(account_id,key,value) VALUES($1,$2,$3) RETURNING key', [a, `p15_${tag}_only`, `value ${tag}`])).rows[0].key,
    schedule: await one("INSERT INTO report_schedules(account_id,kind,cadence,recipients,created_by,next_run_at) VALUES($1,'campaign_summary','weekly',ARRAY[$2::uuid],$2,NOW()+interval '1 day')",
      [a, u]),
    savedFilter: await one("INSERT INTO saved_filters(account_id,user_id,name,shared,folder) VALUES($1,$2,'p15 view',true,'p15 folder')", [a, u]),
    form: await one("INSERT INTO whatsapp_forms(account_id,user_id,name,category,definition) VALUES($1,$2,$3,'OTHER',$4::jsonb)",
      [a, u, `p15 form ${tag}`, JSON.stringify({ screens: [] })]),
    dealNote: await one('INSERT INTO deal_notes(account_id,deal_id,body,created_by) VALUES($1,$2,$3,$4)', [a, t.ids.deals, `p15 deal note ${tag}`, u]),
    shopProduct: await one('INSERT INTO shop_products(account_id,name,created_by) VALUES($1,$2,$3)', [a, `p15 product ${tag}`, u]),
    igTemplate: await one("INSERT INTO instagram_message_templates(account_id,name,kind,payload,created_by) VALUES($1,$2,'button',$3::jsonb,$4)",
      [a, `p15 template ${tag}`, JSON.stringify({ text: 'Hello', buttons: [{ type: 'postback', title: 'Hi', payload: 'reply:Hi' }] }), u]),
    igAccount,
    igPost,
    contactAddress: await one(`INSERT INTO shop_customer_addresses(account_id,contact_id,name,phone,line1,city,postal_code,country)
      VALUES($1,$2,$3,'+919800000014','1 MG Road','Pune','411001','IN')`, [a, t.contactId, `p15 address ${tag}`]),
    customField: await one("INSERT INTO custom_fields(account_id,user_id,field_name,field_type,field_options) VALUES($1,$2,$3,'choice',$4::jsonb)",
      [a, u, `p15 plan ${tag}`, JSON.stringify(['Starter', 'Growth'])]),
    // A non-default, switched-off agent (the default one cannot be deleted, which would be an own-row refusal).
    aiAgent: await one("INSERT INTO ai_agents(account_id,name,role,instructions,channels) VALUES($1,$2,'support','Synthetic agent',ARRAY['whatsapp'])",
      [a, `p15 agent ${tag}`]),
    rewritePrompt: await one("INSERT INTO ai_rewrite_prompts(account_id,position,label,instruction) VALUES($1,0,$2,'Synthetic prompt')", [a, `p15 prompt ${tag}`]),
    voiceMessage: await one("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,media_url) VALUES($1,$2,'customer','audio','/api/whatsapp/media/1')", [a, t.conversationId]),
    productQuestion: await one("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,referred_product_retailer_id) VALUES($1,$2,'customer','text','p15-sku')", [a, t.conversationId]),
    // A ready text source (a queued one would make the re-index case a 409 busy).
    aiSource: await one("INSERT INTO ai_knowledge_sources(account_id,kind,title,status) VALUES($1,'text',$2,'ready')", [a, `p15 source ${tag}`]),
    savedReport: await savedReportWithSchedule(a, u, tag),
    // One review of the workspace's own order and its first product (the product row is made just above).
    review: await one('INSERT INTO shop_reviews(account_id,product_id,order_id,contact_id,rating) SELECT $1, id, $2, $3, 5 FROM shop_products WHERE account_id=$1 LIMIT 1',
      [a, t.orderId, t.contactId]),
    collection: await one("INSERT INTO shop_collections(account_id,title,slug,created_by) VALUES($1,$2,$3,$4)", [a, `p15 collection ${tag}`, `p15-${tag}`.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 60), u]),
    post: await one('INSERT INTO shop_posts(account_id,title,slug,created_by) VALUES($1,$2,$3,$4)',
      [a, `p15 post ${tag}`, `p15-${tag}`.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 60), u]),
    platformImport: await one("INSERT INTO shop_platform_imports(account_id,requested_by,platform,source_url) VALUES($1,$2,'shopify',$3)",
      [a, u, `p15-${tag}.myshopify.com`]),
    metaSyncVariant: await uncertainSyncVariant(a, tag),
    autoDiscount: await one("INSERT INTO shop_auto_discounts(account_id,name,kind,percent_bps,created_by) VALUES($1,$2,'percent_off_over',1000,$3)",
      [a, `p15 discount ${tag}`, u]),
    // Store plan Phase 8 rows (the product and its variant are the workspace's own).
    variant: await one("INSERT INTO shop_variants(account_id,product_id,sku) SELECT $1, id, 'P15-SKU' FROM shop_products WHERE account_id=$1 ORDER BY created_at LIMIT 1", [a]),
    customerGroup: groupId,
    priceList: await one('INSERT INTO shop_price_lists(account_id,name,group_id,created_by) VALUES($1,$2,$3,$4)', [a, `p15 list ${tag}`, groupId, u]),
    discountRule: await one("INSERT INTO shop_discount_rules(account_id,name,group_id,kind,value,created_by) VALUES($1,$2,$3,'percent',500,$4)", [a, `p15 rule ${tag}`, groupId, u]),
    giftRule: await one('INSERT INTO shop_gift_rules(account_id,name,min_subtotal_minor,gift_variant_id,created_by) SELECT $1,$2,1000,id,$3 FROM shop_variants WHERE account_id=$1 LIMIT 1', [a, `p15 gift ${tag}`, u]),
    emailCampaign: await one('INSERT INTO shop_email_campaigns(account_id,name,subject,body,created_by) VALUES($1,$2,$3,$4,$5)', [a, `p15 campaign ${tag}`, 'p15 subject', 'p15 body', u]),
    purchaseOrder: poId,
    purchaseOrderLine: await one('INSERT INTO purchase_order_lines(account_id,purchase_order_id,variant_id,qty_ordered) SELECT $1,$2,id,5 FROM shop_variants WHERE account_id=$1 LIMIT 1', [a, poId]),
    redirect: await one("INSERT INTO shop_redirects(account_id,from_path,to_path,created_by) VALUES($1,'/p15-old','/p15-new',$2)", [a, u]),
    referral: await one("INSERT INTO shop_referral_codes(account_id,code,kind,name,created_by) VALUES($1,'AAAAAA22','affiliate','p15 affiliate',$2)", [a, u]),
    stockLocation: await one('INSERT INTO stock_locations(account_id,name,created_by) VALUES($1,$2,$3)', [a, `p15 location ${tag}`, u]),
    // An uncertain send outside any job: "send again" only retires it, nothing is queued or sent.
    reviewIntent: await one("INSERT INTO outbound_intents(account_id,idempotency_key,status) VALUES($1,$2,'unknown')", [a, `${a}:p15-review:${randomUUID()}`]),
    // The owner's Khaga Support thread, already with the team (so a message is not answered by Khaga),
    // a page-note draft and a draft file of the owner's (object storage is not configured here).
    supportConversation: await supportThread(a, u, tag),
    supportDraft: await one("INSERT INTO support_drafts(account_id,user_id,path,selector,element,note) VALUES($1,$2,'/inbox','main','{\"tag\":\"main\"}',$3)",
      [a, u, `p15 note ${tag}`]),
    webWidget,
    webPopup: await one(`INSERT INTO web_popups(account_id,web_widget_id,name,kind,enabled,whatsapp_config_id,content,message_text,reply_text)
      VALUES($1,$2,$3,'timed',true,$4,'{"headline":"p15"}','p15 message','p15 reply')`, [a, webWidget, `p15 popup ${tag}`, t.whatsappConfigId]),
    closeReason: await one('INSERT INTO conversation_close_reasons(account_id,name) VALUES($1,$2)', [a, `p15 reason ${tag}`]),
    inboxRule: await one(`INSERT INTO inbox_rules(account_id,name,conditions,result) VALUES($1,$2,'{"tags_any":["${randomUUID()}"]}','ignore')`, [a, `p15 rule ${tag}`]),
    chatLink: await one("INSERT INTO chat_links(account_id,code,name) VALUES($1,$2,$3)",
      [a, randomUUID().replace(/[^2-9a-f]/g, 'Z').slice(0, 7).toUpperCase(), `p15 link ${tag}`]),
    crmLog: await one(`WITH c AS (INSERT INTO crm_connections(account_id,provider,credentials_enc,external_account_id,external_label) VALUES($1,'hubspot','test-only','1',$2) RETURNING id)
      INSERT INTO crm_sync_log(account_id,connection_id,kind,dedupe_key,subject_id,status,code) SELECT $1,c.id,'contact_push','p15:crm',gen_random_uuid(),'failed','rejected' FROM c`,
      [a, `p15 crm ${tag}`]),
    crmProposal: await one(`INSERT INTO ai_crm_proposals(account_id,connection_id,contact_id,conversation_id,external_id,field,field_type,new_value)
      SELECT $1,id,$2,$3,'901','team','text',$4 FROM crm_connections WHERE account_id=$1`, [a, t.contactId, t.conversationId, `p15 proposal ${tag}`]),
    incomingHook: await one("INSERT INTO incoming_hooks(account_id,name,token_hash,token_prefix,action,mapping) VALUES($1,$2,$3,'bhk_p15test','save_contact','{\"phone\":\"phone\"}')",
      [a, `p15 hook ${tag}`, randomUUID().replace(/-/g, '').repeat(2)]),
    externalBooking: await one(`INSERT INTO external_booking_connections(account_id,provider,name,token_hash,token_prefix,service_id,location_id)
      SELECT $1,'zoho_bookings',$2,$3,'bhk_p15test',s.id,l.id FROM appointment_services s JOIN appointment_locations l ON l.account_id=s.account_id WHERE s.account_id=$1 LIMIT 1`,
      [a, `p15 booking ${tag}`, randomUUID().replace(/-/g, '').repeat(2)]),
    webConversation: await one("INSERT INTO conversations(account_id,user_id,contact_id,channel,web_widget_id) VALUES($1,$2,$3,'webchat',$4)",
      [a, u, t.contactId, webWidget]),
    whatsappPayRequest: await one(`INSERT INTO whatsapp_pay_requests(account_id,reference_id,whatsapp_config_id,configuration_name,goods_type,currency,
        amount_minor,subtotal_minor,items,body_text,status,contact_id,conversation_id,sent_at)
      VALUES($1,$2,$3,'p15-pay','digital-goods','INR',100,100,'[{"name":"x","amount_minor":100,"quantity":1}]','p15 pay','sent',$4,$5,now())`,
    [a, `wp_${randomUUID().replace(/-/g, '')}`, t.whatsappConfigId, t.contactId, t.conversationId]),
    // A ringing inbound call on the fixture number, with calling on for that number.
    call: await (async () => {
      await pool.query(`INSERT INTO whatsapp_call_settings(account_id,whatsapp_config_id,calling_enabled,sync_state)
        VALUES($1,$2,true,'applied') ON CONFLICT (account_id,whatsapp_config_id) DO UPDATE SET calling_enabled=true`, [a, t.whatsappConfigId]);
      return one(`INSERT INTO whatsapp_calls(account_id,whatsapp_config_id,meta_call_id,direction,status,started_at,last_event_at,sdp_offer)
        VALUES($1,$2,$3,'inbound','ringing',now(),now(),'v=0')`, [a, t.whatsappConfigId, `wacid.p15.${tag}.${randomUUID()}`]);
    })(),
    // An ended call the agent answered, with a finished recording.
    recordedCall: await (async () => {
      const id = await one(`INSERT INTO whatsapp_calls(account_id,whatsapp_config_id,meta_call_id,direction,status,answered_by,started_at,accepted_at,ended_at,last_event_at)
        VALUES($1,$2,$3,'inbound','completed',$4,now(),now(),now(),now())`, [a, t.whatsappConfigId, `wacid.p15.rec.${tag}.${randomUUID()}`, t.users.agent.userId]);
      await pool.query("INSERT INTO whatsapp_call_recordings(account_id,call_id,recorded_by,status,mime_type) VALUES($1,$2,$3,'ready','audio/webm')", [a, id, t.users.agent.userId]);
      return id;
    })(),
    // A company the AI heard in a recorded call of the contact, which has none.
    aiSuggestion: await one(`WITH c AS (INSERT INTO whatsapp_calls(account_id,whatsapp_config_id,meta_call_id,direction,status,contact_id,answered_by,started_at,accepted_at,ended_at,last_event_at)
        VALUES($1,$2,$3,'inbound','completed',$4,$5,now(),now(),now(),now()) RETURNING id),
      r AS (INSERT INTO whatsapp_call_recordings(account_id,call_id,recorded_by,status,mime_type) SELECT $1,id,$5,'ready','audio/webm' FROM c RETURNING id, call_id)
      INSERT INTO ai_contact_suggestions(account_id,contact_id,call_id,recording_id,field,value) SELECT $1,$4,call_id,id,'company',$6 FROM r`,
    [a, t.whatsappConfigId, `wacid.p15.heard.${tag}.${randomUUID()}`, t.contactId, t.users.agent.userId, `p15 heard ${tag}`]),
    // A call the owner placed that Meta has not answered yet.
    outboundCall: await one(`INSERT INTO whatsapp_calls(account_id,whatsapp_config_id,meta_call_id,direction,status,answered_by,started_at,last_event_at)
      VALUES($1,$2,$3,'outbound','dialing',$4,now(),now())`, [a, t.whatsappConfigId, `wacid.p15.out.${tag}.${randomUUID()}`, u]),
    // Live calls with a teammate: one the owner holds with the admin on it, one the owner is invited to.
    ...(await (async () => {
      const live = (host: string) => one(`INSERT INTO whatsapp_calls(account_id,whatsapp_config_id,meta_call_id,direction,status,answered_by,started_at,accepted_at,last_event_at)
        VALUES($1,$2,$3,'inbound','accepted',$4,now(),now(),now())`, [a, t.whatsappConfigId, `wacid.p15.live.${tag}.${randomUUID()}`, host]);
      const join = (call: string, host: string, guest: string, status: string) => one(`INSERT INTO whatsapp_call_bridges(account_id,call_id,host_user_id,guest_user_id,owner_user_id,status,expires_at)
        VALUES($1,$2,$3,$4,$3,$5,now() + interval '1 hour')`, [a, call, host, guest, status]);
      const bridgedCall = await live(u);
      return { bridgedCall, bridge: await join(bridgedCall, u, t.users.admin.userId, 'live'),
        bridgeInvite: await join(await live(t.users.agent.userId), t.users.agent.userId, u, 'invited') };
    })()),
    // v2.4-g: a connected Mailchimp account with one recorded push; the list routes must show only the caller's own.
    smsTemplate, smsMessage,
    emailToolLabel,
    emailToolPush: await one(`WITH c AS (INSERT INTO email_tool_connections(account_id,provider,credentials_enc,dc,external_account_id,external_label)
      VALUES($1,'mailchimp','test-only','us1','p15',$2) RETURNING id)
      INSERT INTO email_tool_pushes(account_id,connection_id,source,subject_id,dedupe_key,status,code) SELECT $1,c.id,'web_form',gen_random_uuid(),$3,'skipped','no_list' FROM c`,
      [a, emailToolLabel, `p15:${tag}:${randomUUID()}`]),
    // ie-g: a connected IndiaMART account with one enquiry; the settings route must show only the caller's own.
    indiamartLead: await one(`WITH c AS (INSERT INTO indiamart_connections(account_id,credentials_enc,key_fingerprint,key_last4)
      VALUES($1,'test-only',encode(sha256(convert_to($2,'UTF8')),'hex'),'p15x') RETURNING id)
      INSERT INTO indiamart_leads(account_id,connection_id,unique_query_id) SELECT $1,c.id,$2 FROM c`, [a, randomUUID()]),
    // Backlog 276: a connected CleverTap project with one webhook receipt; the settings route must show only the caller's own.
    clevertap: await one(`WITH c AS (INSERT INTO clevertap_connections(account_id,region,project_id,passcode_enc,hook_key,hook_secret_hash)
      VALUES($1,'in1','P15-TEST','test-only',$2,repeat('0',64)) RETURNING account_id)
      INSERT INTO clevertap_receipts(id,account_id,dedupe_key) SELECT gen_random_uuid(),account_id,repeat('0',64) FROM c`, [a, randomUUID().replaceAll('-', '')]),
    webForm: await one(`INSERT INTO web_forms(account_id,public_key,name,definition,status,created_by) VALUES($1,$2,$3,$4::jsonb,'live',$5)`,
      [a, randomUUID().replaceAll('-', '').slice(0, 12), `p15 form ${tag}`, JSON.stringify({ version: 1, screens: [{ id: 'ONE', title: 'One', button_label: 'Send',
        fields: [{ id: 'name', type: 'short_text', label: 'Name', required: true }] }] }), u]),
    supportAttachment: await (async () => {
      const fileId = randomUUID();
      return one("INSERT INTO support_attachments(id,account_id,user_id,kind,name,mime,size,sha256,object_key) VALUES($1,$2,$3,'file','p15.txt','text/plain',3,$4,$5)",
        [fileId, a, u, 'a'.repeat(64), `account-${a}/support/drafts/${u}/${fileId}`]);
    })(),
  };
}

/** A Khaga Support thread of the member's that was handed to the team, with its first message. */
async function supportThread(accountId: string, userId: string, tag: string): Promise<string> {
  const pool = fixtureOwnerPool();
  const thread = String((await pool.query<{ id: string }>(
    "INSERT INTO support_conversations(account_id,user_id,subject,status,handed_off_at,topic) VALUES($1,$2,$3,'open',now(),'question') RETURNING id",
    [accountId, userId, `p15 support ${tag}`])).rows[0].id);
  await pool.query("INSERT INTO support_messages(account_id,conversation_id,author,user_id,body) VALUES($1,$2,'member',$3,$4)",
    [accountId, thread, userId, `p15 question ${tag}`]);
  return thread;
}

/** A variant of the workspace's product whose Meta catalogue item is 'uncertain', so reconcile has a row to act on. Returns the variant id. */
async function uncertainSyncVariant(accountId: string, tag: string): Promise<string> {
  const pool = fixtureOwnerPool();
  const sku = `P15-SYNC-${tag}`.toUpperCase();
  const variant = String((await pool.query<{ id: string }>(
    'INSERT INTO shop_variants(account_id,product_id,sku,price_minor) SELECT $1, id, $2, 1000 FROM shop_products WHERE account_id=$1 LIMIT 1 RETURNING id',
    [accountId, sku])).rows[0].id);
  await pool.query("INSERT INTO shop_meta_sync_items(account_id,variant_id,catalog_id,retailer_id,status,method,error_code) VALUES($1,$2,'1234567890',$3,'uncertain','CREATE','outcome_unknown')",
    [accountId, variant, sku]);
  return variant;
}

/** A saved analytics report with an email schedule, so "Stop sending" has something to stop on the caller's own row. */
async function savedReportWithSchedule(accountId: string, userId: string, tag: string): Promise<string> {
  const pool = fixtureOwnerPool();
  const report = String((await pool.query<{ id: string }>(
    "INSERT INTO analytics_saved_reports(account_id,name,metrics,group_by,channel,range_preset,format,created_by) VALUES($1,$2,ARRAY['new','resolved'],'day','all','7d','csv',$3) RETURNING id",
    [accountId, `p15 report ${tag}`, userId])).rows[0].id);
  await pool.query("INSERT INTO report_schedules(account_id,kind,cadence,recipients,created_by,next_run_at,saved_report_id,minute_local) VALUES($1,'saved_report','weekly',ARRAY[$2::uuid],$2,NOW()+interval '1 day',$3,15)",
    [accountId, userId, report]);
  return report;
}

async function invoke(c: Case, caller: Ids, target: Ids): Promise<Response> {
  const mod = (await routeModules[`/src/app/api/${c.route}/route.ts`]()) as Record<string, (r: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>>;
  const params = c.params(target);
  const path = `/api/${c.route.replace(/\[([^\]]+)\]/g, (_m, key: string) => encodeURIComponent(params[key]))}${c.query ? `?${c.query(target)}` : ''}`;
  const request = await signedRequest(caller.users[c.as ?? 'owner'], c.method, path, c.method === 'GET' ? undefined : (c.body?.(caller, target) ?? {}));
  const saved = Object.fromEntries(Object.keys(c.env ?? {}).map((key) => [key, process.env[key]]));
  Object.assign(process.env, c.env ?? {});
  try {
    return await callRoute(mod[c.method], request, params);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe.skipIf(!databases)('[TEN-01][SEC-03] cross-tenant id routes', () => {
  let pair: TenantPair;
  let a: Ids, b: Ids;
  let tables: string[];

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'routes' });
    a = { ...pair.a, extra: await addExtras(pair.a, 'a') };
    b = { ...pair.b, extra: await addExtras(pair.b, 'b') };
    tables = await existingTables();
  }, 120000);
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60000);

  it('tenant A with tenant B ids is refused and B is unchanged, for every case', async () => {
    const before = await snapshot(b.accountId, tables);
    const wrong: string[] = [];
    for (const c of CASES) {
      const response = await invoke(c, a, b);
      const text = await response.text();
      for (const value of [b.contactId, b.conversationId, b.orderId, b.extra.mediaKey])
        if (text.includes(value)) wrong.push(`${c.method} ${c.route} leaked a B id`);
      const allowed = c.validatesBodyFirst ? [400, 403, 404] : [403, 404];
      if (!allowed.includes(response.status)) wrong.push(`${c.method} ${c.route} -> ${response.status}`);
    }
    expect(wrong).toEqual([]);
    expect(await snapshot(b.accountId, tables)).toEqual(before);
    // No WhatsApp Pay provider call was made for another workspace's request.
    expect(wpCalls).toEqual([]);
  }, 300000);

  it('positive control: the GET cases answer 200 for the caller\'s own ids, so the refusals are not a harness fault', async () => {
    const wrong: string[] = [];
    for (const c of CASES.filter((x) => x.method === 'GET')) {
      const response = await invoke(c, a, a);
      if (response.status !== 200) wrong.push(`GET ${c.route} -> ${response.status}`);
    }
    expect(wrong).toEqual([]);
  }, 120000);

  it('positive control: each mutation case as A on its own fresh rows is not refused with 403/404, so the cross-tenant refusals come from the tenant lookup', async () => {
    const wrong: string[] = [];
    for (const c of CASES.filter((x) => x.method !== 'GET')) {
      // A fresh pair per case: mutations (deletes, cancels) would otherwise change the rows later cases need.
      const fresh = await createTenantPair({ label: 'routes-pc' });
      try {
        const own: Ids = { ...fresh.a, extra: await addExtras(fresh.a, 'pc') };
        const response = await invoke(c, own, own);
        const expected = OWN_ROW_REFUSALS[`${c.method} ${c.route}`];
        if (expected ? response.status !== expected.status : [403, 404].includes(response.status))
          wrong.push(`${c.method} ${c.route} -> ${response.status}`);
      } finally {
        await cleanupTenants([fresh.a.accountId, fresh.b.accountId]);
      }
    }
    expect(wrong).toEqual([]);
  }, 600000);

  it('a storage object key under tenant B is refused before any storage access', async () => {
    const mod = (await routeModules['/src/app/api/media/object/route.ts']()) as { GET: (r: Request) => Promise<Response> };
    const request = await signedRequest(a.users.owner, 'GET', `/api/media/object?bucket=chat-media&key=${encodeURIComponent(b.extra.mediaKey)}`);
    const response = await callRoute(mod.GET, request);
    expect([403, 404]).toContain(response.status);
    // A part of the file is refused the same way.
    request.headers.set('range', 'bytes=0-1');
    const part = await callRoute(mod.GET, request);
    expect([part.status, part.headers.get('content-range')]).toEqual([response.status, null]);
  }, 30000);

  it('POST /api/inbox/open (v2.1-k): tenant B\'s phone gives tenant A the compose path, never B\'s chat; A\'s own phone opens A\'s chat', async () => {
    const mod = (await routeModules['/src/app/api/inbox/open/route.ts']()) as { POST: (r: Request) => Promise<Response> };
    const phoneOf = async (t: Ids) => String((await fixtureOwnerPool().query<{ phone: string }>(
      'SELECT phone FROM contacts WHERE id=$1::uuid', [t.contactId])).rows[0].phone);
    const open = async (phone: string) => {
      const response = await callRoute(mod.POST, await signedRequest(a.users.owner, 'POST', '/api/inbox/open', { phone: `+${phone}` }));
      expect(response.status).toBe(200);
      return ((await response.json()) as { path: string }).path;
    };
    const theirs = await open(await phoneOf(b));
    expect(theirs).toBe('/inbox?compose=1');
    expect(theirs).not.toContain(b.conversationId);
    expect(await open(await phoneOf(a))).toContain(a.conversationId);
  }, 30000);

  it('POST /api/inbox/new-number (ie-c): tenant B\'s number gives tenant A a contact of its own, never B\'s; 404 while the switch is off', async () => {
    const mod = (await routeModules['/src/app/api/inbox/new-number/route.ts']()) as { POST: (r: Request) => Promise<Response> };
    const pool = fixtureOwnerPool();
    const theirs = (await pool.query<{ phone: string }>('SELECT phone_normalized AS phone FROM contacts WHERE id=$1::uuid', [b.contactId])).rows[0].phone;
    const ask = async () => callRoute(mod.POST, await signedRequest(a.users.owner, 'POST', '/api/inbox/new-number', { phone: `+${theirs}` }));
    const saved = process.env.INBOX_NEW_NUMBER_ENABLED;
    try {
      delete process.env.INBOX_NEW_NUMBER_ENABLED;
      expect((await ask()).status).toBe(404);
      process.env.INBOX_NEW_NUMBER_ENABLED = 'true';
      const response = await ask();
      expect(response.status).toBe(200);
      const { contact_id } = (await response.json()) as { contact_id: string };
      expect(contact_id).not.toBe(b.contactId);
      expect((await pool.query('SELECT account_id::text AS account FROM contacts WHERE id=$1::uuid', [contact_id])).rows).toEqual([{ account: a.accountId }]);
      await pool.query('DELETE FROM contacts WHERE id=$1::uuid', [contact_id]);
    } finally {
      if (saved === undefined) delete process.env.INBOX_NEW_NUMBER_ENABLED;
      else process.env.INBOX_NEW_NUMBER_ENABLED = saved;
    }
  }, 30000);

  it('list routes return no tenant B ids to tenant A', async () => {
    const lists: [string, string, string?][] = [['lists', 'GET'], ['segments', 'GET'], ['teams', 'GET'], ['account/webhooks', 'GET'],
      ['workspace-attributes', 'GET'], ['notifications/preferences', 'GET'], ['inbox/saved-filters', 'GET'], ['quick-replies', 'GET'], ['whatsapp/forms', 'GET'],
      ['media/library', 'GET'], ['account/api-keys', 'GET'], ['account/members', 'GET'], ['account/roles', 'GET'], ['account/my-access', 'GET'], ['commerce/orders', 'GET'],
      ['appointments', 'GET', `from=${new Date(Date.now() - 86400000).toISOString()}&to=${new Date(Date.now() + 30 * 86400000).toISOString()}`],
      ['payments/links', 'GET'], ['analytics/reports/schedules', 'GET'], ['flows', 'GET'], ['automations', 'GET'],
      ['inbox/pins', 'GET'], ['inbox/stars', 'GET'], ['inbox/muted', 'GET'], ['inbox/search/records', 'GET', 'q=p15'], ['inbox/open-counts', 'GET'], ['presence/away', 'GET'], ['support/conversations', 'GET'], ['support/drafts', 'GET'],
      ['support/attachments', 'GET'], ['account/preferences/inbox-strip', 'GET'], ['account/preferences/inbox-layout', 'GET'],
      // v2.4-e2 and v2.4-h: the link page grid and click counts, and Instagram account insights (switches set below).
      ['commerce/link-page/grid', 'GET'], ['commerce/link-page/stats', 'GET', 'days=30'], ['analytics/instagram-account', 'GET', 'preset=30d'],
      // Backlog 319: the sales report with its pipelines, stages and people (SALES_REPORTS_ENABLED set below).
      ['analytics/sales', 'GET', 'preset=30d'],
      // Backlog 318: the inbox reports with number labels, and the chats closed without an answer (INBOX_REPORTS_ENABLED set below).
      ['analytics/inbox-reports', 'GET', 'preset=30d'],
      ['analytics/inbox-reports/unanswered', 'GET', 'preset=30d'],
      // Backlog 321: WhatsApp spend with its numbers (WHATSAPP_SPEND_REPORT_ENABLED set below).
      ['analytics/spend', 'GET', 'preset=30d'], ['analytics/spend', 'GET', 'preset=30d&detail=numbers'],
      // Backlog 316: the versions of a flow, its steps and the workspace's conversion events (FLOW_REPORTS_ENABLED set below).
      ['analytics/flow-versions', 'GET', `preset=30d&flow=${a.ids.flows}`],
      // Backlog 327: a template, its figures and the names to compare with (TEMPLATE_REPORTS_ENABLED set below).
      ['analytics/template-details', 'GET', `preset=30d&templateId=${a.ids.message_templates}`],
      // Backlog 312: a campaign's pauses, reactions and opt-outs, and messages by tag (CAMPAIGN_REPORTS_ENABLED set below).
      ['analytics/campaign-details', 'GET', `campaignId=${a.ids.broadcasts}`], ['analytics/messages-by-tag', 'GET', 'preset=30d'],
      // Backlog 313 c: checkout links per source (CLICK_DETAILS_ENABLED set below).
      ['analytics/shop-checkout-links', 'GET', 'preset=30d'],
      // v2.4-g: the Mailchimp connection and its push log (EMAIL_TOOLS_ENABLED set below).
      ['integrations/email-tools', 'GET'], ['integrations/email-tools/pushes', 'GET'],
      // v2.3-a: SMS (SMS_ENABLED set below).
      ['sms/connection', 'GET'], ['sms/senders', 'GET'], ['sms/templates', 'GET'], ['sms/messages', 'GET'],
      // ie-g: the IndiaMART connection and its newest enquiries (INDIAMART_ENABLED set below).
      ['integrations/indiamart', 'GET'], ['integrations/indiamart/leads', 'GET'],
      // Backlog 276: the CleverTap connection and its newest webhook receipts (CLEVERTAP_ENABLED set below).
      ['integrations/clevertap', 'GET']];
    const bIds = [...Object.values(b.ids), ...Object.values(b.extra),
      ...Object.values(b.users).map((u) => u.userId)];
    const leaks: string[] = [];
    const checked: string[] = [];
    const wrong: string[] = [];
    const bodies: string[] = [];
    const listEnv: Record<string, string> = { ...CHAT_TOOLS_ON, ...FIND_TOOLS_ON, ...CUSTOM_ROLES_ON, KHAGA_SUPPORT_ENABLED: 'true', LINK_PAGE_V2_ENABLED: 'true', IG_INSIGHTS_ENABLED: 'true', EMAIL_TOOLS_ENABLED: 'true', SMS_ENABLED: 'true', INDIAMART_ENABLED: 'true', CLEVERTAP_ENABLED: 'true', SALES_REPORTS_ENABLED: 'true', WHATSAPP_SPEND_REPORT_ENABLED: 'true', FLOW_REPORTS_ENABLED: 'true', TEMPLATE_REPORTS_ENABLED: 'true', CAMPAIGN_REPORTS_ENABLED: 'true', ...INSTAGRAM_ON, INBOX_REPORTS_ENABLED: 'true', ...CLICK_DETAILS_ON };
    const savedEnv = Object.fromEntries(Object.keys(listEnv).map((key) => [key, process.env[key]]));
    Object.assign(process.env, listEnv);
    try {
    for (const [route, method, query] of lists) {
      const loader = routeModules[`/src/app/api/${route}/route.ts`];
      if (!loader) continue;
      const mod = (await loader()) as Record<string, (r: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>>;
      if (typeof mod[method] !== 'function') continue;
      const response = await callRoute(mod[method], await signedRequest(a.users.owner, method, `/api/${route}${query ? `?${query}` : ''}`));
      const text = await response.text();
      checked.push(route);
      // A refusal body has no B ids either, so every list must actually answer.
      if (response.status !== 200) wrong.push(`${route} -> ${response.status}`);
      else bodies.push(text);
      for (const value of bIds) if (text.includes(value)) leaks.push(`${route} leaked ${value === b.accountId ? 'B account' : 'a B id'}`);
    }
    } finally {
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    expect(checked).toHaveLength(lists.length);
    expect(wrong).toEqual([]);
    expect(leaks).toEqual([]);
    // Positive control: the lists really read A's rows.
    const all = bodies.join('\n');
    const ownIds = { list: a.extra.list, segment: a.extra.segment, team: a.extra.team, customRole: a.extra.customRole, schedule: a.extra.schedule,
      savedFilter: a.extra.savedFilter, form: a.extra.form, flow: a.ids.flows, automation: a.ids.automations, appointment: a.appointmentId,
      supportConversation: a.extra.supportConversation, supportDraft: a.extra.supportDraft, supportAttachment: a.extra.supportAttachment,
      emailToolLabel: a.extra.emailToolLabel, emailToolPush: a.extra.emailToolPush, smsTemplate: a.extra.smsTemplate, smsMessage: a.extra.smsMessage, indiamartLead: a.extra.indiamartLead };
    expect(Object.entries(ownIds).filter(([, value]) => !all.includes(value)).map(([key]) => key)).toEqual([]);
  }, 120000);

  it('call history (v2.0-d): no B call reaches A, the export needs an admin, and every route is 404 while the switch is off', async () => {
    const call = async (accountId: string, t: Ids) => String((await fixtureOwnerPool().query<{ id: string }>(
      `INSERT INTO whatsapp_calls(account_id,whatsapp_config_id,meta_call_id,direction,status,contact_id,conversation_id,started_at,ended_at,last_event_at)
       VALUES($1,$2,$3,'inbound','missed',$4,$5,now(),now(),now()) RETURNING id`,
      [accountId, t.whatsappConfigId, `wacid.p15d.${randomUUID()}`, t.contactId, t.conversationId])).rows[0].id);
    const own = await call(a.accountId, a), theirs = await call(b.accountId, b);
    const read = async (route: string, query = '', as: 'owner' | 'agent' = 'owner') => {
      const mod = (await routeModules[`/src/app/api/${route}/route.ts`]()) as { GET: (r: Request) => Promise<Response> };
      const response = await callRoute(mod.GET, await signedRequest(a.users[as], 'GET', `/api/${route}${query}`));
      return { status: response.status, text: await response.text() };
    };
    const saved = process.env.WHATSAPP_CALLING_ENABLED;
    try {
      delete process.env.WHATSAPP_CALLING_ENABLED;
      for (const route of ['calls', 'calls/missed', 'calls/export']) expect((await read(route)).status, route).toBe(404);
      process.env.WHATSAPP_CALLING_ENABLED = 'true';
      for (const query of [`?conversation_id=${b.conversationId}`, `?contact_id=${b.contactId}`]) {
        const response = await read('calls', query);
        expect([response.status, JSON.parse(response.text)]).toEqual([200, { calls: [], next_cursor: null }]);
      }
      for (const [route, mine] of [['calls', own], ['calls/missed', a.conversationId], ['calls/export', own]]) {
        const response = await read(route);
        expect(response.status, route).toBe(200);
        expect(response.text, route).toContain(mine);
        for (const value of [theirs, b.conversationId, b.contactId, b.extra.call]) expect(response.text, route).not.toContain(value);
      }
      expect((await read('calls/export', '', 'agent')).status).toBe(403);
    } finally {
      if (saved === undefined) delete process.env.WHATSAPP_CALLING_ENABLED;
      else process.env.WHATSAPP_CALLING_ENABLED = saved;
      await fixtureOwnerPool().query('DELETE FROM whatsapp_calls WHERE id=ANY($1::uuid[])', [[own, theirs]]);
    }
  }, 60000);

  it("ai/lead-rules (v3.4-a): each workspace reads its own rules, and tenant A's save leaves tenant B's as they are", async () => {
    const pool = fixtureOwnerPool();
    const own = async (t: Ids) => (await pool.query<{ text: string }>('SELECT text FROM ai_lead_rules WHERE account_id=$1 ORDER BY position', [t.accountId])).rows.map((r) => r.text);
    for (const t of [a, b]) await pool.query('INSERT INTO ai_lead_rules(account_id,position,text,points) VALUES($1,0,$2,5) ON CONFLICT DO NOTHING', [t.accountId, `rule of ${t.accountId}`]);
    const read = await invoke({ route: 'ai/lead-rules', method: 'GET', params: () => ({}), env: HOT_LEADS_ON }, a, b);
    expect(((await read.json()) as { rules: { text: string }[] }).rules.map((r) => r.text)).toEqual([`rule of ${a.accountId}`]);
    const saved = await invoke({ route: 'ai/lead-rules', method: 'PUT', params: () => ({}), body: () => ({ rules: [{ text: 'only mine', points: 5, enabled: true }] }), env: HOT_LEADS_ON }, a, b);
    expect(saved.status).toBe(200);
    expect(await own(a)).toEqual(['only mine']);
    expect(await own(b)).toEqual([`rule of ${b.accountId}`]);
  }, 30000);

  it("ai/usage/members (backlog 367): each workspace reads its own members, and tenant B's member gets no limit from tenant A", async () => {
    const theirs = b.users.agent.userId;
    const read = await invoke({ route: 'ai/usage/members', method: 'GET', params: () => ({}), env: MEMBER_LIMITS_ON }, a, b);
    expect(read.status).toBe(200);
    const members = ((await read.json()) as { members: { user_id: string }[] }).members.map((m) => m.user_id);
    expect(members).toContain(a.users.agent.userId);
    expect(members).not.toContain(theirs);
    const put = (userId: string) => invoke({ route: 'ai/usage/members', method: 'PUT', params: () => ({}), body: () => ({ user_id: userId, monthly_tokens: 100_000 }), env: MEMBER_LIMITS_ON }, a, b);
    expect((await put(theirs)).status).toBe(404);
    expect((await put(a.users.agent.userId)).status).toBe(200);
    const { rows } = await fixtureOwnerPool().query('SELECT account_id, user_id FROM ai_member_limits WHERE account_id=ANY($1::uuid[])', [[a.accountId, b.accountId]]);
    expect(rows).toEqual([{ account_id: a.accountId, user_id: a.users.agent.userId }]);
  }, 30000);

  it("GET contacts/[id]/ai-suggestions (v3.4-b): tenant B's contact gives tenant A nothing, A's own contact gives A's own", async () => {
    const list = async (t: Ids) => {
      const response = await invoke({ route: 'contacts/[id]/ai-suggestions', method: 'GET', params: id('contactId'), env: AI_DETAILS_ON }, a, t);
      expect(response.status).toBe(200);
      return ((await response.json()) as { suggestions: { id: string }[] }).suggestions.map((s) => s.id);
    };
    expect(await list(b)).toEqual([]);
    expect(await list(a)).toEqual([a.extra.aiSuggestion]);
  }, 30000);

  // Role matrix on A's own rows: a role below the route's requirement gets 403 and nothing changes.
  const ROLE_CASES: (Case & { permission?: keyof typeof FEATURE_PERMISSIONS; target: (a: Ids) => Record<string, string> })[] = [
    { route: 'account/webhooks/[id]', method: 'DELETE', as: 'agent', params: id('webhookEndpointId'), target: id('webhookEndpointId') },
    { route: 'account/incoming-hooks/[id]', method: 'DELETE', as: 'agent', params: extra('incomingHook'), env: INCOMING_HOOKS_ON, target: extra('incomingHook') },
    { route: 'appointments/external-connections/[id]', method: 'DELETE', as: 'agent', params: extra('externalBooking'), env: EXTERNAL_BOOKINGS_ON, target: extra('externalBooking') },
    { route: 'integrations/crm/[provider]/log/[id]/retry', method: 'POST', as: 'agent', params: (b) => ({ provider: 'hubspot', id: b.extra.crmLog }), env: CRM_ON,
      target: (a) => ({ provider: 'hubspot', id: a.extra.crmLog }) },
    { route: 'pipelines/[id]/ai-moves', method: 'PUT', as: 'agent', params: rid('pipelines'), body: () => ({ moves: [] }), env: DEAL_STEPS_ON, target: (t) => ({ id: t.ids.pipelines }) },
    { route: 'ai/lead-rules', method: 'GET', as: 'agent', params: () => ({}), env: HOT_LEADS_ON, target: () => ({}) },
    { route: 'ai/lead-rules', method: 'PUT', as: 'agent', params: () => ({}), body: () => ({ rules: [] }), env: HOT_LEADS_ON, target: () => ({}) },
    { route: 'ai/usage/members', method: 'GET', as: 'agent', params: () => ({}), env: MEMBER_LIMITS_ON, target: () => ({}) },
    { route: 'ai/usage/members', method: 'PUT', as: 'agent', params: () => ({}), body: (t) => ({ user_id: t.users.agent.userId, monthly_tokens: 999_999 }), env: MEMBER_LIMITS_ON, target: () => ({}) },
    { route: 'ai/agents/[id]/assets', method: 'PUT', as: 'agent', params: extra('aiAgent'), env: RICH_REPLIES_ON, body: () => ({ assets: [] }), target: extra('aiAgent') },
    { route: 'account/api-keys/[id]', method: 'DELETE', as: 'agent', params: id('apiKeyId'), target: id('apiKeyId') },
    { route: 'account/api-keys/[id]/renew', method: 'POST', as: 'agent', params: id('apiKeyId'), body: () => ({ expiresInDays: null }), env: { API_KEY_EXPIRY_ENABLED: 'true' }, target: id('apiKeyId') },
    { route: 'teams/[id]', method: 'DELETE', as: 'agent', params: extra('team'), target: extra('team') },
    { route: 'account/roles', method: 'POST', as: 'agent', params: () => ({}), body: () => ({ name: 'p15 role', base_role: 'viewer' }), env: CUSTOM_ROLES_ON, target: () => ({}) },
    { route: 'account/roles/[id]', method: 'PUT', as: 'agent', params: extra('customRole'), body: () => ({ name: 'p15 tamper' }), env: CUSTOM_ROLES_ON, target: extra('customRole') },
    { route: 'inbox/spam', method: 'POST', as: 'viewer', params: () => ({}), env: SPAM_ON, body: (_a, b) => ({ conversation_id: b.conversationId, action: 'mark' }), target: () => ({}) },
    { route: 'inbox/spam/settings', method: 'GET', as: 'agent', params: () => ({}), env: SPAM_ON, target: () => ({}) },
    { route: 'inbox/spam/settings', method: 'PUT', as: 'agent', params: () => ({}), env: SPAM_ON, body: () => ({ detect_links: true, detect_repeats: true, blocked_words: [] }), target: () => ({}) },
    { route: 'inbox/whatsapp-block', method: 'POST', as: 'agent', params: () => ({}), env: BLOCK_ON, body: (_a, b) => ({ conversation_id: b.conversationId, action: 'block' }), target: () => ({}) },
    { route: 'workspace-attributes/[key]', method: 'DELETE', as: 'agent', params: (t) => ({ key: t.extra.attribute }), target: (t) => ({ key: t.extra.attribute }) },
    { route: 'account/members/[id]', method: 'PATCH', as: 'agent', params: (t) => ({ id: t.users.viewer.userId }), body: () => ({ role: 'agent' }), target: (t) => ({ id: t.users.viewer.userId }) },
    { route: 'quick-replies/[id]', method: 'DELETE', as: 'viewer', params: rid('quick_replies'), target: rid('quick_replies') },
    { route: 'inbox/close-reasons/[id]', method: 'PATCH', as: 'agent', params: extra('closeReason'), body: () => ({ name: 'p15 tamper' }), env: CLOSE_TOOLS_ON, target: extra('closeReason') },
    { route: 'ai/crm-proposals/[id]', method: 'POST', as: 'viewer', params: extra('crmProposal'), body: () => ({ action: 'accept' }), env: CRM_WRITE_ON, target: (t) => ({ id: t.extra.crmProposal }) },
    { route: 'contacts/[id]/ai-suggestions/[suggestionId]', method: 'POST', as: 'viewer', params: (t) => ({ id: t.contactId, suggestionId: t.extra.aiSuggestion }), body: () => ({ action: 'use', current: null }),
      env: AI_DETAILS_ON, target: (t) => ({ id: t.contactId, suggestionId: t.extra.aiSuggestion }) },
    { route: 'flows/settings', method: 'PUT', as: 'agent', params: () => ({}), body: () => ({ keyword_replies_off: true }), env: FLOW_MANAGE_ON, target: () => ({}) },
    { route: 'flows/export', method: 'POST', as: 'agent', params: () => ({}), body: (_a, b) => ({ flow_ids: [b.ids.flows] }), env: FLOW_FILES_ON, target: () => ({}) },
    { route: 'whatsapp/numbers/[id]/username', method: 'PUT', as: 'agent', params: id('whatsappConfigId'), body: () => ({ username: 'p15.tamper' }), env: USERNAME_ON, target: id('whatsappConfigId') },
    { route: 'instagram/accounts/[id]/collaboration-invites', method: 'GET', as: 'agent', params: extra('igAccount'), env: COLLAB_ON, target: extra('igAccount') },
    { route: 'instagram/accounts/[id]/collaboration-invites', method: 'POST', as: 'agent', params: extra('igAccount'), body: () => ({ media_id: '1', accept: true }), env: COLLAB_ON, target: extra('igAccount') },
    { route: 'flows/import', method: 'POST', as: 'viewer', params: () => ({}), body: () => ({}), env: FLOW_FILES_ON, target: () => ({}) },
    { route: 'inbox/rules', method: 'GET', as: 'agent', params: () => ({}), env: INBOX_RULES_ON, target: () => ({}) },
    { route: 'inbox/rules', method: 'POST', as: 'agent', params: () => ({}), body: () => ({ name: 'p15 rule', conditions: {}, result: 'label' }), env: INBOX_RULES_ON, target: () => ({}) },
    { route: 'inbox/rules/[id]', method: 'PATCH', as: 'agent', params: extra('inboxRule'), body: () => ({ enabled: false }), env: INBOX_RULES_ON, target: extra('inboxRule') },
    { route: 'flows/[id]', method: 'DELETE', as: 'viewer', params: rid('flows'), target: rid('flows') },
    { route: 'flows/[id]/duplicate', method: 'POST', as: 'viewer', params: rid('flows'), body: () => ({ channel_scope: 'instagram' }), target: rid('flows') },
    { route: 'automations/[id]/copy-to-flow', method: 'POST', as: 'viewer', params: rid('automations'), body: () => ({ request_id: randomUUID() }), env: RULES_INTO_FLOWS_ON, target: rid('automations') },
    { route: 'flows/[id]/activate', method: 'POST', as: 'viewer', permission: 'flows.publish', params: rid('flows'), body: () => ({ status: 'active' }), target: rid('flows') },
    { route: 'whatsapp/templates/[id]', method: 'DELETE', as: 'agent', permission: 'templates.submit', params: rid('message_templates'), target: rid('message_templates') },
    { route: 'whatsapp/templates/[id]/unpause', method: 'POST', as: 'agent', permission: 'templates.submit', params: rid('message_templates'), env: { TEMPLATE_UNPAUSE_ENABLED: 'true' }, target: rid('message_templates') },
    { route: 'ai/knowledge/[id]', method: 'DELETE', as: 'agent', permission: 'ai.knowledge', params: rid('ai_knowledge_documents'), target: rid('ai_knowledge_documents') },
    { route: 'whatsapp/broadcast/[id]/resume', method: 'POST', as: 'viewer', permission: 'campaigns.send', params: id('broadcastId'), body: () => ({}), target: id('broadcastId') },
    { route: 'broadcasts/[id]/schedule', method: 'DELETE', as: 'viewer', permission: 'campaigns.send', params: id('broadcastId'), target: id('broadcastId') },
    { route: 'broadcasts/daily-limit', method: 'PUT', as: 'agent', params: () => ({}), body: (a) => ({ whatsappConfigId: a.whatsappConfigId, perDay: 5 }), env: DAILY_LIMIT_ON, target: () => ({}) },
    { route: 'broadcasts/[id]/pause', method: 'POST', as: 'viewer', permission: 'campaigns.send', params: id('broadcastId'), body: () => ({}), target: id('broadcastId') },
    { route: 'broadcasts/[id]/numbers', method: 'POST', as: 'viewer', permission: 'campaigns.send', params: id('broadcastId'), body: (a) => ({ from: a.whatsappConfigId, to: a.whatsappConfigId }), env: MULTI_NUMBER_ON, target: id('broadcastId') },
    { route: 'commerce/orders/[id]/offline-payment', method: 'POST', as: 'agent', permission: 'commerce.record_payments', params: id('orderId'), body: () => ({ amount: '10.00', method: 'cash', client_request_id: randomUUID() }), target: id('orderId') },
    { route: 'appointments/[id]', method: 'PATCH', as: 'viewer', permission: 'appointments.manage', params: id('appointmentId'), body: () => ({ action: 'cancel', reason: 'staff', expected_version: 1 }), target: id('appointmentId') },
    { route: 'appointments/services/[id]', method: 'PATCH', as: 'agent', permission: 'appointments.settings', params: rid('appointment_services'), body: () => ({ name: 'p15 tamper' }), target: rid('appointment_services') },
    { route: 'whatsapp/forms/[id]', method: 'DELETE', as: 'agent', params: extra('form'), target: extra('form') },
    { route: 'messenger/pages/[id]', method: 'DELETE', as: 'agent', params: extra('messengerPage'), env: MESSENGER_ON, target: extra('messengerPage') },
    { route: 'whatsapp/numbers/[id]', method: 'DELETE', as: 'agent', params: id('whatsappConfigId'), target: id('whatsappConfigId') },
    { route: 'whatsapp/numbers/[id]/date-calendar', method: 'POST', as: 'viewer', params: id('whatsappConfigId'), target: id('whatsappConfigId') },
    { route: 'payments/refunds/[id]', method: 'POST', as: 'agent', permission: 'commerce.refunds', params: () => ({ id: randomUUID() }), body: () => ({}), target: () => ({}) },
  ];

  it('a role below the route requirement gets 403 on its own workspace and nothing changes', async () => {
    const before = await snapshot(a.accountId, tables);
    const wrong: string[] = [];
    for (const c of ROLE_CASES) {
      const response = await invoke({ ...c, params: c.target }, a, a);
      if (response.status !== 403) wrong.push(`${c.as} ${c.method} ${c.route} -> ${response.status}`);
    }
    expect(wrong).toEqual([]);
    expect(await snapshot(a.accountId, tables)).toEqual(before);
  }, 120000);

  it("PayU settings and default provider (v1.5-h): A never reads, defaults to or removes B's PayU row, and every write is 404 while the switch is off", async () => {
    type Handler = (r: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
    const settings = (await routeModules['/src/app/api/payments/payu/settings/route.ts']()) as Record<string, Handler>;
    const dflt = (await routeModules['/src/app/api/payments/providers/default/route.ts']()) as Record<string, Handler>;
    const pool = fixtureOwnerPool();
    const bKey = `P15PB${randomUUID().slice(0, 8)}`;
    const bMerchant = `88${String(Date.now()).slice(-7)}`;
    await pool.query(`INSERT INTO payment_providers(account_id,provider,mode,key_id,key_secret_enc,merchant_id,client_id,client_secret_enc)
      VALUES($1,'payu','test',$2,$3,$4,'test-client',$5) ON CONFLICT (account_id,provider) DO NOTHING`,
    [b.accountId, bKey, encrypt('test-salt-b'), bMerchant, encrypt('test-client-secret')]);
    const bRows = async () => (await pool.query("SELECT key_id, merchant_id, is_default FROM payment_providers WHERE account_id=$1::uuid AND provider='payu'", [b.accountId])).rows;
    const before = await bRows();
    const saved = process.env.PAYU_ENABLED;
    const call = async (handler: Handler, method: string, path: string, body?: unknown) =>
      callRoute(handler, await signedRequest(a.users.owner, method, path, body));
    try {
      delete process.env.PAYU_ENABLED;
      const off = await call(settings.GET, 'GET', '/api/payments/payu/settings');
      expect(off.status).toBe(200);
      expect(await off.json()).toEqual({ enabled: false });
      expect((await call(settings.DELETE, 'DELETE', '/api/payments/payu/settings', {})).status).toBe(404);
      expect((await call(dflt.PUT, 'PUT', '/api/payments/providers/default', { provider: 'payu' })).status).toBe(404);
      process.env.PAYU_ENABLED = 'true';
      const on = await call(settings.GET, 'GET', '/api/payments/payu/settings');
      expect(on.status).toBe(200);
      const text = await on.text();
      for (const value of [b.accountId, bKey, bMerchant]) expect(text).not.toContain(value);
      // A has no PayU connection of its own: B's row does not count for A's default.
      expect((await call(dflt.PUT, 'PUT', '/api/payments/providers/default', { provider: 'payu' })).status).toBe(404);
      await call(settings.DELETE, 'DELETE', '/api/payments/payu/settings', {});
      expect(await bRows()).toEqual(before);
      expect(before).toHaveLength(1);
    } finally {
      if (saved === undefined) delete process.env.PAYU_ENABLED;
      else process.env.PAYU_ENABLED = saved;
      await pool.query("DELETE FROM payment_providers WHERE provider='payu' AND account_id=$1::uuid", [b.accountId]);
    }
  }, 60000);

  it("website chat flows (left-e): A lists, opens, edits and copies none of B's", async () => {
    type Handler = (r: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
    const list = (await routeModules['/src/app/api/flows/route.ts']()) as Record<string, Handler>;
    const one = (await routeModules['/src/app/api/flows/[id]/route.ts']()) as Record<string, Handler>;
    const copy = (await routeModules['/src/app/api/flows/[id]/duplicate/route.ts']()) as Record<string, Handler>;
    const pool = fixtureOwnerPool();
    const id = randomUUID();
    await pool.query(`INSERT INTO flows(id,account_id,user_id,name,status,trigger_type,trigger_config,channel_scope)
      VALUES($1,$2,$3,'B web flow','draft','first_inbound_message','{}'::jsonb,'webchat')`, [id, b.accountId, b.users.owner.userId]);
    const call = async (handler: Handler, method: string, path: string, body?: unknown, params: Record<string, string> = {}) =>
      callRoute(handler, await signedRequest(a.users.owner, method, path, body), params);
    vi.stubEnv('WEBCHAT_ENABLED', 'true');
    vi.stubEnv('WEBCHAT_FLOWS_ENABLED', 'true');
    try {
      const listed = await call(list.GET, 'GET', '/api/flows?channel=webchat');
      expect(listed.status).toBe(200);
      expect(await listed.text()).not.toContain(id);
      expect((await call(one.GET, 'GET', `/api/flows/${id}`, undefined, { id })).status).toBe(404);
      expect((await call(one.PUT, 'PUT', `/api/flows/${id}`, { name: 'p15 tamper' }, { id })).status).toBe(404);
      expect((await call(copy.POST, 'POST', `/api/flows/${id}/duplicate`, {}, { id })).status).toBe(404);
      expect((await pool.query('SELECT name FROM flows WHERE id=$1', [id])).rows).toEqual([{ name: 'B web flow' }]);
    } finally {
      vi.unstubAllEnvs();
      await pool.query('DELETE FROM flows WHERE id=$1', [id]);
    }
  }, 60000);
});
