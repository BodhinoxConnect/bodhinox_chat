// The right-to-left lint rule (v1.1-p): the screens below mirror in Arabic, so they use logical Tailwind classes.
// eslint.config.mjs turns this into no-restricted-syntax selectors. Background: docs/i18n/README.md, "Right-to-left".

/**
 * Regex source for one physical class inside a class string. Centring (`left-1/2 -translate-x-1/2`) is allowed.
 * The slash is written \u002F because an esquery regex cannot hold a raw one.
 */
export const PHYSICAL_CLASS = [
  String.raw`(^|[\s:!])-?(m[lr]|p[lr]|scroll-m[lr]|scroll-p[lr]|border-[lr]|rounded-[lr]|rounded-[tb][lr])(-|$|\s)`,
  String.raw`(^|[\s:!])(text|float|clear)-(left|right)($|\s)`,
  String.raw`(^|[\s:!])-?(left|right)-(?!1\u002F2($|\s))[\w\[]`,
].join('|');

/** The converted screens. Add a folder here once its classes are logical. */
export const RTL_SCOPE = [
  'src/app/layout.tsx',
  'src/app/global-error.tsx',
  'src/app/(auth)/**/*.tsx',
  'src/app/(dashboard)/layout.tsx',
  'src/app/(dashboard)/dashboard-shell.tsx',
  'src/app/(dashboard)/dashboard/page.tsx',
  'src/app/(dashboard)/contacts/page.tsx',
  'src/app/(dashboard)/notifications/page.tsx',
  'src/app/(dashboard)/inbox/calls/**/*.tsx',
  'src/app/(dashboard)/settings/page.tsx',
  'src/components/{ui,layout,inbox,notifications,contacts,dashboard,pwa,tasks}/**/*.{ts,tsx}',
  'src/components/{voice,calls/call-history}/**/*.{ts,tsx}',
  'src/components/settings/settings-*.tsx',
  'src/components/settings/{section-tabs-bar,profile-form,appearance-panel,security-panel,password-form,sessions-card,browser-notifications-card,notification-preferences,workspace-section}.tsx',
];

export const MESSAGE =
  'Use a logical class (ms/me, ps/pe, start/end, border-s/e, rounded-s/e, text-start/end) so the screen mirrors in right-to-left languages. See docs/i18n/README.md.';

/** The eslint.config.mjs block. */
export const physicalClassRule = {
  files: RTL_SCOPE,
  ignores: ['**/*.test.*'],
  rules: {
    'no-restricted-syntax': ['error',
      { selector: `Literal[value=/${PHYSICAL_CLASS}/]`, message: MESSAGE },
      { selector: `TemplateElement[value.raw=/${PHYSICAL_CLASS}/]`, message: MESSAGE },
    ],
  },
};
