# Build a flow with Khaga on Instagram: handover to System A

From System B, 2026-12-07. The user asked for "Build a flow with Khaga" (New automation › Describe it) on Instagram as well as WhatsApp. The UI is ready, but the generator only makes WhatsApp drafts, so System B has not turned the option on for Instagram.

## Where it stands

- **UI (System B, commit 822bd9d0, not pushed yet):** the AI view in `src/components/automation/new-automation-dialog.tsx` has been redesigned.
  - Khaga sits at the top, with one prompt card holding Generate inside it.
  - One-click ideas fill the prompt, with i18n in `AiFlowGenerator.ideas.*` in all 4 locales.
- **WhatsApp only today:** the start screen's `startCards` offers the AI card only when `channel === 'whatsapp'`. On Instagram, that slot shows Guided setup.
- **Why Instagram can't simply be switched on:** `POST /api/ai/generate-flow` (`src/app/api/ai/generate-flow/route.ts`) takes only `{ goal }`. Turning on the card would create a WhatsApp flow from the Instagram tab. Three things in `src/lib/ai/flow-generator.ts` cause this:
  - `insertDraftFlow` never sets `flows.channel_scope`, so the column default applies and every draft is a WhatsApp flow.
  - `GeneratedFlow.trigger_type` is limited to `keyword | first_inbound_message | manual`.
  - `GENERATOR_NODE_TYPES` and the prompt aren't checked against Instagram's node support.

## What System A builds

1. **API contract:** accept an optional `channel: 'whatsapp' | 'instagram'` in the body.
   - Missing means `'whatsapp'`, so today's callers keep working.
   - Reject anything else with 400. Reject `'any'` too: new flows belong to one channel, per `CREATABLE_CHANNEL_SCOPES`.
2. **Generator:**
   - Pass the channel into `generateFlowDraft` and the prompt.
   - Limit node types to `flowNodesFor(channel)` / `nodeAvailableOn` (`src/lib/channels/capabilities.ts`).
   - Limit triggers to `flowTriggersFor(channel)`.
   - The parser and corrective retry must refuse a node or trigger the channel doesn't support. Silently dropping one isn't enough.
3. **Insert:** `insertDraftFlow` sets `channel_scope` to the channel, the same way `POST /api/flows` does.
   - Status stays `'draft'`; it is never activated.
   - It still runs inside the caller's tenant-scoped client.
4. **Tests:**
   - Unit (`src/lib/ai/flow-generator.test.ts`): an Instagram goal yields only Instagram-supported nodes and triggers. An unsupported node in model output is refused, or fixed by the retry.
   - Unit: a missing channel still means WhatsApp.
   - Integration: the draft row has `channel_scope = 'instagram'`, `status = 'draft'` and the caller's `account_id`.
   - Cross-tenant: one account can't read another's draft.
5. **Billing and logging:** unchanged. A quarter AI credit per attempt, and the goal, prompt and model output are still never logged.

## What System B does once that lands

- `useAiGenerate` (`src/components/flows/ai-generate-dialog.tsx`) sends the dialog's `channel`.
- On Instagram, the start screen shows the Khaga card. Guided setup stays reachable, either as a fourth card or beside Templates; this is to be decided with the user.
- The Instagram idea chips get Instagram wording: comment auto-DM, story replies and follower growth instead of order tracking.
