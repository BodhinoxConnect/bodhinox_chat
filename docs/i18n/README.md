# Interface languages

| Group | Languages | Rule |
| --- | --- | --- |
| Core | en, es, ko, pt | Always offered. Every English key must exist in all four (`src/i18n/messages.test.ts`). |
| Extra | hi (daily screens, campaigns, automation, AI, pipelines and appointments so far) | Offered only where `APP_EXTRA_LOCALES` lists it. A missing string shows in English. No extra keys, same placeholders. |
| Accepted by the database only | ar, de, fr, zh | No messages file yet; listing them in `APP_EXTRA_LOCALES` does nothing. |

The list lives in `src/lib/i18n/locales.ts`. `src/lib/i18n/fallback.ts` merges English under an extra language for the server, the browser (which receives the server's messages) and the worker. `NEXT_PUBLIC_APP_LOCALE` (the deployment language) and the website chat widget take only the four core languages.

## Working on a translation

- `npm run i18n:coverage -- hi` prints how much is translated per namespace. `--check` fails when a string of the part 1 or part 2 list (`PART1_HI`, `PART2_HI` in `src/lib/i18n/coverage.ts`) is missing, a key does not exist in English, or `hi.json` translates a key of `HI_KEEP_ENGLISH`.
- `HI_KEEP_ENGLISH` lists text that is sent to customers or saved (starter flows, notices, default button labels). Leave those keys out of `hi.json`: they fall back to English. When you add a string that a screen stores or sends, add its key there. The strict parity planned for v1.1-o must exempt these keys or copy the English text.
- When you add English keys to a screen Hindi already covers, add the Hindi too. The tests only enforce 95% of part 1 and 97% of part 2 until Hindi is complete (v1.1-o).
- Follow the glossary: [hi-glossary.md](hi-glossary.md).

## Adding a language

1. Its code must be in `ALL_LOCALES`. A new code also needs a migration that widens `accounts_default_language_check` and `member_preferences_language_check`, its direction and font in `LOCALE_META`, and its name under `SettingsRedesign.languages` in every messages file.
2. Add `messages/<code>.json`. It may start partial.
3. Add the code to `SHIPPED_EXTRA_LOCALES` in `src/lib/i18n/locales.ts` and the import to `CATALOGUES` in `src/lib/i18n/email-locale.ts`.
4. Load its font in `src/app/layout.tsx` with a `:root:lang(<code>)` rule in `src/app/globals.css` when Inter lacks the script.
5. Set `APP_EXTRA_LOCALES` on the web and worker services after a native review.
