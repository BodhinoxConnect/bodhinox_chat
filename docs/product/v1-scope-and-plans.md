# V1 Scope and Plans (draft for decision, 9 December 2026)

Builds on `module-feature-register-v2.csv` and `competitor-gap-report.md`. Every item marked **Decide** needs the owner's answer before it is locked. Once locked, nothing new goes into V1. New ideas go to V1.1 or V2.

## 1. V1 scope (launch 1 January 2027)

**In V1:** every feature marked **Build** in the register (105 features across 17 modules), plus the V1 jobs below.

| # | V1 job | Owner | By |
|---|---|---|---|
| 1 | Set plan prices in Razorpay and load them, so `/pricing` shows plans and checkout works | Owner (Razorpay) + System A | 15 Dec |
| 2 | Confirm production switches and keys in Railway (Instagram, Ads, Zoom, Khaga Support, Sheets; set DELHIVERY_DISABLED and SHIPWAY_DISABLED to true; Google sign-in, AI and Razorpay keys; BILLING_ADDON_PRICES) | Owner | 12 Dec |
| 3 | Merge the P3 UI work System A is integrating (PRs #173-175 and the rest) | System A | 22 Dec |
| 4 | Test the paid journey end to end: sign up, trial, pay, invoice, limits | System A + tester | 26 Dec |
| 5 | Fill in the register's "Verified on live app" column | Tester | 28 Dec |
| 6 | Finish and test Khaga Support (P2 ticketing), then switch it on | System A + Owner | 20 Dec |
| 7 | Freeze: only bug fixes from 29 December | Everyone | 29 Dec |
| 8 | Hide Instagram, Meta Ads and online meetings in the pricing page plan comparison until each is switched on (it reads the plan, not the switches) | System A | 15 Dec |
| 9 | Fill the message rate card, so campaigns show their cost | Owner + System A | 15 Dec |
| 10 | Do one production backup restore drill | Owner | 20 Dec |
| 11 | Add error monitoring, or note that we accept the risk | System A | 20 Dec |
| 12 | Rename the developer MCP package and the hidden help articles (old names "wacrm" and the original project) | System A | 22 Dec |

**Hidden features in V1 (Decide):**
- **Instagram (11 features)** and **Meta Ads (2):** switch them on in V1 only if Meta approves them by **20 December**. Otherwise they ship in V1.1 with no code change, just the switch.
- **Zoom, Google Sheets, Delhivery/Shipway:** stay hidden in V1. Recommended, because they need approvals or live testing.
- **Khaga Support:** switch it on if the P2 ticketing work is finished by 20 December, otherwise V1.1.

**Not in V1 (moved to V1.1, January):** website chat widget, incoming webhook trigger and a Pabbly/Zapier app, Hindi, AI flow generator for Instagram, the "customer deleted this message" notice, bulk mark as unread.

**V2 (from February):** WhatsApp calling, re-run automations on old comments, DM variations, "delete for me", more webhook events.

## 2. Plans for V1

This is what the code ships with today, from the plan migrations. Your production values may differ if they were changed in Platform → Plans & prices, so check there.

| | Free | Starter | Growth | Scale | Enterprise |
|---|---|---|---|---|---|
| **Price / month (+GST)**, locked 9 Dec | ₹0 | ₹1,499 | ₹3,499 | ₹8,999 | Contact us |
| Yearly price (about 20% off), to confirm | | ₹1,199/mo | ₹2,799/mo | ₹7,199/mo | |
| Team seats | lowest | 3 | 8 | 20 | Custom |
| WhatsApp numbers | 1 | 1 | 2 | 5 | Custom |
| Instagram accounts | 1 | 1 | 2 | 5 | Custom |
| Contacts | lowest | 25,000 | 1,00,000 | 5,00,000 | Unlimited |
| AI credits / month | 0 | 500 | 3,000 | 10,000 | Custom |
| AI agents | 0 | 1 | 3 | 10 | Unlimited |
| Broadcasts, scheduling, click tracking, contact export | No | Yes | Yes | Yes | Yes |
| AI assistant, appointments, online store, Meta ads | No | Yes | Yes | Yes | Yes |
| Retargeting, API campaigns, public API, advanced reports, courier, Zoom, per-channel access | No | No | Yes | Yes | Yes |
| Audit log | No | No | No | Yes | Yes |
| Trial | 7 days of Growth, 14 days with a payment method (already built) |||||

**Meta message charges** are separate: you pay Meta directly through your WhatsApp account. Say so on the pricing page. It's a selling point, because some competitors add a markup.

## 3. Decisions for the owner

1. ~~Prices~~ **Decided 9 Dec:** ₹0 / ₹1,499 / ₹3,499 / ₹8,999 a month plus GST.
2. ~~Free plan~~ **Decided 9 Dec:** keep the Free plan, without broadcasting. New sign-ups still get the Growth trial first, then drop to Free.
3. ~~Instagram and Ads~~ **Status 9 Dec:** not yet approved by Meta. They stay hidden at launch and are planned for V1.1; if Meta approves before 20 Dec, switch them on for V1. The pricing page must not promise Instagram or Meta Ads until then.
4. ~~Khaga Support~~ **Decided 9 Dec:** in V1. System A must finish the P2 ticketing work and test it by **20 Dec**; then set `KHAGA_SUPPORT_ENABLED=true` (and the `SUPPORT_LINK_*` secrets if the SOP app link is ready) in Railway. If it is not ready by 20 Dec, it moves to V1.1.
5. ~~Add-ons~~ **Decided 9 Dec** (monthly + GST unless said; set in BILLING_ADDON_PRICES):

   | Add-on | Price | Why |
   |---|---|---|
   | Extra team seat | ₹499 / month | Starter is ₹1,499 for 3 seats, so about ₹500 a seat; below AiSensy ₹750 and WATI ₹1,299 |
   | AI credits, 1,000 (one-time, 90 days) | ₹299 | About ₹0.30 a credit; must stay above our AI cost per credit (check Platform → AI usage) |
   | AI credits, 5,000 (one-time, 90 days) | ₹1,299 | Bulk discount, matches Gallabox's 5,000 packs |
   | Extra WhatsApp number | ₹999 / month | Below WATI (about ₹2,400) |
   | Extra appointment staff | ₹199 / month | Small add for clinics and salons |
   | Extra storage, 10 GB | ₹299 / month | Covers storage cost with margin |
   | Extra Instagram account | ₹699 / month | Only once Instagram is switched on (V1.1) |

   Quarterly and yearly add-on prices follow the plan discount (about 20% off yearly).
6. ~~Who tests~~ **Decided 9 Dec:** the owner tests, using the checklist below.

**Status: V1 scope locked on 9 December 2026.** New requests go to V1.1 or V2.

## 4. Launch test checklist (owner, 26-28 Dec)

Use a new email and a real WhatsApp test number on app.bodhinoxconnect.in. Mark each line Pass or Fail, and note what you saw on a fail.

**Paid journey**
- [ ] Sign up, verify the email, land on Home with the Growth trial shown
- [ ] Pricing page shows Free / Starter / Growth / Scale with the locked prices and GST
- [ ] Buy Starter with Razorpay (test mode first, then one real payment)
- [ ] GST invoice appears and downloads; the plan shows as active
- [ ] Buy one add-on (extra seat); the seat limit goes up
- [ ] Hit a limit (invite a 4th member on Starter): a clear "upgrade" message appears
- [ ] Downgrade to Free at the period end; broadcasts are locked, nothing is deleted

**Core product**
- [ ] Connect a WhatsApp number; send and receive a message in the Inbox
- [ ] Create and send a template campaign to a small list
- [ ] Publish a flow (keyword reply) and trigger it from your phone
- [ ] Turn on the AI agent with one knowledge file; ask it a question on WhatsApp
- [ ] Add a contact, a deal in Pipelines and an appointment
- [ ] Add a product and place an order through the online store with Razorpay or COD
- [ ] Open Khaga Support and raise a ticket (once it is switched on)
- [ ] Check every page on a phone

After testing, fill in the "Verified on live app" column of the register.
