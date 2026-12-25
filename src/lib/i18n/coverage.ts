/** How much of the English catalogue another one translates. Used by the tests and scripts/i18n-coverage.ts. */

/** Dotted path prefixes of en.json of the daily screens: all that German, French, Chinese and Arabic (v1.1-q, v1.1-p) and DAILY_INDIC cover so far. Hindi and FULL_INDIC cover the whole catalogue. */
export const PART1_HI = [
  // Shell and navigation
  'Sidebar', 'Header', 'DashboardShell', 'ModeToggle', 'PageSearch', 'Workspaces', 'WorkspaceLink',
  'AnnouncementBanner', 'SupportLink', 'Staging', 'Metadata',
  // Sign-in
  'LoginPage', 'SignupPage', 'ForgotPasswordPage', 'ResetPasswordPage', 'VerifyEmailPage', 'JoinPage',
  'PasswordInput', 'AccountAccess',
  // Inbox and contacts
  'Inbox', 'InboxLifecycle', 'InboxSearch', 'NeedsReview', 'ContactPicker', 'Contacts',
  // Notifications
  'Notifications', 'NotificationEvents', 'NotificationPreferences', 'PushPreview', 'Pwa',
  // Daily settings
  'SettingsRedesign', 'SettingsSearch', 'inboxSettings', 'TimeZonePicker', 'Weekdays',
  'Settings.pageTitle', 'Settings.pageDesc', 'Settings.sectionsNav', 'Settings.sections', 'Settings.groups',
  'Settings.rail', 'Settings.profile', 'Settings.appearance', 'Settings.security',
  'Settings.browserNotifications', 'Settings.unsavedChanges',
  // Common
  'UiPrimitives', 'UiKit', 'GatedButton', 'ErrorPages', 'FormMessages',
  // Home
  'Dashboard',
] as const;

/** Commerce.storeReady without its `names` and `festive`; coverage.test.ts fails when a key, a festival or a theme is missing here. */
const STORE_READY = [
  'posterLabel', 'poster', 'posterText', 'windowLabel', 'window', 'windowText', 'launchLabel', 'launch', 'launchText', 'rack', 'rackText', 'tiles',
  'words', 'wordsText', 'ticks', 'ticksList', 'answers', 'answersText', 'ask1', 'answer1', 'ask2', 'answer2', 'ask3', 'answer3', 'meet', 'meetText',
  'shopNow', 'seeAll', 'haveALook', 'splash', 'splashText', 'duo', 'duoText', 'hello', 'helloText', 'star', 'starText', 'shelf', 'way1', 'way1Text',
  'way2', 'way2Text', 'way3', 'way3Text', 'maker', 'makerText', 'letter', 'letterText', 'film', 'filmText', 'point1', 'point1Text', 'point2',
  'point2Text', 'point3', 'point3Text', 'step1', 'step1Text', 'step2', 'step2Text', 'step3', 'step3Text', 'before', 'beforeText', 'know', 'knowText',
  'chat', 'chatText', 'chatButton', 'follow', 'followText', 'followButton',
];
const FESTIVE = ['diwali', 'holi', 'eid', 'christmas', 'newYear', 'summerSale'];
const THEMES = ['loom', 'line', 'stride', 'petal', 'pure', 'grove', 'crumb', 'basket', 'clay', 'nook', 'gilt', 'volt'];

/**
 * The only keys hi.json may miss, and must miss (as must the eight files of scripts/i18n-fill.ts), so they show in English: text that is sent to customers or
 * saved into something they receive. A team member's interface language must not change that. Every other
 * English key needs a Hindi text (src/i18n/messages.test.ts).
 */
export const HI_KEEP_ENGLISH: readonly string[] = [
  // v2.2-e: the suggested "your ticket is solved" message to customers.
  'CustomerTickets.solvedMessage.defaultText',
  'StarterFlows', 'StarterAutomations', 'TemplateLibrary', 'AppointmentNotices', 'OrderNotices', 'AiHolding',
  'Instagram.quickAutomations.flows',
  'Interactive.defaultListButton',
  // Prefilled into a new website pop-up: the card, the visitor's message and the reply (saved as the workspace's own)
  'Webchat.popups.defaults',
  'Flows.editorState.defaultYes', 'Flows.editorState.defaultListButton', 'Flows.editorState.defaultOptInLabel',
  'Flows.builder.form.defaultOptionTitle', 'Flows.builder.form.optionN',
  // Sent by the Book appointment step (src/lib/flows/engine/commerce.ts)
  'Flows.builder.appointment.promptService', 'Flows.builder.appointment.promptStaff',
  'Flows.builder.appointment.promptDay', 'Flows.builder.appointment.promptSlot',
  'Flows.builder.appointment.listButton', 'Flows.builder.appointment.moreDates',
  'Flows.builder.appointment.later', 'Flows.builder.appointment.noSlots',
  'Flows.builder.appointment.slotTaken', 'Flows.builder.appointment.invalidChoice',
  'Flows.builder.appointment.cancelRow', 'Flows.builder.appointment.staffAny',
  // The calendar form sent to customers (src/lib/whatsapp/forms/date-calendar.ts)
  'Flows.builder.form.dateAnswer.calendarFormName', 'Flows.builder.form.dateAnswer.calendarFormTitle',
  'Flows.builder.form.dateAnswer.calendarFormLabel', 'Flows.builder.form.dateAnswer.calendarFormButton',
  // Saved into the agent: its suggested name (the AI introduces itself with it) and instructions, and the business type the health safety check reads in English
  // (isHealthBusinessType in src/lib/ai/safety/claims.ts)
  'AiStudio.editor.sentence.name', 'AiStudio.editor.sentence.instructions', 'AgentSetup.business.types',
  // Store: printed order documents (legally required fields), customer emails and messages, payment link text
  'Commerce.documents.print', 'ShopMarketing', 'Storefront.payment', 'Commerce.orderEdit',
  'ShopPublic.stockAlert.intro', 'ShopPublic.stockAlert.ack', 'ShopPublic.stockAlert.back', 'ShopPublic.whatsapp', 'ShopPublic.priceDrop', 'ShopPublic.browseReminder',
  // Prefilled and sent with a payment link, and the suggested STOP and START replies (saved as the workspace's own)
  'Inbox.sendPaymentLink.defaultMessage',
  'SettingsRedesign.consentKeywords.suggestedOptOut', 'SettingsRedesign.consentKeywords.suggestedOptIn',
  // Sent with a WhatsApp Pay request when nobody wrote a text
  'Validation.payments.wp_default_item', 'Validation.payments.wp_flow_default_body',
  // The expiry and order status texts of a WhatsApp Pay request (src/lib/payments/whatsapp-pay)
  'Validation.payments.wp_expiry_description', 'Validation.payments.wp_status_processing', 'Validation.payments.wp_status_shipped',
  'Validation.payments.wp_status_completed', 'Validation.payments.wp_status_canceled',
  // Sent by the Instagram quick automations (src/lib/instagram/wizards.ts)
  'Instagram.quickAutomations.defaults',
  // Filled in for the team member and then saved into a form, message, product or collection that customers see
  // (a new form field takes the name of its type as its label)
  'Validation.forms.defaults', 'Forms.fieldTypes', 'Forms.builder.optionN', 'Forms.builder.newScreenTitle', 'Forms.builder.newScreenButton',
  'Commerce.storefrontLink.defaultMessage', 'Calls.recording.settings.noticeDefault', 'Calls.permission.defaultBody',
  'Webchat.settings.form.consentDefault', 'Webchat.settings.form.whatsappOptInDefault', 'Commerce.catalogue.newArrivals.defaultName',
  'Sales.orders.updateText', 'Sales.products.copyName',
  'Commerce.catalogue.form.options.defaultFirst', 'Commerce.catalogue.form.options.defaultSecond',
  // Saved into a shop: the words of ready-made sections, festival looks and themes, and the names (and so the addresses) of new pages.
  // The names of the ready-made things themselves are only shown to the owner, so they are translated.
  ...STORE_READY.map((key) => `Commerce.storeReady.${key}`), 'Commerce.storeReady.festive.button',
  ...FESTIVE.flatMap((id) => ['heading', 'text', 'shelf'].map((key) => `Commerce.storeReady.festive.${id}.${key}`)),
  'Commerce.storeThemes.starter',
  ...THEMES.flatMap((id) => ['heading', 'text', 'storyHeading', 'storyText'].map((key) => `Commerce.storeThemes.themes.${id}.${key}`)),
  'Commerce.storeEditor.newPageName', 'Commerce.storeEditor.copyOf',
  'Commerce.storeEditor.starters.landing.name', 'Commerce.storeEditor.starters.story.name', 'Commerce.storeEditor.starters.offer.name',
  // Shown to the customer inside a WhatsApp form (src/lib/whatsapp/forms/endpoint.ts)
  'Api.formsEndpoint',
];

export interface Coverage { prefix: string; done: number; total: number; missing: string[] }

/** Every string of a catalogue by dotted path. */
export function leaves(node: unknown, path = '', out = new Map<string, unknown>()): Map<string, unknown> {
  if (node && typeof node === 'object') for (const [key, value] of Object.entries(node)) leaves(value, path ? `${path}.${key}` : key, out);
  else out.set(path, node);
  return out;
}

const under = (key: string, prefix: string) => key === prefix || key.startsWith(`${prefix}.`);

/** Translated (present, non-empty) strings of `other` under each prefix, not counting the `exclude` prefixes. */
export function coverage(en: unknown, other: unknown, prefixes: readonly string[], exclude: readonly string[] = []): Coverage[] {
  const source = [...leaves(en).keys()].filter((key) => !exclude.some((prefix) => under(key, prefix)));
  const own = leaves(other);
  return prefixes.map((prefix) => {
    const keys = source.filter((key) => under(key, prefix));
    const missing = keys.filter((key) => !own.get(key));
    return { prefix, done: keys.length - missing.length, total: keys.length, missing };
  });
}

/** Keys of `other` that English does not have. */
export function extraKeys(en: unknown, other: unknown): string[] {
  const source = leaves(en);
  return [...leaves(other).keys()].filter((key) => !source.has(key));
}

/** Keys of `other` under any of the prefixes. */
export function keysUnder(other: unknown, prefixes: readonly string[]): string[] {
  return [...leaves(other).keys()].filter((key) => prefixes.some((prefix) => under(key, prefix)));
}
