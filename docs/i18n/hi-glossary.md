# Hindi glossary

Status: **pending native review** (v1.1-m, part 1: the daily screens; v1.1-n, part 2: campaigns, templates, automation, AI agents, pipelines, appointments; v1.1-o, part 3: everything else, including the store, payments, billing, ads, analytics, calls, forms, website chat, integrations, server messages and the staff console). **Money and tax wording needs the closest look:** `Billing`, `Payments`, `Commerce` (tax, refunds, credit notes, store credit), `Storefront`, `ShopPublic`, `Settings.plan`, `Validation.payments` and `Platform.subscription`. `APP_EXTRA_LOCALES` stays unset in production until a native speaker has reviewed `messages/hi.json` and this list. The Hindi template library (`src/lib/whatsapp/template-library-hi.json`, v3.1-d) is also pending native review: check it before `TEMPLATE_ORGANISE_ENABLED` is turned on.

## Rules

- Address the reader as formal आप. Buttons and menu items use the polite imperative: सहेजें, हटाएँ, बनाएँ.
- Latin digits (24, not २४). Keep 24-hour as "24 घंटे".
- Brand and technical words stay in Latin script: WhatsApp, Instagram, Meta, Google, Bodhinox Connect, Khaga, AI, API, CRM, CSV, URL, ID, OTP, UPI, STOP, START.
- Product words everyone says in English are transliterated (table below). Everyday words are Hindi.
- End a sentence with the danda (।). Labels and buttons have no full stop.
- Something that failed: "… नहीं हो सका / नहीं जा सका। दोबारा कोशिश करें।" Never blame the reader.
- "This cannot be undone": इसे वापस नहीं लाया जा सकता (deletes) or वापस नहीं लिया जा सकता (actions).
- Copy ICU arguments (`{count}`), tags (`<strong>`) and template tokens (`{{1}}`) exactly. A plural keeps `one` and `other`, even when both read the same.
- Text that is sent to customers, or saved into something they receive, is left out of `hi.json` altogether, so a Hindi screen gives the same English default as an English one. The list is `HI_KEEP_ENGLISH` in `src/lib/i18n/coverage.ts`: starter flows and automations, the template library, the suggested opt-out and opt-in replies, the payment-link message, appointment, order and store notices, the AI holding reply, printed order documents, WhatsApp Pay texts, stock and price-drop alerts, the answers shown inside WhatsApp forms, and the default names, labels and messages a new flow, form, product, agent, call request or website chat starts with. Text that is only shown on screen is translated.
- The customer booking pages (`BookingPublic`, `BookingManage`) are translated: they follow the visitor's own language.

## Terms

| English | Hindi |
| --- | --- |
| Account | अकाउंट |
| Admin | एडमिन |
| Ads | विज्ञापन |
| Agent | एजेंट |
| Alert | अलर्ट |
| Analytics | एनालिटिक्स |
| Appearance | दिखावट |
| Appointment | अपॉइंटमेंट |
| Approved / Rejected | मंज़ूर / अस्वीकार |
| Assign / Unassign | असाइन करें / असाइनमेंट हटाएँ |
| Assignee | असाइन किसे है |
| Attachment | अटैचमेंट |
| Automation | ऑटोमेशन |
| Available / Away | उपलब्ध / अनुपलब्ध |
| Block / Unblock | ब्लॉक करें / अनब्लॉक करें |
| Blocked word | ब्लॉक किया गया शब्द |
| Booking | बुकिंग |
| Broadcast | ब्रॉडकास्ट |
| Button | बटन |
| Campaign | कैंपेन |
| Cancel | रद्द करें |
| Catalogue | कैटलॉग |
| Channel | चैनल |
| Chat | चैट |
| Close | बंद करें |
| Comment | कमेंट |
| Commerce | कॉमर्स |
| Connected / Disconnected | कनेक्ट है / डिसकनेक्ट है |
| Consent | सहमति |
| Contact | संपर्क |
| Conversation | बातचीत |
| Custom field | कस्टम फ़ील्ड |
| Customer | ग्राहक |
| Dashboard | डैशबोर्ड |
| Default | डिफ़ॉल्ट |
| Delete / Remove | हटाएँ |
| Delivered | डिलीवर हुआ |
| Draft | ड्राफ़्ट |
| Duplicate (noun) | डुप्लीकेट |
| Edit | संपादित करें |
| Email digest | ईमेल डाइजेस्ट |
| Export / Import | एक्सपोर्ट करें / इंपोर्ट करें |
| Failed | असफल |
| Filter | फ़िल्टर |
| Flow | फ़्लो |
| Follow-up | फ़ॉलो-अप |
| Form | फ़ॉर्म |
| Inbox | इनबॉक्स |
| Integration | इंटीग्रेशन |
| Internal note | अंदरूनी नोट |
| Invitation | आमंत्रण |
| Keyword | कीवर्ड |
| Label | लेबल |
| Language | भाषा |
| Lead / deal | लीड |
| Link | लिंक |
| List | लिस्ट |
| Mention | ज़िक्र |
| Merge | मर्ज करें |
| Message log | मैसेज लॉग |
| Message | मैसेज |
| Messaging window | मैसेजिंग विंडो |
| Notification | सूचना |
| Open (status) | खुली |
| Opt in / Opt out | ऑप्ट-इन / ऑप्ट-आउट |
| Order | ऑर्डर |
| Overview | ओवरव्यू |
| Owner (of the workspace) | ओनर |
| Owner (of a contact) | ज़िम्मेदार |
| Password | पासवर्ड |
| Payment | पेमेंट |
| Pending | पेंडिंग |
| Pin / Unpin | पिन करें / अनपिन करें |
| Pipeline | पाइपलाइन |
| Plan | प्लान |
| Product | प्रोडक्ट |
| Profile | प्रोफ़ाइल |
| Quick reply | क्विक रिप्लाई |
| Quiet hours | शांत घंटे |
| Reminder | रिमाइंडर |
| Reply | जवाब |
| Report | रिपोर्ट |
| Resolve / Resolved | हल करें / हल की गई |
| Retry / Try again | फिर कोशिश करें / दोबारा कोशिश करें |
| Role | भूमिका |
| Save | सहेजें |
| Schedule | शेड्यूल करें |
| Search | खोजें |
| Segment | सेगमेंट |
| Send | भेजें |
| Send again | दोबारा भेजें |
| Sequence | सीक्वेंस |
| Settings | सेटिंग्स |
| Sign in / Sign out / Sign up | साइन इन / साइन आउट / साइन अप करें |
| Spam / Not spam | स्पैम / स्पैम नहीं है |
| Stage (of a lead) | चरण |
| Status | स्थिति |
| Store | स्टोर |
| Tag | टैग |
| Team / Teammate | टीम / टीममेट |
| Template | टेम्पलेट |
| Ticket | टिकट |
| Unread | बिना पढ़ी |
| Verify | वेरिफ़ाई करें |
| View (saved view) | व्यू |
| Viewer | व्यूअर |
| Webhook | वेबहुक |
| Working hours | काम के घंटे |
| Workspace | वर्कस्पेस |

## Terms added in part 2

| English | Hindi |
| --- | --- |
| Action (noun) | कार्रवाई |
| Approved (template) | मंज़ूर |
| Archive | आर्काइव करें |
| Assessment | आकलन |
| Audience | ऑडियंस |
| Body (of a template) | मुख्य टेक्स्ट |
| Booking page | बुकिंग पेज |
| Broadcast / Campaign | ब्रॉडकास्ट / कैंपेन |
| Category (of a template) | कैटेगरी |
| Condition | शर्त |
| Confidence | भरोसा |
| Dismiss | खारिज करें |
| Dry run | ड्राई रन |
| Expiry | समय-सीमा |
| Fallback | फ़ॉलबैक |
| Footer / Header | फ़ुटर / हेडर |
| Free times / Slot | खाली समय / समय |
| Goal | लक्ष्य |
| Hand over (to a person) | (किसी व्यक्ति को) सौंपें |
| Hold (of a slot) | रोका गया समय |
| In person / Online | आमने-सामने / ऑनलाइन |
| Index / Reindex | इंडेक्स करें / दोबारा इंडेक्स करें |
| Insights | इनसाइट्स |
| Interactive message | इंटरैक्टिव मैसेज |
| Key (API key) | कुंजी (API कुंजी) |
| Knowledge / Knowledge base / Knowledge source | नॉलेज / नॉलेज बेस / नॉलेज सोर्स |
| Learnings | सीख |
| Location | लोकेशन |
| Marketing / Utility / Authentication | मार्केटिंग / यूटिलिटी / ऑथेंटिकेशन |
| Node | नोड |
| No-show | नो-शो |
| Open (action) | खोलें |
| Outcome | नतीजा |
| Pipeline / Stage | पाइपलाइन / चरण |
| Playground | प्लेग्राउंड |
| Practitioner | विशेषज्ञ |
| Publish | पब्लिश करें |
| Recipients | पाने वाले |
| Review (by Meta) | समीक्षा |
| Rule | नियम |
| Run (of a flow) | रन |
| Schedule (noun) | शेड्यूल |
| Service | सेवा |
| Set live / Live | लाइव करें / लाइव |
| Step | चरण |
| Subscriber | सब्सक्राइबर |
| Summary | सारांश |
| Timeout | टाइमआउट |
| Tone | लहजा |
| Trash | ट्रैश |
| Trigger | ट्रिगर |
| Undo / Redo | पहले जैसा करें / दोबारा करें |
| Variable | वेरिएबल |
| Version | वर्शन |
| Won / Lost | जीती / हारी |

An AI agent is "AI एजेंट" where a team agent could be meant; on the Khaga AI screens plain "एजेंट" is the AI one. "Step" and "stage" are both चरण: the first in automation, the second in pipelines.

## Terms added in part 3

| English | Hindi |
| --- | --- |
| Ad / Ad set | विज्ञापन / ऐड सेट |
| Add-on | ऐड-ऑन |
| Affiliate / Referral | एफ़िलिएट / रेफ़रल |
| Audience / Lookalike | ऑडियंस / लुकअलाइक |
| Business verification | बिज़नेस वेरिफ़िकेशन |
| Call / Missed call | कॉल / मिस कॉल |
| Collection / Bundle | कलेक्शन / बंडल |
| Conversion | कन्वर्ज़न |
| Counter sale / Walk-in | काउंटर सेल / वॉक-इन |
| Coupon / Discount | कूपन / छूट |
| Courier / Pickup | कूरियर / पिकअप |
| Credentials / Secret | क्रेडेंशियल / सीक्रेट |
| Credit note | क्रेडिट नोट |
| Deployment / Server | डिप्लॉयमेंट / सर्वर |
| Display name | दिखने वाला नाम |
| Encryption key | एन्क्रिप्शन कुंजी |
| Exchange (of goods) | एक्सचेंज |
| Exception | अपवाद |
| Expired | समय-सीमा खत्म |
| Field / Screen (of a form) | फ़ील्ड / स्क्रीन |
| Grace period | छूट की अवधि |
| Hold (a call) | होल्ड |
| Impressions / Reach | इंप्रेशन / पहुँच |
| Invoice / Tax invoice / Receipt | इनवॉइस / टैक्स इनवॉइस / रसीद |
| Launcher / Teaser (website chat) | चैट बटन / टीज़र |
| Loyalty points / Store credit / Wallet | लॉयल्टी पॉइंट / स्टोर क्रेडिट / वॉलेट |
| On hand / Reserved (stock) | मौजूद / रिज़र्व |
| Parcel / Shipment | पार्सल / शिपमेंट |
| Permission | अनुमति |
| Placement | प्लेसमेंट |
| Price list / Rate card | प्राइस लिस्ट / रेट कार्ड |
| Purchase order | खरीद ऑर्डर |
| Quote | कोटेशन |
| Recording | रिकॉर्डिंग |
| Reconcile | मिलान |
| Redirect | रीडायरेक्ट |
| Refund | रिफ़ंड |
| Return (of goods) | रिटर्न |
| Revenue / Spend | आय / खर्च |
| Routing rule | रूटिंग का नियम |
| Shop / Storefront | शॉप / स्टोरफ़्रंट |
| Starter question | शुरुआती सवाल |
| Suspended | निलंबित |
| Tax | टैक्स |
| Trial | ट्रायल |
| Two-step verification | दो-चरणीय वेरिफ़िकेशन |
| Variant | वेरिएंट |
| Warehouse | वेयरहाउस |
| Widget | विजेट |
| Request (API call) | अनुरोध |
| Queued | कतार में |
| Resend | दोबारा भेजें |

"Grace period" (छूट की अवधि) and "discount" (छूट) share a word; billing screens always use the first in full.

## Kept in Latin script (part 3)

- Tax and money: GST, GSTIN, HSN, SAC, CGST, SGST, IGST, TDS, PAN, UPI, COD, currency codes, plan names (Free, Growth, Enterprise).
- Store: SKU, AWB, Razorpay, Shopify, WooCommerce, Shiprocket, Delhivery, Shipway, Zoom, Google Sheets.
- Ads: ROAS, CPM, Custom Audience, Conversions API, Advantage+.
- Meta's own screen names, so the reader finds them: Ads Manager, Events Manager, WhatsApp Manager, Business Settings, Phone Number ID, Embedded Signup.
- File types, API field names, codes and values a reader must type or match (`DELETE`, `send_webhook`, `template_name`).

## Terms added for Polish (v1.3-g)

| English | Hindi |
| --- | --- |
| Polish (a message) | (मैसेज) सुधारें |
| Brand tone | ब्रांड का लहजा |
| Prompt (saved instruction) | निर्देश |
| Dictate | बोलकर लिखें |

## Terms added for tracked chat links (v1.3-j)

| English | Hindi |
| --- | --- |
| Tracked link | ट्रैक लिंक |
| Click (on a link) | क्लिक |
| Pre-filled message | पहले से भरा मैसेज |
| Robot (link preview) | रोबोट |

## Terms added for links per person or team (v1.3-k)

| English | Hindi |
| --- | --- |
| Routing rules | रूटिंग नियम |
| Assigned by link | लिंक से असाइन |
| QR sheet | QR शीट |
| Take turns (a team) | बारी-बारी से |
