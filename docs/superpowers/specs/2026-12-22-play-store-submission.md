# Play Store submission pack: Bodhinox Connect for Android

Date: 2026-12-22. Written by Fable 5.2 for the owner. Corrected the same day: the app is now a separate Flutter app, not the website in a wrapper. That app is still a trial, so everything said here about what the app does must be checked against the version you submit.

This is a ready-to-copy pack for the Play Console forms. Google's pages were read on 2026-12-22; Google changes them, so read the linked page again on the day you submit. Nobody can promise approval or how fast it comes. This repository is public: never put the reviewer's login, passwords or keys in it. Type them only into Play Console.

Four kinds of marks are used below:
- **[owner]** only the owner can confirm this.
- **[switch]** true only if a production switch is on (`docs/release/feature-flags.md`).
- **[unverified]** Google's page did not answer it.
- **[app]** check it in the Flutter app version you submit.

## 1. Before you open the forms

| Check | Why |
|---|---|
| The app shows no Bodhinox prices, plan purchase or link to a page that sells a plan **[app]** | Google does not allow a plan to be sold in the app outside its own billing |
| `https://app.bodhinoxconnect.in/.well-known/assetlinks.json` opens | It proves that the app and the site belong together. Without it, links to the site open in the browser and not in the app |
| `WORKSPACE_PURGE_ENABLED` is `true` on the production worker **[owner]** | The deletion answers below promise that deleted workspaces are erased after 30 days. With the switch off they are only counted, never erased |
| `TERMS_VERSION` is set in production **[owner]** | It shows the "I accept the terms" box at sign-up, which Google's user content rule asks for |
| The legal name on the D-U-N-S record is the name in the privacy policy ("Bodhinox") **[owner]** | Google requires an exact match, and the store name must appear in the policy |

## 2. Store listing

Limits: app name 30 characters, short description 80, full description 4,000.

**App name (16):** Bodhinox Connect

**Short description, first choice (73):**
Shared team inbox for customer chats, contacts, campaigns and automation.

**Short description, second choice (76).** It names other companies' brands, which is a small extra risk:
Team inbox for WhatsApp and Instagram customer chats, contacts and campaigns

**Category:** Business. **Tags:** choose from Play Console's list (business, productivity, communication).

**Full description (about 1,900 characters).** Features marked **[switch]** in section 9 must be on in production, and every feature named must be in the submitted app **[app]**; otherwise remove the sentence.

```
Bodhinox Connect is a shared customer inbox and CRM for businesses. Your whole team answers customer chats from one place, on the phone and on the web, with the same account.

INBOX
• One inbox for your business's WhatsApp and Instagram conversations
• Assign chats to teammates, add internal notes, and see who is handling what
• Send photos, files, voice notes and your location
• Alerts on your phone when a customer writes

CONTACTS AND PIPELINES
• Every customer in one list, with tags, custom fields and notes
• Pipelines to follow each lead or order from first message to done
• Opt-in and opt-out status kept for every contact

CAMPAIGNS AND AUTOMATION
• Send approved message templates to a chosen audience and see the results
• Build flows and rules that reply, tag, assign and follow up for you
• Forms to collect details inside a chat

AI REPLIES
• Optional AI that drafts or sends replies from your own knowledge base
• You choose whether a person reviews each reply, and can hand any chat to a teammate

SHOP, BOOKINGS AND REPORTS
• A product catalogue, orders and payment links for your own customers
• Appointments and booking pages
• Reports on messages, team activity and campaigns

BUILT FOR TEAMS
• Roles and permissions for owners, admins, agents and viewers
• Two-step verification and an audit log
• 17 languages, light and dark mode

You need a Bodhinox Connect account to use this app. To connect WhatsApp or Instagram, your business needs its own WhatsApp Business Platform number or Instagram professional account.

Bodhinox Connect is made by Bodhinox. It is an independent product and is not affiliated with, endorsed by or sponsored by Meta, WhatsApp or Instagram. WhatsApp and Instagram are trademarks of their owners.

Privacy policy: https://app.bodhinoxconnect.in/privacy
Delete your account or data: https://app.bodhinoxconnect.in/data-deletion
```

**Words and things that must not appear** in the name, descriptions, icon, feature graphic or screenshots: "Best", "#1", "Top", "New", "Free", "Discount", any price or offer, emojis, ALL CAPS words that are not the brand, "download now" or similar, Google Play awards or rankings. No WhatsApp, Instagram or Meta name or logo in the app name, icon or feature graphic. Do not say "official". If Bodhinox holds a Meta partner status, state it only in the exact words Meta allows **[owner]**.

**Pictures**

| Asset | Exact requirement |
|---|---|
| App icon | 512 x 512 px, 32-bit PNG with alpha, at most 1024 KB. Use the Flutter app's own icon at this size, after checking it by eye **[app]** |
| Feature graphic | 1024 x 500 px, JPEG or 24-bit PNG without alpha. Logo, name and one line; no other brands |
| Phone screenshots | 2 to 8. PNG or JPEG, up to 8 MB each. Each side 320 to 3,840 px, longest side at most 2.3 times the shortest, 9:16 or 16:9 |
| Tablet screenshots | Optional (at least 4 if added) |
| Video | Not required |

**Screenshot list (6, portrait, from the demo workspace, real screens only):**
1. Inbox list with several conversations.
2. One open conversation with a photo and a voice note.
3. Contact profile with tags and notes.
4. Campaign results.
5. Flow builder or the automation list.
6. Reports.

In every screenshot: made-up names and numbers only, no price, no "Upgrade", no lock screen, no trial banner, no large Meta logo.

## 3. App access (the reviewer's login)

Google's rule: the login must work at any time, be reusable, work from any country, and must not need a code sent to a phone or email. A password that expires can cause a rejection. Instructions must be in English.

In Play Console choose "All or some functionality is restricted" and give:
- A username (email) and password for a member of the demo workspace. **Type them into Play Console only.**
- These instructions, after trying each step in the app **[app]**: "Open the app, tap Sign in, enter the email and password. No verification code is needed. The app opens the inbox. This app is the mobile client of a paid business service; plans are bought on the web and cannot be bought or changed in the app. Account deletion: Settings > Privacy & access > Delete my account."

Demo workspace checklist **[owner]**:
- [ ] The reviewer's member has role admin, signs in with a password, has two-step verification off.
- [ ] "Approve new devices" is off and there is no IP allow-list for this workspace.
- [ ] The password does not expire and the account is not used by anyone else.
- [ ] 15 to 20 made-up contacts with tags; 8 to 10 conversations containing text, a photo, a voice note and a file.
- [ ] One finished campaign, one flow, a few orders and bookings, one small knowledge base with AI replies on.
- [ ] One channel shown as connected, or a clear "sample data" note, so the inbox does not look broken.
- [ ] A plan that locks nothing. No trial banner, no failed-payment notice, no unpaid invoice.
- [ ] No real customer data anywhere.
- [ ] Keep the workspace for good: Google checks again on every update.

## 4. Data safety form

Top questions:
- Does the app collect or share any of the required user data types? **Yes.**
- Is all of the user data collected encrypted in transit? **Yes** (HTTPS only).
- Do you provide a way for users to request that their data is deleted? **Yes.** Link: `https://app.bodhinoxconnect.in/data-deletion`
- Account creation: the service lets people create an account with a username and password, and with Google sign-in **[switch: Google sign-in]**. Tick only what the app itself offers **[app]**.
- Account deletion link: `https://app.bodhinoxconnect.in/data-deletion`
- Independent security review: **No** (optional).

**Shared: "No" for every type.** The form does not count as sharing: data sent to a company that works for us under our instructions (hosting, AI, email, storage), and data sent because the user asked for it (a message sent to a customer through Meta). This holds only if processor terms exist with each provider **[owner]**.

For every "collected" row: processed ephemerally **No**.

| Category | Data type | Collected | Required or optional | Purposes |
|---|---|---|---|---|
| Personal info | Name | Yes | Required | App functionality, Account management |
| Personal info | Email address | Yes | Required | App functionality, Account management, Developer communications, Fraud prevention, security, and compliance |
| Personal info | User IDs | Yes | Required | App functionality, Account management |
| Personal info | Phone number | Yes (the business's customers) | Optional | App functionality |
| Personal info | Address | Yes (delivery and billing addresses) | Optional | App functionality |
| Personal info | Other info (notes, custom fields) | Yes | Optional | App functionality |
| Financial info | Purchase history (the workspace's orders, plan invoices) | Yes | Optional | App functionality |
| Financial info | User payment info (card, UPI) | **No**: entered with the payment provider, not stored by us | | |
| Location | Approximate and Precise location | Yes, only when a member sends a location in a chat | Optional | App functionality |
| Messages | Other in-app messages (customer chats, notes, AI replies) | Yes | Required | App functionality |
| Photos and videos | Photos, Videos | Yes | Optional | App functionality |
| Audio files | Voice or sound recordings (voice notes; call recordings **[switch]**) | Yes | Optional | App functionality |
| Files and docs | Files and docs | Yes | Optional | App functionality |
| Contacts | Contacts (the business's own customer list, typed in or imported; the phone's address book is not read) | Yes | Optional | App functionality |
| App activity | App interactions (audit log, sign-ins) | Yes | Required | App functionality, Fraud prevention, security, and compliance |
| App activity | Other user-generated content (campaigns, templates, flows, knowledge base) | Yes | Optional | App functionality |
| App info and performance | Crash logs, Diagnostics | Yes **[switch: error tracking]**, otherwise No | Required | Analytics |
| Device or other IDs | Device or other IDs (the alert address for this device, browser type, IP address in security records) | Yes | Optional | App functionality, Fraud prevention, security, and compliance |

Not collected: health and fitness, calendar, web browsing history, SMS or MMS, emails, installed apps, music files, race, beliefs, sexual orientation, credit score.

The table is filled on the careful side, as if the app collects everything the website does. Before submitting, compare it with what the app and every package in it really collect (for example alerts and crash reports) **[app]**.

## 5. Declarations in Play Console

| Form | Answer | Note |
|---|---|---|
| Privacy policy | `https://app.bodhinoxconnect.in/privacy` | It names the app and "Bodhinox", has a contact, the data kinds, who receives data, retention and deletion |
| Ads | No, the app has no ads | No ad or tracking code was found in the website. Check the app's packages too **[app]** |
| Target audience and content | 18 and over only | The terms require users to be 18 or older. Minors will not find the app |
| Financial features | Required from every app. Expected: "My app doesn't provide any financial features" **[owner]** | Read Google's list once. The app is not a bank, lender, wallet or investment app. Businesses send payment links to their own customers through their own payment provider; Google's page does not speak about that **[unverified]** |
| Health apps | Required from every app. "My app doesn't provide any health features" | |
| Government apps | No | |
| News apps | No | Google's page for this did not open **[unverified]** |
| Sensitive permissions (SMS, call log, photos and videos, location, foreground service) | Depends on the app **[app]** | Read the permissions in the finished app's merged Android manifest. Photos, location, microphone, camera and calls may each add one; packages can add more |
| Data safety | Section 4 | |
| App access | Section 3 | |
| Content rating | Section 6 | |

## 6. Content rating questionnaire

Category: a utility, productivity or communication app (not a game, not a social network). Answer truthfully; these are the facts to answer from. The exact questions were not on the page that was read **[unverified]**.

- Users can exchange messages and files with other people (the business's customers and teammates): **yes**.
- Users can share their location with others: **yes**, when a member chooses to send one.
- Users can buy digital goods in the app: **no**.
- Violence, sexual content, gambling, drugs, strong language made by the developer: **none**. Content comes from the business and its customers.
- Unrestricted web access: **no**, as long as the app has no general browser and other links open in the phone's browser **[app]**.
- Moderation facts, if asked: members can block a contact and mark a chat as spam; the terms forbid unlawful and abusive content; on the web, Settings > Privacy & access has "Report a problem or abuse"; the app needs the same link **[app]**.

## 7. Payments: what to say if Google asks

- The app must be "consumption-only" **[app]**: people sign in and use a plan bought on the web. Nothing can be bought, upgraded or priced in the app, and no link leads to a page that sells a plan.
- Payments between a business and its own customers (orders, bookings, payment links) are for physical goods and services, which must not use Google Play billing.
- One known grey area: a business that sells a digital download through its shop. Buyers do not use this app **[unverified]**.

## 8. Timing and account facts

- Organisation account: needs a D-U-N-S number (free, up to 30 days), an official identity document, an official organisation document, a verified website, phone and email. One-time fee US$25, not refunded if the information is found invalid. Whether a proprietorship (Udyam registration) qualifies is not stated by Google: **confirm before paying** **[owner] [unverified]**.
- Public on the store: legal name, address, D-U-N-S number, developer email and phone.
- The 12-tester, 14-day test is written for personal accounts. Google's page does not say that organisations are free of it **[unverified]**.
- Review: Google says some accounts take "up to seven days or longer". Allow one to two weeks. A first release cannot use managed publishing.
- New apps are enrolled in Play App Signing. Copy the "App signing key" SHA-256 from Play Console and add it to `public/.well-known/assetlinks.json`, beside the upload key's. It goes live when merged to `main`.
- The package name `in.bodhinoxconnect.app` can never be changed or reused. The version code must go up with every upload.

## 9. Features named in the description, checked in the website's code

This shows that the service has them, not that the Flutter app does **[app]**.

- No switch needed: WhatsApp inbox, assignment and notes (`src/app/(dashboard)/inbox`); photos, files, voice notes, location (`src/components/inbox/message-composer.tsx`, `location-dialog.tsx`); contacts, tags, opt-in status, pipelines (`contacts`, `pipelines`); campaigns and templates (`broadcasts`, `templates`); flows, rules, forms (`flows`, `automations`, `forms`); shop, orders, payment links (`commerce`); appointments (`appointments`); reports (`analytics`, `reports`); four roles (`src/lib/auth/roles.ts`), two-step verification, audit log; 17 languages (`messages/`).
- Needs a switch **[owner]**: Instagram conversations (`INSTAGRAM_ENABLED`); AI replies (`AI_ENABLED`, allowed by default); phone alerts: the website's browser alerts do not reach a Flutter app, so the app needs its own **[app]**.
- Left out on purpose because they are off by default: calls, call recording, website chat, AI voice replies. Add a line only for those that are on in production.

## 10. Sources

All under `https://support.google.com/googleplay/android-developer/answer/` followed by the number.

- Payments: `9858738`, `10281818` (consumption-only). Spam and web views: `9899034`. Minimum functionality: `9898783`.
- Data safety: `10787469`. User data and privacy policy: `10144311`. Account deletion: `13327111`.
- AI-generated content: `13985936`. User-generated content: `9876937`. App access: `15748846`.
- Listing: assets `9866151`, metadata `9898842`, text limits `9859152`, impersonation `9888374`, trademarks `9888072`.
- Account: `13628312`, `10841920`. Testing rule: `14151465`. Review time: `9859751`. App signing: `9842756`. Target level: `11926878`.
- Declarations: financial `13849271`, health `14738291`, target audience `9867159`.

## 11. Not verified

- Production switches and settings (purge, terms version, error tracking, call recording, Instagram, Google sign-in).
- Whether processor terms are signed with each provider.
- Whether an organisation account must run the 12-tester test, and whether a proprietorship can be an organisation account.
- The content rating questions, the news and government declaration page, and the length limit of the app access instructions.
- Everything marked **[app]**: the Flutter app was not finished when this was written.
- The Data safety page was read in full only for its first part; the list of data types and purposes above comes from that part.
