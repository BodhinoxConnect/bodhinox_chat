# Kannada glossary

Status: **pending native review**. **Money and tax wording needs the closest look:** `Billing`, `Payments`, `Commerce` (tax, refunds, credit notes, store credit), `Storefront`, `ShopPublic`, `Settings.plan`, `Validation.payments` and `Platform.subscription`.

## Rules

- Natural, short, everyday Kannada, as a good local app would say it. Not literal, not literary.
- Address the reader as formal ನೀವು. Buttons and menu items use the polite imperative: ಉಳಿಸಿ, ಅಳಿಸಿ, ರಚಿಸಿ.
- Latin digits (24, not ೨೪). Keep 24-hour as "24 ಗಂಟೆ".
- Brand and technical words stay in Latin script: WhatsApp, Instagram, Meta, Google, Bodhinox Connect, Khaga, AI, API, CRM, CSV, URL, ID, OTP, UPI, STOP, START. Join case endings with a hyphen: WhatsApp-ನಲ್ಲಿ, API-ಗೆ.
- Product words everyone says in English are written in Kannada letters (table below). Everyday words are Kannada.
- A label takes the shortest natural form. If the Kannada word is more than twice as long as the English, use the English word in Kannada letters, unless the table gives the term.
- End a sentence with ".". Labels and buttons have no full stop.
- Something that failed: "… ಸಾಧ್ಯವಾಗಲಿಲ್ಲ. ಮತ್ತೆ ಪ್ರಯತ್ನಿಸಿ." Never blame the reader.
- "This cannot be undone": ಇದನ್ನು ಮರಳಿ ಪಡೆಯಲು ಸಾಧ್ಯವಿಲ್ಲ (deletes) or ಇದನ್ನು ರದ್ದುಗೊಳಿಸಲು ಸಾಧ್ಯವಿಲ್ಲ (actions).
- Copy ICU arguments (`{count}`), tags (`<strong>`) and template tokens (`{{1}}`) exactly. A plural keeps the same branches as the English, even when they read the same.
- Text that customers receive is not in the chunks (`HI_KEEP_ENGLISH` in `src/lib/i18n/coverage.ts`). Do not add it.
- The customer booking pages (`BookingPublic`, `BookingManage`) are translated: they follow the visitor's own language.

## Terms

| English | Kannada |
| --- | --- |
| Account | ಖಾತೆ |
| Admin | ಅಡ್ಮಿನ್ |
| Ads | ಜಾಹೀರಾತುಗಳು |
| Agent | ಏಜೆಂಟ್ |
| Alert | ಅಲರ್ಟ್ |
| Analytics | ಅನಾಲಿಟಿಕ್ಸ್ |
| Appearance | ನೋಟ |
| Appointment | ಅಪಾಯಿಂಟ್‌ಮೆಂಟ್ |
| Approved / Rejected | ಅನುಮೋದಿಸಲಾಗಿದೆ / ತಿರಸ್ಕರಿಸಲಾಗಿದೆ |
| Assign / Unassign | ಅಸೈನ್ ಮಾಡಿ / ಅಸೈನ್ ತೆಗೆಯಿರಿ |
| Assignee | ಯಾರಿಗೆ ಅಸೈನ್ |
| Attachment | ಅಟ್ಯಾಚ್‌ಮೆಂಟ್ |
| Automation | ಆಟೋಮೇಶನ್ |
| Available / Away | ಲಭ್ಯ / ಲಭ್ಯವಿಲ್ಲ |
| Block / Unblock | ಬ್ಲಾಕ್ ಮಾಡಿ / ಅನ್‌ಬ್ಲಾಕ್ ಮಾಡಿ |
| Blocked word | ಬ್ಲಾಕ್ ಮಾಡಿದ ಪದ |
| Booking | ಬುಕಿಂಗ್ |
| Broadcast | ಬ್ರಾಡ್‌ಕಾಸ್ಟ್ |
| Button | ಬಟನ್ |
| Campaign | ಕ್ಯಾಂಪೇನ್ |
| Cancel | ರದ್ದುಮಾಡಿ |
| Catalogue | ಕ್ಯಾಟಲಾಗ್ |
| Channel | ಚಾನೆಲ್ |
| Chat | ಚಾಟ್ |
| Close | ಮುಚ್ಚಿ |
| Comment | ಕಾಮೆಂಟ್ |
| Commerce | ಕಾಮರ್ಸ್ |
| Connected / Disconnected | ಕನೆಕ್ಟ್ ಆಗಿದೆ / ಡಿಸ್‌ಕನೆಕ್ಟ್ ಆಗಿದೆ |
| Consent | ಒಪ್ಪಿಗೆ |
| Contact | ಸಂಪರ್ಕ |
| Conversation | ಸಂಭಾಷಣೆ |
| Custom field | ಕಸ್ಟಮ್ ಫೀಲ್ಡ್ |
| Customer | ಗ್ರಾಹಕ |
| Dashboard | ಡ್ಯಾಶ್‌ಬೋರ್ಡ್ |
| Default | ಡೀಫಾಲ್ಟ್ |
| Delete / Remove | ಅಳಿಸಿ / ತೆಗೆದುಹಾಕಿ |
| Delivered | ಡೆಲಿವರಿ ಆಗಿದೆ |
| Draft | ಡ್ರಾಫ್ಟ್ |
| Duplicate (noun) | ನಕಲು |
| Edit | ಎಡಿಟ್ ಮಾಡಿ |
| Email digest | ಇಮೇಲ್ ಡೈಜೆಸ್ಟ್ |
| Export / Import | ಎಕ್ಸ್‌ಪೋರ್ಟ್ ಮಾಡಿ / ಇಂಪೋರ್ಟ್ ಮಾಡಿ |
| Failed | ವಿಫಲವಾಗಿದೆ |
| Filter | ಫಿಲ್ಟರ್ |
| Flow | ಫ್ಲೋ |
| Follow-up | ಫಾಲೋ-ಅಪ್ |
| Form | ಫಾರ್ಮ್ |
| Inbox | ಇನ್‌ಬಾಕ್ಸ್ |
| Integration | ಇಂಟಿಗ್ರೇಶನ್ |
| Internal note | ಆಂತರಿಕ ಟಿಪ್ಪಣಿ |
| Invitation | ಆಹ್ವಾನ |
| Keyword | ಕೀವರ್ಡ್ |
| Label | ಲೇಬಲ್ |
| Language | ಭಾಷೆ |
| Lead / deal | ಲೀಡ್ |
| Link | ಲಿಂಕ್ |
| List | ಪಟ್ಟಿ |
| Mention | ಉಲ್ಲೇಖ |
| Merge | ವಿಲೀನಗೊಳಿಸಿ |
| Message log | ಮೆಸೇಜ್ ಲಾಗ್ |
| Message | ಮೆಸೇಜ್ |
| Messaging window | ಮೆಸೇಜಿಂಗ್ ವಿಂಡೋ |
| Notification | ಸೂಚನೆ |
| Open (status) | ತೆರೆದಿದೆ |
| Opt in / Opt out | ಆಪ್ಟ್-ಇನ್ / ಆಪ್ಟ್-ಔಟ್ |
| Order | ಆರ್ಡರ್ |
| Overview | ಅವಲೋಕನ |
| Owner (of the workspace) | ಮಾಲೀಕ |
| Owner (of a contact) | ಜವಾಬ್ದಾರರು |
| Password | ಪಾಸ್‌ವರ್ಡ್ |
| Payment | ಪೇಮೆಂಟ್ |
| Pending | ಬಾಕಿ ಇದೆ |
| Pin / Unpin | ಪಿನ್ ಮಾಡಿ / ಅನ್‌ಪಿನ್ ಮಾಡಿ |
| Pipeline | ಪೈಪ್‌ಲೈನ್ |
| Plan | ಪ್ಲಾನ್ |
| Product | ಪ್ರಾಡಕ್ಟ್ |
| Profile | ಪ್ರೊಫೈಲ್ |
| Quick reply | ಕ್ವಿಕ್ ರಿಪ್ಲೈ |
| Quiet hours | ಶಾಂತ ಸಮಯ |
| Reminder | ರಿಮೈಂಡರ್ |
| Reply | ಉತ್ತರ |
| Report | ರಿಪೋರ್ಟ್ |
| Resolve / Resolved | ಪರಿಹರಿಸಿ / ಪರಿಹರಿಸಲಾಗಿದೆ |
| Retry / Try again | ಮರುಪ್ರಯತ್ನಿಸಿ / ಮತ್ತೆ ಪ್ರಯತ್ನಿಸಿ |
| Role | ಪಾತ್ರ |
| Save | ಉಳಿಸಿ |
| Schedule | ಶೆಡ್ಯೂಲ್ ಮಾಡಿ |
| Search | ಹುಡುಕಿ |
| Segment | ಸೆಗ್ಮೆಂಟ್ |
| Send | ಕಳುಹಿಸಿ |
| Send again | ಮತ್ತೆ ಕಳುಹಿಸಿ |
| Sequence | ಸೀಕ್ವೆನ್ಸ್ |
| Settings | ಸೆಟ್ಟಿಂಗ್‌ಗಳು |
| Sign in / Sign out / Sign up | ಸೈನ್ ಇನ್ / ಸೈನ್ ಔಟ್ / ಸೈನ್ ಅಪ್ ಮಾಡಿ |
| Spam / Not spam | ಸ್ಪ್ಯಾಮ್ / ಸ್ಪ್ಯಾಮ್ ಅಲ್ಲ |
| Stage (of a lead) | ಹಂತ |
| Status | ಸ್ಥಿತಿ |
| Store | ಸ್ಟೋರ್ |
| Tag | ಟ್ಯಾಗ್ |
| Team / Teammate | ಟೀಮ್ / ಟೀಮ್ ಸದಸ್ಯ |
| Template | ಟೆಂಪ್ಲೇಟ್ |
| Ticket | ಟಿಕೆಟ್ |
| Unread | ಓದದಿರುವ |
| Verify | ವೆರಿಫೈ ಮಾಡಿ |
| View (saved view) | ವ್ಯೂ |
| Viewer | ವೀಕ್ಷಕ |
| Webhook | ವೆಬ್‌ಹುಕ್ |
| Working hours | ಕೆಲಸದ ಸಮಯ |
| Workspace | ವರ್ಕ್‌ಸ್ಪೇಸ್ |

## Terms added in part 2

| English | Kannada |
| --- | --- |
| Action (noun) | ಕ್ರಿಯೆ |
| Approved (template) | ಅನುಮೋದಿತ |
| Archive | ಆರ್ಕೈವ್ ಮಾಡಿ |
| Assessment | ಮೌಲ್ಯಮಾಪನ |
| Audience | ಆಡಿಯನ್ಸ್ |
| Body (of a template) | ಮುಖ್ಯ ಪಠ್ಯ |
| Booking page | ಬುಕಿಂಗ್ ಪೇಜ್ |
| Broadcast / Campaign | ಬ್ರಾಡ್‌ಕಾಸ್ಟ್ / ಕ್ಯಾಂಪೇನ್ |
| Category (of a template) | ವರ್ಗ |
| Condition | ಷರತ್ತು |
| Confidence | ವಿಶ್ವಾಸ |
| Dismiss | ವಜಾಗೊಳಿಸಿ |
| Dry run | ಡ್ರೈ ರನ್ |
| Expiry | ಅವಧಿ ಮುಕ್ತಾಯ |
| Fallback | ಫಾಲ್‌ಬ್ಯಾಕ್ |
| Footer / Header | ಫೂಟರ್ / ಹೆಡರ್ |
| Free times / Slot | ಖಾಲಿ ಸಮಯ / ಸ್ಲಾಟ್ |
| Goal | ಗುರಿ |
| Hand over (to a person) | (ವ್ಯಕ್ತಿಗೆ) ಒಪ್ಪಿಸಿ |
| Hold (of a slot) | ಕಾಯ್ದಿರಿಸಿದ ಸಮಯ |
| In person / Online | ನೇರವಾಗಿ / ಆನ್‌ಲೈನ್ |
| Index / Reindex | ಇಂಡೆಕ್ಸ್ ಮಾಡಿ / ಮತ್ತೆ ಇಂಡೆಕ್ಸ್ ಮಾಡಿ |
| Insights | ಇನ್‌ಸೈಟ್ಸ್ |
| Interactive message | ಇಂಟರಾಕ್ಟಿವ್ ಮೆಸೇಜ್ |
| Key (API key) | ಕೀ (API ಕೀ) |
| Knowledge / Knowledge base / Knowledge source | ಮಾಹಿತಿ / ಮಾಹಿತಿ ಭಂಡಾರ / ಮಾಹಿತಿ ಮೂಲ |
| Learnings | ಕಲಿಕೆಗಳು |
| Location | ಲೊಕೇಶನ್ |
| Marketing / Utility / Authentication | ಮಾರ್ಕೆಟಿಂಗ್ / ಯುಟಿಲಿಟಿ / ಅಥೆಂಟಿಕೇಶನ್ |
| Node | ನೋಡ್ |
| No-show | ನೋ-ಶೋ |
| Open (action) | ತೆರೆಯಿರಿ |
| Outcome | ಫಲಿತಾಂಶ |
| Pipeline / Stage | ಪೈಪ್‌ಲೈನ್ / ಹಂತ |
| Playground | ಪ್ಲೇಗ್ರೌಂಡ್ |
| Practitioner | ತಜ್ಞ |
| Publish | ಪಬ್ಲಿಷ್ ಮಾಡಿ |
| Recipients | ಸ್ವೀಕರಿಸುವವರು |
| Review (by Meta) | ಪರಿಶೀಲನೆ |
| Rule | ನಿಯಮ |
| Run (of a flow) | ರನ್ |
| Schedule (noun) | ಶೆಡ್ಯೂಲ್ |
| Service | ಸೇವೆ |
| Set live / Live | ಲೈವ್ ಮಾಡಿ / ಲೈವ್ |
| Step | ಹಂತ |
| Subscriber | ಚಂದಾದಾರ |
| Summary | ಸಾರಾಂಶ |
| Timeout | ಟೈಮ್‌ಔಟ್ |
| Tone | ಧಾಟಿ |
| Trash | ಟ್ರ್ಯಾಶ್ |
| Trigger | ಟ್ರಿಗರ್ |
| Undo / Redo | ಹಿಂಪಡೆಯಿರಿ / ಮತ್ತೆ ಮಾಡಿ |
| Variable | ವೇರಿಯಬಲ್ |
| Version | ಆವೃತ್ತಿ |
| Won / Lost | ಗೆದ್ದಿದೆ / ಸೋತಿದೆ |

An AI agent is "AI ಏಜೆಂಟ್" where a team agent could be meant; on the Khaga AI screens plain "ಏಜೆಂಟ್" is the AI one. "Step" and "stage" are both ಹಂತ: the first in automation, the second in pipelines.

## Terms added in part 3

| English | Kannada |
| --- | --- |
| Ad / Ad set | ಜಾಹೀರಾತು / ಆಡ್ ಸೆಟ್ |
| Add-on | ಆಡ್-ಆನ್ |
| Affiliate / Referral | ಅಫಿಲಿಯೇಟ್ / ರೆಫರಲ್ |
| Audience / Lookalike | ಆಡಿಯನ್ಸ್ / ಲುಕ್‌ಅಲೈಕ್ |
| Business verification | ಬಿಸಿನೆಸ್ ವೆರಿಫಿಕೇಶನ್ |
| Call / Missed call | ಕರೆ / ಮಿಸ್ಡ್ ಕಾಲ್ |
| Collection / Bundle | ಕಲೆಕ್ಷನ್ / ಬಂಡಲ್ |
| Conversion | ಕನ್ವರ್ಶನ್ |
| Counter sale / Walk-in | ಕೌಂಟರ್ ಮಾರಾಟ / ವಾಕ್-ಇನ್ |
| Coupon / Discount | ಕೂಪನ್ / ರಿಯಾಯಿತಿ |
| Courier / Pickup | ಕೊರಿಯರ್ / ಪಿಕಪ್ |
| Credentials / Secret | ಕ್ರೆಡೆನ್ಶಿಯಲ್ಸ್ / ಸೀಕ್ರೆಟ್ |
| Credit note | ಕ್ರೆಡಿಟ್ ನೋಟ್ |
| Deployment / Server | ಡಿಪ್ಲಾಯ್‌ಮೆಂಟ್ / ಸರ್ವರ್ |
| Display name | ಕಾಣುವ ಹೆಸರು |
| Encryption key | ಎನ್‌ಕ್ರಿಪ್ಶನ್ ಕೀ |
| Exchange (of goods) | ಎಕ್ಸ್‌ಚೇಂಜ್ |
| Exception (payment or shipment to check) | ಸಮಸ್ಯೆ |
| Exception (to working hours) | ವಿನಾಯಿತಿ |
| Expired | ಅವಧಿ ಮುಗಿದಿದೆ |
| Field / Screen (of a form) | ಫೀಲ್ಡ್ / ಸ್ಕ್ರೀನ್ |
| Grace period | ಹೆಚ್ಚುವರಿ ಕಾಲಾವಕಾಶ |
| Hold (a call) | ಹೋಲ್ಡ್ |
| Impressions / Reach | ಇಂಪ್ರೆಶನ್‌ಗಳು / ರೀಚ್ |
| Invoice / Tax invoice / Receipt | ಇನ್‌ವಾಯ್ಸ್ / ಟ್ಯಾಕ್ಸ್ ಇನ್‌ವಾಯ್ಸ್ / ರಸೀದಿ |
| Launcher / Teaser (website chat) | ಚಾಟ್ ಬಟನ್ / ಟೀಸರ್ |
| Loyalty points / Store credit / Wallet | ಲಾಯಲ್ಟಿ ಪಾಯಿಂಟ್‌ಗಳು / ಸ್ಟೋರ್ ಕ್ರೆಡಿಟ್ / ವಾಲೆಟ್ |
| On hand / Reserved (stock) | ಲಭ್ಯ ಸ್ಟಾಕ್ / ಕಾಯ್ದಿರಿಸಿದ |
| Parcel / Shipment | ಪಾರ್ಸೆಲ್ / ಶಿಪ್‌ಮೆಂಟ್ |
| Permission | ಅನುಮತಿ |
| Placement | ಪ್ಲೇಸ್‌ಮೆಂಟ್ |
| Price list / Rate card | ಬೆಲೆ ಪಟ್ಟಿ / ರೇಟ್ ಕಾರ್ಡ್ |
| Purchase order | ಖರೀದಿ ಆರ್ಡರ್ |
| Quote | ಕೊಟೇಶನ್ |
| Recording | ರೆಕಾರ್ಡಿಂಗ್ |
| Reconcile | ತಾಳೆ ಮಾಡಿ |
| Redirect | ರೀಡೈರೆಕ್ಟ್ |
| Refund | ರಿಫಂಡ್ |
| Return (of goods) | ರಿಟರ್ನ್ |
| Revenue / Spend | ಆದಾಯ / ಖರ್ಚು |
| Routing rule | ರೂಟಿಂಗ್ ನಿಯಮ |
| Shop / Storefront | ಶಾಪ್ / ಸ್ಟೋರ್‌ಫ್ರಂಟ್ |
| Starter question | ಆರಂಭದ ಪ್ರಶ್ನೆ |
| Suspended | ಅಮಾನತಾಗಿದೆ |
| Tax | ತೆರಿಗೆ |
| Trial | ಟ್ರಯಲ್ |
| Two-step verification | ಎರಡು-ಹಂತದ ವೆರಿಫಿಕೇಶನ್ |
| Variant | ವೇರಿಯಂಟ್ |
| Warehouse | ಗೋದಾಮು |
| Widget | ವಿಜೆಟ್ |
| Request (API call) | ರಿಕ್ವೆಸ್ಟ್ |
| Queued | ಸರದಿಯಲ್ಲಿದೆ |
| Resend | ಮತ್ತೆ ಕಳುಹಿಸಿ |

"Tax invoice" keeps ಟ್ಯಾಕ್ಸ್ (the name of the document); "tax" on its own is ತೆರಿಗೆ.

## Kept in Latin script (part 3)

- Tax and money: GST, GSTIN, HSN, SAC, CGST, SGST, IGST, TDS, PAN, UPI, COD, currency codes, plan names (Free, Growth, Enterprise).
- Store: SKU, AWB, Razorpay, Shopify, WooCommerce, Shiprocket, Delhivery, Shipway, Zoom, Google Sheets.
- Ads: ROAS, CPM, Custom Audience, Conversions API, Advantage+.
- Meta's own screen names, so the reader finds them: Ads Manager, Events Manager, WhatsApp Manager, Business Settings, Phone Number ID, Embedded Signup.
- File types, API field names, codes and values a reader must type or match (`DELETE`, `send_webhook`, `template_name`).

## Terms added for Polish (v1.3-g)

| English | Kannada |
| --- | --- |
| Polish (a message) | (ಮೆಸೇಜ್) ಉತ್ತಮಗೊಳಿಸಿ |
| Brand tone | ಬ್ರ್ಯಾಂಡ್ ಧಾಟಿ |
| Prompt (saved instruction) | ಸೂಚನಾ ಪಠ್ಯ |
| Dictate | ಹೇಳಿ ಬರೆಸಿ |

## Terms added for tracked chat links (v1.3-j)

| English | Kannada |
| --- | --- |
| Tracked link | ಟ್ರ್ಯಾಕ್ ಲಿಂಕ್ |
| Click (on a link) | ಕ್ಲಿಕ್ |
| Pre-filled message | ಮೊದಲೇ ತುಂಬಿದ ಮೆಸೇಜ್ |
| Robot (link preview) | ರೋಬೋಟ್ |

## Terms added for links per person or team (v1.3-k)

| English | Kannada |
| --- | --- |
| Routing rules | ರೂಟಿಂಗ್ ನಿಯಮಗಳು |
| Assigned by link | ಲಿಂಕ್‌ನಿಂದ ಅಸೈನ್ |
| QR sheet | QR ಶೀಟ್ |
| Take turns (a team) | ಸರದಿಯಂತೆ |

## One form per label (final pass)

| English | Kannada |
| --- | --- |
| Task / Tasks | ಟಾಸ್ಕ್ / ಟಾಸ್ಕ್‌ಗಳು |
| Copy / Copy link | ಕಾಪಿ ಮಾಡಿ / ಲಿಂಕ್ ಕಾಪಿ ಮಾಡಿ |
| Preview | ಮುನ್ನೋಟ |
| Video / Audio | ವೀಡಿಯೊ / ಆಡಿಯೊ |
| Home (app menu) / Support | ಹೋಮ್ / ಸಪೋರ್ಟ್ |
| Conversation starters | ಸಂಭಾಷಣೆ ಆರಂಭದ ಪ್ರಶ್ನೆಗಳು |
| Phone / WhatsApp / Order number | ಫೋನ್ / WhatsApp / ಆರ್ಡರ್ ನಂಬರ್ |
| Paid / Payment received | ಪಾವತಿಯಾಗಿದೆ / ಪೇಮೆಂಟ್ ಬಂದಿದೆ |
| Duplicate payment | ಎರಡು ಬಾರಿ ಪೇಮೆಂಟ್ (never ನಕಲಿ, which reads as "fake") |
| Unlimited / No limit | ಮಿತಿಯಿಲ್ಲ |
| Save changes | ಬದಲಾವಣೆ ಉಳಿಸಿ |
