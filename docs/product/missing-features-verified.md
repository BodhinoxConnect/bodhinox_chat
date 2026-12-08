# What is missing in Bodhinox Connect (one checked list)

8 December 2026. Compared with AiSensy, WATI, Zorcha, HubSpot, Zoho (CRM, Bigin, One), Freshsales, Kylas, TeleCRM, LeadSquared, Interakt, Gallabox, DoubleTick, WhatChimp and ManyChat. Checked against the code on main (commit e7b0df49).

**How far this was checked:** by reading and searching the code. Nothing was run, and nothing was tried on the live app. Server settings (Railway) could not be seen.

Effort is a rough guess: S = a few days, M = one to two weeks, L = several weeks.

## Fix before launch

| # | Problem | What to do | Effort |
|---|---|---|---|
| 1 | Delhivery and Shipway courier cards can be used although never tested. The register says they are hidden. | Set DELHIVERY_DISABLED=true and SHIPWAY_DISABLED=true in Railway, if not already set. The cards then still show, as unavailable. | S |
| 2 | The pricing page plan comparison can advertise Instagram, Meta Ads and online meetings while they are switched off. It reads the plan only, not the switches. | Hide those rows until each is live. | S |
| 3 | Published prices (BILL-07). The pricing page shows prices only when billing keys and plan prices are set, and its buttons go to sign-up, not payment. | Add the keys and prices; decide whether checkout is needed on that page. | S to M |
| 4 | Meta approval for Instagram and Ads. Much is built and hidden behind it. | Follow up with Meta. | Waiting |
| 5 | Campaign cost shows nothing until the message rate card is filled. | Fill the rate card. | S |
| 6 | The production backup restore drill is still marked as waiting for the owner. | Do one test restore. | S |
| 7 | No error-monitoring service; only a health check and an alert webhook. | Add one, or accept the risk. | S |
| 8 | The developer MCP package is still named after the original open-source project and points to it. Help articles (hidden) also use the old name "wacrm". | Rename before publishing or turning Support on. | S |
| 9 | No feature in the register is marked as verified on the live app. | Run the V1 launch test checklist. | M |
| 10 | Some features work only if server settings are filled in: Google sign-in keys, platform AI keys, Razorpay keys (billing and shop), plan prices, and add-on prices (BILLING_ADDON_PRICES; without it add-ons sell nothing). | Check these in Railway. | S |

## Missing: build next (V1.1)

| # | Feature | Today | Who has it | Effort | Register |
|---|---|---|---|---|---|
| 1 | Follow-up tasks on contacts, deals and chats, with due alerts and "My tasks" | Tasks only under Appointments; no due alert | HubSpot, all Indian CRMs | M | New |
| 2 | Website chat widget | Missing | HubSpot, WATI, Interakt, Gallabox | M | INTEG-06 |
| 3 | Website lead form, incoming webhook, Zapier/Pabbly, events from the customer's own software | Developer API only | Most rivals | M | INTEG-07 |
| 4 | New leads from ads and forms get an owner and an instant follow-up | New-contact automations start only from incoming messages | Bigin, Kylas, TeleCRM | M | New |
| 5 | Use the same number as the WhatsApp Business phone app | We refuse such numbers | AiSensy, WATI, WhatChimp | L | INTEG-10 |
| 6 | Instagram: run again on old comments, message variations, backup public reply, own hourly limit, post-share trigger, ignore thread replies, AI-written FAQ | Missing or partly | Zorcha, ManyChat (some) | M | IGAUTO-09 to 14 |
| 7 | Automatic retry of failed campaign messages | Only when Meta says we send too fast; otherwise a button | AiSensy, Interakt | M | CAMP-10 |
| 8 | Quote with GST as a PDF with a payment link, from a deal | Shop cart link only | HubSpot, Zoho, Freshsales, Kylas | M | New |
| 9 | Sales reports by salesperson and sales targets | Basic pipeline totals; no targets | Most CRMs | M | New |
| 10 | Import leads from IndiaMART | Missing | Kylas, TeleCRM, DoubleTick | M | New |
| 11 | Reminder for an unpaid payment link | No automatic reminder | Interakt, WhatChimp | S | New |
| 12 | Ask cash-on-delivery buyers to pay online | Discount at checkout only | Interakt | S to M | New |
| 13 | Birthday and date-based messages, repeating yearly | A flow can wait for a date once | AiSensy, WATI | S | AUTO-12 |
| 14 | Tap to call and note the call result | Missing | All Indian CRMs | S | New |
| 15 | AI fills contact details and moves the deal stage | AI adds labels and a lead score only | Gallabox, DoubleTick | M | New |
| 16 | Holiday dates for away replies | Holidays only for appointments | Gallabox | S | New |
| 17 | Add to phone home screen | Not available | Rivals have store apps | S | SETTINGS-08 |
| 18 | WhatsApp link and QR code maker | Missing | AiSensy, WATI | S | CAMP-12 |
| 19 | Customer rating after a chat is closed | Only after bookings | HubSpot | S | New |
| 20 | AI flow builder for Instagram on screen | Server part exists; no screen | Our own gap | S | AUTO-11 |
| 21 | Hindi and Indian languages | English, Spanish, Portuguese, Korean | WATI (AI replies) | M | SETTINGS-07 |

## Missing: later (V2)

| Feature | Effort | Register |
|---|---|---|
| WhatsApp calling and AI voice agent | L | INTEG-08 |
| AI agent acts in other systems and remembers customers | L | AI-09 |
| HubSpot and Zoho connections | M | INTEG-11 |
| Pay inside the chat (WhatsApp Pay) | L | SHOP-17 |
| Support tickets with number, priority and type | M | New |
| Company records linking several contacts | M | New |
| Deal import and export by CSV | S | New |
| Google Calendar two-way sync | M | New |
| Email inbox and sync | L | New |
| Link-in-bio without a shop, with Instagram grid and history | L | IGAUTO-15 |
| Web forms sent from an Instagram DM | L | IGAUTO-16 |
| Digital product delivery on Instagram | S | IGAUTO-17 |
| Webinars, events, courses, tips | L | IGAUTO-18 |
| AI review of all chats for unhappy customers and agent quality | L | New |
| SMS or RCS when a campaign message fails | L | New |
| Store phone app | L | New |
| WhatsApp groups, Tally connection (ask customers first) | L | New |

## Not worth building now

HR and payroll, accounting, social post scheduling, a website builder, custom objects, field-sales GPS tracking, business-card scanner, Messenger and TikTok chats, Google Ads, virtual numbers, short link rotation, country-based pricing, custom domain, single sign-on, IP allow list, automatic chat deletion.

## Register corrections (the register itself was not edited)

| ID | Register says | The code shows |
|---|---|---|
| CAMP-11 | Required | Already built; needs the rate card. Mark Build. |
| SHOP-16 | Hide | Not hidden unless the two Railway settings are on. |
| INTEG-04 | MCP client | It is an MCP server. |
| INTEG-09 | More webhook events needed | Deals, forms, orders and shipping exist. Only contact and tag events are missing. |
| INBOX-11 | Side panel shows activity | Only chat handling history; the full timeline is on the contact profile. |
| AUTO-11 | Required | Server part built; no screen offers it. |
| AUTO-12 | Required | Partly: a flow can wait until a contact's date. |
| CAMP-10 | Required | A "Retry failed" button exists. |
| IGAUTO-15 | Required | A link page exists for shops. |
| ADS-02, AUTO-10, SALES-06 | Hide | Switched off, but still visible as unavailable. |

## Smaller features seen on rival sites (quick code search)

| Feature | Seen at | Our code |
|---|---|---|
| Campaign calendar | WATI | Not found |
| Turning voice notes into text | WATI | Not found |
| Chatbot reports | WATI | Partly: counts per step on the flow canvas |
| Time-based automation rules | WATI | Found |
| Typing indicator | WATI | Found |
| Product reviews in the shop | Zorcha | Found |
| Upsell offers in the shop | Zorcha | Not confirmed |
| Saving half-filled forms | Zorcha | Not found |
| Status ads, lead-form ads, AI ad video, connection to AI assistants, WhatsApp usernames | AiSensy, WATI | Not compared |

## Could not verify

| Item | Why |
|---|---|
| Which switches and keys are set on the live server | Not visible from the code. |
| Whether "Build" features work | Of 104 register rows, 96 had matching code, 1 was partly right, 1 was mislabelled, 6 depend on server settings. Nothing was run. |
| Some rival prices (ManyChat, Kylas, Zoho India) | From third-party pages. Check before quoting. |
| ManyChat "message new followers" (beta) | Our app says Instagram does not allow it. Check Meta's current rules. |
| Anything marked Missing | Rests on searching the code. |
