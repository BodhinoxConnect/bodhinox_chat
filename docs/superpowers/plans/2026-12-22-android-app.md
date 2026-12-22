# Android app in the Play Store (batch v2.2-a, wave 37)

Date: 2026-12-22. Design: Fable 5.2. Build: Opus 5.5. Approved by the owner on 2026-12-22; the open questions in section 14 are still to be answered.
Agreed design: `docs/superpowers/specs/2026-12-22-phone-apps-design.md`.
Branch: `feat/android-app`, from `origin/main` at `7c4d6f24` (wave 32 merged; no open pull requests on 2026-12-22).

## Read this first

Nothing found blocks the agreed design (a Trusted Web Activity built with Bubblewrap). Four points change the work or its risk:

1. **Google's payments rule covers this product, and there is no exemption for business software.** The policy names "cloud software and services (such as ... business productivity software ...)". The app is allowed as a "consumption-only" app: people sign in and use what was paid for elsewhere, and nothing can be bought in the app. So hiding every way to buy is required, not optional. The agreed design did not list it.
2. **The whole website is inside the app, not only the inbox.** The Android shell claims every link on `app.bodhinoxconnect.in`. A link to `/pricing` or `/settings?tab=plan` in an email or a chat opens inside the app. Hiding must work on any page, including pages the server renders (`/pricing`, the landing page).
3. **The web page cannot ask Android "am I inside the store app?".** It can only read two hints on each launch: the referrer `android-app://in.bodhinoxconnect.app`, and a parameter on the start address. The app shares cookies and storage with Chrome on the same phone, so the answer must be remembered per tab, never in a cookie. Whether the referrer is present on every way of opening the app (icon, alert, link from another app) is not confirmed on an official page. Task 5 checks it on a real phone before the hiding is relied on, and names the fallback.
4. **New apps must target Android 16 (API level 36).** Bubblewrap's current template on GitHub sets 36. The published 1.28.1 package (2026-12-01) was not opened to confirm; task 4 checks the generated project.

## Decided and changed while building (2026-12-22)

These replace the matching points below.

- **Detection.** Checked in an Android 16 emulator with Chrome 133: the referrer is there for the icon, a shortcut, a link from another app and a link opened while the app runs. A link that opens a new tab inside the app (the "?" help links) has neither the referrer nor the tab's memory, so the third rule of section 1 (Android and standalone) is in. Open question 3 is answered yes. Still to check on a real phone: an alert tapped with the app closed.
- **Wording.** Open question 4 is answered yes: messages that ask to upgrade get neutral wording in the app (`src/lib/pwa/store-app-wording.ts`), with a test that fails when a new one is added without it.
- **Not needed:** the `installState()` and `PwaClient` changes (the app always reports standalone, so nothing offers to install) and a per-component hook in the lock and the meters.
- **Phone alerts** carry only a general line or a chat message, never billing text.
- **Android Studio** is used to open and run the project, beside Bubblewrap.

## Goal

A member installs "Bodhinox Connect" from Google Play, signs in, and uses the same inbox as on the web, full screen, with alerts. Passing Play review is the finish line.

## What the user sees

- An app icon. Opening it shows a short splash, then the inbox, with no browser bar.
- Sign-in, two-step codes, Google sign-in, alerts, photos, files, voice notes and calls work as in Chrome on the phone.
- No install banner and no "Install the app" button.
- No prices, no plan picker, no checkout, no "Upgrade" or "See plans" links.
- A locked feature shows the lock, the feature's name and one neutral sentence. See "What a locked feature shows".
- Settings → Plan & usage shows the current plan, what it includes and the usage meters, then one sentence that plans and billing cannot be changed in the Android app.

## Scope

In scope:
- The Android shell project in `integrations/android/`.
- `/.well-known/assetlinks.json`.
- A "running in the store app" check in the web app, used only to hide things.
- Hiding install prompts and every way to buy or upgrade a Bodhinox plan.
- A runbook, `.gitignore` entries, tests, and the Play Console steps for the owner.

Cut:
- Offline mode beyond the existing "You are offline" page. Widgets. Share-to-app. Native alerts (the web alerts are used).
- Selling plans through Google Play billing.
- A tablet or Chromebook layout. The iPhone app (batch v2.2-b).
- Changing notification or error wording written by the server (see "Accepted leftovers").

## 1. Knowing the page runs inside the store app

### The rule

A page is "in the store app" when either is true on the first load of a tab:

- `document.referrer` starts with `android-app://in.bodhinoxconnect.app`, or
- the address has `source=twa` and the browser says it is Android. The shell's start address is `/inbox?source=twa`.

The result is saved in `sessionStorage` under `bodhinox:store-app` and read from there on later loads. A small script in the root layout's `<head>` runs before the first paint and sets `data-store-app="1"` on `<html>`. It sits beside the existing theme boot script, which already uses the same technique.

### Why each choice

| Question | Answer |
|---|---|
| Why not a cookie or `localStorage`? | A Trusted Web Activity is a Chrome tab. Cookies and `localStorage` are shared with Chrome on the same phone, so the flag would also hide billing in the normal browser. `sessionStorage` belongs to one tab. |
| Persistence | The flag lasts as long as the tab. A reload keeps it. Android closing and reopening the app is a new launch, which carries the referrer again. |
| Sign-out, sign-in, Google sign-in | These stay in the same tab, so the flag stays. The boot script is in the root layout, so it also runs on `/login`, which is where a signed-out launch lands after the redirect drops the `source` parameter. |
| Several tabs | The shell has one tab. A link that opens a new window may start without the flag; it is checked in the phone test. In-app navigation does not open new windows for plan links. |
| Pages rendered by the server | The server never knows. It renders the normal page; CSS that keys on `html[data-store-app]` hides the marked parts before the first paint, so nothing flashes. |
| Someone fakes it | Anyone can add `?source=twa` or set the storage key. The only effect is that purchase buttons are hidden in their own tab. |

### Not a security control

The check only hides buttons. The billing routes (`/api/billing/*`) are unchanged and keep their own role, session and CSRF checks. No route trusts the flag, and nothing is unlocked by it.

### Fallback if the referrer is missing on some launches

Task 5 logs `document.referrer` for four launches on a real phone: the icon, a home-screen shortcut, an alert tapped while the app is closed, and a link tapped in another app. If any of them lacks the referrer, add a third rule: Android plus `display-mode: standalone`. Cost: the home-screen web app installed from Chrome on Android would also lose plan buying, and those members would pay from a browser tab. This is an owner decision (open question 3).

### Code

- `src/lib/pwa/store-app.ts` (new): the package name, the storage key, the pure function `isStoreAppLaunch({ referrer, search, userAgent })`, and the boot script string built from the same constants.
- `src/components/pwa/use-store-app.ts` (new): `useStoreApp()` reads `document.documentElement.dataset.storeApp` through `useSyncExternalStore`, and returns `false` on the server.
- `src/app/layout.tsx`: add the boot script. `<html>` already has `suppressHydrationWarning`.
- `src/app/globals.css`: the hiding rules in section 3.

## 2. `assetlinks.json`

- **A file, not a route:** `public/.well-known/assetlinks.json`, as the agreed design says. The content is fixed and public. Next.js serves `.json` from `public/` as `application/json` with status 200 and no redirect, which is what Google requires. The Dockerfile already copies `public/`.
- **Proxy:** `src/proxy.ts` runs for this path and returns early, because it is not a protected page, a sign-in page or an API path. No session is read and no exemption is needed. An end-to-end test proves it: 200, `application/json`, no `Set-Cookie`, same answer with and without a session cookie.
- **Shop domains:** a customer's own shop address is handled before that and never serves the app's files. No change.
- **Staging** serves the same file. That is harmless: fingerprints are public and no shell points at staging.
- **Content:** one statement, relation `delegate_permission/common.handle_all_urls`, namespace `android_app`, package `in.bodhinoxconnect.app`, and `sha256_cert_fingerprints` with two entries.

The two fingerprints, in the order they become available:

| # | Fingerprint | When it exists | Needed for |
|---|---|---|---|
| 1 | Upload key | After `bubblewrap init` creates the keystore (task 4) | The app built on the laptop and installed by cable |
| 2 | Play app signing key | After the first upload to Play Console, on the App integrity page (task 9) | Everyone who installs from Google Play |

Both stay in the file for good. Without number 2, people who install from the store see a browser bar. Number 2 goes in with a second small pull request. A fingerprint is not a secret.

Check after each deploy: the file opens at `https://app.bodhinoxconnect.in/.well-known/assetlinks.json`; on the phone, `adb shell pm get-app-links in.bodhinoxconnect.app` shows the host as verified. Android 15 and later may take days to notice a changed file, so reinstall the app to force a fresh check.

## 3. Hiding install prompts and plan buying

### Install prompts

A verified Trusted Web Activity reports `display-mode: standalone`, so `install-state.ts` already answers `installed`: no banner, and the Settings row shows a tick. Two additions make it certain:

- `installState()` gets a `storeApp` input and answers `unavailable` when it is true, so the Settings row disappears.
- `PwaClient` does not render the banner when `useStoreApp()` is true. This also covers the time before the asset links are verified.

### Plan buying: the mechanism

Three small tools, used together:

1. **One CSS rule for links.** `html[data-store-app] a[href^="/settings?tab=plan"]:not([data-store-keep])` and `a[href="/pricing"]` get `display: none`. Every "See plans", "Upgrade" and "Choose a plan" link in the app is an `<a>` with exactly that address, so one rule hides all of them, and any added later.
2. **Two attributes for blocks.** `[data-store-hide]` is hidden in the store app. `[data-store-only]` is hidden everywhere else. They work on server-rendered pages.
3. **The hook, where a component must not even load.** `useStoreApp()` in the settings page, the lock, the trial line and the checkout.

### Every purchase surface (complete list at `7c4d6f24`)

A. Screens where a plan is bought or priced: 2

| Surface | File | In the store app |
|---|---|---|
| Billing section: subscription card (pay, cancel, resume), plan picker, Razorpay checkout, add-ons, downgrade dialog, billing profile, invoices, pay link | `src/components/settings/billing/*` through `src/app/(dashboard)/settings/page.tsx` | Not mounted. One sentence in its place. |
| `/pricing` | `src/app/(marketing)/pricing/page.tsx` | Prices, comparison and buttons wrapped in `data-store-hide`; a `data-store-only` sentence shows instead. |

B. Links to those screens: 14 link sites in 12 files, all hidden by the CSS rule

| File | Sites |
|---|---|
| `src/components/billing/feature-locked.tsx` ("See plans"; shown at 7 places: appointments, the app shell twice, Settings API, audit log, ads, online shop) | 1 |
| `src/components/ui/upgrade-badge.tsx` (`UpgradeBadge`; shown at 5 places: campaigns, contacts export, campaign schedule, member channels, workspace attributes) | 1 |
| `src/components/channels/channel-gate.tsx` | 1 |
| `src/components/ai/channels/where-ai-answers.tsx` | 2 |
| `src/components/ai/knowledge/knowledge-panel.tsx` | 1 |
| `src/components/dashboard/channel-picker-card.tsx` | 1 |
| `src/components/settings/channels-card.tsx` | 1 |
| `src/components/settings/webchat/webchat-section.tsx` | 1 |
| `src/components/settings/billing/trial-notice.tsx` (`TrialBanner`, on every page for owners and admins) | 1 |
| `src/components/automation/health/finding-text.ts` (`open_billing`, rendered by `health-panel.tsx`) | 1 |
| `src/app/(marketing)/shell.tsx` (`/pricing` in header and footer) | 2 |
| `src/app/(marketing)/landing.tsx` (`/pricing` button) | 1 |

C. "Upgrade" pills that are not links: 4 sites

`UpgradePill` in `sidebar.tsx`, `section-tabs.tsx` and `page-search.tsx`, and the add-channel pill in `sidebar.tsx`. All carry `data-nav-upgrade`; one more CSS rule hides that attribute. The row itself stays and opens the locked page.

D. Text that asks to upgrade, without a link: 4 changed

| Text | File | In the store app |
|---|---|---|
| Lock body, lock notice body, "ask your admin to upgrade" | `feature-locked.tsx` | Replaced by the neutral sentence |
| Trial ended, trial paused, "add a payment method to extend" | `trial-notice.tsx` | Neutral trial sentences; the extension sentence is left out |
| "Choose or change your plan under Billing below" | `plan-panel.tsx` | Not shown |
| "Limit reached. Upgrade or buy an add-on for more." | `usage-meters.tsx` | Wrapped in `data-store-hide` |

E. Sent by the server: 4 sources

| Source | File | In the store app |
|---|---|---|
| Billing notifications in the bell list (trial ending, payment failed, usage warnings) | `billing-notify.ts`, `usage-alerts.ts`, `usage-alert-settings.ts` | Still listed. They open Plan & usage, which is read-only there. |
| Billing emails with a link to `/settings?tab=plan` | `billing-notify.ts` (`sendBillingEmail`) | The link opens inside the app, on the read-only page. |

F. Belt and braces: `openCheckout()` in `razorpay-checkout.ts` returns `dismissed` without loading Razorpay when the page is in the store app.

Total: 2 screens, 14 link sites, 4 pills, 4 texts, 4 server sources. That is 28 surfaces in 22 files.

### Accepted leftovers

About 25 other sentences mention upgrading with no link and no price. They are error messages and hints, for example "Your plan doesn't include Instagram. Upgrade to turn it on." and the text of the billing notifications. They stay as they are. Google's help page says a consumption-only app may give information about buying elsewhere without a direct link (source 2 below). If the owner wants none of this wording in the app, it is a second pass over `messages/*.json` (open question 4).

### What a locked feature shows

Title, unchanged: "{feature} is not in your plan". Then "Included in {plan} and above." when known. Then the new sentence: "Not included in your current plan." No button, no link, no price, and the same for every role. Data the workspace already has stays visible, as today.

### New wording (4 strings, all 17 language files, by targeted insertion)

| Key | English |
|---|---|
| `Plan.storeAppLocked` | Not included in your current plan. |
| `Billing.storeApp.note` | Plans and billing cannot be changed in the Android app. |
| `Billing.trial.endedStoreApp` | Your {plan} trial has ended. |
| `Billing.trial.pausedStoreApp` | Your {plan} trial has ended. Sending is paused. |

### Customers' own shop payments are separate and stay

These are payments for goods and services between a business and its own buyers. Google's policy says its billing must not be used for physical goods and services. Nothing here is hidden or changed:

- Settings → Integrations → Payments (the business's own Razorpay, PayU and WhatsApp Pay keys).
- Payment links sent from the inbox, payment nodes in flows, orders, refunds and reconciliation.
- Public shop, checkout and booking pages (`/s/…`, `/shop/…`, `/book/…`).

One thing to know: a shop that sells a digital product ("downloadDigital" exists in the catalogue) and whose buyer pays on a page opened inside this app is a grey area. Buyers do not normally have the staff app, so it is noted as a risk only.

## 4. How each part of the web app behaves in the shell

| Area | Behaviour and what to do |
|---|---|
| Alerts | `enableNotifications: true` in `twa-manifest.json`. Chrome then hands the site's alerts to the app (Bubblewrap adds its `DelegationService`), so they appear under the app's name with the app's settings. `public/sw.js` and `enablePush()` are unchanged. |
| Android 13+ permission | When the page calls `Notification.requestPermission()`, Chrome asks the app to show Android's own "Allow notifications?" dialog (Bubblewrap adds the request activity when notifications are enabled). The existing "turn on alerts" switch in Settings triggers it. To confirm on the phone. |
| Alert icon | Android draws the small status-bar icon in one colour. Add `public/brand/pwa/icon-monochrome-512.png` (white mark, transparent background) and name it in `twa-manifest.json` as `monochromeIconUrl`. The large picture in the alert stays the one `sw.js` sets. |
| File upload | The normal file inputs open Android's picker through Chrome. No change. |
| Camera and microphone | Chrome asks for the site permission, and Android asks once for Chrome itself. The shell needs no permission of its own. Voice notes (`message-composer.tsx`) and calls use `getUserMedia`. |
| Calls | WebRTC runs in Chrome as on the web. To test: an incoming and an outgoing call, the screen locked during a call, and the app in the background. |
| Google sign-in | A full-page redirect to Google and back to `/auth/callback`. A thin browser bar shows while on Google's pages, then goes away. The flag survives, because it is the same tab. |
| Links that leave the site | Any other address (Razorpay or Meta pages, `wa.me`, shop domains, the marketing site) opens in the same window with a browser bar and a close button. `wa.me` opens WhatsApp if it is installed. Nothing to build. Shop domains are not added as trusted origins. |
| Meta sign-up window | Connecting WhatsApp or Instagram opens Facebook's popup. Popups work in Chrome; to test on the phone. If it fails, connecting a channel is a desktop task and the runbook says so. |
| Back button | Android's back goes one page back in the app's history, and leaves the app from the first page. No change. |
| Offline | The existing "You are offline" page from `sw.js` (it needs `PWA_INSTALL_ENABLED` on, as now). A first launch with no connection shows Chrome's own error page. Accepted. |
| Deep links | The shell claims `https://app.bodhinoxconnect.in/*`. Links to the app from email or chat open in the app, including a customer's public shop or booking page when a member taps one. Accepted. |
| Splash and theme | Background and theme colour `#f8f7f4` to match the web manifest; navigation bar the same; icon from `/brand/pwa/icon-512.png`, maskable icon from `/brand/pwa/icon-maskable-512.png`; fade-out 300 ms. Dark mode keeps the light splash. |
| Shortcuts | Bubblewrap copies the three manifest shortcuts (Inbox, Contacts, Notifications). The Inbox shortcut's address gets `source=twa` too. |
| Name | Launcher name "Bodhinox"; full name "Bodhinox Connect". |
| No Chrome on the phone | The shell uses the default browser if it supports Trusted Web Activities, else a Chrome custom tab. `fallbackType` stays `customtabs`, never `webview`: a web view would not share the sign-in or alerts. |
| Versions | `appVersion` "1.0.0", `appVersionCode` 1. The code goes up by one for every upload. Screen changes need no upload; only a change to the shell does. |
| Target level | `targetSdkVersion` 36 (required today). `minSdkVersion` 24 (Bubblewrap's default, Android 7). Google raises the target every year around 31 August; that means `bubblewrap update`, a rebuild and an upload once a year. |

## 5. Signing keys

- **Two keys.** The upload key is made on the laptop by `bubblewrap init`. The app signing key is made and held by Google (Play App Signing, which new apps use).
- **Where the upload key lives:** a `keys` folder outside every git folder, never inside the repo or a worktree. File `bodhinox-upload.keystore`, alias `upload`. The two passwords live only in the owner's password manager.
- **Backup:** one copy of the keystore file in the password manager or on an encrypted drive. Not in cloud storage that syncs the project folder.
- **If it is lost:** nothing is lost for users. The owner asks Google in Play Console for an upload key reset, which takes some days, and no update can be uploaded meanwhile. The new upload fingerprint then replaces the old one in `assetlinks.json`.
- **If it leaks:** the same reset. A leaked upload key alone cannot publish an update without access to the Play Console account.
- **The package name `in.bodhinoxconnect.app` is permanent** once published.
- **`.gitignore` additions:** `*.keystore`, `*.jks`, `*.p12`, `*.p8`, `*.mobileprovision`, `*.apk`, `*.aab`, `*.idsig`, `service-account*.json`, `integrations/android/.gradle/`, `integrations/android/**/build/`, `integrations/android/local.properties`. `*.pem` and `.env*` are already ignored.
- **`twa-manifest.json` holds the keystore's path.** Before the commit, make sure that path has no user folder name in it. `bubblewrap build` accepts `--signingKeyPath` and `--signingKeyAlias` (seen in the published 1.28.1 code), so the committed file can carry a placeholder; prove it in task 4.
- Passwords are typed at the prompt. They are not put in environment variables, scripts or the shell history. Bubblewrap issue 1049 (open) says an error can print the keystore password, so never paste build output anywhere public.

## 6. Google Play requirements

All checked online on 2026-12-22 on Google's own pages. Most pages show no "last updated" date. Google changes these rules; read them again before each submission.

| # | Topic | What the page says today | What it means here |
|---|---|---|---|
| 1 | Payments: what must use Play billing | "Play-distributed apps requiring or accepting payment for access to in-app features or services ... must use Google Play's billing system", and the list includes "cloud software and services (such as data storage services, business productivity software, and financial management software)". [Payments policy](https://support.google.com/googleplay/android-developer/answer/9858738) | A Bodhinox plan is in scope. No exemption for business customers was found; the help page says all app categories are subject to the policy. |
| 2 | Payments: using what was bought elsewhere | "Google Play allows any app to be consumption-only, even if it is part of a paid service", and "consumption-only means that any product(s) or service(s) ... cannot be purchased from within the app". The same answer allows information about buying elsewhere "without direct links". [Understanding the Payments policy](https://support.google.com/googleplay/android-developer/answer/10281818) | This is the basis of the app. Read once, from a collapsed section of the page; the owner should read the "consumption-only" answer before submitting. |
| 3 | Payments: steering | Apps "may not lead users to a payment method other than Google Play's billing system", including through "in-app webviews, buttons, links, messaging" and "account creation or sign-up flows". Same page as 1. | No links, buttons or prices. Sign-up in the app starts a free trial and never ends at a payment step. |
| 4 | Payments: physical goods | Play billing must not be used for "the purchase or rental of physical goods" or "physical services". Same page as 1. | Customers' shop payments stay. The page does not speak about a tool whose customers take payments from their own buyers. |
| 5 | Payments: India, US, Europe | India: an alternative billing system may be offered beside Play's after enrolling, with reporting duties and a fee. US and Europe: links to outside purchases need enrolment in a programme. [India](https://support.google.com/googleplay/android-developer/answer/13306652), [US](https://support.google.com/googleplay/android-developer/answer/15582165) | Not used. The app sells nothing. The programme pages themselves were not read. |
| 6 | Account deletion | An app that lets people create an account must "provide users with an in-app path to delete their app accounts and associated data" and "a web link resource where users can request app account deletion". [Account deletion](https://support.google.com/googleplay/android-developer/answer/13327111) | Both exist: Settings → Privacy & access → delete my account, and `https://app.bodhinoxconnect.in/data-deletion`. The page already says what is kept by law. No code change. |
| 7 | Data safety form | Required for every app on a closed, open or production track. Data "collected from a webview which has been opened from your app" counts. [Data safety](https://support.google.com/googleplay/android-developer/answer/10787469) | The owner fills it from the privacy policy: account details, messages, contacts, files, device and usage data; encrypted in transit; deletion can be requested. |
| 8 | Target API level | "New apps and app updates must target Android 16 (API level 36) or higher", from 31 August 2026. [Target API](https://support.google.com/googleplay/android-developer/answer/11926878) | Check `targetSdkVersion 36` in the generated project. No later deadline is listed yet. |
| 9 | Testing rule for new personal accounts | Personal accounts created after 13 November 2023 "must run a closed test ... with a minimum of 12 testers" who stay opted in "for at least 14 days". [Testing](https://support.google.com/googleplay/android-developer/answer/14151465) | Adds at least 14 days and 12 people with a personal account. The page covers personal accounts only; it does not say in words that organisation accounts are exempt. |
| 10 | Account verification | An organisation account needs a D-U-N-S number, an identity document and an organisation document. A personal account shows the owner's legal name and country on the store; an organisation shows its name, address, email and phone. [Verification](https://support.google.com/googleplay/android-developer/answer/10841920), [Required information](https://support.google.com/googleplay/android-developer/answer/13628312) | Owner decision (open question 1). The fee amount is not on the page. |
| 11 | Android developer verification | "For most Play developers, no new action is required"; package names are registered when the app is created in Play Console. Enforcement began 30 September 2026 in four countries and widens in 2027. [Developer verification](https://developer.android.com/developer-verification) | Nothing extra for a Play-only app. |
| 12 | App access for reviewers | Sign-in details "must be accessible at all times, reusable, and valid regardless of user location", with credentials that bypass any code sent to a phone or email. [App access](https://support.google.com/googleplay/android-developer/answer/15748846) | A demo workspace with made-up data, a member with a password, no two-step login, and "Approve new devices" off. No code change. |
| 13 | Webview apps | Not allowed: apps "whose primary purpose is to ... provide a webview of a website without permission from the website owner". [Spam policy](https://support.google.com/googleplay/android-developer/answer/9899034). The functionality page forbids apps with "limited functionality and content". [Functionality](https://support.google.com/googleplay/android-developer/answer/9898783) | We own the site, and `assetlinks.json` proves it. The app is a full product. Neither page names Trusted Web Activities. |

Could not confirm today:
- That an organisation account skips the closed test (the page only describes personal accounts).
- The registration fee amount.
- The store listing's exact asset list (icon, feature graphic, screenshots). Play Console states it when the listing is filled in.
- The referrer behaviour and the Android 13 permission flow in a Trusted Web Activity. Chrome's documentation pages for these were not found; both are checked on the phone.

## 7. Files

New:
- `public/.well-known/assetlinks.json`
- `public/brand/pwa/icon-monochrome-512.png`
- `src/lib/pwa/store-app.ts`, `src/lib/pwa/store-app.test.ts`
- `src/components/pwa/use-store-app.ts`
- `integrations/android/twa-manifest.json`, `integrations/android/README.md` (the runbook), `integrations/android/.gitignore`
- `e2e/store-app.spec.ts`

Changed:
- `.gitignore`
- `src/app/layout.tsx`, `src/app/globals.css`
- `src/components/pwa/install-state.ts`, `src/components/pwa/pwa-client.tsx`, `src/components/pwa/install-app-row.tsx`, and their tests
- `src/app/(dashboard)/settings/page.tsx`
- `src/components/settings/plan-panel.tsx`, `src/components/settings/billing/usage-meters.tsx`, `src/components/settings/billing/trial-notice.tsx`, `src/components/settings/billing/razorpay-checkout.ts`, and their tests
- `src/components/billing/feature-locked.tsx` and its test
- `src/app/(marketing)/pricing/page.tsx`
- `messages/*.json` (17 files, 4 keys)
- `docs/release/feature-flags.md` (the `PWA_INSTALL_ENABLED` row: the Play app depends on it), the feature inventory, `docs/release/requirement-to-test.md`

Whether the generated Gradle project is committed: no, if `bubblewrap update` can rebuild it from `twa-manifest.json` in an empty folder (to check in task 4). Otherwise commit it; it holds no secrets.

Not changed: `src/proxy.ts`, `public/sw.js`, `src/lib/pwa/config.ts`, the manifest route, every billing route, the database.

- **Data and migrations:** none.
- **Environment variables:** none new. `PWA_INSTALL_ENABLED=true` stays on (it is on today: the live manifest answers 200).
- **Switch:** none. The hiding only acts inside the shell, so merging it changes nothing for web users.

## 8. Tests

Automated:
- `store-app.test.ts`: the launch rule (referrer; parameter with and without Android; neither; a wrong package), and the boot script run against a fake `document`, including blocked storage.
- `install-state.test.ts`, `pwa-components.test.tsx`: no banner and no Settings row in the store app.
- `feature-locked.test.tsx`: in the store app, no link, the neutral sentence, the same for admin and member.
- `razorpay-checkout.test.ts`: the checkout script is not loaded in the store app.
- Trial line: neutral wording and no link.
- A guard test that reads the source files and fails if a link to the plan tab is written in any form other than the literal `/settings?tab=plan`, so the CSS rule cannot be bypassed by accident.
- `e2e/store-app.spec.ts`:
  - `/.well-known/assetlinks.json` answers 200, `application/json`, no cookie, valid shape, package `in.bodhinoxconnect.app`.
  - Opened as the shell (Android user agent, `source=twa`): no install banner; Settings → Plan & usage shows the plan and the note, and no picker or price; a locked page shows no link; `/pricing` shows no price; the flag survives a reload, a sign-out and a sign-in.
  - Opened normally: everything is as today.
- The existing billing, plan-lock and PWA tests still pass. They prove the web is unchanged.

Manual, on a real phone, with the owner's test workspace:
1. Install by cable. No browser bar after the first launch.
2. The four launches (icon, shortcut, alert with the app closed, link from another app): the referrer is logged and plan buying is hidden in each.
3. Sign in with a password; two-step code by app, email and WhatsApp; Google sign-in; sign out; sign in again.
4. "Approve new devices" on: the emailed link opens and the next sign-in works.
5. Turn alerts on: Android's permission dialog appears; an alert arrives with the app closed; tapping it opens the right chat; the small icon is the mark, not a white square.
6. Send a photo from the camera, a photo from the gallery, a PDF and a voice note. Download a received file.
7. A call in and a call out; lock the screen during a call; switch apps during a call.
8. The back button from a chat, from Settings, and from the first page.
9. Aeroplane mode: the offline page shows; "Try again" works when the connection is back.
10. No way to buy: Settings → Plan & usage, a locked page, the sidebar, page search, the trial line, `/pricing` typed into a chat and tapped, a billing email link tapped.
11. A customer payment link sent from the inbox still works, and Settings → Integrations → Payments still opens.
12. Delete my account from Settings → Privacy & access (with a throwaway member).
13. Connect a channel (the Meta popup). Note the result either way.
14. Rotate the phone; dark mode; a phone set to Hindi.
15. After the Play upload: install from the internal test link and repeat steps 1, 2, 5 and 10.

## 9. Rollback

- **Web part:** revert the pull request. Nothing else depends on it. Web users see no difference either way.
- **Asset links:** removing the file makes the app show a browser bar; the app keeps working.
- **The app:** in Play Console, stop the rollout or unpublish. Installed copies keep opening the live site. A bad shell release is fixed by a new upload with a higher version code.
- A published package name cannot be taken back or reused.

## 10. Risks

| Risk | Chance | What we do |
|---|---|---|
| The referrer is missing on some launch, so purchase buttons show in the app | Medium | Task 5 before relying on it; the fallback in section 1 |
| Google rejects the app for a leftover upgrade sentence | Low to medium | The neutral wording; the leftover list is known; a second wording pass if asked |
| Google rejects it as "only a website" | Low | Our own site, verified; a full product; working alerts |
| Bubblewrap 1.28.1 does not produce target level 36 | Very low | Its published template sets compile and target level 36 (checked 2026-12-22); look at `build.gradle` once in task 4 |
| A personal account adds the 14-day test with 12 testers | Certain if personal | Decide the account type now (open question 1) |
| The Meta sign-up popup fails in the shell | Medium | Tested in step 13; documented as a desktop task if so |
| The upload key or its password is lost | Low | Backup and password manager; Google can reset it |
| The yearly target-level deadline is missed, and updates are blocked | Medium over time | A line in the runbook and a calendar reminder each July |
| Memory on the laptop during the Gradle build (16 GB, Docker running) | Medium | Stop the local app and test containers while building |

## 11. Done when

1. The web pull request is merged with green checks, and the live site serves `assetlinks.json` with both fingerprints.
2. The app installed from Play's internal test track opens with no browser bar and passes the manual list.
3. Nothing in the app buys or upgrades a plan, and nothing offers to install the web app.
4. The runbook lets someone else rebuild and upload the app.
5. Google has approved the app for production.

## 12. Tasks, in order

"Claude" times are Claude's own working time in a session, not a human developer's. They rest on the file list in section 7 (about 22 small edits, 6 new files, 4 strings in 17 files), on running the full local test suite once (measured on this laptop on 2026-12-22: about 1 hour in total, because lint, typecheck, unit, database and browser tests cannot all share 16 GB of memory), and on one round of review fixes. Claude's time for Play Console and the phone is zero: those are the owner's steps.

| # | Task | Who | Hands-on | Waiting |
|---|---|---|---|---|
| 1 | Decide the account type and start the Google Play account (and D-U-N-S for an organisation). Start now; it does not wait for anything. | Owner, then Google | 1 to 2 hours | Days for identity checks; up to about 30 days for a new D-U-N-S number |
| 2 | Approve this plan; answer the open questions | Owner | 20 minutes | none |
| 3 | Install the tools (section 13) | Owner | 30 to 45 minutes, mostly downloads | none |
| 4 | Create the shell: `bubblewrap init` with the answers in the runbook draft; make the upload key; check `targetSdkVersion 36`; read out the upload fingerprint. Claude prepares the answers and checks the generated files. | Owner types (passwords); Claude assists | Owner 30 minutes; Claude 20 minutes | First Gradle build 10 to 20 minutes |
| 5 | Referrer check: install the first build by cable, open it the four ways with the phone on `chrome://inspect`, note the referrer each time. Decide rule or fallback. | Owner with Claude | 30 minutes | none |
| 6 | Build the web part: sections 1 to 3, the asset-links file with fingerprint 1, the icon, `.gitignore`, tests, the runbook | Claude (Opus 5.5) | 1 to 1.5 hours, of which about 1 hour is one full local test run | CI, not measured |
| 7 | Review: normal review by Opus; Fable reads the hiding and the asset-links part; fixes | Claude | 20 to 40 minutes, mostly re-running the affected tests | CI again, not measured |
| 8 | Merge the pull request. Railway deploys. Check the live file. | Owner | 10 minutes | Deploy, about 10 minutes |
| 9 | Phone test, steps 1 to 14 | Owner | 1 to 1.5 hours | none |
| 10 | Fix what the phone test finds | Claude | 0 to 1 hour, unknown until task 9 | CI and deploy |
| 11 | Play Console: create the app, upload the `.aab` to internal testing, copy the app signing fingerprint | Owner | 30 minutes | Needs task 1 finished |
| 12 | Second small pull request with fingerprint 2; merge; deploy | Claude, then owner | Claude 10 minutes; owner 10 minutes | CI and deploy, about 30 minutes |
| 13 | Store listing, privacy link, Data safety form, content rating, account deletion link, demo login, screenshots | Owner; Claude drafts the texts and the Data safety answers | Owner 2 to 3 hours; Claude 30 minutes | none |
| 14 | Install from the internal test link; step 15 | Owner | 20 minutes | none |
| 15 | Personal account only: closed test with 12 testers | Owner and testers | 1 hour to invite and follow up | 14 days in a row |
| 16 | Send to production review | Owner, then Google | 10 minutes | Google does not promise a time; allow one to two weeks for a new app and account |

Totals. Claude: about 2 to 3.5 hours of working time, mostly test runs, over two or three sessions. Owner: about 7 to 10 hours of hands-on work. Elapsed time: about a week if the Play account is ready and is an organisation account; add 14 days or more for a personal account, and up to 30 days if a D-U-N-S number is still to come. The waits are Google's, and nothing in the build shortens them.

## 13. What the laptop needs

Present: Windows 11, 16 GB memory, Node 24, Docker, git.

| Tool | Version | How | Disk |
|---|---|---|---|
| Bubblewrap CLI | 1.28.1 (2026-12-01); needs Node 18 or later | `npm install -g @bubblewrap/cli` | about 100 MB |
| Java (JDK) | 17 exactly. Bubblewrap's guide: lower cannot build, higher does not work with the Android tools. | On Windows, install a 64-bit JDK 17 by hand (Temurin) and set its folder as `jdkPath`. Bubblewrap would download a 32-bit copy, and the build asks for a 1.5 GB heap, which 32-bit Java on Windows often cannot reserve. | about 300 MB |
| Android command-line tools, build tools and platform 36 | Build tools 36.1.0 and platform 36, from the published 1.28 package | Downloaded by Bubblewrap; accept the licence when asked | about 1 GB |
| Gradle and its downloaded libraries | Set by the generated project | Downloaded on the first build | about 1 to 1.5 GB |
| `adb` (Android platform tools) | Current | `winget install --id Google.PlatformTools -e` | about 20 MB |

Allow 4 GB of free disk. The Gradle build uses 1 to 2 GB of memory for a few minutes; stop the local app and test databases first. Android Studio and an emulator are not needed.

Also needed: a real Android phone with a cable, USB debugging on, and Chrome up to date. A second phone on Android 13 or later is useful for the permission dialog if the first is older.

Known problems in Bubblewrap's tracker today: issue 1053, "JDK installation fails without error" (if that happens, install JDK 17 by hand and give Bubblewrap its folder), and issue 1049, about the password being printed in an error.

## 14. Open questions for the owner

1. **Organisation or personal Google Play account?** Personal means 12 testers for 14 days and the owner's legal name on the store. Organisation means a D-U-N-S number first.
2. **Is the package name `in.bodhinoxconnect.app` final?** It was decided; this is the last moment to change it.
3. **If the referrer check fails for some launch:** may the home-screen web app on Android also lose plan buying, so that the store app can never show it?
4. **Leftover wording:** keep the about 25 link-free sentences that say "upgrade", or remove them all in the app? Removing adds roughly 30 minutes of Claude's time, mostly tests, and touches the language files again.
5. **Which phone or phones** will be used for testing, and on which Android version?
