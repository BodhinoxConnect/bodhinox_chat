# Interface languages

| Group | Languages | Rule |
| --- | --- | --- |
| Core | en, es, ko, pt | Always offered. Every English key must exist in all four (`src/i18n/messages.test.ts`). |
| Extra, complete | hi | Offered only where `APP_EXTRA_LOCALES` lists it. Every English key must exist in `hi.json` too, except the keys of `HI_KEEP_ENGLISH`, which must not (they show in English). No extra keys, same placeholders. |
| Extra, partial | de, fr, zh, ar (daily screens so far) | Offered only where `APP_EXTRA_LOCALES` lists it. A missing string shows in English. No extra keys, same placeholders. |

The list lives in `src/lib/i18n/locales.ts`. `src/lib/i18n/fallback.ts` merges English under an extra language for the server, the browser (which receives the server's messages) and the worker. `NEXT_PUBLIC_APP_LOCALE` (the deployment language) and the website chat widget take only the four core languages.

## Working on a translation

- `npm run i18n:coverage -- hi` prints how much is translated per namespace. `--check` fails when a key does not exist in English or a string is missing: any string for Hindi (and `hi.json` may not translate a key of `HI_KEEP_ENGLISH`), a string of the daily screens (`PART1_HI` in `src/lib/i18n/coverage.ts`) for German, French, Chinese and Arabic.
- `HI_KEEP_ENGLISH` lists text that customers receive or that is saved into something they receive (starter flows, notices, printed order documents, default button labels). Leave those keys out of `hi.json` and `ar.json`: they fall back to English. When you add a string that a screen stores or sends, add its key there instead of a Hindi text.
- **A new English key needs five texts:** en, es, ko, pt and hi. `src/i18n/messages.test.ts` fails without them (v1.1-o). On the daily screens add German, French, Chinese and Arabic too; the tests enforce 95% of those screens per language.
- Follow the glossary: [Hindi](hi-glossary.md), [German](de-glossary.md), [French](fr-glossary.md), [Chinese](zh-glossary.md), [Arabic](ar-glossary.md). All five wait for a native review.

## Known limits

- Server messages (API errors, validation, stored alert titles) use the server's `getT`, which speaks the deployment language, so a Hindi reader still sees those in that language. Emails to staff do follow the member.
- Public pages (shop, booking, marketing) follow the visitor's own language cookie, never the workspace's language.
- The website chat widget and `NEXT_PUBLIC_APP_LOCALE` take the four core languages only; `WebchatWidget` is translated for parity.
- Printed order documents and subscription invoices stay in English (legally required fields). Legal and help pages are in English.
- In Hindi the form builder shows its field type names (Short answer, Dropdown...) in English, because a new field is saved with its type name as the label customers see (`Forms.fieldTypes`).

## Right-to-left (v1.1-p)

`localeDir()` in `src/lib/i18n/locales.ts` gives a language's direction. The root layout writes it as `dir` on `<html>` and passes it to the menus, sheets and sliders through `AppDirection`. Arabic is the only right-to-left language.

- **Converted screens:** the list is `RTL_SCOPE` in `scripts/lint/physical-classes.mjs` (shell, sign-in, Home, Inbox, Contacts, Notifications, Tasks, the daily Settings and the shared `ui` components). There, use logical classes: `ms/me` for `ml/mr`, `ps/pe` for `pl/pr`, `start/end` for `left/right`, `border-s/e`, `rounded-s/e` (`rounded-es/ee` for bottom corners), `text-start/end`. ESLint fails on a physical one. `left-1/2 -translate-x-1/2` (centring) is allowed. An `eslint-disable` needs a reason, for example a `data-side` that is physical.
- **To convert another screen:** change its classes, flip its arrows, then add its path to `RTL_SCOPE`.
- **Icons that point somewhere** (back, next, send, reply, sidebar) take `rtl:-scale-x-100`. Ticks, clocks, media play buttons and logos do not.
- **A side chosen in code** (a sheet, a tooltip, an arrow key) reads `useDirection()` from `@base-ui/react/direction-provider`.
- **Names of people:** `<Bdi>` (`src/components/ui/bdi.tsx`) or `safeName()` (`src/lib/ui/bidi.ts`). Both remove the invisible characters that could turn the text around them. **Phone numbers:** `<Ltr>`.
- **Text a person wrote** (messages, notes, previews) takes the class `customer-text`: on a right-to-left page each paragraph keeps its own direction. The rule does nothing on a left-to-right page, which is why it is not `dir="auto"`.

Known limits: numbers are shown the way the region format writes them; charts and phone previews stay left to right; screens outside `RTL_SCOPE` follow the page direction with some spacing and arrows not mirrored; public pages, emails and the website chat widget do not offer Arabic.

## Dates, numbers and currency (v1.1-q)

The region format (Settings > Workspace and > Your profile, behind `REGION_FORMAT_ENABLED`) is chosen apart from the language. `src/lib/format/region.ts` holds the list and the helpers.

- In a component take `useFormatter` from `@/lib/format/use-formatter`, not from `next-intl`. Elsewhere use `formatDate`, `formatMoney`, `formatMajor` and `formatCurrency`. All of them follow the region by themselves.
- Only the dashboard in the browser knows the region (`enableRegionFormats()` runs in its shell; `activeRegion()` is null on the server and on public pages), so emails, PDFs, invoices, exports and API output never change with it. Do not pass a region to server code.
- Relative times ("5 min ago") and month names inside sentences of the catalogue stay in the interface language.

## Adding a language

1. Its code must be in `ALL_LOCALES`. A new code also needs a migration that widens `accounts_default_language_check` and `member_preferences_language_check`, its direction and font in `LOCALE_META`, and its name under `SettingsRedesign.languages` in every messages file.
2. Add `messages/<code>.json`. It may start partial.
3. Add the code to `SHIPPED_EXTRA_LOCALES` in `src/lib/i18n/locales.ts` and the import to `PARTIAL` in `src/lib/i18n/email-locale.ts`.
4. Load its font in `src/app/layout.tsx` with a `:root:lang(<code>)` rule in `src/app/globals.css` when Inter lacks the script. Chinese uses the device's own fonts instead of a web font.
5. Set `APP_EXTRA_LOCALES` on the web and worker services after a native review.
