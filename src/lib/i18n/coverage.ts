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

export interface Coverage { prefix: string; done: number; total: number; missing: string[] }

/** Every string of a catalogue by dotted path. */
export function leaves(node: unknown, path = '', out = new Map<string, unknown>()): Map<string, unknown> {
  if (node && typeof node === 'object') for (const [key, value] of Object.entries(node)) leaves(value, path ? `${path}.${key}` : key, out);
  else out.set(path, node);
  return out;
}

/** Translated (present, non-empty) strings of `other` under each prefix. */
export function coverage(en: unknown, other: unknown, prefixes: readonly string[]): Coverage[] {
  const source = [...leaves(en).keys()];
  const own = leaves(other);
  return prefixes.map((prefix) => {
    const keys = source.filter((key) => key === prefix || key.startsWith(`${prefix}.`));
    const missing = keys.filter((key) => !own.get(key));
    return { prefix, done: keys.length - missing.length, total: keys.length, missing };
  });
}

/** Keys of `other` that English does not have. */
export function extraKeys(en: unknown, other: unknown): string[] {
  const source = leaves(en);
  return [...leaves(other).keys()].filter((key) => !source.has(key));
}
