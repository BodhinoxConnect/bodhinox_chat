# Tamil glossary

Status: **pending native review** (all screens: every string Hindi has). **Money and tax wording needs the closest look:** `Billing`, `Payments`, `Commerce` (tax, refunds, credit notes, store credit), `Storefront`, `ShopPublic`, `Settings.plan`, `Validation.payments` and `Platform.subscription`.

## Rules

- Address the reader as formal நீங்கள். Buttons and menu items use the polite imperative ending in -வும்: சேமிக்கவும், நீக்கவும், உருவாக்கவும். Never the familiar forms (சேமி, நீக்கு).
- Short everyday Tamil, as people speak it in a good app. Not literary, not word for word.
- Latin digits (24, not ௨௪). Keep 24-hour as "24 மணி நேரம்".
- Brand and technical words stay in Latin script: WhatsApp, Instagram, Meta, Google, Bodhinox Connect, Khaga, AI, API, CRM, CSV, URL, ID, OTP, UPI, STOP, START.
- Product words everyone says in English are written in Tamil letters (table below). Everyday words are Tamil.
- A label takes the shortest natural form; if the Tamil word is more than twice as long as the English, use the English word in Tamil letters.
- End a sentence with ".". Labels and buttons have no full stop.
- Something that failed: "… முடியவில்லை. மீண்டும் முயற்சிக்கவும்." Never blame the reader.
- "This cannot be undone": இதை மீட்டெடுக்க முடியாது (deletes) or இதைத் திரும்பப் பெற முடியாது (actions).
- Do not attach case endings to a Latin word or a `{…}` value; put a Tamil noun after it and inflect that: "WhatsApp-இல்" is written "WhatsApp செயலியில்" or reworded, "{name}-ஐ நீக்கவா?" as "{name} என்பதை நீக்கவா?".
- Copy ICU arguments (`{count}`), tags (`<strong>`) and template tokens (`{{1}}`) exactly. A plural keeps `one` and `other`, even when both read the same.
- Text that is sent to customers, or saved into something they receive, is left out (`HI_KEEP_ENGLISH` in `src/lib/i18n/coverage.ts`).

## Terms

| English | Tamil |
| --- | --- |
| Account | கணக்கு |
| Admin | அட்மின் |
| Ads | விளம்பரங்கள் |
| Agent | ஏஜென்ட் |
| Alert | எச்சரிக்கை |
| Analytics | அனலிட்டிக்ஸ் |
| Appearance | தோற்றம் |
| Appointment | அப்பாயின்ட்மென்ட் |
| Approved / Rejected | அங்கீகரிக்கப்பட்டது / நிராகரிக்கப்பட்டது |
| Assign / Unassign | ஒதுக்கவும் / ஒதுக்கீட்டை நீக்கவும் |
| Assignee | ஒதுக்கப்பட்டவர் |
| Attachment | இணைப்புக் கோப்பு |
| Automation | ஆட்டோமேஷன் |
| Available / Away | கிடைக்கிறார் / வெளியே |
| Block / Unblock | தடுக்கவும் / தடை நீக்கவும் |
| Blocked word | தடுக்கப்பட்ட சொல் |
| Booking | புக்கிங் |
| Broadcast | பிராட்காஸ்ட் |
| Button | பட்டன் |
| Campaign | கேம்பெயின் |
| Cancel | ரத்துசெய்யவும் |
| Catalogue | கேட்டலாக் |
| Channel | சேனல் |
| Chat | சாட் |
| Close | மூடவும் |
| Comment | கருத்து |
| Commerce | வர்த்தகம் |
| Connected / Disconnected | இணைக்கப்பட்டது / துண்டிக்கப்பட்டது |
| Consent | ஒப்புதல் |
| Contact | தொடர்பு |
| Conversation | உரையாடல் |
| Custom field | தனிப்பயன் புலம் |
| Customer | வாடிக்கையாளர் |
| Dashboard | டாஷ்போர்டு |
| Default | இயல்புநிலை |
| Delete / Remove | நீக்கவும் |
| Delivered | டெலிவரி ஆனது |
| Draft | வரைவு |
| Duplicate (noun) | நகல் |
| Edit | திருத்தவும் |
| Email digest | மின்னஞ்சல் தொகுப்பு |
| Export / Import | ஏற்றுமதி செய்யவும் / இறக்குமதி செய்யவும் |
| Failed | தோல்வி |
| Filter | ஃபில்டர் |
| Flow | ஃப்ளோ |
| Follow-up | ஃபாலோ-அப் |
| Form | படிவம் |
| Inbox | இன்பாக்ஸ் |
| Integration | இன்டக்ரேஷன் |
| Internal note | உள் குறிப்பு |
| Invitation | அழைப்பிதழ் |
| Keyword | கீவேர்டு |
| Label | லேபிள் |
| Language | மொழி |
| Lead / deal | லீட் |
| Link | லிங்க் |
| List | பட்டியல் |
| Mention | குறிப்பிடல் |
| Merge | ஒன்றிணைக்கவும் |
| Message log | மெசேஜ் பதிவு |
| Message | மெசேஜ் |
| Messaging window | மெசேஜ் நேர வரம்பு |
| Notification | அறிவிப்பு |
| Open (status) | திறந்துள்ளது |
| Opt in / Opt out | ஆப்ட்-இன் / ஆப்ட்-அவுட் |
| Order | ஆர்டர் |
| Overview | மேலோட்டம் |
| Owner (of the workspace) | உரிமையாளர் |
| Owner (of a contact) | பொறுப்பாளர் |
| Password | பாஸ்வேர்டு |
| Payment | பேமெண்ட் |
| Pending | நிலுவையில் |
| Pin / Unpin | பின் செய்யவும் / பின் நீக்கவும் |
| Pipeline | பைப்லைன் |
| Plan | பிளான் |
| Product | தயாரிப்பு |
| Profile | சுயவிவரம் |
| Quick reply | விரைவுப் பதில் |
| Quiet hours | அமைதி நேரம் |
| Reminder | நினைவூட்டல் |
| Reply | பதில் |
| Report | அறிக்கை |
| Resolve / Resolved | தீர்க்கவும் / தீர்க்கப்பட்டது |
| Retry / Try again | மீண்டும் முயற்சிக்கவும்; on a short "Retry" button: மீண்டும் முயலவும் |
| Task | பணி |
| Role | பங்கு |
| Save | சேமிக்கவும் |
| Schedule | நேரம் குறிக்கவும் |
| Search | தேடவும் |
| Segment | செக்மென்ட் |
| Send | அனுப்பவும் |
| Send again | மீண்டும் அனுப்பவும் |
| Sequence | சீக்வென்ஸ் |
| Settings | அமைப்புகள் |
| Sign in / Sign out / Sign up | உள்நுழையவும் / வெளியேறவும் / பதிவுசெய்யவும் |
| Spam / Not spam | ஸ்பேம் / ஸ்பேம் அல்ல |
| Stage (of a lead) | கட்டம் |
| Status | நிலை |
| Store | ஸ்டோர் |
| Tag | டேக் |
| Team / Teammate | குழு / குழு உறுப்பினர் |
| Template | டெம்ப்ளேட் |
| Ticket | டிக்கெட் |
| Unread | படிக்காதவை |
| Verify | சரிபார்க்கவும் |
| View (saved view) | வியூ |
| Viewer | பார்வையாளர் |
| Webhook | வெப்ஹூக் |
| Working hours | வேலை நேரம் |
| Workspace | வொர்க்ஸ்பேஸ் |

## Terms added in part 2

| English | Tamil |
| --- | --- |
| Action (noun) | செயல் |
| Approved (template) | அங்கீகரிக்கப்பட்டது |
| Archive | காப்பகப்படுத்தவும் |
| Assessment | மதிப்பீடு |
| Audience | ஆடியன்ஸ் |
| Body (of a template) | முதன்மை உரை |
| Booking page | புக்கிங் பக்கம் |
| Broadcast / Campaign | பிராட்காஸ்ட் / கேம்பெயின் |
| Category (of a template) | வகை |
| Condition | நிபந்தனை |
| Confidence | நம்பகத்தன்மை |
| Dismiss | புறக்கணிக்கவும் |
| Dry run | சோதனை ஓட்டம் |
| Expiry | காலாவதி |
| Fallback | ஃபால்பேக் |
| Footer / Header | ஃபுட்டர் / ஹெடர் |
| Free times / Slot | காலி நேரங்கள் / நேரம் |
| Goal | இலக்கு |
| Hand over (to a person) | (ஒரு நபரிடம்) ஒப்படைக்கவும் |
| Hold (of a slot) | தற்காலிகமாக ஒதுக்கிய நேரம் |
| In person / Online | நேரில் / ஆன்லைன் |
| Index / Reindex | இன்டெக்ஸ் செய்யவும் / மீண்டும் இன்டெக்ஸ் செய்யவும் |
| Insights | இன்சைட்ஸ் |
| Interactive message | இன்டராக்டிவ் மெசேஜ் |
| Key (API key) | கீ (API கீ) |
| Knowledge / Knowledge base / Knowledge source | தகவல் / தகவல் தளம் / தகவல் மூலம் |
| Learnings | கற்றவை |
| Location | இருப்பிடம் |
| Marketing / Utility / Authentication | மார்க்கெட்டிங் / யூட்டிலிட்டி / ஆதென்டிகேஷன் |
| Node | நோட் |
| No-show | வரவில்லை |
| Open (action) | திறக்கவும் |
| Outcome | விளைவு |
| Pipeline / Stage | பைப்லைன் / கட்டம் |
| Playground | பிளேகிரவுண்ட் |
| Practitioner | நிபுணர் |
| Publish | வெளியிடவும் |
| Recipients | பெறுநர்கள் |
| Review (by Meta) | மதிப்பாய்வு |
| Rule | விதி |
| Run (of a flow) | ரன் |
| Schedule (noun) | அட்டவணை |
| Service | சேவை |
| Set live / Live | லைவ் செய்யவும் / லைவ் |
| Step | படி |
| Subscriber | சந்தாதாரர் |
| Summary | சுருக்கம் |
| Timeout | டைம்அவுட் |
| Tone | தொனி |
| Trash | குப்பை |
| Trigger | ட்ரிகர் |
| Undo / Redo | செயல்தவிர்க்கவும் / மீண்டும் செய்யவும் |
| Variable | வேரியபிள் |
| Version | பதிப்பு |
| Won / Lost | வென்றது / இழந்தது |

An AI agent is "AI ஏஜென்ட்" where a team agent could be meant; on the Khaga AI screens plain "ஏஜென்ட்" is the AI one. "Step" is படி (automation), "stage" is கட்டம் (pipelines), "status" is நிலை.

## Terms added in part 3

| English | Tamil |
| --- | --- |
| Ad / Ad set | விளம்பரம் / ஆட் செட் |
| Add-on | ஆட்-ஆன் |
| Affiliate / Referral | அஃபிலியேட் / ரெஃபரல் |
| Audience / Lookalike | ஆடியன்ஸ் / லுக்அலைக் |
| Business verification | பிசினஸ் சரிபார்ப்பு |
| Call / Missed call | கால் / மிஸ்டு கால் |
| Collection / Bundle | கலெக்ஷன் / பண்டில் |
| Conversion | கன்வர்ஷன் |
| Counter sale / Walk-in | கவுண்ட்டர் விற்பனை / நேரடி வருகை |
| Coupon / Discount | கூப்பன் / தள்ளுபடி |
| Courier / Pickup | கூரியர் / பிக்அப் |
| Credentials / Secret | உள்நுழைவு விவரங்கள் / சீக்ரெட் |
| Credit note | கிரெடிட் நோட் |
| Deployment / Server | டிப்ளாய்மென்ட் / சர்வர் |
| Display name | காட்சிப் பெயர் |
| Encryption key | என்க்ரிப்ஷன் கீ |
| Exchange (of goods) | எக்ஸ்சேஞ்ச் |
| Exception | விதிவிலக்கு |
| Expired | காலாவதியானது |
| Field / Screen (of a form) | புலம் / திரை |
| Grace period | கூடுதல் அவகாசம் |
| Hold (a call) | ஹோல்டு |
| Impressions / Reach | இம்ப்ரெஷன்கள் / ரீச் |
| Invoice / Tax invoice / Receipt | இன்வாய்ஸ் / வரி இன்வாய்ஸ் / ரசீது |
| Launcher / Teaser (website chat) | சாட் பட்டன் / டீசர் |
| Loyalty points / Store credit / Wallet | லாயல்டி புள்ளிகள் / ஸ்டோர் கிரெடிட் / வாலட் |
| On hand / Reserved (stock) | கையிருப்பு / ரிசர்வ் |
| Parcel / Shipment | பார்சல் / ஷிப்மென்ட் |
| Permission | அனுமதி |
| Placement | பிளேஸ்மென்ட் |
| Price list / Rate card | விலைப்பட்டியல் / கட்டண அட்டவணை |
| Purchase order | கொள்முதல் ஆர்டர் |
| Quote | கொட்டேஷன் |
| Recording | பதிவு |
| Reconcile | கணக்குச் சரிபார்ப்பு |
| Redirect | ரீடைரக்ட் |
| Refund | ரீஃபண்ட் |
| Return (of goods) | ரிட்டர்ன் |
| Revenue / Spend | வருவாய் / செலவு |
| Routing rule | ரூட்டிங் விதி |
| Shop / Storefront | கடை / ஸ்டோர்ஃப்ரன்ட் |
| Starter question | தொடக்கக் கேள்வி |
| Suspended | இடைநிறுத்தப்பட்டது |
| Tax | வரி |
| Trial | ட்ரையல் |
| Two-step verification | இரு படிச் சரிபார்ப்பு |
| Variant | வேரியன்ட் |
| Warehouse | கிடங்கு |
| Widget | விட்ஜெட் |
| Request (API call) | கோரிக்கை |
| Queued | வரிசையில் |
| Resend | மீண்டும் அனுப்பவும் |

## Kept in Latin script (part 3)

- Tax and money: GST, GSTIN, HSN, SAC, CGST, SGST, IGST, TDS, PAN, UPI, COD, currency codes, plan names (Free, Growth, Enterprise).
- Store: SKU, AWB, Razorpay, Shopify, WooCommerce, Shiprocket, Delhivery, Shipway, Zoom, Google Sheets.
- Ads: ROAS, CPM, Custom Audience, Conversions API, Advantage+.
- Meta's own screen names, so the reader finds them: Ads Manager, Events Manager, WhatsApp Manager, Business Settings, Phone Number ID, Embedded Signup.
- File types, API field names, codes and values a reader must type or match (`DELETE`, `send_webhook`, `template_name`).

## Terms added for Polish (v1.3-g)

| English | Tamil |
| --- | --- |
| Polish (a message) | (மெசேஜை) மெருகூட்டவும் |
| Brand tone | பிராண்ட் தொனி |
| Prompt (saved instruction) | அறிவுறுத்தல் |
| Dictate | பேசித் தட்டச்சு செய்யவும் |

## Terms added for tracked chat links (v1.3-j)

| English | Tamil |
| --- | --- |
| Tracked link | டிராக் லிங்க் |
| Click (on a link) | கிளிக் |
| Pre-filled message | முன்பே நிரப்பிய மெசேஜ் |
| Robot (link preview) | ரோபோ |

## Terms added for links per person or team (v1.3-k)

| English | Tamil |
| --- | --- |
| Routing rules | ரூட்டிங் விதிகள் |
| Assigned by link | லிங்க் மூலம் ஒதுக்கப்பட்டது |
| QR sheet | QR ஷீட் |
| Take turns (a team) | ஒருவர் மாற்றி ஒருவர் |
