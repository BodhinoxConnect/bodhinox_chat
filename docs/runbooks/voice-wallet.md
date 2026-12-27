# Runbook: prepaid calling balance

For staff (ca3-a). A workspace pays for AI phone calls from a prepaid balance. This page covers the price, free credit, refunds, missing payments, chargebacks and every billing item of the balance.

Rules:

- All amounts in the balance are **without GST**. Razorpay shows amounts **with GST**. The console names both where it matters.
- The console never pays money out. It only changes the balance. Money goes back to a customer in **Razorpay's own dashboard**.
- Every change needs a reason of at least 10 characters. It is kept in Platform audit. The audit log of the workspace shows the customer that staff made the change (except a price), not the reason. Never put a phone number, card detail or other customer data into a reason.
- Nothing is deleted or undone. A mistake is corrected with a second entry.
- **Not checked yet with real Razorpay:** a payment, a refund, a dispute and the webhook events. **Not checked yet with a real call:** a charge.

## Where to find it

You need the console role **billing** or super admin, and a recent sign-in code. The support role cannot open any of it.

| What | Where |
|---|---|
| Price and usage | Platform > Voice health |
| One workspace: balance, top-ups, history, all actions | Platform > Subscribers > the workspace > Plan and features > Calling balance |
| Items that need a person | Platform > Billing reconciliation. They raise no alert: look every day |

Resolving an item only closes it. It moves no money and needs a note. A resolved item does not open again for the same payment, refund or dispute, so finish the work first.

## Set a price

Voice health > Set a new price. One price a minute for all workspaces, without GST.

- Leave the day empty to start at once, or choose a later day (midnight, India time). It cannot start in the past.
- A price is never changed or deleted. To replace one that has not started, set a new one for the same day.
- A call keeps the price of the moment it began.
- With the switch on and no price that has started, calls are free and money cannot be added.
- Tell customers before a price goes up. The app does not tell them.

## The monthly price of a number

(ca3-b) A customer's number costs a fixed price a month, taken from the calling balance. Screens for customers say "monthly price"; the code and this page also say rent. **Not checked with a real line.**

**Set it:** Voice health > Lines, the card for the monthly price. First the price per minute, then the price per number, then the switches. Without a price per minute nobody can add money, so no number is charged either.

- The first month is taken by `activate`. Without the money the line is not activated.
- After that an hourly job (`voice.rent`) takes each month on its first day. A month costs the price of the day it began. Only free money is taken: never money held for a call, never below zero.
- Our own lines (added without a request) and the demo workspace pay nothing.
- While a switch is off and while there is no price, nothing is taken, and that time is never charged later.
- While a workspace is being deleted nothing is taken either. When the deletion is cancelled, that time is free for a number whose month was not due yet when the deletion was asked for (India day). A month that was due already and not paid stays due, like any late month: calls are refused when its 7 days are over, and the new month starts at most 7 days before the day of payment. Each new deletion request counts by its own day: a month that became due by the day of a second request is due.
- Pausing a line does not stop the price. Removing it does. A started month is not paid back.
- The limits per day and month count calls only, not the price of a number.

**Not enough money:** the line works on for 7 days, the due day included. Then calls are refused with `rent_due` and callers hear the message. New money, or free credit from staff, is tried at once and the line works again by itself. The new month then starts at most 7 days before the day of payment, so the time without calls is not charged. **A number is never given back automatically.**

| Notice to owners and admins | When |
|---|---|
| Price due soon | 3 days before, when the balance does not cover it |
| Price due | On the due day, when it is not paid |
| Last notice | On the last of the 7 days |

With several numbers each notice looks at one number alone. **When several are due at once, a balance that covers only one of them gives no notice 3 days before**; it comes on the due day.

After 30 days without payment the item `line_rent_unpaid` opens. Look whether it was paid since, ask the customer, and decide whether to [give the number back](voice-line.md#giving-a-number-back).

## Free credit

Workspace > Add free credit. For free minutes, or to put something right.

- **Free credit is never paid back in cash.** All money that staff add counts as free credit, also when it puts back money taken by mistake.
- One credit can add at most as much as the largest top-up.
- Calls use up paid money first and free credit last.
- It makes no invoice.

## Refund

"Refundable now" beside a top-up is the most you can refund: paid money that is left, without free credit and without money held for running calls. A running call frees or takes its money some minutes after its end.

1. **Look in Razorpay first.** Find the payment by the id beside the top-up and see how much is already refunded.
2. **Console:** press Refund at the top-up, enter whole rupees without GST and a reason. This takes the money from the balance. The message then names the **total, with GST, that Razorpay must show** as refunded for this payment.
3. **Razorpay:** if it already shows at least that total, do not pay again. If it shows less, refund only what is missing.

Always the console first and Razorpay second. The other way round, the customer can spend the money in between, and an item opens (`topup_refund_unrecorded`).

The app makes no credit note for a refund. The accountant makes it by hand.

### The refund was already made in Razorpay

Do **not** pay again. Only record it:

1. Press Refund at the top-up for as much as it allows.
2. If it does not allow all of it, take the rest with **Take money > Paid money**, as far as the balance allows. Only free money can be taken.
3. Resolve the `topup_refund_unrecorded` item, with the amounts in the note.

Known limit: "Take money" does not name the top-up. After a later top-up the old one can look refundable again. The form then names a total that Razorpay already shows: do not take or pay it a second time.

## Take money back

Workspace > Take money. It can take only money that is free now, never below zero. Choose what you take:

| Choice | Use it when | Effect |
|---|---|---|
| Free credit given by mistake | You gave too much free credit | Lowers the free credit. What can be refunded stays the same. At most the free credit that is left |
| Paid money | A chargeback, or a refund already made in Razorpay | Takes paid money first, like a call, so less can be refunded afterwards |

"Paid money" cannot be undone: what you put back is free credit. If paid money was taken by mistake and the customer must get it in cash, refund it in Razorpay; the balance is already lower.

## A top-up was paid but is not in the balance

1. Wait a few minutes: the money comes with Razorpay's webhook.
2. Workspace > the top-up > **Check with Razorpay**. It asks Razorpay and adds what was really paid, once. It is safe to press again.

| Answer | Do |
|---|---|
| It was paid, the money is now in the balance | Done. Resolve the `topup_not_credited` item, if there is one |
| Already in the balance | Done. Same |
| The amount is wrong, or a part was refunded | See `topup_amount` below |
| No completed payment | Look at the order in Razorpay before you ask the customer to pay again. A payment can be authorised only, or refunded in full |
| There is a second payment | See "Second payment" below |

If it happens more than once, look at the webhook in Razorpay's dashboard: `payment.captured` must be switched on.

### A part was refunded before the credit

When a part of a payment was already refunded in Razorpay, the app never adds the rest by itself, and "Check with Razorpay" does not either. Choose with the customer:

- refund the rest in Razorpay too, and let the customer pay again; or
- add what is left, **without GST**, as free credit by hand. It can then never be refunded in cash, and the invoice has to be made by hand.

## Second payment for the same order

The second payment is not in the balance. Refund it **in Razorpay only**. Do nothing in the console: a refund there would take the first payment's money. This refund opens no item.

## Chargeback

Nothing is taken or blocked automatically. Answer the dispute in Razorpay's dashboard, in time.

- **Won:** resolve the `topup_dispute` item.
- **Lost:** Take money > **Paid money**, the amount without GST, as far as the balance allows. What was already spent on calls cannot be taken: note it in the item and tell the owner. Then resolve it.
- To stop further costs, pause the line.

## The balance differs from its history

Item `wallet_mismatch`, at most one a day, and a red note on the workspace page. The app corrects nothing. Credit, refund and Take money are off for this workspace; "Check with Razorpay" still works, and calls go on being charged.

Tell a developer at once, with the item's two amounts. Do not try to make the numbers fit. This should never happen, because the database moves the balance only together with a history row.

## Money left when a workspace is deleted

While a workspace is closing, its calls are refused and its balance stays. The delete window names the money that is left. **Refund it before the deletion**, as above.

After the deletion the balance and its history are gone. If money was left, or a payment had not reached the balance yet, the item `wallet_left` stays:

| Field | Meaning |
|---|---|
| `balance_paise` | All that was left, free credit included. **Not** what to pay back |
| `payments[].refundable_with_gst_paise` | What may be paid back for this payment, with GST, as Razorpay counts. Refund this in Razorpay |
| `payments[].refundable_paise`, `left_paise` | The same without GST, and what was left of that top-up |
| `uncredited_payment_ids` | Payments that never reached the balance. Look at each in Razorpay and refund it |

Amounts are in paise: 100 paise are 1 rupee. In Razorpay, look first whether the payment is refunded already.

## Every item and what to do

| Item | Means | Do |
|---|---|---|
| `topup_not_credited` | Our own look (1 hour, 1 day and 4 days after the order) found a paid order without its credit | Check with Razorpay, then resolve. **Can be a false alarm** when the webhook came just after the look: the top-up is then already "Paid" |
| `topup_amount` | Paid with another amount or currency, or partly or fully refunded before the credit. Nothing was added | Compare `amount_minor`, `refunded_minor` and `expected_paise`. Refunded in full: resolve. Else see "A part was refunded before the credit" |
| `topup_second_payment` | A second payment for a paid order | Refund it in Razorpay only, then resolve |
| `topup_unknown` | A payment with our mark, for an order we do not know: normally the workspace was deleted | Look at the payment in Razorpay and refund it there. The ids under `hint` came through a browser: a help, not a proof |
| `topup_refund_unrecorded` | Razorpay paid back more than was taken from the balance here (both with GST) | See "The refund was already made in Razorpay". **False alarm** after you refund a payment that was refused for its amount: it was never in the balance. Resolve it |
| `topup_dispute` | The customer's bank disputes a payment. Without a workspace when that is deleted | See "Chargeback" |
| `wallet_mismatch` | Balance and history differ | See "The balance differs from its history" |
| `wallet_left` | A deleted workspace had money left | See "Money left when a workspace is deleted" |
| `line_rent_unpaid` | A customer's number has not been paid for 30 days | See "The monthly price of a number" |
| `line_left`, `line_provider_mismatch` | A phone number to check or give back at Plivo, or one in the wrong place. With the reason `busy`: five calls of the AI in a row ended as busy | See [voice-line](voice-line.md#giving-a-number-back), for `busy` [there](voice-line.md#five-times-busy) |
| `invoice_unissued` with a `topup_id` | The money was added, but its GST invoice could not be made, for example because the buyer's billing details changed after the payment began, or the seller's state is not set | The customer keeps the money. Correct the cause for the next payment. No button makes this invoice: have the accountant make it, then resolve |

"Re-fetch from provider" is about subscriptions, so these kinds, except `invoice_unissued`, do not show it.

## What customers are told

Owners and admins get these in the app and by email. Only while calls are charged.

| Notice | When | Once per |
|---|---|---|
| Calling balance is low | The whole balance, held money included, covers less than 30 minutes | Top-up or free credit |
| Calling balance is used up | The whole balance, held money included, covers less than 2 minutes | Top-up or free credit |
| Spending limit for calls reached | A call was refused by a limit, and by the calls of that day the limit is reached | India-time day of that refused call; once a month when it is the limit of the month. A limit that was changed to another amount and is reached again is told again |

A call refused before a member saved other limits raises no notice after that. A limit set back to an amount already told in the same day or month stays quiet.

Held money counts because it may come back when the calls end. So a call can be refused for its balance while other calls run, without a notice: the call list shows the reason. After new money arrives, each balance notice can come once more. The Calling agent page and the balance card also warn about a low or used-up balance and a limit that is reached.

## Why a call was free

A call is charged only when the phone company confirmed it and our length is known.

| Reason | Meaning |
|---|---|
| `missed`, `failed` | The call was not answered, or it failed |
| `our_fault` | Our service or a provider of ours ended it |
| `no_length` | Our service lost its last report, and it did not come within an hour |
| `not_confirmed` | The phone company does not know the call. See [voice-line](voice-line.md), Repair |
| `no_word` | No word from the phone company for 72 hours |
| `wait` | Not decided yet |

## Known limits

- **A call whose report never comes is free.** That is meant: when we cannot prove a call, we do not charge it. Many such calls are a problem: look at Voice health.
- **The usage report alone does not prove that calls are charged.** "Calls to charge" and "Cost" are worked out by the rule, also while the switch is off or before a price. "Calls charged" and "Charged" are what was really taken. Compare the two, and one workspace's history with its calls.
- The report is too low for deleted calls (speech and AI) and for calls taken over by a second agent. The phone company's numbers are kept for 30 days.
- A limit stops the next call, never a running one.
- While the switch is off, calls are free. To stop costs, pause the line or turn voice off.
- No automatic top-up, refund or credit note, and one price for all workspaces.

## Related

[Railway: prepaid calling balance](../deployment/railway.md), [feature flags](../release/feature-flags.md), [AI calling line](voice-line.md), [delayed payments](delayed-payments.md), [refunds of a workspace's own customers](refunds.md).
