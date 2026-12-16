/** How much of the English catalogue another one translates. Used by the tests and scripts/i18n-coverage.ts. */

/** Dotted path prefixes of en.json of the daily screens: part 1 of Hindi (v1.1-m), and all of German, French and Chinese (v1.1-q). */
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

/** Dotted path prefixes of en.json that Hindi part 2 (v1.1-n) covers: campaigns, automation, AI, pipelines, appointments. */
export const PART2_HI = [
  // Campaigns, broadcasts and templates
  'Broadcasts', 'Campaigns', 'AiCampaignAssistant', 'Templates', 'TemplateStatus', 'Settings.templates',
  'Interactive', 'PhoneFrame',
  // Automation: rules, flows, sequences
  'Automations', 'AutomationList', 'AutomationBasics', 'AutomationKeywords', 'Flows', 'AiFlowGenerator',
  'Instagram.sequences',
  // AI agents
  'Agents', 'AiAgentFoundation', 'AiKnowledgeSources', 'AgentSetup', 'AgentLearnings', 'AiSettings',
  'AiFallback', 'AiAssist', 'AiAssessment', 'AiKnowledgeAccess', 'AiInsights', 'AiAssistantSettings',
  'AiQuality', 'AiConfidence', 'AiStudio', 'AiUsage', 'Settings.aiConfig', 'Settings.aiKnowledge',
  'Settings.openRouterPicker',
  // Pipelines
  'Pipelines', 'Sales.pipeline', 'Sales.deal', 'Settings.deals',
  // Appointments
  'Appointments', 'AppointmentSettings', 'Sales.appointments', 'BookingPublic', 'BookingManage',
  // Quick replies, and the checks these screens show
  'Settings.quickReplies', 'Validation.flows', 'Validation.automations', 'Validation.templates',
  'Validation.templateSend', 'Validation.interactive',
] as const;

/**
 * Prefixes Hindi leaves out on purpose, so they show in English: text that is sent to customers or saved
 * into a flow, automation, template or agent. A team member's interface language must not change that.
 */
export const HI_KEEP_ENGLISH = [
  'StarterFlows', 'StarterAutomations', 'TemplateLibrary', 'AppointmentNotices', 'OrderNotices', 'AiHolding',
  'Instagram.quickAutomations.flows',
  'Interactive.defaultListButton',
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
  'ShopPublic.stockAlert.intro', 'ShopPublic.stockAlert.ack', 'ShopPublic.stockAlert.back', 'ShopPublic.whatsapp', 'ShopPublic.priceDrop',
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
  'Sales.orders.updateText', 'Sales.products.copyName', 'Api.formsEndpoint',
  'Commerce.catalogue.form.options.defaultFirst', 'Commerce.catalogue.form.options.defaultSecond',
] as const;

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
