# Gujarati glossary

Status: **pending native review** (the whole app). **Money and tax wording needs the closest look:** `Billing`, `Payments`, `Commerce` (tax, refunds, credit notes, store credit), `Storefront`, `ShopPublic`, `Settings.plan`, `Validation.payments` and `Platform.subscription`.

## Rules

- Natural, short, everyday Gujarati, as a good local app would say it: not literal, not literary. Use the word in the tables, one word for one thing; add only the grammatical endings and gender agreement the sentence needs.
- Address the reader as formal તમે. Buttons and menu items use the polite imperative: સાચવો, મોકલો, ડિલીટ કરો. Common ones not in the tables: Add = ઉમેરો, Create = બનાવો, Update = અપડેટ કરો, Connect = કનેક્ટ કરો, Copy = કૉપિ કરો, Upload = અપલોડ કરો, Download = ડાઉનલોડ કરો, Select = પસંદ કરો, Back = પાછા, Next = આગળ.
- Latin digits (24, not ૨૪). Keep 24-hour as "24 કલાક".
- Brand and technical words stay in Latin script: WhatsApp, Instagram, Facebook, Messenger, Meta, Google, Bodhinox, Bodhinox Connect, Khaga, Shopify, WooCommerce, Razorpay, Zoom, Calendly, Zoho, IndiaMART, AI, API, CRM, CSV, PDF, URL, ID, OTP, UPI, GST, GSTIN, SMS, QR, STOP, START. A Gujarati ending is written straight after the word: WhatsAppમાં, Meta તરફથી. "Zoom" as a verb (zoom in) is ઝૂમ.
- Product words everyone says in English are written in Gujarati letters (tables below). Everyday words are Gujarati.
- A label takes the shortest natural form. Use the English word in Gujarati letters when the native word is more than twice as long.
- End a sentence with ".". Labels and buttons have no full stop.
- Something that failed: "… થઈ શક્યું નહીં. ફરી પ્રયાસ કરો." (for example "સાચવી શકાયું નહીં."). Never blame the reader.
- "This cannot be undone": આને પાછું લાવી શકાશે નહીં (deletes) or આ પાછું ખેંચી શકાશે નહીં (actions).
- Copy ICU arguments (`{count}`), tags (`<strong>`), template tokens (`{{1}}`), links and line breaks exactly, with the same spaces at the start and end. A plural or select keeps the same branches as the English, even when they read the same.
- `"="` (keep the English) is only for brand names, codes and values: never for an ordinary word or sentence.
- Text sent to customers is not in the files to translate (`HI_KEEP_ENGLISH` in `src/lib/i18n/coverage.ts`). The customer booking pages (`BookingPublic`, `BookingManage`) are translated.

## Terms

| English | Gujarati |
| --- | --- |
| Account | અકાઉન્ટ |
| Admin | એડમિન |
| Ads | જાહેરાતો |
| Agent | એજન્ટ |
| Alert | અલર્ટ |
| Analytics | એનાલિટિક્સ |
| Appearance | દેખાવ |
| Appointment | અપોઇન્ટમેન્ટ |
| Approved / Rejected | મંજૂર / નામંજૂર |
| Assign / Unassign | અસાઇન કરો / અસાઇનમેન્ટ દૂર કરો |
| Assignee | કોને અસાઇન છે |
| Attachment | અટેચમેન્ટ |
| Automation | ઓટોમેશન |
| Available / Away | ઉપલબ્ધ / બહાર |
| Block / Unblock | બ્લોક કરો / અનબ્લોક કરો |
| Blocked word | બ્લોક કરેલો શબ્દ |
| Booking | બુકિંગ |
| Broadcast | બ્રોડકાસ્ટ |
| Button | બટન |
| Campaign | કેમ્પેઇન |
| Cancel | રદ કરો |
| Catalogue | કેટલોગ |
| Channel | ચેનલ |
| Chat | ચેટ |
| Close | બંધ કરો |
| Comment | કોમેન્ટ |
| Commerce | કોમર્સ |
| Connected / Disconnected | કનેક્ટ છે / ડિસ્કનેક્ટ છે |
| Consent | સંમતિ |
| Contact | કોન્ટેક્ટ |
| Conversation | વાતચીત |
| Custom field | કસ્ટમ ફીલ્ડ |
| Customer | ગ્રાહક |
| Dashboard | ડેશબોર્ડ |
| Default | ડિફૉલ્ટ |
| Delete / Remove | ડિલીટ કરો / દૂર કરો |
| Delivered | ડિલિવર થયો |
| Draft | ડ્રાફ્ટ |
| Duplicate (noun) | ડુપ્લિકેટ |
| Edit | ફેરફાર કરો |
| Email digest | ઇમેઇલ ડાઇજેસ્ટ |
| Export / Import | એક્સપોર્ટ કરો / ઇમ્પોર્ટ કરો |
| Failed | નિષ્ફળ |
| Filter | ફિલ્ટર |
| Flow | ફ્લો |
| Follow-up | ફોલો-અપ |
| Form | ફોર્મ |
| Inbox | ઇનબોક્સ |
| Integration | ઇન્ટિગ્રેશન |
| Internal note | આંતરિક નોંધ |
| Invitation | આમંત્રણ |
| Keyword | કીવર્ડ |
| Label | લેબલ |
| Language | ભાષા |
| Lead / deal | લીડ |
| Link | લિંક |
| List | લિસ્ટ |
| Mention | ઉલ્લેખ |
| Merge | મર્જ કરો |
| Message log | મેસેજ લોગ |
| Message | મેસેજ |
| Messaging window | મેસેજિંગ વિન્ડો |
| Notification | નોટિફિકેશન |
| Open (status) | ખુલ્લી |
| Opt in / Opt out | ઑપ્ટ-ઇન / ઑપ્ટ-આઉટ |
| Order | ઓર્ડર |
| Overview | ઓવરવ્યૂ |
| Owner (of the workspace) | માલિક |
| Owner (of a contact) | જવાબદાર |
| Password | પાસવર્ડ |
| Payment | પેમેન્ટ |
| Pending | બાકી |
| Pin / Unpin | પિન કરો / અનપિન કરો |
| Pipeline | પાઇપલાઇન |
| Plan | પ્લાન |
| Product | પ્રોડક્ટ |
| Profile | પ્રોફાઇલ |
| Quick reply | ક્વિક રિપ્લાય |
| Quiet hours | શાંત કલાકો |
| Reminder | રિમાઇન્ડર |
| Reply | જવાબ |
| Report | રિપોર્ટ |
| Resolve / Resolved | ઉકેલો / ઉકેલાઈ ગઈ |
| Retry / Try again | ફરી પ્રયાસ કરો |
| Role | ભૂમિકા |
| Save | સાચવો |
| Schedule | શેડ્યૂલ કરો |
| Search | શોધો |
| Segment | સેગમેન્ટ |
| Send | મોકલો |
| Send again | ફરી મોકલો |
| Sequence | સિક્વન્સ |
| Settings | સેટિંગ્સ |
| Sign in / Sign out / Sign up | સાઇન ઇન કરો / સાઇન આઉટ કરો / સાઇન અપ કરો |
| Spam / Not spam | સ્પામ / સ્પામ નથી |
| Stage (of a lead) | તબક્કો |
| Status | સ્થિતિ |
| Store | સ્ટોર |
| Tag | ટેગ |
| Team / Teammate | ટીમ / ટીમના સભ્ય |
| Template | ટેમ્પલેટ |
| Ticket | ટિકિટ |
| Unread | ન વાંચેલા |
| Verify | વેરિફાય કરો |
| View (saved view) | વ્યૂ |
| Viewer | વ્યૂઅર |
| Webhook | વેબહૂક |
| Working hours | કામના કલાકો |
| Workspace | વર્કસ્પેસ |

## Terms added in part 2

| English | Gujarati |
| --- | --- |
| Action (noun) | ક્રિયા |
| Approved (template) | મંજૂર |
| Archive | આર્કાઇવ કરો |
| Assessment | મૂલ્યાંકન |
| Audience | ઓડિયન્સ |
| Body (of a template) | મુખ્ય લખાણ |
| Booking page | બુકિંગ પેજ |
| Broadcast / Campaign | બ્રોડકાસ્ટ / કેમ્પેઇન |
| Category (of a template) | કેટેગરી |
| Condition | શરત |
| Confidence | ભરોસો |
| Dismiss | અવગણો |
| Dry run | ટ્રાયલ રન |
| Expiry | સમયસીમા |
| Fallback | ફૉલબૅક |
| Footer / Header | ફૂટર / હેડર |
| Free times / Slot | ખાલી સમય / સ્લોટ |
| Goal | લક્ષ્ય |
| Hand over (to a person) | (વ્યક્તિને) સોંપો |
| Hold (of a slot) | રોકેલો સમય |
| In person / Online | રૂબરૂ / ઓનલાઇન |
| Index / Reindex | ઇન્ડેક્સ કરો / ફરી ઇન્ડેક્સ કરો |
| Insights | ઇનસાઇટ્સ |
| Interactive message | ઇન્ટરેક્ટિવ મેસેજ |
| Key (API key) | કી (API કી) |
| Knowledge / Knowledge base / Knowledge source | નોલેજ / નોલેજ બેઝ / નોલેજ સોર્સ |
| Learnings | શીખેલી વાતો |
| Location | લોકેશન |
| Marketing / Utility / Authentication | માર્કેટિંગ / યુટિલિટી / ઓથેન્ટિકેશન |
| Node | નોડ |
| No-show | નો-શો |
| Open (action) | ખોલો |
| Outcome | પરિણામ |
| Pipeline / Stage | પાઇપલાઇન / તબક્કો |
| Playground | પ્લેગ્રાઉન્ડ |
| Practitioner | નિષ્ણાત |
| Publish | પબ્લિશ કરો |
| Recipients | મેળવનારા |
| Review (by Meta) | સમીક્ષા |
| Rule | નિયમ |
| Run (of a flow) | રન |
| Schedule (noun) | શેડ્યૂલ |
| Service | સેવા |
| Set live / Live | લાઇવ કરો / લાઇવ |
| Step | સ્ટેપ |
| Subscriber | સબ્સ્ક્રાઇબર |
| Summary | સારાંશ |
| Timeout | ટાઇમઆઉટ |
| Tone | લહેકો |
| Trash | ટ્રેશ |
| Trigger | ટ્રિગર |
| Undo / Redo | પાછું લો / ફરીથી કરો |
| Variable | વેરિએબલ |
| Version | વર્ઝન |
| Won / Lost | જીતી / ગુમાવી |

An AI agent is "AI એજન્ટ" where a team agent could be meant; on the Khaga AI screens plain "એજન્ટ" is the AI one. "Step" (automation) is સ્ટેપ; "stage" (a lead, a pipeline) is તબક્કો.

## Terms added in part 3

| English | Gujarati |
| --- | --- |
| Ad / Ad set | જાહેરાત / એડ સેટ |
| Add-on | ઍડ-ઑન |
| Affiliate / Referral | એફિલિએટ / રેફરલ |
| Audience / Lookalike | ઓડિયન્સ / લુકઅલાઇક |
| Business verification | બિઝનેસ વેરિફિકેશન |
| Call / Missed call | કોલ / મિસ્ડ કોલ |
| Collection / Bundle | કલેક્શન / બંડલ |
| Conversion | કન્વર્ઝન |
| Counter sale / Walk-in | કાઉન્ટર વેચાણ / વૉક-ઇન |
| Coupon / Discount | કૂપન / ડિસ્કાઉન્ટ |
| Courier / Pickup | કુરિયર / પિકઅપ |
| Credentials / Secret | ક્રેડેન્શિયલ / સિક્રેટ |
| Credit note | ક્રેડિટ નોટ |
| Deployment / Server | ડિપ્લોયમેન્ટ / સર્વર |
| Display name | દેખાતું નામ |
| Encryption key | એન્ક્રિપ્શન કી |
| Exchange (of goods) | એક્સચેન્જ |
| Exception | અપવાદ |
| Expired | સમયસીમા પૂરી |
| Field / Screen (of a form) | ફીલ્ડ / સ્ક્રીન |
| Grace period | વધારાની મુદત |
| Hold (a call) | હોલ્ડ |
| Impressions / Reach | ઇમ્પ્રેશન / પહોંચ |
| Invoice / Tax invoice / Receipt | ઇન્વૉઇસ / ટેક્સ ઇન્વૉઇસ / રસીદ |
| Launcher / Teaser (website chat) | ચેટ બટન / ટીઝર |
| Loyalty points / Store credit / Wallet | લોયલ્ટી પોઇન્ટ / સ્ટોર ક્રેડિટ / વૉલેટ |
| On hand / Reserved (stock) | હાજર / રિઝર્વ |
| Parcel / Shipment | પાર્સલ / શિપમેન્ટ |
| Permission | પરવાનગી |
| Placement | પ્લેસમેન્ટ |
| Price list / Rate card | ભાવ યાદી / રેટ કાર્ડ |
| Purchase order | ખરીદી ઓર્ડર |
| Quote | ક્વોટેશન |
| Recording | રેકોર્ડિંગ |
| Reconcile | મેળવણી |
| Redirect | રીડાયરેક્ટ |
| Refund | રિફંડ |
| Return (of goods) | રિટર્ન |
| Revenue / Spend | આવક / ખર્ચ |
| Routing rule | રાઉટિંગ નિયમ |
| Shop / Storefront | શોપ / સ્ટોરફ્રન્ટ |
| Starter question | શરૂઆતનો સવાલ |
| Suspended | સસ્પેન્ડ |
| Tax | ટેક્સ |
| Trial | ટ્રાયલ |
| Two-step verification | ટુ-સ્ટેપ વેરિફિકેશન |
| Variant | વેરિઅન્ટ |
| Warehouse | વેરહાઉસ |
| Widget | વિજેટ |
| Request (API call) | રિક્વેસ્ટ |
| Queued | કતારમાં |
| Resend | ફરી મોકલો |

"Discount" is ડિસ્કાઉન્ટ; "grace period" is વધારાની મુદત.

## Kept in Latin script (part 3)

- Tax and money: GST, GSTIN, HSN, SAC, CGST, SGST, IGST, TDS, PAN, UPI, COD, currency codes, plan names (Free, Growth, Enterprise).
- Store: SKU, AWB, Razorpay, Shopify, WooCommerce, Shiprocket, Delhivery, Shipway, Zoom, Google Sheets.
- Ads: ROAS, CPM, Custom Audience, Conversions API, Advantage+.
- Meta's own screen names, so the reader finds them: Ads Manager, Events Manager, WhatsApp Manager, Business Settings, Phone Number ID, Embedded Signup.
- File types, API field names, codes and values a reader must type or match (`DELETE`, `send_webhook`, `template_name`).

## Terms added for Polish (v1.3-g)

| English | Gujarati |
| --- | --- |
| Polish (a message) | (મેસેજ) સુધારો |
| Brand tone | બ્રાન્ડનો લહેકો |
| Prompt (saved instruction) | સૂચના |
| Dictate | બોલીને લખો |

## Terms added for tracked chat links (v1.3-j)

| English | Gujarati |
| --- | --- |
| Tracked link | ટ્રેક લિંક |
| Click (on a link) | ક્લિક |
| Pre-filled message | પહેલેથી લખેલો મેસેજ |
| Robot (link preview) | રોબોટ |

## Terms added for links per person or team (v1.3-k)

| English | Gujarati |
| --- | --- |
| Routing rules | રાઉટિંગ નિયમો |
| Assigned by link | લિંકથી અસાઇન |
| QR sheet | QR શીટ |
| Take turns (a team) | વારાફરતી |

## Settled in the last read

| English | Gujarati |
| --- | --- |
| Details | વિગતો |
| Favourites | મનપસંદ |
| Former member | પહેલાંના સભ્ય |
| Preview | પ્રીવ્યૂ |
| Pause (automations) | રોકો |

A chat or વાતચીત is feminine: વાંચેલી, ઉકેલાઈ ગઈ, અસાઇન થયેલી. A message is masculine: મોકલાયો.

## Terms added for the whole app (catch-up, wave 35)

| English | Gujarati |
| --- | --- |
| Abandoned cart | અધૂરું કાર્ટ |
| Access token / API token | એક્સેસ ટોકન / API ટોકન |
| Active / Inactive | સક્રિય / નિષ્ક્રિય |
| Amount / Total | રકમ / કુલ |
| Audit log | ઑડિટ લોગ |
| Auto-reply | ઓટો-રિપ્લાય |
| Balance (due) | બાકી રકમ |
| Billing / Subscription | બિલિંગ / સબ્સ્ક્રિપ્શન |
| Bot | બોટ |
| Branch / Split (of a flow) | બ્રાન્ચ / વિભાજન |
| Cancellation | રદ્દીકરણ |
| Carousel / Card | કેરોયુઝલ / કાર્ડ |
| Cart / Checkout | કાર્ટ / ચેકઆઉટ |
| Cash | રોકડ |
| Character | અક્ષર |
| Cost / Price | ખર્ચ / ભાવ |
| Currency | કરન્સી |
| Event | ઇવેન્ટ |
| Funnel | ફનલ |
| Gift / Free | ગિફ્ટ / મફત |
| Handoff | (વ્યક્તિને) સોંપણી |
| Limit | મર્યાદા |
| Link (verb) | જોડો |
| Model / Provider (AI) | મોડેલ / પ્રોવાઇડર |
| Offer | ઑફર |
| Overdue | મોડું (payment: મુદત વીતેલું) |
| Paid / Unpaid | ચૂકવેલું / ન ચૂકવેલું |
| Path (of a flow) | પાથ |
| Period | ગાળો |
| Post / Story / Reel | પોસ્ટ / સ્ટોરી / રીલ |
| Quality rating / score | ક્વૉલિટી રેટિંગ / સ્કોર |
| Question / Answer | સવાલ / જવાબ |
| Reschedule | સમય બદલો |
| Scope (of an API key) | સ્કોપ |
| Settlement | સેટલમેન્ટ |
| Shipping | શિપિંગ |
| Staff | સ્ટાફ |
| Stock | સ્ટોક |
| Supplier | સપ્લાયર |
| Survey | સર્વે |
| Sync | સિંક કરો |
| Target | લક્ષ્ય |
| Taxable value | કરપાત્ર મૂલ્ય |
| Transcript / Voice note | ટ્રાન્સક્રિપ્ટ / વૉઇસ નોટ |
| Turn on / Turn off | ચાલુ કરો / બંધ કરો |
| Usage | વપરાશ |

"Tax" is ટેક્સ everywhere except "Taxable value" (કરપાત્ર મૂલ્ય). "Price list" stays ભાવ યાદી. "Contact" the person is કોન્ટેક્ટ; "number" is નંબર for phones and સંખ્યા for a count. An order, a refund and a payment keep the gender of the sentences already in messages/gu.json: ઓર્ડર masculine, રિફંડ and પેમેન્ટ neuter.
| Task | ટાસ્ક |
| Needs attention | ધ્યાન જરૂરી |
| Unassigned | અસાઇન નથી |
| Confirm / Confirmed | કન્ફર્મ કરો / કન્ફર્મ |
| Discard | કાઢી નાખો |
| Section | સેક્શન |
| Image | ઇમેજ |
| Saving… / Saved | સચવાય છે… / સચવાયું |
| Loading… / Deleting… | લોડ થાય છે… / ડિલીટ થાય છે… |
| Item | આઇટમ |

One spelling: કોઈપણ, હંમેશા, ફોલો, રિફ્રેશ, પૉલિસી, એક્સેસ, વીડિયો, ઑડિયો, ડોક્યુમેન્ટ, વેલ્યૂ, કેશ ઑન ડિલિવરી.
