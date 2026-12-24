# Settings redesign plan

Started 24 December 2026. Covers everything under `/settings`. UI only: no server, database or permission change.

## What was clumsy

1. A 260px side list of 33 rows in ten colours, with no group names, that did not touch the edge of the window.
2. Changing section waited for the server.
3. Two or three page titles with arrows on one page (Integrations, Payment providers), and none on Website chat.
4. Labels sat low beside their control when a row had no help text.
5. Five ways of saving: a bar, a button in the header, a button in a row, a button under a form, and at once.
6. Integrations and Payment providers opened every form at the same time (5,600px of page).
7. Rare things (a second workspace, a test email) stood open among everyday ones.
8. Pages with one field (Currency) or one button (Media library).
9. Machine words in the Audit log ("Ai master switch", "On: false").

## The one pattern

- **Side list**: the same list as Contacts, Ads and Automation. 200px open, 44px folded, flush to the edge. Search on top, group names in plain words, grey icons, blue only for the open section. (macOS 27 colours its side list icons again; the brief and the rest of Bodhinox use grey, so Settings does too.) Phones keep the iPhone list.
- **Page**: one title. Back and forward arrows beside it.
- **Groups**: a small heading, then one rounded group of rows. Title and short help on the left, one control on the right, both centred.
- **Many things on one page**: a list with a status on each row; a row opens its own page (`&app=`).
- **Saving**: a switch or a choice saves at once. Anything typed waits for the one Save bar at the bottom, which saves everything changed on the page. A form with keys or passwords keeps its own Connect button. Two exceptions: on General and Your profile, choices wait for the bar too, because they are saved together with the typed fields beside them.
- **Rare things**: behind one "Advanced" row. It opens by itself when a link or the search points inside it.
- **Destructive things**: last on the page.

Not changed: every `?tab=` link, every element id that links and tests use, who may see what, and what each save sends.

## Order of work

1. Side list, search, title, rows, Save bar, Advanced row.
2. You and Workspace: profile, security, notifications, privacy, General (with Currency), Team.
3. Billing (Plan, with Invoices and Billing details opened from it), Audit log, Media library.
4. Channels and Inbox: WhatsApp, Instagram, Website chat, Working hours, Chat assignment, Quick replies, Needs review.
5. AI, Integrations, Payment providers, API & webhooks, Conversion events.
6. Every pop-up, the phone view, dark mode.
7. Wording in five languages, the guides, tests.

## Checklist

A tick means: follows the pattern, and looked at in the app. Notes say what was not looked at.

### Sections

- [x] Side list, open and folded
- [x] Search and its results
- [x] Save bar
- [x] Your profile
- [x] Login & security
- [x] Privacy & access
- [x] Notifications
- [x] General, with Currency
- [x] Team (members, invitations, teams, roles)
- [x] Plan & billing
- [x] Invoices
- [x] Billing details
- [x] Audit log
- [x] Media library
- [x] WhatsApp
- [x] Instagram
- [x] Website chat
- [x] Working hours
- [x] Chat assignment
- [x] Quick replies
- [x] Needs review
- [x] AI setup
- [x] AI behaviour
- [x] AI channels
- [x] AI usage
- [x] Integrations: the list, and a page per app
- [x] Payment providers: the list, and a page per provider
- [x] API & webhooks
- [x] Conversion events
- [x] Shop (the shell only; the pages belong to the store work)

### Pop-ups

All of them were changed in code to the pattern. A tick means it was also opened in the app.

- [x] Invite member, a member's "More" menu
- [x] Delete account, delete workspace, support access
- [x] Routing rule, quick reply, team
- [x] API key, webhook, webhook log, incoming link
- [x] Workspace attribute
- [x] Tracked chat link
- [x] "More" menus, search results, the leave-without-saving alert
- [x] Business profile, with its fields; the phone now fits without scrolling
- [x] Login phone, member channels
- [x] Sessions and devices (both sign-out questions)
- [ ] Account export: its button was not on the page in the demo
- [ ] Downgrade plan, rate card (needs a plan or a charge the demo does not have)
- [x] Connect Instagram, first window
- [ ] Connect WhatsApp, embedded sign-up steps (they start a real connection)
- [x] AI knowledge (Khaga AI, Knowledge, Add)
- [x] CRM fields and sync log, WooCommerce windows (with made-up answers in the browser, nothing connected)
- [x] Conversion event menu and renaming
- [x] Media library: a file did nothing when pressed; it now opens in a new tab (the file itself could not be shown here: this laptop has no file storage)
- [ ] Profile photo menu (it opens the computer's file window)

## Choices made for you

- Icons on the phone's settings list are grey too, like the laptop's.
- Usage on Plan & billing is a plain list instead of coloured tiles. "No limit" is said once, under the list.
- The Team page has no second "Members" heading: the tab above already says it.
- "Step 1 · Connect provider" is now "Provider account".
- "AI tokens this month" is gone from AI behaviour's quality list: the budget on the same page and AI usage both show it.
- WhatsApp: when a number needs reconnecting, one message explains it and says what to do. The number's own row then shows only "Reconnect needed".
- Switching sections is now a step in the browser's history, so Back returns to the section before. Until now it left Settings.
- The buttons beside "Delete my account" read "Delete…", so the same words do not stand twice in a row.

## Round 1

Checked: every section at laptop width, every section at 320px for cut words and sideways scroll, General in dark, Hallmark's slop check on the changed files.

Found and fixed:

1. Rows, headings and hairlines started at three different distances from the edge. One now: 16px.
2. Empty cards showed as a thin line (Privacy). Gone.
3. Default language stood twice on General; its hours row repeated its own name.
4. Audit log lines began with machine prefixes ("auth", "commerce") and the word "Other".
5. A number that needs reconnecting also said "Connected".
6. "Push notifications are not set up" was said twice.
7. AI quality listed five zero rows with no replies to count.
8. Names were cut at 320px on Integrations, Chat assignment and Team. They wrap now.
9. Coloured icons remained on several pages. Grey now.

Hallmark: 56 files, 11 fails, 14 reflexes, 5 warnings. Most came from shared parts it misreads; the real one was a long dash in the currency list, now a dot.

## Round 2

Method: Impeccable's audit, polish and clarify lists read against the pages, plus a script that compares every label with its help text for repeated words. Impeccable's own detector does not start on this Windows laptop.

Found and fixed:

1. Loading rows stood loose on the page, then jumped into a card. They now load inside the card (ten pages).
2. The help button stood alone at the bottom of Plan & billing. It is in the header, as on Privacy.
3. Usage alerts and the holding message had their own Save buttons. They use the Save bar.
4. WhatsApp explained the same problem twice, with two different remedies.
5. "Knowledge indexing…" was explained twice on AI usage, and "nothing is sent until a person presses Send" twice on AI behaviour.
6. The Hindi WhatsApp warning told people to fill in a form that is not there. It now matches the other languages.
7. Website chat pointed to "Settings > Inbox", a page with another name. It says "Working hours".

8. Windows squeezed their labels beside the field. Rows in a window now stack: label, field, help.
9. The buttons of a long window (Add webhook) were far below the fold, and every window placed them differently. One footer now: always in view, at the bottom right, Cancel first.
10. The invitation, API key and shared value windows used technical words ("plaintext", "service"). Plain sentences now.
11. The Team page's tab said "Groups" and its heading "Teams". Both say "Teams", and only the tab shows it.
12. On a phone, WhatsApp's first tab (Numbers) was cut off at the left and could not be reached.
13. The back arrow left Settings instead of returning to the section before. It now steps back and forward through the sections, and asks first when there are unsaved changes. The browser's own Back does the same steps, but does not ask.
14. Meta ads still said "Connect a Meta ad account" when one was connected.
15. In five small forms Cancel stood after the main button, or had no outline.
16. Ten windows (such as Give access and Add attribute) had only the main button. They have Cancel too.
17. The PayU and WhatsApp Pay pages were blank while loading and when loading failed. They show loading rows, or a message with Retry.

Hallmark's slop check, 91 files: 12 fails, 18 reflexes, 7 warnings. All read, none changed: the dash is a time range (09:30–13:00), the focus rings come from the shared controls it does not follow, the spinners show real work, and the colours it lists are the red, amber and green of a status.

Second look: every section at 320px (nothing cut, no sideways scroll); in dark: Overview, General, Team, Plan & billing, Audit log, WhatsApp, AI behaviour, AI usage, Meta ads, API & webhooks, Notifications, Instagram, Website chat, Working hours, Chat assignment, AI setup, AI channels, Login & security, Quick replies, Payment providers and the Add attribute window.

Not looked at: Mailchimp, the CRM page and automation tools (this server does not offer them), Shipway, and most windows in dark.

### The red "1 Issue" badge

Not reproduced. It did not come back in either round, and a fresh load of Settings followed by a walk through 13 sections logged no error. The only page error seen came from the Next.js dev tools ("Router action dispatched before initialization", when a file is saved while a page is loading), so nothing was changed for it.

## Sources

Apple's guidance on [settings](https://developer.apple.com/design/human-interface-guidelines/settings), [toggles](https://developer.apple.com/design/human-interface-guidelines/toggles) and [sidebars](https://developer.apple.com/design/human-interface-guidelines/sidebars); macOS 27 notes from [MacRumors](https://www.macrumors.com/2026/06/09/macos-golden-gate-liquid-glass/), [9to5Mac](https://9to5mac.com/2026/06/09/macos-27-golden-gate-includes-these-changes-that-tahoe-critics-will-appreciate/) and [MacStories](https://www.macstories.net/stories/macos-27-the-macstories-review/2/).
