# Interface languages

| Group | Languages | Rule |
| --- | --- | --- |
| Core | en, es, ko, pt | Always offered. Every English key must exist in all four (`src/i18n/messages.test.ts`). |
| Extra, complete | hi | Offered only where `APP_EXTRA_LOCALES` lists it. Every English key must exist in `hi.json` too, except the keys of `HI_KEEP_ENGLISH`, which must not (they show in English). No extra keys, same placeholders. |
| Extra, complete, filled by `i18n:fill` | te, ta, kn, ml, mr, bn, gu, pa | Offered only where `APP_EXTRA_LOCALES` lists it. Covers what Hindi covers, and may not hold a key of `HI_KEEP_ENGLISH` either. A new English key needs no text here: it shows in English until the catch-up. The tests ask for 90%, and for 95% of the daily screens. |
| Extra, daily screens, filled by `i18n:fill` | none now (`DAILY_INDIC` is empty; a new Indian language may start here) | The same for the daily screens (`PART1_HI`); the tests ask for 95% of them. The language menus say that some screens are still in English. |
| Extra, partial | de, fr, zh, ar (daily screens so far) | Offered only where `APP_EXTRA_LOCALES` lists it. A missing string shows in English. No extra keys, same placeholders. |

The list lives in `src/lib/i18n/locales.ts`. `src/lib/i18n/fallback.ts` merges English under an extra language for the server, the browser (which receives the server's messages) and the worker. `NEXT_PUBLIC_APP_LOCALE` (the deployment language) and the website chat widget take only the four core languages.

## Working on a translation

- `npm run i18n:coverage -- hi` prints how much is translated per namespace. `--check` fails when a key does not exist in English or a string is missing: any string for the nine Indian languages, a string of the daily screens (`PART1_HI` in `src/lib/i18n/coverage.ts`) for the other extra languages. The nine Indian languages may not translate a key of `HI_KEEP_ENGLISH`.
- `HI_KEEP_ENGLISH` lists text that customers receive or that is saved into something they receive (starter flows, notices, printed order documents, default button labels). Leave those keys out of `hi.json`, `ar.json` and the eight files of `i18n:fill`: they fall back to English. When you add a string that a screen stores or sends, add its key there instead of a Hindi text.
- **A new English key needs five texts:** en, es, ko, pt and hi. `src/i18n/messages.test.ts` fails without them (v1.1-o). On the daily screens add German, French, Chinese and Arabic too; the tests enforce 95% of those screens per language. The eight files of `i18n:fill` need nothing (next section).
- Follow the glossary: [Hindi](hi-glossary.md), [German](de-glossary.md), [French](fr-glossary.md), [Chinese](zh-glossary.md), [Arabic](ar-glossary.md), [Telugu](te-glossary.md), [Tamil](ta-glossary.md), [Kannada](kn-glossary.md), [Malayalam](ml-glossary.md), [Marathi](mr-glossary.md), [Bengali](bn-glossary.md), [Gujarati](gu-glossary.md), [Punjabi](pa-glossary.md). All wait for a native review.

## The eight files of i18n:fill (te, ta, kn, ml, mr, bn, gu, pa)

`scripts/i18n-fill.ts` cuts what is missing into numbered chunks, agents translate them, and the script checks every text before it reaches `messages/<code>.json`. It works in the git-ignored folder `.i18n-work/<code>/` and never prints a text. Nobody edits these eight files by hand.

1. `npm run i18n:fill -- export te` writes `001.in.json`, `002.in.json`... (120 items or 6,000 characters each). All eight export the whole catalogue; `--scope daily` takes the daily screens only, as does a code of `DAILY_INDIC` by itself.
2. For each chunk an agent reads the glossary and writes `001.out.json` as `{ "1": "...", "2": "..." }`. `"="` keeps the English text, for a name or a code only: at most 3% of a chunk and never a sentence. `npm run i18n:fill -- check te 001` prints `ok` or the failed items with a reason; `status te` lists what is done.
3. `npm run i18n:fill -- import te` writes the good texts and puts the rest into `R01`... for another try. After two tries a text stays in English; more than 1% of those fails the language.
4. `report te` lists short labels with more than one translation; `export te --keys Sidebar,Inbox` makes a correction chunk in which only the items to change are answered.

**Rules for later work:**

- A new English key needs nothing in these eight files.
- A pull request that edits, deletes or renames an existing English text, or adds a key to `HI_KEEP_ENGLISH`, runs `npm run i18n:fill -- prune` and commits the result. It removes the texts that no longer pass the checks against the new English (`src/i18n/messages.test.ts` fails on them); they show in English until the catch-up.
- **Catch-up, once per wave after its last merge:** for each of the eight codes `export <code> --since <ref>` with the commit in `docs/i18n/catch-up.json`, translate, `import`, and one pull request "i18n catch-up, wave N" that also moves the ref to the commit whose English it covers.
- When a daily language is filled in full, move its code from `DAILY_INDIC` to `FULL_INDIC` in `src/lib/i18n/locales.ts`.

**Latin digits:** `Intl` writes Marathi and Bengali numbers in their own digits, so `useLocale()` and `getLocale()` return `mr-u-nu-latn` and `bn-u-nu-latn`. Give that value to `Intl` and next-intl as it is. Before you compare it, look something up with it, store it or send it, take `baseLocale()`. Server code that formats for a member's stored language wraps the code in `intlLocale()`.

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
2. Add `messages/<code>.json`. It may start partial. For another Indian language, add the code to `DAILY_INDIC` or `FULL_INDIC` and its script to `src/lib/i18n/script-check.ts`, write a glossary, and let `i18n:fill` make the file.
3. Add the code to `SHIPPED_EXTRA_LOCALES` in `src/lib/i18n/locales.ts` and a line to the `EXTRA` table in `src/lib/i18n/email-locale.ts`.
4. Load its font in `src/app/layout.tsx` with a `:root:lang(<code>)` rule in `src/app/globals.css` when Inter lacks the script (and the font to `SCRIPT_FONT` there). Chinese uses the device's own fonts instead of a web font.
5. Set `APP_EXTRA_LOCALES` on the web and worker services after a native review.
