# Punjabi glossary

Status: **pending native review** (wave LANG: the daily screens first, then every string Hindi has). **Money and tax wording needs the closest look:** `Billing`, `Payments`, `Commerce` (tax, refunds, credit notes, store credit), `Storefront`, `ShopPublic`, `Settings.plan`, `Validation.payments` and `Platform.subscription`.

## Rules

- Natural, short, everyday Punjabi in Gurmukhi, as a good local app would say it: not literal, not literary. Use the word in the tables, one word for one thing; add only the grammatical endings the sentence needs.
- Address the reader as formal ਤੁਸੀਂ. Buttons and menu items use the polite imperative: ਸੇਵ ਕਰੋ, ਮਿਟਾਓ, ਭੇਜੋ. Common ones not in the tables: Add = ਸ਼ਾਮਲ ਕਰੋ, Create = ਬਣਾਓ, Update = ਅੱਪਡੇਟ ਕਰੋ, Connect = ਕਨੈਕਟ ਕਰੋ, Copy = ਕਾਪੀ ਕਰੋ, Upload = ਅੱਪਲੋਡ ਕਰੋ, Download = ਡਾਊਨਲੋਡ ਕਰੋ, Select = ਚੁਣੋ, Back = ਪਿੱਛੇ, Next = ਅੱਗੇ.
- Latin digits (24, not ੨੪). Keep 24-hour as "24 ਘੰਟੇ".
- Brand and technical words stay in Latin script: WhatsApp, Instagram, Facebook, Messenger, Meta, Google, Bodhinox, Bodhinox Connect, Khaga, Shopify, WooCommerce, Razorpay, Zoom, Calendly, Zoho, IndiaMART, AI, API, CRM, CSV, PDF, URL, ID, OTP, UPI, GST, GSTIN, SMS, QR, STOP, START. Punjabi postpositions follow as separate words: WhatsApp ਵਿੱਚ, Meta ਤੋਂ. "Zoom" as a verb (zoom in) is ਜ਼ੂਮ.
- Product words everyone says in English are written in Gurmukhi (tables below). Everyday words are Punjabi.
- A label takes the shortest natural form. Use the English word in Gurmukhi when the native word is more than twice as long.
- Gender, so that verbs agree: feminine ਗੱਲਬਾਤ, ਲਿਸਟ, ਰਿਪੋਰਟ, ਫਾਈਲ, ਸੈਟਿੰਗ, ਬੁਕਿੰਗ, ਪੇਮੈਂਟ; masculine ਮੈਸੇਜ, ਸੰਪਰਕ, ਆਰਡਰ, ਟੈਮਪਲੇਟ, ਖਾਤਾ.
- End a sentence with the danda (।). Labels and buttons have no full stop.
- Something that failed: "… ਨਹੀਂ ਹੋ ਸਕਿਆ। ਦੁਬਾਰਾ ਕੋਸ਼ਿਸ਼ ਕਰੋ।" (for example "ਸੇਵ ਨਹੀਂ ਹੋ ਸਕਿਆ।"). Never blame the reader.
- "This cannot be undone": ਇਸਨੂੰ ਵਾਪਸ ਨਹੀਂ ਲਿਆਂਦਾ ਜਾ ਸਕਦਾ (deletes) or ਇਸਨੂੰ ਵਾਪਸ ਨਹੀਂ ਲਿਆ ਜਾ ਸਕਦਾ (actions).
- Copy ICU arguments (`{count}`), tags (`<strong>`), template tokens (`{{1}}`), links and line breaks exactly, with the same spaces at the start and end. A plural or select keeps the same branches as the English, even when they read the same.
- `"="` (keep the English) is only for brand names, codes and values: never for an ordinary word or sentence.
- Text sent to customers is not in the files to translate (`HI_KEEP_ENGLISH` in `src/lib/i18n/coverage.ts`). The customer booking pages (`BookingPublic`, `BookingManage`) are translated.

## Terms

| English | Punjabi |
| --- | --- |
| Account | ਖਾਤਾ |
| Admin | ਐਡਮਿਨ |
| Ads | ਇਸ਼ਤਿਹਾਰ |
| Agent | ਏਜੰਟ |
| Alert | ਅਲਰਟ |
| Analytics | ਐਨਾਲਿਟਿਕਸ |
| Appearance | ਦਿੱਖ |
| Appointment | ਅਪਾਇੰਟਮੈਂਟ |
| Approved / Rejected | ਮਨਜ਼ੂਰ / ਨਾਮਨਜ਼ੂਰ |
| Assign / Unassign | ਅਸਾਈਨ ਕਰੋ / ਅਸਾਈਨਮੈਂਟ ਹਟਾਓ |
| Assignee | ਕਿਸਨੂੰ ਅਸਾਈਨ ਹੈ |
| Attachment | ਅਟੈਚਮੈਂਟ |
| Automation | ਆਟੋਮੇਸ਼ਨ |
| Available / Away | ਉਪਲਬਧ / ਗੈਰਹਾਜ਼ਰ |
| Block / Unblock | ਬਲੌਕ ਕਰੋ / ਅਨਬਲੌਕ ਕਰੋ |
| Blocked word | ਬਲੌਕ ਕੀਤਾ ਸ਼ਬਦ |
| Booking | ਬੁਕਿੰਗ |
| Broadcast | ਬ੍ਰਾਡਕਾਸਟ |
| Button | ਬਟਨ |
| Campaign | ਕੈਂਪੇਨ |
| Cancel | ਰੱਦ ਕਰੋ |
| Catalogue | ਕੈਟਾਲਾਗ |
| Channel | ਚੈਨਲ |
| Chat | ਚੈਟ |
| Close | ਬੰਦ ਕਰੋ |
| Comment | ਕਮੈਂਟ |
| Commerce | ਕਾਮਰਸ |
| Connected / Disconnected | ਕਨੈਕਟ ਹੈ / ਡਿਸਕਨੈਕਟ ਹੈ |
| Consent | ਸਹਿਮਤੀ |
| Contact | ਸੰਪਰਕ |
| Conversation | ਗੱਲਬਾਤ |
| Custom field | ਕਸਟਮ ਫੀਲਡ |
| Customer | ਗਾਹਕ |
| Dashboard | ਡੈਸ਼ਬੋਰਡ |
| Default | ਡਿਫਾਲਟ |
| Delete / Remove | ਮਿਟਾਓ / ਹਟਾਓ |
| Delivered | ਡਿਲੀਵਰ ਹੋਇਆ |
| Draft | ਡਰਾਫਟ |
| Duplicate (noun) | ਡੁਪਲੀਕੇਟ |
| Edit | ਸੋਧੋ |
| Email digest | ਈਮੇਲ ਡਾਈਜੈਸਟ |
| Export / Import | ਐਕਸਪੋਰਟ ਕਰੋ / ਇੰਪੋਰਟ ਕਰੋ |
| Failed | ਅਸਫਲ |
| Filter | ਫਿਲਟਰ |
| Flow | ਫਲੋ |
| Follow-up | ਫਾਲੋ-ਅੱਪ |
| Form | ਫਾਰਮ |
| Inbox | ਇਨਬਾਕਸ |
| Integration | ਇੰਟੀਗ੍ਰੇਸ਼ਨ |
| Internal note | ਅੰਦਰੂਨੀ ਨੋਟ |
| Invitation | ਸੱਦਾ |
| Keyword | ਕੀਵਰਡ |
| Label | ਲੇਬਲ |
| Language | ਭਾਸ਼ਾ |
| Lead / deal | ਲੀਡ |
| Link | ਲਿੰਕ |
| List | ਲਿਸਟ |
| Mention | ਜ਼ਿਕਰ |
| Merge | ਮਰਜ ਕਰੋ |
| Message log | ਮੈਸੇਜ ਲੌਗ |
| Message | ਮੈਸੇਜ |
| Messaging window | ਮੈਸੇਜਿੰਗ ਵਿੰਡੋ |
| Notification | ਸੂਚਨਾ |
| Open (status) | ਖੁੱਲ੍ਹੀ |
| Opt in / Opt out | ਔਪਟ-ਇਨ / ਔਪਟ-ਆਊਟ |
| Order | ਆਰਡਰ |
| Overview | ਓਵਰਵਿਊ |
| Owner (of the workspace) | ਮਾਲਕ |
| Owner (of a contact) | ਜ਼ਿੰਮੇਵਾਰ |
| Password | ਪਾਸਵਰਡ |
| Payment | ਪੇਮੈਂਟ |
| Pending | ਬਕਾਇਆ |
| Pin / Unpin | ਪਿੰਨ ਕਰੋ / ਅਨਪਿੰਨ ਕਰੋ |
| Pipeline | ਪਾਈਪਲਾਈਨ |
| Plan | ਪਲਾਨ |
| Product | ਪ੍ਰੋਡਕਟ |
| Profile | ਪ੍ਰੋਫਾਈਲ |
| Quick reply | ਕੁਇੱਕ ਰਿਪਲਾਈ |
| Quiet hours | ਸ਼ਾਂਤ ਘੰਟੇ |
| Reminder | ਰਿਮਾਈਂਡਰ |
| Reply | ਜਵਾਬ |
| Report | ਰਿਪੋਰਟ |
| Resolve / Resolved | ਹੱਲ ਕਰੋ / ਹੱਲ ਹੋਈ |
| Retry / Try again | ਦੁਬਾਰਾ ਕੋਸ਼ਿਸ਼ ਕਰੋ |
| Role | ਭੂਮਿਕਾ |
| Save | ਸੇਵ ਕਰੋ |
| Schedule | ਸ਼ੈਡਿਊਲ ਕਰੋ |
| Search | ਖੋਜੋ |
| Segment | ਸੈਗਮੈਂਟ |
| Send | ਭੇਜੋ |
| Send again | ਦੁਬਾਰਾ ਭੇਜੋ |
| Sequence | ਸੀਕਵੈਂਸ |
| Settings | ਸੈਟਿੰਗਾਂ |
| Sign in / Sign out / Sign up | ਸਾਈਨ ਇਨ / ਸਾਈਨ ਆਊਟ / ਸਾਈਨ ਅੱਪ ਕਰੋ |
| Spam / Not spam | ਸਪੈਮ / ਸਪੈਮ ਨਹੀਂ |
| Stage (of a lead) | ਪੜਾਅ |
| Status | ਸਥਿਤੀ |
| Store | ਸਟੋਰ |
| Tag | ਟੈਗ |
| Team / Teammate | ਟੀਮ / ਟੀਮ ਮੈਂਬਰ |
| Template | ਟੈਮਪਲੇਟ |
| Ticket | ਟਿਕਟ |
| Unread | ਅਣਪੜ੍ਹੀ |
| Verify | ਤਸਦੀਕ ਕਰੋ |
| View (saved view) | ਵਿਊ |
| Viewer | ਦਰਸ਼ਕ |
| Webhook | ਵੈੱਬਹੁੱਕ |
| Working hours | ਕੰਮ ਦੇ ਘੰਟੇ |
| Workspace | ਵਰਕਸਪੇਸ |

## Terms added in part 2

| English | Punjabi |
| --- | --- |
| Action (noun) | ਕਾਰਵਾਈ |
| Approved (template) | ਮਨਜ਼ੂਰ |
| Archive | ਆਰਕਾਈਵ ਕਰੋ |
| Assessment | ਮੁਲਾਂਕਣ |
| Audience | ਔਡੀਅੰਸ |
| Body (of a template) | ਮੁੱਖ ਟੈਕਸਟ |
| Booking page | ਬੁਕਿੰਗ ਪੇਜ |
| Broadcast / Campaign | ਬ੍ਰਾਡਕਾਸਟ / ਕੈਂਪੇਨ |
| Category (of a template) | ਸ਼੍ਰੇਣੀ |
| Condition | ਸ਼ਰਤ |
| Confidence | ਭਰੋਸਾ |
| Dismiss | ਖਾਰਜ ਕਰੋ |
| Dry run | ਡਰਾਈ ਰਨ |
| Expiry | ਮਿਆਦ |
| Fallback | ਫਾਲਬੈਕ |
| Footer / Header | ਫੁੱਟਰ / ਹੈਡਰ |
| Free times / Slot | ਖਾਲੀ ਸਮਾਂ / ਸਲਾਟ |
| Goal | ਟੀਚਾ |
| Hand over (to a person) | (ਕਿਸੇ ਵਿਅਕਤੀ ਨੂੰ) ਸੌਂਪੋ |
| Hold (of a slot) | ਰੋਕਿਆ ਸਮਾਂ |
| In person / Online | ਆਹਮੋ-ਸਾਹਮਣੇ / ਔਨਲਾਈਨ |
| Index / Reindex | ਇੰਡੈਕਸ ਕਰੋ / ਦੁਬਾਰਾ ਇੰਡੈਕਸ ਕਰੋ |
| Insights | ਇਨਸਾਈਟਸ |
| Interactive message | ਇੰਟਰੈਕਟਿਵ ਮੈਸੇਜ |
| Key (API key) | ਕੁੰਜੀ (API ਕੁੰਜੀ) |
| Knowledge / Knowledge base / Knowledge source | ਨੌਲੇਜ / ਨੌਲੇਜ ਬੇਸ / ਨੌਲੇਜ ਸਰੋਤ |
| Learnings | ਸਿੱਖਿਆਵਾਂ |
| Location | ਲੋਕੇਸ਼ਨ |
| Marketing / Utility / Authentication | ਮਾਰਕੀਟਿੰਗ / ਯੂਟਿਲਿਟੀ / ਔਥੈਂਟੀਕੇਸ਼ਨ |
| Node | ਨੋਡ |
| No-show | ਨੋ-ਸ਼ੋ |
| Open (action) | ਖੋਲ੍ਹੋ |
| Outcome | ਨਤੀਜਾ |
| Pipeline / Stage | ਪਾਈਪਲਾਈਨ / ਪੜਾਅ |
| Playground | ਪਲੇਗਰਾਊਂਡ |
| Practitioner | ਮਾਹਰ |
| Publish | ਪਬਲਿਸ਼ ਕਰੋ |
| Recipients | ਪ੍ਰਾਪਤਕਰਤਾ |
| Review (by Meta) | ਸਮੀਖਿਆ |
| Rule | ਨਿਯਮ |
| Run (of a flow) | ਰਨ |
| Schedule (noun) | ਸ਼ੈਡਿਊਲ |
| Service | ਸੇਵਾ |
| Set live / Live | ਲਾਈਵ ਕਰੋ / ਲਾਈਵ |
| Step | ਸਟੈੱਪ |
| Subscriber | ਸਬਸਕ੍ਰਾਈਬਰ |
| Summary | ਸਾਰ |
| Timeout | ਟਾਈਮਆਊਟ |
| Tone | ਲਹਿਜਾ |
| Trash | ਟ੍ਰੈਸ਼ |
| Trigger | ਟ੍ਰਿਗਰ |
| Undo / Redo | ਅਨਡੂ ਕਰੋ / ਰੀਡੂ ਕਰੋ |
| Variable | ਵੇਰੀਏਬਲ |
| Version | ਵਰਜਨ |
| Won / Lost | ਜਿੱਤੀ / ਹਾਰੀ |

An AI agent is "AI ਏਜੰਟ" where a team agent could be meant; on the Khaga AI screens plain "ਏਜੰਟ" is the AI one. "Step" (automation) is ਸਟੈੱਪ; "stage" (pipelines) is ਪੜਾਅ.

## Terms added in part 3

| English | Punjabi |
| --- | --- |
| Ad / Ad set | ਇਸ਼ਤਿਹਾਰ / ਐਡ ਸੈੱਟ |
| Add-on | ਐਡ-ਔਨ |
| Affiliate / Referral | ਐਫੀਲੀਏਟ / ਰੈਫਰਲ |
| Audience / Lookalike | ਔਡੀਅੰਸ / ਲੁੱਕਅਲਾਈਕ |
| Business verification | ਬਿਜ਼ਨਸ ਵੈਰੀਫਿਕੇਸ਼ਨ |
| Call / Missed call | ਕਾਲ / ਮਿਸ ਕਾਲ |
| Collection / Bundle | ਕਲੈਕਸ਼ਨ / ਬੰਡਲ |
| Conversion | ਕਨਵਰਜ਼ਨ |
| Counter sale / Walk-in | ਕਾਊਂਟਰ ਸੇਲ / ਵਾਕ-ਇਨ |
| Coupon / Discount | ਕੂਪਨ / ਛੋਟ |
| Courier / Pickup | ਕੋਰੀਅਰ / ਪਿਕਅੱਪ |
| Credentials / Secret | ਕ੍ਰੀਡੈਂਸ਼ੀਅਲ / ਸੀਕ੍ਰੇਟ |
| Credit note | ਕ੍ਰੈਡਿਟ ਨੋਟ |
| Deployment / Server | ਡਿਪਲੌਇਮੈਂਟ / ਸਰਵਰ |
| Display name | ਦਿਖਣ ਵਾਲਾ ਨਾਮ |
| Encryption key | ਐਨਕ੍ਰਿਪਸ਼ਨ ਕੁੰਜੀ |
| Exchange (of goods) | ਐਕਸਚੇਂਜ |
| Exception | ਅਪਵਾਦ |
| Expired | ਮਿਆਦ ਖਤਮ |
| Field / Screen (of a form) | ਫੀਲਡ / ਸਕਰੀਨ |
| Grace period | ਰਿਆਇਤੀ ਮਿਆਦ |
| Hold (a call) | ਹੋਲਡ |
| Impressions / Reach | ਇੰਪ੍ਰੈਸ਼ਨ / ਪਹੁੰਚ |
| Invoice / Tax invoice / Receipt | ਇਨਵੌਇਸ / ਟੈਕਸ ਇਨਵੌਇਸ / ਰਸੀਦ |
| Launcher / Teaser (website chat) | ਚੈਟ ਬਟਨ / ਟੀਜ਼ਰ |
| Loyalty points / Store credit / Wallet | ਲੌਇਲਟੀ ਪੁਆਇੰਟ / ਸਟੋਰ ਕ੍ਰੈਡਿਟ / ਵਾਲਿਟ |
| On hand / Reserved (stock) | ਮੌਜੂਦ / ਰਿਜ਼ਰਵ |
| Parcel / Shipment | ਪਾਰਸਲ / ਸ਼ਿਪਮੈਂਟ |
| Permission | ਇਜਾਜ਼ਤ |
| Placement | ਪਲੇਸਮੈਂਟ |
| Price list / Rate card | ਪ੍ਰਾਈਸ ਲਿਸਟ / ਰੇਟ ਕਾਰਡ |
| Purchase order | ਖਰੀਦ ਆਰਡਰ |
| Quote | ਕੋਟੇਸ਼ਨ |
| Recording | ਰਿਕਾਰਡਿੰਗ |
| Reconcile | ਮਿਲਾਨ |
| Redirect | ਰੀਡਾਇਰੈਕਟ |
| Refund | ਰਿਫੰਡ |
| Return (of goods) | ਰਿਟਰਨ |
| Revenue / Spend | ਆਮਦਨ / ਖਰਚ |
| Routing rule | ਰੂਟਿੰਗ ਨਿਯਮ |
| Shop / Storefront | ਸ਼ੌਪ / ਸਟੋਰਫਰੰਟ |
| Starter question / Conversation starters | ਸ਼ੁਰੂਆਤੀ ਸਵਾਲ |
| Suspended | ਮੁਅੱਤਲ |
| Tax | ਟੈਕਸ |
| Trial | ਟ੍ਰਾਇਲ |
| Two-step verification | ਦੋ-ਪੜਾਵੀ ਵੈਰੀਫਿਕੇਸ਼ਨ |
| Variant | ਵੇਰੀਐਂਟ |
| Warehouse | ਗੋਦਾਮ |
| Widget | ਵਿਜੇਟ |
| Request (API call) | ਬੇਨਤੀ |
| Queued | ਕਤਾਰ ਵਿੱਚ |
| Resend | ਦੁਬਾਰਾ ਭੇਜੋ |

"Grace period" (ਰਿਆਇਤੀ ਮਿਆਦ) is never shortened to a word that reads as "discount" (ਛੋਟ).

## Kept in Latin script (part 3)

- Tax and money: GST, GSTIN, HSN, SAC, CGST, SGST, IGST, TDS, PAN, UPI, COD, currency codes, plan names (Free, Growth, Enterprise).
- Store: SKU, AWB, Razorpay, Shopify, WooCommerce, Shiprocket, Delhivery, Shipway, Zoom, Google Sheets.
- Ads: ROAS, CPM, Custom Audience, Conversions API, Advantage+.
- Meta's own screen names, so the reader finds them: Ads Manager, Events Manager, WhatsApp Manager, Business Settings, Phone Number ID, Embedded Signup.
- File types, API field names, codes and values a reader must type or match (`DELETE`, `send_webhook`, `template_name`).

## Terms added for Polish (v1.3-g)

| English | Punjabi |
| --- | --- |
| Polish (a message) | (ਮੈਸੇਜ) ਸੁਧਾਰੋ |
| Brand tone | ਬ੍ਰਾਂਡ ਦਾ ਲਹਿਜਾ |
| Prompt (saved instruction) | ਹਦਾਇਤ |
| Dictate | ਬੋਲ ਕੇ ਲਿਖੋ |

## Terms added for tracked chat links (v1.3-j)

| English | Punjabi |
| --- | --- |
| Tracked link | ਟਰੈਕ ਲਿੰਕ |
| Click (on a link) | ਕਲਿੱਕ |
| Pre-filled message | ਪਹਿਲਾਂ ਤੋਂ ਭਰਿਆ ਮੈਸੇਜ |
| Robot (link preview) | ਰੋਬੋਟ |

## Terms added for links per person or team (v1.3-k)

| English | Punjabi |
| --- | --- |
| Routing rules | ਰੂਟਿੰਗ ਨਿਯਮ |
| Assigned by link | ਲਿੰਕ ਤੋਂ ਅਸਾਈਨ |
| QR sheet | QR ਸ਼ੀਟ |
| Take turns (a team) | ਵਾਰੀ-ਵਾਰੀ |

## Choices made in the final review

| English | Punjabi |
| --- | --- |
| Unassigned | ਅਣ-ਅਸਾਈਨ |
| Optional | ਵਿਕਲਪਿਕ |
| Yet (no … yet) | ਅਜੇ |
| Payments (page name) | ਪੇਮੈਂਟਾਂ |
| Mark as (read, unread, spam) | … ਵਜੋਂ ਮਾਰਕ ਕਰੋ |
| Latitude / Longitude | ਵਿਥਕਾਰ / ਲੰਬਕਾਰ |

## Terms for the whole app

The screens above and these share one vocabulary: the earlier tables still apply.

### Campaigns, templates, social

| English | Punjabi |
| --- | --- |
| Carousel / Card | ਕੈਰੋਜ਼ਲ / ਕਾਰਡ |
| Sample / Example | ਨਮੂਨਾ / ਉਦਾਹਰਨ |
| Paused | ਰੁਕਿਆ |
| Skipped | ਛੱਡਿਆ |
| Read (a message was) | ਪੜ੍ਹਿਆ |
| Sent / Sending | ਭੇਜਿਆ / ਭੇਜਿਆ ਜਾ ਰਿਹਾ |
| Preview | ਝਲਕ |
| Sync | ਸਿੰਕ ਕਰੋ |
| Messaging limit | ਮੈਸੇਜਿੰਗ ਸੀਮਾ |
| Quality rating | ਕੁਆਲਿਟੀ ਰੇਟਿੰਗ |
| Post / Story / Reel | ਪੋਸਟ / ਸਟੋਰੀ / ਰੀਲ |
| Follower / Follow | ਫਾਲੋਅਰ / ਫਾਲੋ ਕਰੋ |
| Direct message (DM) | ਡਾਇਰੈਕਟ ਮੈਸੇਜ (DM) |
| Public reply / Private reply | ਜਨਤਕ ਜਵਾਬ / ਨਿੱਜੀ ਜਵਾਬ |
| Media / Image / Video / Document / Audio | ਮੀਡੀਆ / ਤਸਵੀਰ / ਵੀਡੀਓ / ਡਾਕੂਮੈਂਟ / ਆਡੀਓ |

### Flows, automations, forms

| English | Punjabi |
| --- | --- |
| Start / End | ਸ਼ੁਰੂ / ਸਮਾਪਤ |
| Branch / Path | ਬ੍ਰਾਂਚ / ਰਸਤਾ |
| Wait / Delay | ਉਡੀਕ / ਦੇਰੀ |
| Match / Exact match | ਮੇਲ / ਹੂਬਹੂ ਮੇਲ |
| Value (of a field) | ਵੈਲਯੂ |
| Event | ਇਵੈਂਟ |
| Question / Answer | ਸਵਾਲ / ਜਵਾਬ |
| Option / Choice | ਵਿਕਲਪ / ਚੋਣ |
| Submission | ਜਮ੍ਹਾਂ ਫਾਰਮ |
| Submit | ਜਮ੍ਹਾਂ ਕਰੋ |
| Required | ਲਾਜ਼ਮੀ |
| Enabled / Disabled | ਚਾਲੂ / ਬੰਦ |
| Turn on / Turn off | ਚਾਲੂ ਕਰੋ / ਬੰਦ ਕਰੋ |
| Active / Inactive | ਚਾਲੂ / ਬੰਦ |

### Shop, orders, payments

| English | Punjabi |
| --- | --- |
| Cart / Abandoned cart | ਕਾਰਟ / ਛੱਡਿਆ ਕਾਰਟ |
| Checkout | ਚੈੱਕਆਊਟ |
| Item | ਆਈਟਮ |
| Stock / Low stock / Out of stock | ਸਟਾਕ / ਘੱਟ ਸਟਾਕ / ਸਟਾਕ ਖਤਮ |
| Quantity | ਮਾਤਰਾ |
| Price | ਕੀਮਤ |
| Amount | ਰਕਮ |
| Subtotal / Total | ਉਪ-ਜੋੜ / ਕੁੱਲ |
| Currency | ਕਰੰਸੀ |
| Buyer / Shopper | ਖਰੀਦਦਾਰ |
| Shipping | ਸ਼ਿਪਿੰਗ |
| Delivery | ਡਿਲੀਵਰੀ |
| Address | ਪਤਾ |
| Cash on delivery | ਕੈਸ਼ ਆਨ ਡਿਲੀਵਰੀ (COD) |
| Cash | ਨਕਦ |
| Pay (verb) / Paid | ਭੁਗਤਾਨ ਕਰੋ / ਭੁਗਤਾਨ ਹੋਇਆ |
| Unpaid | ਭੁਗਤਾਨ ਬਾਕੀ |
| Payment link | ਪੇਮੈਂਟ ਲਿੰਕ |
| Refunded | ਰਿਫੰਡ ਹੋਇਆ |
| Payout / Settlement | ਪੇਆਊਟ / ਸੈਟਲਮੈਂਟ |
| Cancelled | ਰੱਦ ਹੋਇਆ (agree with the noun: ਰੱਦ ਹੋਈ) |
| Confirm / Confirmed | ਪੁਸ਼ਟੀ ਕਰੋ / ਪੁਸ਼ਟੀ ਹੋਈ |
| Delivered / Shipped / Packed | ਡਿਲੀਵਰ ਹੋਇਆ / ਭੇਜਿਆ ਗਿਆ / ਪੈਕ ਕੀਤਾ |

### GST and tax

| English | Punjabi |
| --- | --- |
| Tax rate | ਟੈਕਸ ਦਰ |
| Taxable value | ਟੈਕਸਯੋਗ ਰਕਮ |
| Tax included / excluded | ਟੈਕਸ ਸਮੇਤ / ਟੈਕਸ ਤੋਂ ਬਿਨਾਂ |
| Place of supply | ਸਪਲਾਈ ਦੀ ਥਾਂ |
| Invoice number | ਇਨਵੌਇਸ ਨੰਬਰ |
| Legal name / Trade name | ਕਾਨੂੰਨੀ ਨਾਮ / ਵਪਾਰਕ ਨਾਮ |
| State (of India) | ਰਾਜ |

GST, CGST, SGST, IGST, HSN, SAC, TDS and PAN stay in Latin script.

### Bookings

| English | Punjabi |
| --- | --- |
| Book (verb) | ਬੁੱਕ ਕਰੋ |
| Reschedule | ਸਮਾਂ ਬਦਲੋ |
| Duration | ਅਵਧੀ |
| Date / Time | ਤਾਰੀਖ / ਸਮਾਂ |
| Time zone | ਟਾਈਮ ਜ਼ੋਨ |
| Holiday / Day off | ਛੁੱਟੀ |
| Calendar | ਕੈਲੰਡਰ |

### AI, calls

| English | Punjabi |
| --- | --- |
| Provider | ਪ੍ਰੋਵਾਈਡਰ |
| Model | ਮਾਡਲ |
| Token (AI, access) | ਟੋਕਨ |
| Instructions | ਹਦਾਇਤਾਂ |
| Suggestion | ਸੁਝਾਅ |
| Generate | ਤਿਆਰ ਕਰੋ |
| Handoff / Hand off | ਸੌਂਪਣਾ / ਸੌਂਪੋ |
| Source (of knowledge, a lead) | ਸਰੋਤ |
| Transcript | ਟ੍ਰਾਂਸਕ੍ਰਿਪਟ |
| Incoming / Outgoing | ਆਉਣ ਵਾਲਾ / ਜਾਣ ਵਾਲਾ |
| Call back | ਵਾਪਸ ਕਾਲ ਕਰੋ |
| Ringing | ਘੰਟੀ ਵੱਜ ਰਹੀ ਹੈ |
| Microphone | ਮਾਈਕ੍ਰੋਫ਼ੋਨ |

Agree verbs with the noun: ਕਾਲ is feminine.

### Integrations, reports, billing

| English | Punjabi |
| --- | --- |
| Sync (noun) | ਸਿੰਕ |
| Access | ਪਹੁੰਚ |
| Reconnect | ਦੁਬਾਰਾ ਕਨੈਕਟ ਕਰੋ |
| Audit log | ਆਡਿਟ ਲੌਗ |
| Record (noun) | ਰਿਕਾਰਡ |
| Details | ਵੇਰਵੇ |
| Date range | ਤਾਰੀਖਾਂ ਦੀ ਰੇਂਜ |
| Period | ਸਮਾਂ |
| Rate (percentage) | ਦਰ |
| Count | ਗਿਣਤੀ |
| Response time | ਜਵਾਬ ਦਾ ਸਮਾਂ |
| Cost | ਲਾਗਤ |
| Subscription | ਸਬਸਕ੍ਰਿਪਸ਼ਨ |
| Billing | ਬਿਲਿੰਗ |
| Bill | ਬਿੱਲ |
| Usage | ਵਰਤੋਂ |
| Limit | ਸੀਮਾ |
| Balance (money, credit) | ਬੈਲੰਸ |
| Credits | ਕ੍ਰੈਡਿਟ |
| Charge / Fee | ਚਾਰਜ / ਫੀਸ |
| Free | ਮੁਫ਼ਤ (the plan name Free stays in Latin) |
| Month / Monthly / Yearly | ਮਹੀਨਾ / ਮਹੀਨਾਵਾਰ / ਸਾਲਾਨਾ |
| Renew | ਰੀਨਿਊ ਕਰੋ |
| Upgrade | ਅੱਪਗ੍ਰੇਡ ਕਰੋ |
| Error | ਗਲਤੀ |
| Loading | ਲੋਡ ਹੋ ਰਿਹਾ ਹੈ |
| Show / Hide | ਦਿਖਾਓ / ਲੁਕਾਓ |
| Settings → X (menu path) | ਸੈਟਿੰਗਾਂ → X |

## Choices made in the catch-up review

| English | Punjabi |
| --- | --- |
| Task | ਕੰਮ |
| Data | ਡਾਟਾ |
| Refresh | ਰਿਫ੍ਰੈਸ਼ ਕਰੋ |
| Restore | ਬਹਾਲ ਕਰੋ |
| Greeting | ਸੁਆਗਤ |
| Privacy policy | ਗੋਪਨੀਯਤਾ ਨੀਤੀ |
| Charge the order | ਆਰਡਰ ਦੀ ਰਕਮ ਲਓ |
