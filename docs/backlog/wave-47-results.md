# Wave 47 results

Three batches: v3.0-f, v3.1-a and v3.1-d. All are off by default. Eleven additive migrations, `20270321100000` to `20270321300400`. They must finish before web and worker deploy: campaign sending and the hourly export sweep read the new columns and table with the switches on or off.

## What each batch gives

- **v3.0-f, chat export.** Export chat opens a window where agents and above save a chat as CSV, Excel or plain text, for the whole chat or chosen days. Photos and files can go in a zip, and a sign-in link can be emailed to the member's own verified address. Prepared files last 24 hours and only the member who asked can download them.
- **v3.1-a, safer personalised campaigns.** Each per-person variable of a WhatsApp campaign can have a fallback text. Where a value is still missing, the member chooses to skip those people (the default) or send it empty. A CSV column can give each person their own picture, video or document. Every link is checked before the first message; a person with an unusable link is skipped with a reason and never gets another person's file.
- **v3.1-d, tidy templates.** Owners and admins can tick up to 100 templates and archive them, delete them (at Meta too) or limit them to teams, and see first what uses each one. A template used by a scheduled, running or paused campaign cannot be deleted. The template library also comes in Hindi, and login-code templates can fill the code into the business's own Android app.

## Switches

Each must be exactly `true`; unset means off.

| Switch | Where | What it does |
| --- | --- | --- |
| `CHAT_EXPORT_V2_ENABLED` | worker first, then web | the export window, prepared files, emailed link |
| `CAMPAIGN_FALLBACK_VALUES_ENABLED` | web and worker, after both run this release | fallback texts and the missing-value choice |
| `CAMPAIGN_MEDIA_PER_PERSON_ENABLED` | web and worker, after both run this release | a picture or file per person |
| `TEMPLATE_ORGANISE_ENABLED` | worker first, then web | archive, bulk delete, team limits, Hindi library |
| `TEMPLATE_ONE_TAP_ENABLED` | worker first, then web | one-tap login codes on Android |

## Live at merge, without a switch

- The Hindi stop text `प्रमोशन बंद करें` is a built-in opt-out word on WhatsApp and Instagram: a customer who sends exactly that is opted out. Members see it in the lists of built-in words: the opt-out hint in Automation > Basics and "Always included" under the consent keywords in Settings.
- Chat and campaign pages read the templates of sent messages through `GET /api/whatsapp/templates/sent`.
- The store rule, follow-up and order confirmation editors keep a saved template that is not in the list.
- In the store rule and follow-up editors, setting the template back to "Choose template" removes its variable rows, as before this wave.
- Export chat makes one extra request, which answers 404, and then downloads the same CSV.
- The worker looks once an hour for export files past their time, and erasing a contact also looks for prepared exports of its chats. There are none until the switch has been on.
- The failures report and the combined campaign report show no code for our own skips (negative codes), only the reason.

## What the owner must do or decide

1. **Hindi review:** have a native speaker read `src/lib/whatsapp/template-library-hi.json` before `TEMPLATE_ORGANISE_ENABLED`. If the stop button's wording changes, change `src/lib/contacts/consent.ts` too; a test fails if they differ.
2. **Chat export:** keep `HIDE_MESSAGE_ENABLED` and `WHATSAPP_CALLING_ENABLED` equal on web and worker. The email link needs `SMTP_URL`, `AUTH_EMAIL_FROM` and `APP_URL` on both. After turning it on, test one zip with an emailed link in an internal workspace: real S3 multipart upload and real SMTP were not tested.
3. **Campaigns:** turn the two switches on only when web and worker both show SUCCESS on this release; an older worker would send the template's sample header to everyone. First do the two checks in `docs/deployment/railway.md`, "Safer personalised campaigns".
4. **One-tap codes:** before the switch, create one one-tap template on a real WhatsApp Business account, run Sync from Meta and check it is still an authentication template with its apps.

## Known limits

- **v3.0-f:** an agent may have to export again after a message is hidden, although the file was clean. Deleting a contact or chat without erasure blocks the download at once, but the file stays until its 24 hours are over. The emailed link shows a plain 401 to someone not signed in. Expired and failed rows (ids and counts only) stay until the workspace is deleted. A chat with more than 5,000 calls in the range lists the newest 5,000 without saying so. If a file is missing in storage, the audit log still shows a download.
- **v3.1-a:** links that do not answer delay the whole campaign by about three minutes, longer when many time out (each gets four tries of up to 5 seconds, four links at a time); after that only those people are failed, and "Retry failed" can take them. A host that keeps answering 401 or 403 to our check stays refused, even if Meta could open the file. With the fallback switch on, a request without a choice (an old browser tab) skips people with a missing value. If a template's header type changes between scheduling and start, links are checked against the old type. The new wizard controls were not checked in a real browser.
- **v3.1-d:** an API campaign never ends, so it is listed before a delete but does not block it; settings that use a template, and paused or switched-off flows, automations and sequences, are also only listed; draft campaigns are not listed, because a draft sends nothing. Deleting the last team a template is limited to opens it to everyone; the question says how many. The delete at Meta was tested only with Meta faked. The checkout template picker shows blank when its saved template is archived, but keeps it. A chat asks for at most 100 different template names at a time. The browser suite now runs with `TEMPLATE_ORGANISE_ENABLED` on.

## Combining the batches

Conflicts were only in lists both sides added to (translations, job types and lanes, Prisma schema, checksums, docs); both sides were kept. No SQL function or check is redefined by two batches, and no migration was renamed.
