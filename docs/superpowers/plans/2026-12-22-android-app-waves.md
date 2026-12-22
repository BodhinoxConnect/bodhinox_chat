# Android app: waves, features and time

Date: 2026-12-22 (night). Written by Fable 5.2 for the owner. It sits beside the approved technical plan, `2026-12-22-android-app.md`, and does not replace it; section 8 lists where the two differ. The store forms are prepared in `docs/superpowers/specs/2026-12-22-play-store-submission.md`.

The app is a thin Android "shell" that shows the live website `app.bodhinoxconnect.in` full screen. Anything released on the website appears in the app with no app update.

Nobody can promise that Google approves the app, or how fast. This plan removes every cause of rejection or delay that was found on 2026-12-22.

## 1. Where things stand

| | State |
|---|---|
| Tools on System D | Java 17, Android SDK 36, Android Studio, emulator (Android 16), adb, Bubblewrap 1.28.1. All present |
| Pull request 255 | Hides plan buying in the app. CI was all green before wave 1 was added. Wave 1 goes into this pull request (owner agreed) |
| Wave 1 | Files done, tests pending (section 2) |
| Live site | Does not serve the proof file yet (404) and still shows plan buying. Both change with merge 1 |
| Google Play account | Organisation account chosen. D-U-N-S pending. Needed for waves 5 and 6 only |

Until merge 1 is live, the app must not be given to anyone and must not be uploaded to a track that Google reviews: the live site would show prices and checkout inside the app.

## 2. Waves

Each merge to `main` is a live deploy. Two merges cannot be avoided:

1. **Merge 1 (pull request 255):** the hiding, the proof file with the upload key's fingerprint, and the policy and Settings changes Google's rules ask for.
2. **Merge 2:** Google's own signing fingerprint, which only exists after the first upload to Play Console. Without it, people who install from the store see an address bar.

A third merge happens only if the phone test finds a fault in the website.

### Wave 0. Google account (owner, running)
- Apply for the D-U-N-S number; start the Play Console organisation account; choose the test phone.
- **Before paying the US$25 fee:** do the owner checklist in section 3, points 1 and 2.
- **Waiting:** up to 30 days for D-U-N-S, then Google's identity and website checks.

### Wave 1. Finish the shell and the website changes (done, tests pending)

Done:

| Item | Where | Why |
|---|---|---|
| Upload key made by the owner, outside every git folder | owner's keys folder, one backup | Signs every upload |
| Proof file with the upload key's fingerprint | `public/.well-known/assetlinks.json` | Full screen, no address bar |
| Single-colour alert icon | `public/brand/pwa/icon-monochrome-512.png` | The colour icon can show as a plain square |
| Runbook | `integrations/android/README.md` | Rebuild, sign, raise the version, upload, yearly update |
| Rebuild from an empty folder proven | `bubblewrap update` | Only `twa-manifest.json`, `README.md` and `.gitignore` are committed; the rest is generated |
| Privacy policy text for the Android app and the device (microphone, camera, files, location, alerts) | `content/legal/privacy.md` | Google: the policy must cover what the app collects |
| Links to Privacy, Terms, Data deletion and "Report a problem or abuse" | Settings > Privacy & access | Google: a privacy link inside the app, and a way to report content |
| Acceptable-use link hidden in the app | `src/app/(marketing)/shell.tsx` | It led to a site that shows prices; Google forbids links that can lead to another way to pay |

Still to do in wave 1:
1. Tests for the changed files, then one full local run.
2. Push to pull request 255; CI must be green again.
3. Build the signed app and the store bundle (`.aab`) with the key path given on the command line (`--signingKeyPath`), never a key inside the project.
4. Emulator checks (Android 16): the app opens and the site loads; the message box and bottom bar are not hidden under the gesture bar, upright and sideways (from Android 16 an app cannot opt out of drawing edge to edge); one tablet-size emulator, because Android 16 ignores orientation limits on large screens; confirm the bundle has no `lib/` folder.
5. Owner reads the new privacy text (section 3, point 4).
- **Done when:** local and CI are green and Claude has reported the results.
- **Time left:** Claude about 1.5 hours, of which 1 hour is the full local run. Waiting: CI, more than 30 minutes.

### Wave 2. Merge 1 and the real-phone test (owner, Claude guiding)
- Owner merges 255 on System A; Railway deploys; Claude checks that the live proof file answers.
- Install the signed app by cable. Go through the 14 phone checks in the approved plan, section 8. Two matter most: **tapping an alert while the app is closed** must still hide plan buying, and there must be no address bar.
- If the address bar stays: reinstall the app. Android checks the proof file about 20 seconds after an install; on Android 15 and later a changed file can otherwise take up to seven days to be noticed.
- **Needs:** a real phone (Android 13 or later is best), the owner's test workspace, never a customer's.
- **Time:** owner 1.5 to 2 hours. Claude 15 minutes. Waiting: deploy, about 10 minutes.

### Wave 3. Fix what the phone found (only if needed)
- Shell fixes need no merge (rebuild only). Website fixes go into **one** pull request.
- **Time:** unknown until wave 2. Claude 0 to 1 hour, plus 1 hour for a full local run if code changed.

### Wave 4. Store paperwork (during the D-U-N-S wait)
- Everything is drafted in the submission pack: name, descriptions, Data safety answers, declarations (ads, 18 and over, financial features, health, government, news), content rating facts, reviewer notes, screenshot list.
- **Owner:** build the demo workspace from the pack's checklist (a login with no code, made-up data, a plan that locks nothing); sign in on the emulator so Claude can take the screenshots; check every answer marked [owner] or [switch].
- **Done when:** the owner has approved the texts and pictures. No pull request.
- **Time:** Claude 30 minutes for screenshots and the feature graphic. Owner 1.5 to 2.5 hours.

### Wave 5. First upload and merge 2 (needs the Play account)
- Owner creates the app in Play Console, accepts Google's terms, uploads the `.aab` to **internal testing**, copies the "App signing key" SHA-256.
- Claude adds it to the proof file in a small pull request; owner merges.
- Install from the internal test link; repeat four phone checks (full screen, the four ways of opening, alerts, no way to buy).
- **Time:** Claude 15 minutes. Owner about 1 hour. Waiting: CI over 30 minutes, deploy 10 minutes.

### Wave 6. Send to Google (owner)
- Fill the forms from the pack; send to production review; answer Google if it asks.
- A first release cannot use "managed publishing", so it goes live when approved.
- **Waiting:** Google says some accounts take "up to seven days or longer". Allow one to two weeks.

Afterwards, once a year (around July): rebuild and upload for Google's new target level. The iPhone app (batch v2.2-b) is a separate project.

## 3. Owner checklist (before submission)

1. **D-U-N-S legal name.** It must be exactly the name on the Play account and the name in the privacy policy ("Bodhinox"). If the record carries another name, tell Claude: the policy text must name it (a website change).
2. **Proprietorship.** The Udyam registration suggests Bodhinox is a proprietorship. Google's pages do not say whether a proprietorship can hold an organisation account. Confirm with Dun & Bradstreet and Google support **before paying**; the fee is not refunded if the details are found invalid.
3. **Production switches** (Railway): tell Claude the state of each.
   - `WORKSPACE_PURGE_ENABLED`: must be `true` on the worker. The privacy and data-deletion pages promise that a deleted workspace is erased after 30 days; with the switch off it is only counted. This is the one item that could make a store answer untrue.
   - `TERMS_VERSION`: must be set, so sign-up asks to accept the terms.
   - Error tracking and call recording: on or off. They change two Data safety answers.
4. **Read the new privacy text** in `content/legal/privacy.md` ("The Android app and your device") and say it is correct.
5. **Processor terms** exist with the hosting, AI, email and storage providers. The Data safety form says "not shared" on that basis.
6. **The reviewer's login** is typed only into Play Console. Never into this repository, which is public.

## 4. What was rechecked against Google's rules (2026-12-22)

| Rule | Result |
|---|---|
| Payments: a plan bought elsewhere may be used in the app ("consumption-only"); no buying, no links to a page that sells; no exemption for business software | Met by 255 and the hidden acceptable-use link |
| Payments for physical goods and services between a business and its customers | Must not use Google's billing; nothing to hide |
| Website-in-an-app rule: only with the site owner's permission | Our own site; the proof file shows it. Google's page does not name this kind of app |
| Target level 36 for new apps | `targetSdkVersion 36` in the generated project |
| Permissions | One only: notifications. No SMS, call log, media, location or background-service declarations apply |
| 16 KB memory pages (required from 1 February 2027) | Only for apps with native code. The shell has none; check the bundle once |
| Debug flag, unencrypted traffic, exported parts, backup | Nothing to change; the shell stores no user data |
| Account deletion in the app and by web link | Both exist; the web page names the app and says what is kept |
| Privacy policy content and a link inside the app | Done in wave 1 |
| AI content rule | Productivity apps that use AI for an existing feature are out of scope; AI answers also have thumbs up and down |
| User content rule (terms acceptance, reporting, blocking) | Block contact and Mark as spam exist; the report link was added in wave 1; terms acceptance depends on `TERMS_VERSION` |
| Android developer verification | Nothing extra for an app created in Play Console |

## 5. Features

**In the first store version, already in the website** (each still to be checked inside the app in wave 2): the whole product (inbox, contacts, campaigns, automation, settings); sign-in, two-step code, Google sign-in, "approve new devices"; alerts with the app closed; photos, files, camera, voice notes; calls, where switched on; the "You are offline" page; 17 languages and dark mode; delete my account in the app and by web link.

**Added by the Android work:** the app in Google Play with its icon and opening splash; full screen; alerts under the app's own name with Android's "allow alerts?" question; long-press shortcuts (Inbox, Contacts, Alerts); links to `app.bodhinoxconnect.in` open in the app; no prices, plan picker, checkout or upgrade links; neutral wording instead of "upgrade" messages (9 languages translated, 8 show these few sentences in English).

**What this kind of app cannot do:** work when the website is down; read or send chats with no connection; sell or upgrade a Bodhinox plan; show an unread number on the icon; home-screen widgets; look different from the website.

**Possible later, not planned:** share a photo into the app from another app; a dark opening splash; reply buttons in alerts; a tablet layout.

## 6. Time

"Claude" means the AI agent's own working time, including test runs it must wait for. Measured on this laptop: a full local test run takes about 1 hour; CI on a pull request takes more than 30 minutes.

| Wave | Claude | Owner, hands-on | Waiting |
|---|---|---|---|
| 0 Google account | 0 | 1 to 2 h | D-U-N-S up to 30 days; Google's checks, days |
| 1 Shell and website changes | about 1.5 h left | 20 min (read the privacy text, switches) | CI, over 30 min |
| 2 Merge 1 and phone test | 15 min | 1.5 to 2 h | Deploy, about 10 min |
| 3 Fixes | 0 to 2 h, unknown | 0 to 30 min | CI and deploy, if any |
| 4 Store paperwork | 30 min | 1.5 to 2.5 h | none |
| 5 Upload and merge 2 | 15 min | about 1 h | CI over 30 min, deploy 10 min |
| 6 Review | 0 | 2 to 3 h | Google, unknown (allow 1 to 2 weeks) |

**Earliest realistic dates.** Full screen on the owner's phone: 1 to 2 days, set by merge 1 and a free hour or two for the phone test. In the Play Store: about 2 to 3 weeks if the D-U-N-S number exists, about 5 to 7 weeks if it is still to come. The waits are D-U-N-S and Google's, not the building.

**Merge window.** Merge 1 by 28 December or after 1 January: the setup guide allows no merges from 29 December to 1 January except V1 fixes. Do the phone test the same day as the merge.

## 7. Risks that could change the plan

| Risk | Effect |
|---|---|
| D-U-N-S takes the full 30 days, or name and address do not match it exactly | Store date moves; Google can restrict a mismatched account |
| A proprietorship is not accepted as an organisation | A personal account instead: 12 testers for 14 days, and the owner's legal name on the store |
| Google asks an organisation account for the 12-tester test after all | Adds 14 days or more. Its page describes personal accounts only and does not say organisations are free of it |
| `WORKSPACE_PURGE_ENABLED` is off in production | A store answer and the privacy page would be untrue; fix the switch before submitting |
| An alert tapped with the app closed shows plan buying | A website fix and one more merge (wave 3) |
| The page sits under the gesture bar on Android 16 | A website fix (safe-area spacing) and one more merge |
| The Facebook sign-up window for connecting a channel fails in the app | No fix planned; the runbook says to connect channels on a computer |
| Google rejects the listing for brand names or the app as "only a website" | Use the pack's first-choice texts; answer with the proof file and the feature list; time unknown |
| A business sells a digital download through its shop | Google's pages do not cover it. Buyers do not use this app; noted only |
| The upload key or its passwords are lost | Google can reset it in some days; no upload meanwhile |
| Laptop memory (16 GB) | Tests and the Android build must not run together |

## 8. Where this file differs from the approved plan

- Tools are installed and the referrer was checked in the emulator, so those tasks of the approved plan (section 12) are done. Android Studio and an emulator are used.
- One pull request (255) carries the hiding and wave 1; the approved plan counted two.
- Added after the recheck, not in the approved plan: the privacy text for the app, the four links in Settings, the hidden acceptable-use link, the edge-to-edge and large-screen checks, the owner checklist, and the submission pack.
- The approved plan's section 6 says the store's picture sizes were not confirmed. They are now, in the submission pack.
- The approved plan's file list is complete: the note in `docs/release/feature-flags.md` that the Play app depends on `PWA_INSTALL_ENABLED` is written.

## 9. Not verified

- The production switches, and what the D-U-N-S record says.
- Chrome's documentation does not describe the app's referrer, alerts handed to the app, or edge-to-edge for this kind of app. These rest on emulator and phone tests.
- Google's news and government declaration page did not open; the content rating questions were not on the page read.
- Wave 1 tests and CI on the enlarged pull request 255: pending.
