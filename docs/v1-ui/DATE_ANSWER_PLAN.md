# "Date" answer type: plan (not built)

Status: a plan for the user's OK. No code yet. It ends with what System B (UI) and System A (engine, Meta, tests) each build.

## What the others do (checked 2026-12-07 from their help pages and articles)

- **ManyChat:** its Data Collection step has a **Date** reply type, with a date picker on Messenger. **On WhatsApp it has no date input** (there is an open community request). WhatsApp users ask for the date as text or buttons, or link out to Calendly.
- **AiSensy:** it uses **WhatsApp Flows** (Meta's in-chat forms). You build a form with a date picker in a separate no-code builder, wait for Meta's approval, then attach it to a chatbot button or template. It also sells an AI booking agent that checks real availability.
- **Bodhinox today:**
  - Ask question can check that an answer is a date, but only accepts 2026-12-24 or 24/12/2026.
  - The booking templates offer Today / Tomorrow / Other date buttons (commit 76efcaeb), which save the *word*, not the date.
  - Send form can open a WhatsApp calendar, but only for a form the account has built and published itself.
  - Book appointment offers real free times.

## What we build: one step that does all of it

In **Ask question**, the answer type "Date" gets its own settings, so a booking flow is one step instead of five.

### What the customer sees

**WhatsApp** (at most 3 reply buttons):

```
Which day would you like to come?
[ Today ]  [ Tomorrow ]  [ Pick a date ]
```

- **Pick a date** opens a calendar inside WhatsApp (a Meta form, see "One-click calendar").
  - Past days are greyed out, and so are days the business is closed.
- If the calendar isn't ready yet (not approved by Meta), **Pick a date** asks for the date in plain words instead.
- With "Show the next 7 days" on, the step sends a list instead: Today, Tomorrow, Fri 12 Dec … Thu 18 Dec, and Other date.

**Instagram** (no calendar exists there): quick replies Today, Tomorrow, the next few days, and Other date (typed).

**Typing works everywhere.** "tomorrow", "next friday", "24 dec", "24/12" and "24/12/2026" are all understood.
- A past day or a closed day gets a polite reply naming the reason and the next open day: "We're closed on Mondays. How about Tue, 16 Dec?"

**The bot answers with a friendly date:** "Great, Thu, 24 Dec it is!"

### What the author sets (Ask question › Answer: Date)

```
Answer          [ Date ▾ ]
Quick choices   [x] Today  [x] Tomorrow  [ ] Next 7 days
Calendar        [x] Let them pick from a calendar (WhatsApp)
                    ✓ Ready  ·  or  "Set up calendar" (one click, see below)
Which days      ( ) Any day   (•) Today onwards   ( ) Up to [60] days ahead
                [x] Skip days we're closed (from your working hours)
Save as         Date  →  shown as "Thu, 24 Dec" in messages
```

**Defaults** (the recommended choices are marked "Recommended" in the editor):
- Today and Tomorrow on.
- Calendar on.
- Today onwards, up to 60 days ahead.
- Skip closed days on, when working hours are set.

**On the canvas card:** "Asks for a date · Today / Tomorrow / Calendar".

**In Preview:**
- The phone shows the buttons.
- "Pick a date" opens a small calendar in the mock phone, with the same greyed-out days.
- Typed answers are checked with the same rules as the real chat.

### One-click calendar (better than AiSensy)

- **"Set up calendar"** creates a one-question form ("Pick a date") for the account, sends it to Meta, and links it to the step.
- **Status:** the step shows Waiting for Meta, Ready, or Rejected (with the reason).
- **One form per account**, reused by every date step. Rules such as past days and closed days are checked by our server when the date comes back. The form can also send its minimum and maximum date to the phone where Meta supports it.
- **Until it is Ready,** the step falls back to typing, so **Set live is never blocked**. The flow check shows a warning, not an error.

### What gets saved

- **`date`:** the real date as YYYY-MM-DD, in the business's time zone (from Inbox settings), even when the customer tapped "Tomorrow". Existing flows that read `{{vars.date}}` keep getting the format they get today.
- **`date_text`:** the friendly form, for example "Thu, 24 Dec", in the customer's language. The editor's "Insert answer" menu offers it as "[Date (friendly)]".
- **Your team sees the real date** in handoff notes and Inbox, so "Tomorrow" is never ambiguous the next day.

## Who builds what

**System B (UI, this computer)**
1. The Ask question settings block above, with Recommended tags, i18n in en/es/pt/ko, and checks at 320px.
2. The canvas card summary and the Simple builder row.
3. Preview: buttons, the mock calendar, and the typed-date rules.
   - The rules come from a shared, pure date helper (item 6), so Preview and the real chat agree.
4. The "Set up calendar" button and the status chip (calling System A's endpoint).
5. Booking templates switch from the Today/Tomorrow helper to the new Date answer type, once System A's engine part is merged.

**System A (engine, Meta, database, tests)**

6. A pure, client-safe date helper (`src/lib/flows/date-answer.ts`):
   - It parses natural dates in en/es/pt/ko and resolves Today/Tomorrow in the business time zone.
   - It checks the allowed window and closed days, and formats `date_text`.
7. Engine:
   - The date step sends buttons or a list on WhatsApp, and quick replies on Instagram.
   - It saves `date` and `date_text`.
   - It sends the polite re-ask for past or closed days.
8. Validation: the new config fields (`date_quick`, `date_calendar`, `date_window`, `date_max_days`, `date_skip_closed`). These are additive JSON in the step config, so no migration is needed.
9. Calendar form:
   - Create and publish the account's date form.
   - Store its id and status.
   - Take the submitted date back into the waiting run.
   - Keep JWT, membership and role checks, plus CSRF checks, on the setup endpoint. Keep form tokens out of logs.
10. Tests:
    - Parsing, time zone edges (just before and after midnight), closed days, and the re-ask loop.
    - The calendar fallback while the form is not approved.
    - Tenancy: one account can never use another's form.

**Order:**
- System A lands 6 first, so Preview and the engine share it.
- System B builds 1 to 4 against it on a `V1_UI_Change_P<n>` branch.
- System A wires 7 to 10 and merges.
- Then 5.
- Existing flows are unchanged throughout.

## Questions for the user

1. When the customer types a day without a year ("24/12"): the next 24 Dec from today? (Recommended: yes.)
2. Should the date format follow the customer's language (es "jue, 24 dic") or the business's? (Recommended: the customer's.)
3. Should "Next 7 days" be on by default for restaurants and salons, where most bookings are within a week? (Recommended: off by default, offered as a tip.)
