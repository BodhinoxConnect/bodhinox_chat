# Phone apps: the agreed design (copied from the wave 29+ master plan, 2026-12-22)

> **Replaced on 2026-12-22.** The owner replaced the Trusted Web Activity (Android) and Capacitor (iPhone) choices below with one Flutter app for both, in its own private repository, starting with a trial. The text below is kept as the record of the earlier design.

The master plan itself is not in GitHub yet, so System D gets this copy.

## v2.2-a · Android app in the Play Store · M · wave 37 · Fable review
- **Closes:** V2.2 "Android and iPhone app" (Android half).
- **Design:** A Trusted Web Activity: a thin Android shell that opens the installed web app full screen from `app.bodhinoxconnect.in`, proven by `/.well-known/assetlinks.json` (served from `public/`). Web push already works inside it. Shell project in `integrations/android/` (built with Bubblewrap), version and signing notes in a runbook. The server adds only the asset-links file and a "running in the store app" check for hiding install prompts (`src/lib/pwa/config.ts`).
- **Rejected:** a React Native rebuild. It would mean a second inbox to keep equal with the web one for ever. The web app is already installable and has push.
- **Switch:** none in the app; the listing is the release. `PWA_INSTALL_ENABLED` must be on. **Migration:** no.
- **Security and send safety:** sign-in stays the web cookie session inside Chrome; no token is stored by the shell; the asset-links file lists only our signing fingerprint.
- **Tests:** asset-links route; install-prompt hidden in the shell; manual test list on a real phone (sign-in, two-step code, push, file upload, calls).
- **Done when:** the app passes Play review (to confirm: new personal accounts need a closed test with testers for 14 days; an organisation account avoids this).
- **Depends on:** Google Play account. **Cut:** offline mode; widgets.

## v2.2-b · iPhone app in the App Store · L · wave 38 · Fable review
- **Closes:** V2.2 "Android and iPhone app" (iPhone half).
- **Design:** A Capacitor shell in `integrations/ios/` that loads the live web app and adds what Apple expects from a real app: native push through Apple's push service, the badge count, share-to-Bodhinox, and the camera and file pickers. New table `native_push_tokens` (member, device, token, platform) and a sender beside `src/lib/notifications/web-push.ts`; the same notification queue feeds both. The shell registers its token through an authenticated route after sign-in.
- **Rejected:** wrapping the site with no native parts. Apple's review guideline 4.2 refuses apps that are only a website (to confirm the wording). Also rejected: waiting for web push alone, which on iPhone works only after "Add to Home Screen".
- **Switch:** `NATIVE_PUSH_ENABLED`. **Migration:** yes.
- **Security and send safety:** the session cookie lives in the app's own web view store; sign-out deletes the push token; a token belongs to one member and is removed on any "not registered" answer; push bodies follow the existing preview setting (no message text unless the member opted in).
- **Tests:** token register, replace, remove on sign-out; no push to a removed member; payload has no content when previews are off; manual test list on a real iPhone.
- **Done when:** the app passes App Store review. **Depends on:** Apple developer account as an organisation (needs a D-U-N-S number, to confirm), a Mac or cloud Mac build, v2.2-a. **Cut:** Apple Watch; in-app purchases (plans are bought on the web; to confirm Apple's rule for business tools).

