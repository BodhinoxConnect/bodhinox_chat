# WhatsApp: AiSensy and WATI vs Bodhinox Connect

Checked 8 December 2026 from aisensy.com and wati.io, and the Bodhinox feature register and code on this branch. Prices and features can change at any time. Nothing was tested inside either product.

## Status key

| Word | Meaning |
|---|---|
| Have | Built and in V1 (our register says "Build"). Not yet checked on the live app. |
| Hidden | Built but switched off until Meta or Google approves it, or until it is tested. |
| Partly | Some of it exists. The note says what is missing. |
| Missing | Not built. |

In the AiSensy and WATI columns, the word is the cheapest plan that includes the feature. "All" means every plan. "Not seen" means we did not find it on the pages we read, which does not prove they lack it.

## Prices (rupees per month, before GST)

| Product | Plan | Price | Users included | Main limits |
|---|---|---|---|---|
| AiSensy | Free | ₹0 | Not stated | No broadcasting; 10 tags, 5 custom fields |
| AiSensy | Basic | ₹1,500 | 1 owner + 5 | 40 messages a second; 10 lists, 2 segments |
| AiSensy | Pro | ₹3,200 | 1 owner + 5 | 100 tags, 25 lists, 10 segments |
| AiSensy | Premium | ₹9,100 | 1 owner + 9 | 250 messages a second; 1 webhook |
| AiSensy | Unlimited | ₹45,000 | Up to 200 | 1,000 messages a second; 3 webhooks |
| AiSensy | Enterprise | Custom | Custom | SSO, SLA support |
| WATI | Growth | ₹2,699 | 3 (no extra users) | 15,000 broadcasts a month, 2 chatbots, 1,000 automation runs |
| WATI | Pro | ₹5,799 | 5, then ₹1,299 each | 2,000 automation runs, 2 forms, 2 webhooks |
| WATI | Business | ₹16,799 | 5, then ₹2,199 each | 5,000 automation runs, 10 forms, 4 webhooks |
| Bodhinox | Free | ₹0 | Lowest | No broadcasting |
| Bodhinox | Starter | ₹1,499 | 3 | 25,000 contacts, 500 AI credits |
| Bodhinox | Growth | ₹3,499 | 8 | 1,00,000 contacts, 3,000 AI credits |
| Bodhinox | Scale | ₹8,999 | 20 | 5,00,000 contacts, 10,000 AI credits |

AiSensy prices are billed monthly (5% off quarterly, 10% off yearly). WATI prices above are billed quarterly. Our earlier competitor report had about ₹2,999, ₹6,499 and ₹18,499 billed monthly (partly from third-party pages).

## Add-ons and message charges

| Item | AiSensy | WATI | Bodhinox |
|---|---|---|---|
| Chatbot flows | ₹2,500 a month for 5 chatbots | Included, 2 on Growth | Included |
| AI chat agent | ₹1,350 a month for 1,000 AI messages | Included with credits; more at ₹1,600 a month | Included from Starter, by AI credits |
| Extra team member | ₹750 a month | ₹1,299 or ₹2,199 a month | ₹499 a month |
| Extra WhatsApp number | Not seen | ₹2,499 a month | ₹999 a month |
| Extra automation runs | Not seen | ₹1,000 a month per 1,000 | No per-run charge seen |
| Shopify | Included from Basic | About $4.99 a month extra | Included |
| Message charges | Marketing ₹1.09, others ₹0.145 | WATI's own rate card | You pay Meta directly |

## Inbox and team

| Feature | AiSensy | WATI | Bodhinox | Where | Notes |
|---|---|---|---|---|---|
| Shared team inbox, assign, transfer | All | All | Have | Inbox | |
| Automatic assignment and routing rules, round robin | Pro | Pro (round robin: Business) | Have | Settings › Inbox | |
| Agents see only their own chats | Pro | Business | Have | Settings › Inbox | |
| Hide phone numbers from agents | Premium | Business | Have | Settings › Team | |
| Teams, role permissions, per-number access | Pro | Pro | Have | Settings › Team | |
| Quick replies, tags, notes, filters | All | All | Have | Inbox | |
| Working hours and away reply | Not seen | All | Have | Settings › Inbox | |
| AI translation of chats | Not seen | All (beta) | Have | Inbox | |
| AI chat summaries and suggested replies | Not seen | Growth | Have | Inbox | |
| Show the agent's name to the customer | Not seen | Pro | Missing | | We show it to the team only. Based on a code search. |
| Delete old chats automatically | Not seen | Business | Missing | | |
| Allow logins only from chosen IP addresses | Not seen | Business | Missing | | |
| Android and iPhone app | All | All | Partly | | Our website works on phones and sends browser alerts. No store app. |

## Campaigns and templates

| Feature | AiSensy | WATI | Bodhinox | Where | Notes |
|---|---|---|---|---|---|
| Broadcasts to tags, lists, segments, CSV | Basic | All | Have | Campaigns | |
| Retargeting | Basic | Pro | Have | Campaigns | |
| Schedule a campaign | Pro | Pro | Have | Campaigns | |
| Click tracking | Pro | Pro | Have | Campaigns | |
| Carousel, coupon and limited-time offer templates | Pro (carousel tracking) | Pro | Have | Templates | |
| Send from your own software (API campaigns) | Basic | All | Have | API campaigns | Our Growth plan and above. |
| Automatic retry of failed messages | Pro | Pro | Partly | Campaigns › Retry failed | We retry by ourselves only when Meta says we send too fast. Other failures need the button. The earlier competitor report counted this as covered. |
| Campaign spend and return (ROI) | Pro | Business (Shopify) | Partly | Campaigns | We show delivery, reads and sales per campaign, not the money spent on messages. |
| Schedule a CSV list; repeat a number in a CSV | Pro; Premium | Not seen | Have | Campaigns | |
| How long a template stays deliverable (TTL) | Premium | Not seen | Missing | | |
| Drip sequences | Not seen | Pro | Have | Automation › Sequences | |
| AI writes templates and campaigns | Not stated (AI helpers) | All (beta) | Have | Templates, Campaigns | |
| Birthday and date-based messages | Pro | Business (reminders) | Missing | | We have timed and appointment triggers, no "on this date field". |

## Contacts

| Feature | AiSensy | WATI | Bodhinox | Where | Notes |
|---|---|---|---|---|---|
| Contacts, custom fields, import and export | All | All | Have | Contacts | AiSensy has unlimited contacts; ours are limited by plan. |
| Segments and lists | Basic | All | Have | Contacts | |
| Lead stages and contact owner | Not seen | Pro | Have | Pipelines, Contacts | |

## Chatbots, forms and AI

| Feature | AiSensy | WATI | Bodhinox | Where | Notes |
|---|---|---|---|---|---|
| Drag-and-drop chatbot builder | Add-on | All | Have | Automation › Flows | |
| Keyword, welcome and away replies | Add-on | All | Have | Automation › Basic | |
| Delays and no-answer timeout in a flow | Pro | Pro | Have | Flows | |
| Flow calls other software | Add-on | Pro | Have | Flows › API request | |
| AI builds the chatbot from a sentence | Add-on | Not seen | Have | Flows | WhatsApp only. |
| WhatsApp Forms | Not stated | Pro | Have | Forms | No limit on number seen on our side. |
| AI agent trained on website and files | Add-on | All | Have | Khaga AI | |
| AI agent hands over to a person | Add-on | All | Have | Khaga AI | |
| AI agent does tasks in other systems (CRM, order lookup) | Add-on | All | Partly | Flow actions | Our AI answers and runs flow goals; it cannot call outside tools on its own. |
| AI long-term memory of each customer | Add-on | Not seen | Missing | | Based on the feature documents. |
| AI voice agent on calls and website | Not seen | Beta, plan not stated | Missing | | Part of calling, already in the register. |
| AI helper that operates the dashboard for you | Named, plan not stated | Plan not stated | Missing | | |
| Languages for AI replies | English only | 30+ | Have | Khaga AI | Not tested language by language. |

## Selling and payments

| Feature | AiSensy | WATI | Bodhinox | Where | Notes |
|---|---|---|---|---|---|
| WhatsApp catalogue, cart and orders | Add-on | All | Have | Shop | |
| Payment collection (UPI, cards) | Not stated | Pro | Have | Payment links (Razorpay) | |
| Pay inside the chat (WhatsApp Pay) | Not stated | Business | Missing | | We send a Razorpay link. |
| Shopify: orders, abandoned cart, COD confirm | Basic | All (paid add-on) | Have | Settings › Integrations | Not yet tested against a live store. |
| WooCommerce | Basic | All | Have | Settings › Integrations | Not yet tested against a live store. |
| Web pages that open inside WhatsApp (webviews) | Not stated | Not seen | Missing | | |

## Ads

| Feature | AiSensy | WATI | Bodhinox | Where | Notes |
|---|---|---|---|---|---|
| Know which ad a chat came from, start a flow | All | All | Have | Ad-click trigger | |
| Several ads start the same flow | Premium | Not seen | Have | Ad-click trigger | |
| Create and manage Meta ads | All | Not seen | Hidden | Ads | Needs Meta approval. |
| Ad reports and sales per ad | Not stated | Business | Hidden | Ads | Needs Meta approval. |
| Send results back to Meta (conversion tracking) | Not stated | Business | Hidden | Ads › Conversions | Needs Meta approval. |
| Google ads | Named, plan not stated | Business | Missing | | |
| Free ad credit | Free (1,000 credits) | Not seen | Missing | | A marketing offer, not a feature. |

## Channels and calling

| Feature | AiSensy | WATI | Bodhinox | Where | Notes |
|---|---|---|---|---|---|
| Instagram DMs and comment automation | Not seen | All | Hidden | Instagram | Needs Meta approval. |
| Facebook Messenger, TikTok, RCS chats | Not seen | All | Missing | | |
| SMS | Not seen | Business | Missing | | |
| WhatsApp calling, recording, transcripts | Not seen | All | Missing | | Already in the register (INTEG-08). |
| Website chat widget | Free button tool | All | Missing | | Already in the register (INTEG-06). |
| WhatsApp link and QR code generator | Free tool | Not seen | Partly | Shop | We make a QR for the shop only. |
| Keep using the WhatsApp Business phone app on the same number | Yes, plan not stated | Yes, plan not stated | Missing | Settings › Numbers | Today we refuse such numbers. |

## Setup, developers and integrations

| Feature | AiSensy | WATI | Bodhinox | Where | Notes |
|---|---|---|---|---|---|
| Official WhatsApp API, quick signup | All | All | Have | Settings › Numbers | |
| Blue tick help | Free | All | Partly | Verification checklist | Checklist only; they apply for you. |
| Indian virtual number | ₹2,000 a year | Not seen | Missing | | A service to resell, not software. |
| Public API | Basic (more from Pro) | All | Have | API & webhooks | Our Growth plan and above. |
| Webhooks to your software | Premium | Pro | Have | API & webhooks | |
| Zapier and Pabbly | Marketplace | All (Pabbly: Pro) | Missing | | Already in the register (INTEG-07). |
| Google Sheets | Marketplace | All | Hidden | Integrations | Needs Google approval. |
| CRM connections (HubSpot, Zoho, Salesforce, LeadSquared) | Marketplace | Zoho: All; HubSpot: Pro; Salesforce: Business | Missing | | Possible today through our API only. |
| Audit log | Enterprise | Not seen | Have | Settings | |
| Single sign-on (company login) | Enterprise | Not seen | Missing | | We have Google sign-in. |
| Your own web address (custom domain) | Not seen | Business | Missing | | |

## Reports and support

| Feature | AiSensy | WATI | Bodhinox | Where | Notes |
|---|---|---|---|---|---|
| Campaign and team reports | Basic | All (more from Pro) | Have | Analytics | |
| Download and scheduled reports | Premium | Pro | Have | Reports | |
| Fast-tracked setup help | Premium | Business | Missing | | A service, not software. |
| Help, onboarding call, account manager | Premium and up | Business | Partly | Khaga Support | Support is a service to staff, not software. |

## Worth building (ranked)

First: publish prices and get Meta approval for Instagram and Ads. Both are already in the plan.

Effort: S = a few days, M = one to two weeks, L = several weeks. Rough estimates.

| Rank | Feature | Why it matters | Effort | Release |
|---|---|---|---|---|
| 1 | Website chat widget (already in register) | Captures website leads | M | V1.1 |
| 2 | Incoming webhook trigger, Zapier and Pabbly (already in register) | How Indian small businesses connect their tools | M | V1.1 |
| 3 | Use the same number as the WhatsApp Business app | Many small businesses will not give up the phone app | L | V1.1 |
| 4 | Automatic retry of failed campaign messages | Both rivals do it; more messages arrive | M | V1.1 |
| 5 | Birthday and date-based messages | Easy to sell to salons, clinics, shops | S | V1.1 |
| 6 | Show message cost before sending and spend per campaign | Fewer surprise bills, shows return | M | V1.1 |
| 7 | WhatsApp link and QR code generator | Cheap way to get chats | S | V1.1 |
| 8 | Hindi and Indian languages (already in register) | Reach beyond English | M | V1.1 |
| 9 | WhatsApp calling (already in register) | WATI includes it on every plan | L | V2 |
| 10 | AI agent does tasks in other systems, remembers customers | The direction both rivals are going | L | V2 |
| 11 | HubSpot and Zoho connections | Larger customers ask for them | M | V2 |
| 12 | Pay inside the chat (WhatsApp Pay) | Fewer steps to pay | L | V2 |
| 13 | Phone app (start with "add to home screen") | Both rivals have store apps | M | V2 |

Calling is in V2 in the competitor gap report; this list keeps it there.

Not worth building now: Messenger, TikTok, RCS and SMS channels, Google ads, virtual numbers, webviews, custom domain, single sign-on, IP allow list, automatic chat deletion.

## Not verified

- AiSensy's pages disagree on what the Free plan includes (chatbots and AI agents appear on one page and are paid add-ons on the pricing page). This report follows the pricing page.
- WATI monthly and yearly prices and per-message rates were not captured.
- Several feature pages of both companies were not read, so "Not seen" may be wrong.

## New register rows

Items already marked Required in the register (widget, incoming webhook, calling, Hindi) are not repeated.

| Module | Feature | Status | Note | Release |
|---|---|---|---|---|
| INTEG | Use a number that is also on the WhatsApp Business app | Required | AiSensy/WATI gap | V1.1 |
| CAMP | Automatic retry of failed campaign messages | Required | AiSensy/WATI gap | V1.1 |
| AUTO | Birthday and date-based messages | Required | AiSensy/WATI gap | V1.1 |
| CAMP | Message cost before sending and spend per campaign | Required | AiSensy/WATI gap | V1.1 |
| CAMP | WhatsApp link and QR code generator | Required | AiSensy/WATI gap | V1.1 |
| AI | AI agent actions in other systems and customer memory | Required | AiSensy/WATI gap | V2 |
| INTEG | HubSpot and Zoho connections | Required | AiSensy/WATI gap | V2 |
| SHOP | Pay inside the chat (WhatsApp Pay) | Required | AiSensy/WATI gap | V2 |
| SETTINGS | Phone app (add to home screen first) | Required | AiSensy/WATI gap | V2 |
