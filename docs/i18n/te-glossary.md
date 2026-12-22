# Telugu glossary

Status: **pending native review** (wave LANG: every string Hindi has). **Money and tax wording needs the closest look:** `Billing`, `Payments`, `Commerce` (tax, refunds, credit notes, store credit), `Storefront`, `ShopPublic`, `Settings.plan`, `Validation.payments` and `Platform.subscription`.

## Rules

- Natural, short, everyday Telugu, as a good local app would say it: not literal, not literary. Use the word in the tables, one word for one thing; add only the grammatical endings the sentence needs.
- Address the reader as formal మీరు. Buttons and menu items use the polite imperative: సేవ్ చేయండి, తొలగించండి, పంపండి. Common ones not in the tables: Add = జోడించండి, Create = సృష్టించండి, Update = అప్‌డేట్ చేయండి, Connect = కనెక్ట్ చేయండి, Copy = కాపీ చేయండి, Upload = అప్‌లోడ్ చేయండి, Download = డౌన్‌లోడ్ చేయండి, Select = ఎంచుకోండి, Back = వెనుకకు, Next = తర్వాత.
- Latin digits (24, not ౨౪). Keep 24-hour as "24 గంటలు".
- Brand and technical words stay in Latin script: WhatsApp, Instagram, Facebook, Messenger, Meta, Google, Bodhinox, Bodhinox Connect, Khaga, Shopify, WooCommerce, Razorpay, Zoom, Calendly, Zoho, IndiaMART, AI, API, CRM, CSV, PDF, URL, ID, OTP, UPI, GST, GSTIN, SMS, QR, STOP, START. A Telugu ending may be joined with a hyphen or a space: WhatsApp‌లో, Meta నుండి. "Zoom" as a verb (zoom in) is జూమ్.
- Product words everyone says in English are written in Telugu letters (tables below). Everyday words are Telugu.
- A label takes the shortest natural form. Use the English word in Telugu letters when the native word is more than twice as long.
- End a sentence with ".". Labels and buttons have no full stop.
- Something that failed: "… సాధ్యం కాలేదు. మళ్లీ ప్రయత్నించండి." (for example "సేవ్ చేయడం సాధ్యం కాలేదు."). Never blame the reader.
- "This cannot be undone": దీన్ని తిరిగి పొందలేరు (deletes) or దీన్ని వెనక్కి తీసుకోలేరు (actions).
- Copy ICU arguments (`{count}`), tags (`<strong>`), template tokens (`{{1}}`), links and line breaks exactly, with the same spaces at the start and end. A plural or select keeps the same branches as the English, even when they read the same.
- `"="` (keep the English) is only for brand names, codes and values: never for an ordinary word or sentence.
- Text sent to customers is not in the files to translate (`HI_KEEP_ENGLISH` in `src/lib/i18n/coverage.ts`). The customer booking pages (`BookingPublic`, `BookingManage`) are translated.

## Terms

| English | Telugu |
| --- | --- |
| Account | అకౌంట్ |
| Admin | అడ్మిన్ |
| Ads | యాడ్స్ |
| Agent | ఏజెంట్ |
| Alert | అలర్ట్ |
| Analytics | అనలిటిక్స్ |
| Appearance | రూపం |
| Appointment | అపాయింట్‌మెంట్ |
| Approved / Rejected | ఆమోదించబడింది / తిరస్కరించబడింది |
| Assign / Unassign | అసైన్ చేయండి / అసైన్ తొలగించండి |
| Assignee | అసైన్ అయినవారు |
| Attachment | అటాచ్‌మెంట్ |
| Automation | ఆటోమేషన్ |
| Available / Away | అందుబాటులో / అందుబాటులో లేరు |
| Block / Unblock | బ్లాక్ చేయండి / అన్‌బ్లాక్ చేయండి |
| Blocked word | బ్లాక్ చేసిన పదం |
| Booking | బుకింగ్ |
| Broadcast | బ్రాడ్‌కాస్ట్ |
| Button | బటన్ |
| Campaign | క్యాంపెయిన్ |
| Cancel | రద్దు చేయండి |
| Catalogue | క్యాటలాగ్ |
| Channel | ఛానల్ |
| Chat | చాట్ |
| Close | మూసివేయండి |
| Comment | కామెంట్ |
| Commerce | కామర్స్ |
| Connected / Disconnected | కనెక్ట్ అయింది / డిస్‌కనెక్ట్ అయింది |
| Consent | సమ్మతి |
| Contact | కాంటాక్ట్ |
| Conversation | సంభాషణ |
| Custom field | కస్టమ్ ఫీల్డ్ |
| Customer | కస్టమర్ |
| Dashboard | డాష్‌బోర్డ్ |
| Default | డిఫాల్ట్ |
| Delete / Remove | తొలగించండి |
| Delivered | డెలివరీ అయింది |
| Draft | డ్రాఫ్ట్ |
| Duplicate (noun) | డూప్లికేట్ |
| Edit | ఎడిట్ చేయండి |
| Email digest | ఈమెయిల్ డైజెస్ట్ |
| Export / Import | ఎక్స్‌పోర్ట్ చేయండి / ఇంపోర్ట్ చేయండి |
| Failed | విఫలమైంది |
| Filter | ఫిల్టర్ |
| Flow | ఫ్లో |
| Follow-up | ఫాలో-అప్ |
| Form | ఫారమ్ |
| Inbox | ఇన్‌బాక్స్ |
| Integration | ఇంటిగ్రేషన్ |
| Internal note | అంతర్గత నోట్ |
| Invitation | ఆహ్వానం |
| Keyword | కీవర్డ్ |
| Label | లేబుల్ |
| Language | భాష |
| Lead / deal | లీడ్ |
| Link | లింక్ |
| List | లిస్ట్ |
| Mention | మెన్షన్ |
| Merge | విలీనం చేయండి |
| Message log | మెసేజ్ లాగ్ |
| Message | మెసేజ్ |
| Messaging window | మెసేజింగ్ విండో |
| Notification | నోటిఫికేషన్ |
| Open (status) | ఓపెన్ |
| Opt in / Opt out | ఆప్ట్-ఇన్ / ఆప్ట్-అవుట్ |
| Order | ఆర్డర్ |
| Overview | అవలోకనం |
| Owner (of the workspace) | ఓనర్ |
| Owner (of a contact) | బాధ్యులు |
| Password | పాస్‌వర్డ్ |
| Payment | పేమెంట్ |
| Pending | పెండింగ్ |
| Pin / Unpin | పిన్ చేయండి / అన్‌పిన్ చేయండి |
| Pipeline | పైప్‌లైన్ |
| Plan | ప్లాన్ |
| Product | ప్రోడక్ట్ |
| Profile | ప్రొఫైల్ |
| Quick reply | క్విక్ రిప్లై |
| Quiet hours | నిశ్శబ్ద సమయం |
| Reminder | రిమైండర్ |
| Reply | రిప్లై |
| Report | రిపోర్ట్ |
| Resolve / Resolved | పరిష్కరించండి / పరిష్కరించబడింది |
| Retry / Try again | మళ్లీ ప్రయత్నించండి |
| Role | పాత్ర |
| Save | సేవ్ చేయండి |
| Schedule | షెడ్యూల్ చేయండి |
| Search | వెతకండి |
| Segment | సెగ్మెంట్ |
| Send | పంపండి |
| Send again | మళ్లీ పంపండి |
| Sequence | సీక్వెన్స్ |
| Settings | సెట్టింగ్‌లు |
| Sign in / Sign out / Sign up | సైన్ ఇన్ / సైన్ అవుట్ / సైన్ అప్ చేయండి |
| Spam / Not spam | స్పామ్ / స్పామ్ కాదు |
| Stage (of a lead) | స్టేజ్ |
| Status | స్థితి |
| Store | స్టోర్ |
| Tag | ట్యాగ్ |
| Team / Teammate | టీమ్ / టీమ్ సభ్యులు |
| Template | టెంప్లేట్ |
| Ticket | టికెట్ |
| Unread | చదవనివి |
| Verify | వెరిఫై చేయండి |
| View (saved view) | వ్యూ |
| Viewer | వ్యూయర్ |
| Webhook | వెబ్‌హుక్ |
| Working hours | పని వేళలు |
| Workspace | వర్క్‌స్పేస్ |

## Terms added in part 2

| English | Telugu |
| --- | --- |
| Action (noun) | చర్య |
| Approved (template) | ఆమోదించబడింది |
| Archive | ఆర్కైవ్ చేయండి |
| Assessment | అంచనా |
| Audience | ఆడియన్స్ |
| Body (of a template) | ప్రధాన టెక్స్ట్ |
| Booking page | బుకింగ్ పేజీ |
| Broadcast / Campaign | బ్రాడ్‌కాస్ట్ / క్యాంపెయిన్ |
| Category (of a template) | కేటగిరీ |
| Condition | షరతు |
| Confidence | నమ్మకం |
| Dismiss | విస్మరించండి |
| Dry run | డ్రై రన్ |
| Expiry | గడువు |
| Fallback | ఫాల్‌బ్యాక్ |
| Footer / Header | ఫుటర్ / హెడర్ |
| Free times / Slot | ఖాళీ సమయాలు / స్లాట్ |
| Goal | లక్ష్యం |
| Hand over (to a person) | (ఒక వ్యక్తికి) అప్పగించండి |
| Hold (of a slot) | హోల్డ్ చేసిన సమయం |
| In person / Online | నేరుగా / ఆన్‌లైన్ |
| Index / Reindex | ఇండెక్స్ చేయండి / మళ్లీ ఇండెక్స్ చేయండి |
| Insights | ఇన్‌సైట్స్ |
| Interactive message | ఇంటరాక్టివ్ మెసేజ్ |
| Key (API key) | కీ (API కీ) |
| Knowledge / Knowledge base / Knowledge source | నాలెడ్జ్ / నాలెడ్జ్ బేస్ / నాలెడ్జ్ సోర్స్ |
| Learnings | నేర్చుకున్నవి |
| Location | లొకేషన్ |
| Marketing / Utility / Authentication | మార్కెటింగ్ / యుటిలిటీ / ఆథెంటికేషన్ |
| Node | నోడ్ |
| No-show | నో-షో |
| Open (action) | తెరవండి |
| Outcome | ఫలితం |
| Pipeline / Stage | పైప్‌లైన్ / స్టేజ్ |
| Playground | ప్లేగ్రౌండ్ |
| Practitioner | నిపుణులు |
| Publish | పబ్లిష్ చేయండి |
| Recipients | గ్రహీతలు |
| Review (by Meta) | సమీక్ష |
| Rule | నియమం |
| Run (of a flow) | రన్ |
| Schedule (noun) | షెడ్యూల్ |
| Service | సేవ |
| Set live / Live | లైవ్ చేయండి / లైవ్ |
| Step | స్టెప్ |
| Subscriber | సబ్‌స్క్రైబర్ |
| Summary | సారాంశం |
| Timeout | టైమ్‌అవుట్ |
| Tone | ధోరణి |
| Trash | ట్రాష్ |
| Trigger | ట్రిగ్గర్ |
| Undo / Redo | అన్‌డూ / రీడూ |
| Variable | వేరియబుల్ |
| Version | వెర్షన్ |
| Won / Lost | గెలిచింది / కోల్పోయింది |

An AI agent is "AI ఏజెంట్" where a team agent could be meant; on the Khaga AI screens plain "ఏజెంట్" is the AI one. "Step" (automation) is స్టెప్ and "stage" (pipelines) is స్టేజ్.

## Terms added in part 3

| English | Telugu |
| --- | --- |
| Ad / Ad set | యాడ్ / యాడ్ సెట్ |
| Add-on | యాడ్-ఆన్ |
| Affiliate / Referral | అఫిలియేట్ / రిఫరల్ |
| Audience / Lookalike | ఆడియన్స్ / లుక్‌అలైక్ |
| Business verification | బిజినెస్ వెరిఫికేషన్ |
| Call / Missed call | కాల్ / మిస్డ్ కాల్ |
| Collection / Bundle | కలెక్షన్ / బండిల్ |
| Conversion | కన్వర్షన్ |
| Counter sale / Walk-in | కౌంటర్ సేల్ / వాక్-ఇన్ |
| Coupon / Discount | కూపన్ / తగ్గింపు |
| Courier / Pickup | కొరియర్ / పికప్ |
| Credentials / Secret | క్రెడెన్షియల్స్ / సీక్రెట్ |
| Credit note | క్రెడిట్ నోట్ |
| Deployment / Server | డిప్లాయ్‌మెంట్ / సర్వర్ |
| Display name | డిస్‌ప్లే పేరు |
| Encryption key | ఎన్‌క్రిప్షన్ కీ |
| Exchange (of goods) | ఎక్స్‌ఛేంజ్ |
| Exception (payment or shipment to check) | సమస్య |
| Exception (to working hours) | మినహాయింపు |
| Expired | గడువు ముగిసింది |
| Field / Screen (of a form) | ఫీల్డ్ / స్క్రీన్ |
| Grace period | గ్రేస్ పీరియడ్ |
| Hold (a call) | హోల్డ్ |
| Impressions / Reach | ఇంప్రెషన్‌లు / రీచ్ |
| Invoice / Tax invoice / Receipt | ఇన్‌వాయిస్ / ట్యాక్స్ ఇన్‌వాయిస్ / రసీదు |
| Launcher / Teaser (website chat) | చాట్ బటన్ / టీజర్ |
| Loyalty points / Store credit / Wallet | లాయల్టీ పాయింట్లు / స్టోర్ క్రెడిట్ / వాలెట్ |
| On hand / Reserved (stock) | అందుబాటులో ఉన్నవి / రిజర్వ్ చేసినవి |
| Parcel / Shipment | పార్సెల్ / షిప్‌మెంట్ |
| Permission | అనుమతి |
| Placement | ప్లేస్‌మెంట్ |
| Price list / Rate card | ధరల లిస్ట్ / రేట్ కార్డ్ |
| Purchase order | పర్చేజ్ ఆర్డర్ |
| Quote | కొటేషన్ |
| Recording | రికార్డింగ్ |
| Reconcile | సరిచూడండి |
| Redirect | రీడైరెక్ట్ |
| Refund | రీఫండ్ |
| Return (of goods) | రిటర్న్ |
| Revenue / Spend | ఆదాయం / ఖర్చు |
| Routing rule | రూటింగ్ నియమం |
| Shop / Storefront | షాప్ / స్టోర్‌ఫ్రంట్ |
| Starter question | ప్రారంభ ప్రశ్న |
| Suspended | సస్పెండ్ చేయబడింది |
| Tax | పన్ను |
| Trial | ట్రయల్ |
| Two-step verification | రెండు-దశల వెరిఫికేషన్ |
| Variant | వేరియంట్ |
| Warehouse | గిడ్డంగి |
| Widget | విడ్జెట్ |
| Request (API call) | రిక్వెస్ట్ |
| Queued | క్యూలో ఉంది |
| Resend | మళ్లీ పంపండి |

"Tax" is పన్ను everywhere except in "Tax invoice" (ట్యాక్స్ ఇన్‌వాయిస్).

## Kept in Latin script (part 3)

- Tax and money: GST, GSTIN, HSN, SAC, CGST, SGST, IGST, TDS, PAN, UPI, COD, currency codes, plan names (Free, Growth, Enterprise).
- Store: SKU, AWB, Razorpay, Shopify, WooCommerce, Shiprocket, Delhivery, Shipway, Zoom, Google Sheets.
- Ads: ROAS, CPM, Custom Audience, Conversions API, Advantage+.
- Meta's own screen names, so the reader finds them: Ads Manager, Events Manager, WhatsApp Manager, Business Settings, Phone Number ID, Embedded Signup.
- File types, API field names, codes and values a reader must type or match (`DELETE`, `send_webhook`, `template_name`).

## Terms added for Polish (v1.3-g)

| English | Telugu |
| --- | --- |
| Polish (a message) | (మెసేజ్) మెరుగుపరచండి |
| Brand tone | బ్రాండ్ ధోరణి |
| Prompt (saved instruction) | సూచన |
| Dictate | చెప్పి టైప్ చేయండి |

## Terms added for tracked chat links (v1.3-j)

| English | Telugu |
| --- | --- |
| Tracked link | ట్రాకింగ్ లింక్ |
| Click (on a link) | క్లిక్ |
| Pre-filled message | ముందే నింపిన మెసేజ్ |
| Robot (link preview) | రోబోట్ |

## Terms added for links per person or team (v1.3-k)

| English | Telugu |
| --- | --- |
| Routing rules | రూటింగ్ నియమాలు |
| Assigned by link | లింక్ ద్వారా అసైన్ అయింది |
| QR sheet | QR షీట్ |
| Take turns (a team) | వంతుల వారీగా |

## Wording settled in the final review

Needs attention = శ్రద్ధ అవసరం; Needs check = చెక్ చేయాలి; Usage = వినియోగం; Period = వ్యవధి; Today = ఈరోజు; Former member = మాజీ సభ్యులు; Clear filters = ఫిల్టర్‌లు క్లియర్ చేయండి. Show and Hide buttons take the polite imperative: చూపించండి, దాచండి.
