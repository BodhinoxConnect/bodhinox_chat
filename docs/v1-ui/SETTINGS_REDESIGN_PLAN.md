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
- **Saving**: a switch or a choice saves at once. Anything typed waits for the one Save bar at the bottom, which saves everything changed on the page. A form with keys or passwords keeps its own Connect button.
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

- [ ] Side list, open and folded
- [ ] Search and its results
- [ ] Save bar
- [ ] Your profile
- [ ] Login & security
- [ ] Privacy & access
- [ ] Notifications
- [ ] General, with Currency
- [ ] Team (members, invitations, teams, roles)
- [ ] Plan & billing
- [ ] Invoices
- [ ] Billing details
- [ ] Audit log
- [ ] Media library
- [ ] WhatsApp
- [ ] Instagram
- [ ] Website chat
- [ ] Working hours
- [ ] Chat assignment
- [ ] Quick replies
- [ ] Needs review
- [ ] AI setup
- [ ] AI behaviour
- [ ] AI channels
- [ ] AI usage
- [ ] Integrations: the list, and a page per app
- [ ] Payment providers: the list, and a page per provider
- [ ] API & webhooks
- [ ] Conversion events
- [ ] Shop (the shell only; the pages belong to the store work)

### Pop-ups

- [ ] Profile photo menu
- [ ] Login phone, member channels, invite member
- [ ] Sessions and devices
- [ ] Account export, delete workspace, support access
- [ ] Downgrade plan, rate card
- [ ] Media files
- [ ] Connect WhatsApp, embedded sign-up steps, business profile, chat links
- [ ] Connect Instagram
- [ ] Routing rule, quick reply, team
- [ ] AI knowledge
- [ ] CRM fields and sync log, WooCommerce
- [ ] API key, webhook, webhook log, incoming link
- [ ] Workspace attribute, conversion event
- [ ] "More" menus and confirmation alerts

## Sources

Apple's guidance on [settings](https://developer.apple.com/design/human-interface-guidelines/settings), [toggles](https://developer.apple.com/design/human-interface-guidelines/toggles) and [sidebars](https://developer.apple.com/design/human-interface-guidelines/sidebars); macOS 27 notes from [MacRumors](https://www.macrumors.com/2026/06/09/macos-golden-gate-liquid-glass/), [9to5Mac](https://9to5mac.com/2026/06/09/macos-27-golden-gate-includes-these-changes-that-tahoe-critics-will-appreciate/) and [MacStories](https://www.macstories.net/stories/macos-27-the-macstories-review/2/).
