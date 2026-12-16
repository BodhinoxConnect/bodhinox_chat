# Bodhinox Connect for Zapier

14 instant triggers, 6 actions and 1 search over the public API. The operation list is in `../operations.json`.

```bash
npm ci
npm test          # no network
npm run validate  # structure only, no Zapier account needed
```

From version 18 on, Zapier's command is `zapier-platform` (it was `zapier`).

## For the owner: publishing

Nothing here is published yet. With a Zapier developer account:

1. `npx zapier-platform login`, then `npx zapier-platform register "Bodhinox Connect"`.
2. Only for another address than `https://app.bodhinoxconnect.in`: `npx zapier-platform env:set 1.0.0 BODHINOX_BASE_URL=https://...`.
3. `npx zapier-platform validate` (the full check, it asks Zapier's servers), then `npx zapier-platform push`.
4. Connect a test workspace and turn on one Zap per trigger and action. Check one thing the documentation does not
   promise: that `bundle.rawRequest.headers` holds the signature header. `lib/hook-trigger.js` accepts every known spelling.
   Once a real Zap shows the header's name, make it required there (drop a delivery without it) before submitting.
5. Invite testers with `npx zapier-platform users:add`, then submit it for review in the developer dashboard.
6. Put the public page's address in `AUTOMATION_TOOL_LINKS` (`docs/integrations/automation-tools.md`).

## Good to know

- **Autoreplay off for send steps.** Zapier can run a failed step again. If a send's answer was lost, the message may
  have gone out, and `POST /api/v1/messages` has no idempotency key, so a replay can send it twice.
- A rate limit (429) is the API's own and comes before anything is done, so waiting and repeating it is safe.
- A delivery with a wrong signature is dropped. An old one that is signed correctly is accepted, because Zapier may run it
  late from its own queue; Zapier dedupes on `id`. One without a readable signature is accepted too, because the hook
  address itself is a secret between Zapier and Bodhinox Connect, until the header is made required (publishing, step 4).
- The contact, tag, assignment, closing and deal triggers need `WEBHOOK_CRM_EVENTS_ENABLED=true` in the app. Without it,
  turning such a Zap on shows the API's message.
