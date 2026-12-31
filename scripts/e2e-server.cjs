// Starts `next dev` for Playwright against the isolated test database only.
// .env.test values win; any other key from .env.local (production SMTP, Meta,
// AI keys, ...) is blanked so a test run can never reach a live service.
const fs = require('node:fs');
const path = require('node:path');
const { parse } = require('dotenv');

const root = path.resolve(__dirname, '..');
const read = (name) => {
  const file = path.join(root, name);
  return fs.existsSync(file) ? parse(fs.readFileSync(file)) : {};
};
// test-db-local.cjs sets DATABASE_ENV_FILE to point the run at the local Docker database.
const test = { ...read('.env.test'), ...(process.env.DATABASE_ENV_FILE ? read(process.env.DATABASE_ENV_FILE) : {}) };
for (const key of Object.keys(read('.env.local'))) if (!(key in test)) process.env[key] = '';
Object.assign(process.env, test);

const port = process.env.E2E_PORT || '3100';
process.env.APP_URL = `http://localhost:${port}`;
// Phase 15 journeys. Mail goes only to the local capture e2e/global-setup starts on
// 127.0.0.1 (e2e/smtp-capture.ts), and Meta webhooks are signed with a test-only
// secret the specs share (e2e/journeys.ts). Never a real SMTP server or app secret.
process.env.SMTP_URL = `smtp://127.0.0.1:${process.env.E2E_SMTP_PORT || '3125'}`;
process.env.AUTH_EMAIL_FROM = 'e2e@example.invalid';
// v1.4-q two-step login for the team (e2e/mfa-required.spec.ts). The key is a test-only placeholder, for local runs.
process.env.MFA_TEAM_ENFORCEMENT_ENABLED = 'true';
process.env.NEXT_PUBLIC_MFA_TEAM_ENFORCEMENT_ENABLED = 'true';
process.env.AUTH_MFA_ENCRYPTION_KEY ||= 'e2'.repeat(32);
// v1.4-r codes on WhatsApp (e2e/mfa-whatsapp.spec.ts): a made-up system number, and a stub that answers instead of Meta.
// NODE_OPTIONS, because next dev runs the app in a child process.
process.env.MFA_WHATSAPP_CODE_ENABLED = 'true';
process.env.NEXT_PUBLIC_MFA_WHATSAPP_CODE_ENABLED = 'true';
process.env.SYSTEM_WHATSAPP_PHONE_NUMBER_ID = '100000000000001';
process.env.SYSTEM_WHATSAPP_TOKEN = 'e2e-only-system-token';
process.env.SYSTEM_WHATSAPP_OTP_TEMPLATE = 'e2e_login_code';
process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS || ''} --require ${JSON.stringify(path.join(__dirname, 'e2e-whatsapp-code-stub.cjs').replaceAll('\\', '/'))}`.trim();
process.env.META_APP_SECRET = 'e2e-only-meta-app-secret';
delete process.env.META_APP_SECRET_PRIMARY;
// Bodhinox AI (managed chat) runs on a local OpenAI-compatible stub on 127.0.0.1, never a real
// provider: the platform chat settings come from these variables (the test database has no
// console row). The key is a test-only placeholder the stub ignores.
const aiPort = Number(process.env.E2E_AI_PORT || 3126);
process.env.PLATFORM_AI_CHAT_PROVIDER = 'openai_compatible';
process.env.PLATFORM_AI_CHAT_BASE_URL = `http://127.0.0.1:${aiPort}/v1`;
process.env.PLATFORM_AI_CHAT_MODEL = 'e2e-managed-model';
process.env.PLATFORM_AI_CHAT_KEY = 'e2e-only-platform-chat-key';
process.env.AI_PROVIDER_ALLOWED_PRIVATE_HOSTS = '127.0.0.1';
// Khaga Support is off by default; e2e/khaga-support.spec.ts needs it on (no file storage here, so
// uploads answer storage_unavailable and page notes are saved without their screenshot).
process.env.KHAGA_SUPPORT_ENABLED = 'true';
delete process.env.KHAGA_SUPPORT_ACCOUNTS;
// v1.1-f teammate collision is off by default; e2e/inbox-collision.spec.ts needs it on.
process.env.INBOX_COLLISION_ENABLED = 'true';
// A02 inbox writing tools are off by default; e2e/inbox-composer-tools.spec.ts needs them on.
process.env.INBOX_COMPOSER_TOOLS_ENABLED = 'true';
// A02 contact cards, stickers, "played" and customer typing are off by default; e2e/inbox-whatsapp-extras.spec.ts needs them on.
process.env.INBOX_WHATSAPP_EXTRAS_ENABLED = 'true';
process.env.INBOX_CUSTOMER_TYPING_ENABLED = 'true';
// A01 chat tools and forwarding are off by default; e2e/inbox-chat-tools.spec.ts needs them on (it answers the sends itself).
process.env.INBOX_CHAT_TOOLS_ENABLED = 'true';
process.env.INBOX_FORWARD_ENABLED = 'true';
// A03 finding and arranging is off by default; e2e/notifications-archive.spec.ts needs it on.
process.env.INBOX_FIND_TOOLS_ENABLED = 'true';
// A04 closing tools and inbox rules are off by default; e2e/inbox-rules-settings.spec.ts needs them on.
process.env.INBOX_CLOSE_TOOLS_ENABLED = 'true';
process.env.INBOX_RULES_ENABLED = 'true';
// A03 (233, 235): the settings "Send new chats to the contact's owner" and the member's name for customers; off in every workspace until a test turns them on.
process.env.INBOX_TEAM_TOOLS_ENABLED = 'true';
// A03 (202): the invite window offers "Send by email"; it goes to this run's own mail stub (SMTP_URL above).
process.env.INVITE_EMAIL_ENABLED = 'true';
// A04 the holding reply is off by default; its settings card needs it on.
process.env.INBOX_WAIT_REPLY_ENABLED = 'true';
// A04 repeated and paused scheduled messages, and the reminder's email and message, are off by default.
process.env.INBOX_SCHEDULE_TOOLS_ENABLED = 'true';
// A04 edited messages are off by default.
process.env.WHATSAPP_MESSAGE_EDIT_ENABLED = 'true';
process.env.INSTAGRAM_MESSAGE_EDIT_ENABLED = 'true';
// v1.1-j installable web app is off by default; e2e/pwa.spec.ts needs it on.
process.env.PWA_INSTALL_ENABLED = 'true';
// v1.1-m extra interface languages are off by default; e2e/hindi.spec.ts, e2e/indian-languages.spec.ts, e2e/arabic.spec.ts and e2e/region-format.spec.ts need them offered.
process.env.APP_EXTRA_LOCALES = 'hi,te,ml,bn,de,fr,zh,ar';
// v1.1-q region formats are off by default; e2e/region-format.spec.ts needs them on. Without a chosen region nothing changes.
process.env.REGION_FORMAT_ENABLED = 'true';
// v1.4-n: the public status page (e2e/status-page.spec.ts).
process.env.STATUS_PAGE_ENABLED = 'true';
process.env.STATUS_PAGE_URL = '';
// v1.3-h tasks on leads is off by default; e2e/tasks.spec.ts needs it on.
process.env.TASKS_ON_LEADS_ENABLED = 'true';
// v1.4-l A/B test of campaign messages is off by default; e2e/campaign-ab-test.spec.ts needs it on.
process.env.CAMPAIGN_AB_TEST_ENABLED = 'true';
process.env.NEXT_PUBLIC_CAMPAIGN_AB_TEST_ENABLED = 'true';
// v3.1-d tidy templates is off by default; e2e/template-organise.spec.ts needs it on. No worker runs here, so a delete stays queued.
process.env.TEMPLATE_ORGANISE_ENABLED = 'true';
// Backlog 75 product templates are off by default; e2e/product-templates.spec.ts needs them on.
process.env.PRODUCT_TEMPLATES_ENABLED = 'true';
// Backlog 70 a help and unpause are off by default; e2e/template-help.spec.ts needs them on. It answers the unpause request in
// the browser, so Meta is never asked.
process.env.TEMPLATE_HELP_ENABLED = 'true';
process.env.TEMPLATE_UNPAUSE_ENABLED = 'true';
// Backlog 79 the daily limit of a number is off by default; e2e/campaign-daily-limit.spec.ts needs it on. A number without a limit is as before.
process.env.CAMPAIGN_DAILY_LIMIT_ENABLED = 'true';
// Backlog 92 a time where each person is is off by default; e2e/campaign-local-time.spec.ts needs it on. A campaign without one is as before.
process.env.CAMPAIGN_LOCAL_TIME_ENABLED = 'true';
// Backlog 74 one campaign from several numbers is off by default; e2e/campaign-several-numbers.spec.ts needs it on. A campaign with one is as before.
process.env.CAMPAIGN_MULTI_NUMBER_ENABLED = 'true';
// Backlog 319 sales reports are off by default; e2e/sales-reports.spec.ts needs them on.
process.env.SALES_REPORTS_ENABLED = 'true';
// Backlog 316: two versions of a flow side by side (e2e/flow-versions.spec.ts).
process.env.FLOW_REPORTS_ENABLED = 'true';
process.env.INBOX_REPORTS_ENABLED = 'true';
process.env.TEAM_REPORTS_ENABLED = 'true';
// v1.5-a voice note transcripts are off by default; e2e/voice-transcripts.spec.ts needs them on. No worker runs here, so a
// queued note stays pending and the made-up key is never used.
process.env.VOICE_TRANSCRIPTS_ENABLED = 'true';
process.env.AI_TRANSCRIBE_PROVIDER = 'openai';
process.env.AI_TRANSCRIBE_API_KEY = 'e2e-only-speech-key';
// v3.4-b contact details from calls and the tag tick are off by default; e2e/ai-contact-suggestions.spec.ts needs them on. No worker runs here.
process.env.AI_CONTACT_DETAILS_V2_ENABLED = 'true';
// v3.4-c automatic translation is off by default; e2e/auto-translate.spec.ts needs it on. No worker runs here: its translations are seeded.
process.env.AI_AUTO_TRANSLATE_ENABLED = 'true';
// v3.4-a scoring rules, the hot lead alert and routing on the lead temperature are off by default; e2e/hot-leads.spec.ts needs them on. No worker runs here,
// so nothing is scored; without a rule the inbox is as before.
process.env.AI_HOT_LEADS_ENABLED = 'true';
process.env.ROUTING_V2_ENABLED = 'true';
// V1.2 website chat is off by default; e2e/webchat-inbox.spec.ts and e2e/webchat.spec.ts need it on (the
// loader, the frame and the visitor API answer 404 while it is off). A workspace without a widget keeps
// its inbox as before.
process.env.WEBCHAT_ENABLED = 'true';
// v2.2-f website pop-ups are off by default; e2e/webchat-popups.spec.ts needs them on. A widget without a pop-up is as before.
process.env.WEBCHAT_POPUPS_ENABLED = 'true';
// v2.0-b WhatsApp calling is off by default; e2e/calls.spec.ts needs it on. Meta is never called: the spec
// intercepts the browser's answer and hang-up requests and never declines.
process.env.WHATSAPP_CALLING_ENABLED = 'true';
process.env.NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED = 'true';
// v2.0-c call permissions and calling the customer: the spec intercepts every request that would reach Meta.
process.env.WHATSAPP_CALLING_OUTBOUND_ENABLED = 'true';
process.env.NEXT_PUBLIC_WHATSAPP_CALLING_OUTBOUND_ENABLED = 'true';
// v2.0-e call recording settings. No file storage here, so starting a recording would answer storage_unavailable.
process.env.WHATSAPP_CALL_RECORDING_ENABLED = 'true';
process.env.NEXT_PUBLIC_WHATSAPP_CALL_RECORDING_ENABLED = 'true';
// v2.0-h a teammate joins a live call. No TURN server runs: the two browser contexts connect over loopback. Test-only secret.
process.env.WHATSAPP_CALL_BRIDGE_ENABLED = 'true';
process.env.NEXT_PUBLIC_WHATSAPP_CALL_BRIDGE_ENABLED = 'true';
process.env.WHATSAPP_CALL_TURN_URLS = 'turn:127.0.0.1:3478';
process.env.WHATSAPP_CALL_TURN_SECRET = 'e2e-only-turn-secret';
// Backlog 330 a, b: the daily limit of a service and the visitor's own zone are off by default; e2e/booking-zone-limit.spec.ts
// needs them on. A service without a limit and a visit to a place are as before.
process.env.BOOKING_DAILY_LIMIT_ENABLED = 'true';
process.env.BOOKING_VISITOR_TIMEZONE_ENABLED = 'true';
// v1.4-f a shop's own web address is off by default; e2e/shop-custom-domain.spec.ts opens one on http://shop-e2e-<id>.localhost.
process.env.SHOP_CUSTOM_DOMAIN_ENABLED = 'true';
delete process.env.SHOP_APP_HOSTS;
// v1.4-g hiding the Bodhinox name on the shop is off by default; e2e/shop-white-label.spec.ts needs it on.
process.env.SHOP_WHITE_LABEL_ENABLED = 'true';
// v2.2-c the flow canvas on a phone is off by default; e2e/flow-phone-canvas.spec.ts builds a flow at 375 px.
process.env.FLOW_PHONE_CANVAS_ENABLED = 'true';
// A05 the map pin, "skip if known", "returning customer" and the entry limit are off by default; e2e/flow-extra-steps.spec.ts sets them.
process.env.FLOW_EXTRA_STEPS_ENABLED = 'true';
process.env.FLOW_ENTRY_LIMIT_ENABLED = 'true';
// A06 the switch for keyword replies, the order of flows and starred flows are off by default.
process.env.FLOW_MANAGE_TOOLS_ENABLED = 'true';
// A06 up to 12 paths in a random split and the contact's own time zone are off by default.
process.env.FLOW_STEP_OPTIONS_ENABLED = 'true';
// A06 the QR code and the data of Instagram ref links are off by default.
process.env.INSTAGRAM_REF_EXTRAS_ENABLED = 'true';
// A06 saving flows to a file and loading one are off by default.
process.env.FLOW_FILES_ENABLED = 'true';
// A06 the WhatsApp username of a number is off by default. Meta is never asked: e2e/whatsapp-username.spec.ts answers the route itself.
process.env.WHATSAPP_USERNAME_ENABLED = 'true';
// A06 collaboration invites are off by default. Instagram itself stays off here, so Meta is never asked: e2e/instagram-collab-invites.spec.ts
// answers the status and the invites itself.
process.env.INSTAGRAM_COLLAB_INVITES_ENABLED = 'true';
// v3.2-b custom roles are off by default; e2e/custom-role-access.spec.ts makes a billing admin. A member without one is as before.
process.env.CUSTOM_ROLES_ENABLED = 'true';
// v3.4-d the steps along which the AI may move a lead are off by default; e2e/ai-crm-deals.spec.ts needs them on. No worker runs here, so none is taken.
process.env.AI_DEAL_STAGES_ENABLED = 'true';
// v3.4-e the CRM values the AI proposes are off by default; e2e/ai-crm-updates.spec.ts needs them on. No CRM key and no worker here, so nothing is written.
process.env.AI_CRM_WRITE_ENABLED = 'true';
// v2.3-a and v2.3-b SMS is off by default; e2e/sms-campaign.spec.ts needs it on. No worker runs here and its connection holds a made-up
// key that cannot be read, so no SMS leaves.
process.env.SMS_ENABLED = 'true';
process.env.NEXT_PUBLIC_SMS_ENABLED = 'true';
process.env.SMS_CAMPAIGNS_ENABLED = 'true';
process.env.NEXT_PUBLIC_SMS_CAMPAIGNS_ENABLED = 'true';
// v2.3-d the backup SMS is off by default; e2e/sms-fallback.spec.ts needs it on. No worker runs here, so none goes out.
process.env.SEND_FALLBACK_ENABLED = 'true';
process.env.NEXT_PUBLIC_SEND_FALLBACK_ENABLED = 'true';
// v2.3-e the backup email likewise.
process.env.SEND_FALLBACK_EMAIL_ENABLED = 'true';
process.env.NEXT_PUBLIC_SEND_FALLBACK_EMAIL_ENABLED = 'true';
// v2.3-f Facebook Messenger is off by default; e2e/messenger-inbox.spec.ts needs it on. Made-up app and login configuration; the stub above
// answers instead of Meta. A workspace without a Page keeps its inbox as before.
process.env.MESSENGER_ENABLED = 'true';
process.env.META_APP_ID = '100000000000002';
process.env.MESSENGER_LOGIN_CONFIG_ID = '100000000000003';
process.env.META_PAGE_WEBHOOK_VERIFY_TOKEN = 'e2e-only-page-verify';
// v2.3-g flows and the AI on Messenger are off by default; e2e/messenger-flows.spec.ts needs them on. A workspace without a Messenger flow or agent is as before.
process.env.MESSENGER_AUTOMATION_ENABLED = 'true';
// v2.3-c codes by SMS are off by default; e2e/sms-login-codes.spec.ts needs them on. The system has no SMS account here, so no sign-in code can go by SMS.
process.env.MFA_SMS_CODE_ENABLED = 'true';
process.env.NEXT_PUBLIC_MFA_SMS_CODE_ENABLED = 'true';
process.env.SHOP_SMS_CODE_ENABLED = 'true';
for (const name of ['ACCOUNT_SID', 'API_KEY', 'API_TOKEN']) process.env[`SYSTEM_SMS_${name}`] = '';
// The phone app's browser hand-off is off by default; e2e/mobile-handoff.spec.ts opens its page.
process.env.MOBILE_HANDOFF_ENABLED = 'true';
// Meta ads stay off (e2e/ads.spec.ts checks that), so the hand-off page's buttons (ads, WhatsApp, a store) are tested in a run of their own:
//   E2E_META_ADS=true npm run test:e2e:local -- e2e/mobile-handoff.spec.ts
// The ids are made up, and the spec answers for Meta's script and for the step that would call Meta.
if (process.env.E2E_META_ADS === 'true')
  Object.assign(process.env, { META_ADS_ENABLED: 'true', META_APP_ID: '100000000000002', META_ADS_LOGIN_CONFIG_ID: '100000000000003',
    NEXT_PUBLIC_META_APP_ID: '100000000000002', NEXT_PUBLIC_META_EMBEDDED_SIGNUP_CONFIG_ID: '100000000000004',
    SHOPIFY_API_KEY: 'e2e-made-up', SHOPIFY_API_SECRET: 'e2e-made-up' });
// Test case ids on bug notes: one made-up testing workspace (e2e/khaga-support.spec.ts seeds it) is on the
// allow-list, and the support app's lookup is a local stub on 127.0.0.1 that knows two made-up test cases.
// The link secret is a test-only placeholder; nothing here reaches the real support app.
process.env.SUPPORT_TEST_CASE_ACCOUNTS = 'e2e0c0de-7e57-4ca5-8000-000000000001';
const supportPort = Number(process.env.E2E_SUPPORT_PORT || 3127);
process.env.SUPPORT_LINK_URL = `http://127.0.0.1:${supportPort}`;
process.env.SUPPORT_LINK_SECRET_OUT = 'e2e-only-support-link-secret-0000000000000000';
delete process.env.SUPPORT_LINK_ENABLED;
const TEST_CASES = {
  'CON-PPL-01': { module: { id: 'contacts', title: 'Contacts' }, area: { id: 'people', title: 'People' }, title: 'Table loads with columns, count and pager' },
  'INB-LIST-02': { module: { id: 'inbox', title: 'Inbox' }, area: { id: 'list', title: 'List' }, title: 'Conversation list loads' },
};
require('node:http').createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    if (req.method !== 'POST' || req.url !== '/link/v1/test-cases' || !req.headers['x-khaga-link-signature']) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end('{"error":"not_found"}');
      return;
    }
    let id = null;
    try { id = JSON.parse(raw).id; } catch { /* answered below */ }
    const found = typeof id === 'string' && Object.hasOwn(TEST_CASES, id) ? TEST_CASES[id] : null;
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(found ? { found: true, test_case: { id, ...found } } : { found: false }));
  });
}).listen(supportPort, '127.0.0.1');
require('node:http').createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    const ok = req.method === 'POST' && req.url === '/v1/chat/completions';
    res.writeHead(ok ? 200 : 404, { 'Content-Type': 'application/json' });
    res.end(ok ? JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'Hello from Bodhinox AI (e2e stub).' } }],
      usage: { prompt_tokens: 40, completion_tokens: 8, total_tokens: 48 },
    }) : '{}');
  });
}).listen(aiPort, '127.0.0.1');
for (const key of ['DATABASE_URL', 'AUTH_DATABASE_URL', 'WORKER_DATABASE_URL']) {
  const name = (() => { try { return new URL(process.env[key]).pathname; } catch { return ''; } })();
  if (!/test/i.test(name)) {
    console.error(`refusing to start: ${key} is not a test database`);
    process.exit(1);
  }
}

process.chdir(root);
process.argv = [process.argv[0], 'next', 'dev', '-p', port];
require(path.join(root, 'node_modules/next/dist/bin/next'));
