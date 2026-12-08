# Instagram: Zorcha vs Bodhinox Connect

Checked 8 December 2026 from zorcha.com (pricing, help centre, compare pages) and the Bodhinox code (main, commit e7b0df49) and feature documents. Rechecked the same day. Zorcha can change at any time.

## What the status words mean

| Word | Meaning |
|---|---|
| **Have** | Customers can use it today. |
| **Hidden** | Hidden until Meta approval: built, but all Instagram features are switched off (`INSTAGRAM_ENABLED`) until Meta approves our app. Not yet checked live with Meta. |
| **Partly** | Some of it exists. The note says what is missing. |
| **Missing** | Not built. |

## Zorcha prices (US dollars per month)

| Plan | Paid monthly | Paid yearly | Fee on digital product sales* | AI credits |
|---|---|---|---|---|
| Free | $0 | $0 | 8% | 15K |
| Pro | $14.99 | $9.99 | 5% | 150K |
| Ultimate | $39.99 | $24.99 | 3% | 1.5M |
| Business | $109.99 | $79.99 | 1% | 7.5M |

\* Plus a 2% payment processing fee (Cashfree).

"Zorcha plan" below is the cheapest plan that includes the feature. "Not stated" means Zorcha's pages do not say.

Zorcha also shows India prices: Pro ₹1,199, Ultimate ₹2,999, Business ₹8,999 a month; ₹799, ₹1,999 and ₹5,999 a month when paid yearly.

The list is split into one table per area so it is easier to read.

## Automation: what starts it

| Feature | Zorcha plan | Bodhinox status | Where in Bodhinox | Notes |
|---|---|---|---|---|
| Comment on a post or reel sends a DM (any, next or a chosen post; keywords) | Free | Hidden | Instagram › Quick automations; `ig_comment` trigger | We also have "words to ignore". |
| Story reply sends a DM | Free | Hidden | `ig_story_reply` trigger | |
| Story mention starts a flow | Pro (flow builder) | Hidden | `ig_story_mention` trigger | |
| Keyword DM, and "reply to every DM" | Free | Hidden | Keyword trigger; Instagram › Default reply | |
| DM from ads (reply to an Instagram ad) | Free | Partly | `ad_click` trigger | DMs from click-to-DM ads are covered (hidden). Zorcha also covers comments on the ad; we have no setting for one chosen ad. |
| Someone shares your post into your DM | Not stated | Missing | | Our "share to your story" trigger is a different thing and has its own switch, still off. |
| Form submitted starts a flow | Pro | Missing | | Our form trigger works on WhatsApp only. |
| Run again on old comments (Re Run) | Pro | Missing | | |
| Reply only once per person per post | Pro | Hidden | Comment trigger › Start the flow on | |
| Switch to ignore replies under comments | Pro | Missing | | |

Bodhinox also has live comment, ref link, conversation starters and menu triggers. We found no live comment or ref link trigger in the Zorcha pages we read.

## Automation: what gets sent

| Feature | Zorcha plan | Bodhinox status | Where in Bodhinox | Notes |
|---|---|---|---|---|
| Unlimited automations and DMs | Free | Partly | Plans | Our plans have limits, and Instagram limits still apply to both. |
| Opening message with a button | Not stated | Hidden | Comment private reply step | |
| Ask to follow before sending the link | Free | Hidden | Quick automations › Before the link | |
| Collect email, phone, name and other answers | Free (quick), Pro (listed on pricing) | Hidden | Ask question step; quick automation email | |
| Several messages in a row | Pro | Hidden | Flows | |
| Text, picture, video, PDF, card, card carousel | Pro (Free: one message) | Hidden | Message, media, card and gallery steps | |
| Voice or audio message | Pro | Hidden | Media step › Audio | AAC, M4A, MP4, WAV only; no MP3 or OGG. |
| Personalised DMs (name, username) | Pro | Hidden | `{{contact.*}}` fields in flow text | |
| DM variations (test different messages) | Pro | Partly | Randomizer step | No one-click variation in quick automations, no A/B report (only counts per step), no AI-written variations. |
| Follow-up reminder if not opened | Pro | Hidden | Quick automations › Follow-up | |
| Public reply to the comment, rotating | Not stated | Hidden | Comment trigger public replies | Up to 3. |
| Cap on number of public replies | Not stated | Missing | | No cap on automation replies. AI comment replies have a daily cap. |
| Backup public reply when Instagram refuses the DM | Not stated | Missing | | |
| AI ideas for public replies and DM wording | Not stated (uses AI credits) | Partly | AI comment replies with approval | We draft replies to comments. The server can draft an Instagram flow, but no screen offers it. |
| Visual flow builder (branches, delays, random split) | Pro; advanced steps Ultimate | Hidden | Automation › Flows | |
| Condition "follows you" / "blue tick" | Ultimate | Hidden | Condition step (Instagram profile) | |
| Ready-made template builder | Ultimate ("soon") | Partly | Flow templates | Ours are ready-made templates, not a builder for your own. |

Also built and hidden with Instagram: sequences, saved card and button messages in the inbox, booking and payment-link steps in flows, and AI comment replies with approval.

## Safety, results and connections

| Feature | Zorcha plan | Bodhinox status | Where in Bodhinox | Notes |
|---|---|---|---|---|
| DM queue (extra DMs wait and send later) | Free basic, Pro advanced | Hidden | Automatic | Ours holds comment replies above 700 an hour per account. |
| User-set hourly limit (Account Safety) | Not stated | Missing | | Ours is fixed. |
| Analytics | Free basic, Pro advanced | Hidden | Instagram › Insights | Funnel per post and flow, clicks, revenue. |
| Short link rotation | Pro | Missing | | We track link clicks but do not rotate links. Zorcha does not explain it. |
| Send data to other tools (web request) | Pro | Hidden | API request step | |
| Google Sheets | Ultimate | Partly | Google Sheets step | Hidden by Meta approval and also by its own switch (`GOOGLE_SHEETS_ENABLED`). |
| Send events to Meta ads (conversions) | Pro | Partly | Conversion event step | Needs its own Meta switches (`INSTAGRAM_CAPI_ENABLED`, Ads). |
| Control automations from an AI assistant (MCP) | Ultimate | Partly | `mcp-server/` | Ours works on CRM data; it does not manage Instagram automations. |
| Team members | Business or Ultimate | Have | Settings › Team | |
| Several accounts | One per workspace | Hidden | Settings › Channels › Instagram | We allow several in one workspace. |
| Facebook Page (Messenger) automations | Not stated | Missing | | Not Instagram, listed for completeness. |
| Shareable public results report | Not stated | Missing | | Our shared reports need a signed-in team member. |
| Collabs (creator profile for brands) | Not stated | Missing | | |
| iPhone app | Not stated | Missing | | Ours is a website that works on phones. |

## AI

| Feature | Zorcha plan | Bodhinox status | Where in Bodhinox | Notes |
|---|---|---|---|---|
| AI answers common questions | Free | Hidden | Khaga AI › Instagram auto-reply | We use a knowledge base and quick reply buttons. Zorcha's own pages disagree on FAQ limits (unlimited vs 20/40/80). |
| AI conversation history | Free | Hidden | Inbox | |
| AI writes the FAQ list for you | Pro | Missing | | |
| AI conversation with knowledge base and data sources | Business | Hidden | Khaga AI › Knowledge | |

## Audience

| Feature | Zorcha plan | Bodhinox status | Where in Bodhinox | Notes |
|---|---|---|---|---|
| Contacts | Free (unlimited) | Have | Contacts | Our plans have limits. |
| Export contacts | Free | Have | Contacts › Export | Admins, plan feature. |
| Send audience to Meta / Google Ads | Free | Partly | Ads › Audiences | Meta only, needs phone or email, Ads is hidden until Meta approval. No Google. |
| Segments | Pro | Have | Contacts › Segments | Includes Instagram follower count. |
| Broadcasts / retargeting on Instagram | Ultimate | Hidden | Broadcasts › Instagram | Only inside the 24-hour window, sent at once. Zorcha can also schedule. |

## Link-in-bio

Our link page belongs to the online shop (`/s/<shop>/links`): logo, short bio, up to 12 links and 6 products.

| Feature | Zorcha plan | Bodhinox status | Where in Bodhinox | Notes |
|---|---|---|---|---|
| Link page and links | Free (unlimited) | Partly | Shop marketing | Needs the shop; 12 links. |
| Templates | Free | Partly | Shop themes | |
| Buttons | Free | Partly | Link page | Plain links. |
| Social links | Free | Partly | | Shop social links show in the footer of the link page. |
| Media gallery | Free | Missing | | |
| Embeds (video and so on) | Free | Missing | | |
| SEO (search engine) basics | Free | Have | Link page | Title "Links - shop name", description from the page bio, preview from the shop. No separate settings. |
| Changeable QR codes | Pro | Missing | | We have a fixed QR code for the shop. |
| Password lock | Pro | Partly | Shop password | Locks the whole shop. |
| Instagram post grid | Pro | Missing | | |
| Link page analytics | Pro | Partly | | Current visitors only, in the shop live view. No history or link clicks. |
| Several pages | Ultimate | Missing | | |
| Remove Zorcha / use own branding | Ultimate | Partly | Shop brand settings | Shop logo, name and theme. No visible Bodhinox mention found. |

## Digital products

| Feature | Zorcha plan | Bodhinox status | Where in Bodhinox | Notes |
|---|---|---|---|---|
| Sell files | Free (8% fee) | Partly | Shop catalogue | Delivery link is sent on WhatsApp, not Instagram. We take no Zorcha-style cut. |
| Bookings | Free | Have | Appointments (public booking, paid) | |
| Bundles | Free | Have | Shop catalogue | |
| Webinars | Free | Missing | | Zoom meetings exist but are switched off. |
| Events and registrations | Free | Missing | | |
| Courses | Free | Missing | | |
| "Buy me a coffee" tips | Free | Missing | | |
| Lower prices by country (purchasing power) | Free | Missing | | |
| Challenges | Free ("soon") | Missing | | |
| Discount codes | Not stated | Have | Shop coupons | |
| Product integrations | Ultimate | Partly | Settings › Integrations | Zorcha does not list them. |

## Forms

| Feature | Zorcha plan | Bodhinox status | Where in Bodhinox | Notes |
|---|---|---|---|---|
| Web forms sent from a DM, unlimited answers | Free | Missing | | Our Forms are WhatsApp forms. On Instagram we can ask questions one by one. |
| Email verification | Pro | Missing | | We check the email's format only. |
| Protected forms | Ultimate | Missing | | |
| Form integrations | Ultimate | Missing | | |

## Missing features worth building (ranked)

First, before any of these: **get Meta approval**. Most of the list above is already built and only hidden.

The release column is a suggestion. The register and the competitor gap report still list "re-run and DM variations" as V2; moving them to V1.1 is your call. Only the features ranked here are proposed for the register (table at the end), not every "Missing" row.

Effort: S = about a few days, M = one to two weeks, L = several weeks. These are rough estimates.

| Rank | Feature | Why it matters | Effort | Release |
|---|---|---|---|---|
| 1 | Run an automation again on old comments | Rescues comments missed before setup. Instagram only allows a DM within 7 days of a comment. | M | V1.1 |
| 2 | DM variations in quick automations, with results | Less repetitive messages, shows what works. Builds on the Randomizer. | S | V1.1 |
| 3 | Backup public reply when the DM is refused | No commenter is left without an answer. | S | V1.1 |
| 4 | User-set hourly DM limit | Creators worry about account safety. | S | V1.1 |
| 5 | Trigger when someone shares your post in DM | Another easy way to start a conversation. | M | V1.1 |
| 6 | Switch to ignore replies under comments, and a public reply cap | Stops unwanted replies. | S | V1.1 |
| 7 | AI writes the FAQ list from your website or posts | Faster AI setup. | S | V1.1 |
| 8 | Better link-in-bio: no shop needed, social links, Instagram grid, analytics | Zorcha gives this free. | L | V2 |
| 9 | Web lead forms sent from a DM | Collects more than one-question-at-a-time. | L | V2 |
| 10 | Send digital product delivery on Instagram | Closes the sale inside Instagram. | S | V2 |
| 11 | Webinars, events, courses, tips | Creator selling. Only if we target creators. | L | V2 |

Not worth building now: short link rotation, country-based pricing, Google Ads sync, Facebook Messenger automations, an iPhone app.

## New register rows (already in register v3, IGAUTO module)

Re-run and DM variations are IGAUTO-09. The IDs below match register v3.

| ID | Feature | Status | Note | Release |
|---|---|---|---|---|
| IGAUTO-10 | Backup public reply when the DM is refused | Required | Zorcha gap | V1.1 |
| IGAUTO-11 | User-set hourly DM limit | Required | Zorcha gap | V1.1 |
| IGAUTO-12 | Trigger when someone shares your post in DM | Required | Zorcha gap | V1.1 |
| IGAUTO-13 | Ignore comment-thread replies; cap on public replies | Required | Zorcha gap | V1.1 |
| IGAUTO-14 | AI writes the FAQ list | Required | Zorcha gap | V1.1 |
| IGAUTO-15 | Link-in-bio without a shop: social links, Instagram grid, analytics | Required | Zorcha gap | V2 |
| IGAUTO-16 | Web lead forms sent from a DM | Required | Zorcha gap | V2 |
| IGAUTO-17 | Digital product delivery on Instagram | Required | Zorcha gap | V2 |
| IGAUTO-18 | Webinars, events, courses and tips | Required | Zorcha gap | V2 |
