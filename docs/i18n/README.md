# Interface languages

| Group | Languages | Rule |
| --- | --- | --- |
| Core | en, es, ko, pt | Always offered. Every English key must exist in all four (`src/i18n/messages.test.ts`). |
| Extra | hi (daily screens so far) | Offered only where `APP_EXTRA_LOCALES` lists it. A missing string shows in English. No extra keys, same placeholders. |
| Accepted by the database only | ar, de, fr, zh | No messages file yet; listing them in `APP_EXTRA_LOCALES` does nothing. |

The list lives in `src/lib/i18n/locales.ts`. `src/lib/i18n/fallback.ts` merges English under an extra language for the server, the browser (which receives the server's messages) and the worker. `NEXT_PUBLIC_APP_LOCALE` (the deployment language) and the website chat widget take only the four core languages.

## Working on a translation

- `npm run i18n:coverage -- hi` prints how much is translated per namespace. `--check` fails when a string of the part 1 list (`PART1_HI` in `src/lib/i18n/coverage.ts`) is missing or a key does not exist in English.
- When you add English keys to a screen Hindi already covers, add the Hindi too. The test only enforces 95% until Hindi is complete (v1.1-o).
- Follow the glossary: [hi-glossary.md](hi-glossary.md).

## Adding a language

1. Its code must be in `ALL_LOCALES`. A new code also needs a migration that widens `accounts_default_language_check` and `member_preferences_language_check`, its direction and font in `LOCALE_META`, and its name under `SettingsRedesign.languages` in every messages file.
2. Add `messages/<code>.json`. It may start partial.
3. Add the code to `SHIPPED_EXTRA_LOCALES` in `src/lib/i18n/locales.ts` and the import to `CATALOGUES` in `src/lib/i18n/email-locale.ts`.
4. Load its font in `src/app/layout.tsx` with a `:root:lang(<code>)` rule in `src/app/globals.css` when Inter lacks the script.
5. Set `APP_EXTRA_LOCALES` on the web and worker services after a native review.
