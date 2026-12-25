# Date answer: handover to System A (engine, Meta, tests)

From System B, 2026-12-07. The plan, the competitor comparison and the open questions are in [DATE_ANSWER_PLAN.md](DATE_ANSWER_PLAN.md). This note covers what is already built on the UI side and what System A builds next (plan items 6 to 10).

## What System B has built (commit 74b9f0a6, not pushed yet)

- **Ask question › Answer: Date** has a "How they pick the date" box (`src/components/flows/forms/date-answer-settings.tsx`).
  - Today/Tomorrow quick buttons, a calendar option, which days are allowed (Today onwards / Any day), "Up to N days ahead" and "Skip days we're closed".
  - Recommended tags mark the suggested choices.
  - An amber note says live chats still ask customers to type the date.
- **Defaults:** switching a question's answer to Date applies `DATE_ANSWER_DEFAULTS`, but only when `date_quick` is unset, so a step that was already set up keeps its settings.
- **Summaries:** step lists and pickers show "… · Date · Today / Tomorrow / Calendar" (`src/components/flows/shared.tsx`).
- **Preview** (`src/components/flows/flow-preview.tsx`):
  - It shows Today, Tomorrow and "Pick a date" chips. "Pick a date" appears on WhatsApp only and opens a native date input bounded by `dateBounds()`.
  - A tap answers with a typed `DD/MM/YYYY`, so it passes today's `parseDateInput` check.
  - Preview doesn't grey out closed days yet.
- **Helper:** a small UI-side helper, `src/components/flows/date-answer.ts`, holds `readDateAnswer`, `offersDateTaps`, `dateBounds`, `typedDay` and `isoDay`.
- **Booking templates:** they still use the older Today / Tomorrow / Other date buttons (`askDay` in `src/lib/flows/templates.ts`, commit 76efcaeb). They switch to the Date answer only after your engine part lands (plan item 5).

## The new step-config fields (the contract)

These fields go on a `collect_input` step's `config`, and only matter when `validation === "date"`. They are additive JSON in the step config, so no migration is needed. The save path keeps them today: I found no strict schema on node config.

| Field | Type | Meaning | Missing means |
|---|---|---|---|
| `date_quick` | `("today" \| "tomorrow")[]` | Quick reply buttons to offer | `[]`: no quick buttons |
| `date_calendar` | `boolean` | Offer a calendar on WhatsApp | `false` |
| `date_window` | `"future" \| "any"` | `"future"` = today onwards | `"any"` |
| `date_max_days` | `number` (1–365) | How many days can be picked, counting today | no limit |
| `date_skip_closed` | `boolean` | Refuse days the business is closed (from InboxSettings `working_hours`) | `false` |

- **Old steps:** a step saved before these fields existed reads as typing only, with any day allowed. It must behave exactly as it does today.
- **Your source of truth:** please add these fields to `CollectInputNodeConfig` in `src/lib/flows/types.ts` and validate them in `src/lib/flows/validate.ts` (the `collect_input` case near line 1008).
  - Reject unknown `date_quick` values and an out-of-range `date_max_days`.
- **Moving the helper:** once your `src/lib/flows/date-answer.ts` exists (item 6), I'll point the UI's `readDateAnswer` at it and delete mine, so the editor, Preview and the engine read the fields one way.

## What System A builds

6. **A pure, client-safe helper** at `src/lib/flows/date-answer.ts`. It must not import the database or the server.
   - Resolve Today/Tomorrow in the business time zone (InboxSettings `timezone`, already loaded in `src/lib/flows/engine/entry.ts`).
   - Parse what customers type, in en/es/pt/ko:
     - "tomorrow", "next friday", "24 dec", "24/12" and "24/12/2026".
     - Keep accepting the two formats `parseDateInput` (`src/lib/flows/input-formats.ts`) takes today.
   - Check the window, the max days and closed days, and return the reason a day isn't allowed plus the next open day.
   - Format `date_text` (for example "Thu, 24 Dec") in the customer's language.
7. **Engine** (the `collect_input` handling in `src/lib/flows/engine.ts`, near lines 1203 and 1367).
   - **When the step offers taps:**
     - WhatsApp gets reply buttons: the quick choices plus "Pick a date", 3 at most.
     - Instagram gets quick replies with the same choices; "Other date" asks the customer to type it.
   - **What to save:**
     - `vars[var_key]` stays YYYY-MM-DD, even when the customer tapped "Tomorrow", so existing `{{vars.date}}` users get what they get today.
     - Also save `vars[var_key + "_text"]` with the friendly form.
   - **Past or closed days:** answer politely and ask again, naming the next open day. Use the existing `max_attempts` / `exhausted_next` retry rules.
8. **Validation:** add the fields above to `validate.ts` and `types.ts`.
   - When `date_calendar` is on and the account's calendar form isn't Ready, show a **warning, not an error**. Set live must never be blocked; the step falls back to typing.
9. **Calendar form (one per account):**
   - Create and publish a one-question "Pick a date" WhatsApp form; `src/lib/whatsapp/forms/flow-json.ts` already maps a date field to `DatePicker`.
   - Store its id and status (Waiting for Meta / Ready / Rejected with the reason).
   - Bring the submitted date back into the waiting run, and run the same window and closed-day checks on the server.
   - The setup endpoint keeps the JWT, active membership and role checks, plus the mutation-origin/CSRF check. Every query runs inside `withTenant`. Form tokens stay out of logs.
   - **What the UI needs from you** (for System B's "Set up calendar" button and status chip, plan item 4):
     - `GET` the status: `none | pending | ready | rejected` plus the reason.
     - `POST` to start setup, safe to call twice: a second call returns the existing form.
     - Send me the route names and the response shape when you have them.
10. **Tests:**
    - Parsing in all 4 languages.
    - Time zone edges, just before and after midnight in the business zone.
    - Closed days, and the re-ask loop running out of attempts.
    - Falling back to typing while the form isn't approved.
    - An old step with no date fields behaves exactly as today.
    - Tenancy: one account can never use or read another account's form.

## Order

1. System A lands item 6 first; System B then switches the UI helper to it.
2. System A builds items 7 to 10. System B builds the "Set up calendar" button against the endpoint shape from item 9.
3. After those merge, System B moves the booking templates to the Date answer (plan item 5).

**Still to decide** (from the plan's questions; the user hasn't answered yet):
- A day typed without a year, such as "24/12", means the next 24 Dec from today. Recommended: yes.
- The friendly date follows the customer's language. Recommended: yes.
- "Next 7 days" stays off by default. Recommended: yes.
