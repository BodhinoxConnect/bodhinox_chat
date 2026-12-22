# Marathi glossary

Status: **pending native review**. Daily screens first; the rest shows in English until a later step. **Money and tax wording needs the closest look:** `Billing`, `Payments` and `Commerce`. `APP_EXTRA_LOCALES` does not offer Marathi in production until the owner says go.

## Rules

- Address the reader as formal तुम्ही. Buttons and menu items use the polite imperative: सेव्ह करा, हटवा, तयार करा.
- Natural, short, everyday Marathi, not literal and not literary. No Hindi words or grammar (पाठवा, not भेजें).
- Latin digits (24, not २४): "24 तास".
- Brand and technical words stay in Latin script: WhatsApp, Instagram, Meta, Google, Bodhinox Connect, Khaga, AI, API, CRM, CSV, URL, ID, OTP, UPI, STOP, START.
- Product words everyone says in English are written in Devanagari (table below). The English "a" in "app" and "o" in "form" are अ‍ॅ / ॅ and ॉ: अ‍ॅप, अ‍ॅडमिन, कॅम्पेन, फॉर्म.
- A postposition after a Latin-script word or a placeholder is written separately: "WhatsApp वर", "{name} ला". After a Devanagari word it is joined: इनबॉक्समध्ये.
- Gender, so that adjectives and verbs agree: neuter संभाषण, चॅट, टेम्पलेट, कॅम्पेन, खाते; masculine मेसेज, संपर्क, टॅग; feminine ऑर्डर, फाइल, लिंक, यादी.
- A label takes the shortest natural form; use the English word in Devanagari when the Marathi word is more than twice as long. Keep within any length limit.
- End a sentence with a full stop ".", not the danda. Labels and buttons have none.
- Something that failed: "… सेव्ह करता आले नाही. पुन्हा प्रयत्न करा." Never blame the reader.
- "This cannot be undone": हे परत आणता येणार नाही (deletes) or हे पूर्ववत करता येणार नाही (actions).
- Copy ICU arguments (`{count}`), tags (`<strong>`) and template tokens (`{{1}}`) exactly. A plural keeps `one` and `other`, even when both read the same.
- Text that is sent to customers, or saved into something they receive, stays English (`HI_KEEP_ENGLISH` in `src/lib/i18n/coverage.ts`). The customer booking pages (`BookingPublic`, `BookingManage`) are translated.

## Terms

| English | Marathi |
| --- | --- |
| Account | अकाउंट |
| Admin | अ‍ॅडमिन |
| Ads | जाहिराती |
| Agent | एजंट |
| Alert | अलर्ट |
| Analytics | अ‍ॅनालिटिक्स |
| Appearance | स्वरूप |
| Appointment | अपॉइंटमेंट |
| Approved / Rejected | मंजूर / नामंजूर |
| Assign / Unassign | असाइन करा / असाइनमेंट काढा |
| Assignee | कोणाकडे दिले |
| Attachment | अटॅचमेंट |
| Automation | ऑटोमेशन |
| Available / Away | उपलब्ध / अनुपलब्ध |
| Block / Unblock | ब्लॉक करा / अनब्लॉक करा |
| Blocked word | ब्लॉक केलेला शब्द |
| Booking | बुकिंग |
| Broadcast | ब्रॉडकास्ट |
| Button | बटण |
| Campaign | कॅम्पेन |
| Cancel | रद्द करा |
| Catalogue | कॅटलॉग |
| Channel | चॅनेल |
| Chat | चॅट |
| Close | बंद करा |
| Comment | कमेंट |
| Commerce | कॉमर्स |
| Connected / Disconnected | कनेक्ट आहे / डिस्कनेक्ट आहे |
| Consent | संमती |
| Contact | संपर्क |
| Conversation | संभाषण |
| Custom field | कस्टम फील्ड |
| Customer | ग्राहक |
| Dashboard | डॅशबोर्ड |
| Default | डीफॉल्ट |
| Delete / Remove | हटवा |
| Delivered | डिलिव्हर झाले |
| Draft | ड्राफ्ट |
| Duplicate (noun) | डुप्लिकेट |
| Edit | एडिट करा |
| Email digest | ईमेल डायजेस्ट |
| Export / Import | एक्सपोर्ट करा / इम्पोर्ट करा |
| Failed | अयशस्वी |
| Filter | फिल्टर |
| Flow | फ्लो |
| Follow-up | फॉलो-अप |
| Form | फॉर्म |
| Inbox | इनबॉक्स |
| Integration | इंटिग्रेशन |
| Internal note | अंतर्गत नोट |
| Invitation | आमंत्रण |
| Keyword | कीवर्ड |
| Label | लेबल |
| Language | भाषा |
| Lead / deal | लीड |
| Link | लिंक |
| List | यादी |
| Mention | उल्लेख |
| Merge | मर्ज करा |
| Message log | मेसेज लॉग |
| Message | मेसेज |
| Messaging window | मेसेजिंग विंडो |
| Notification | नोटिफिकेशन |
| Open (status) | खुले |
| Opt in / Opt out | ऑप्ट-इन / ऑप्ट-आउट |
| Order | ऑर्डर |
| Overview | आढावा |
| Owner (of the workspace) | मालक |
| Owner (of a contact) | जबाबदार |
| Password | पासवर्ड |
| Payment | पेमेंट |
| Pending | पेंडिंग |
| Pin / Unpin | पिन करा / अनपिन करा |
| Pipeline | पाइपलाइन |
| Plan | प्लॅन |
| Product | प्रॉडक्ट |
| Profile | प्रोफाइल |
| Quick reply | क्विक रिप्लाय |
| Quiet hours | शांत वेळ |
| Reminder | रिमाइंडर |
| Reply | उत्तर |
| Report | रिपोर्ट |
| Resolve / Resolved | सोडवा / सोडवले |
| Retry / Try again | पुन्हा प्रयत्न करा |
| Role | भूमिका |
| Save | सेव्ह करा |
| Schedule | शेड्युल करा |
| Search | शोधा |
| Segment | सेगमेंट |
| Send | पाठवा |
| Send again | पुन्हा पाठवा |
| Sequence | सीक्वेन्स |
| Settings | सेटिंग्ज |
| Sign in / Sign out / Sign up | साइन इन करा / साइन आउट करा / साइन अप करा |
| Spam / Not spam | स्पॅम / स्पॅम नाही |
| Stage (of a lead) | टप्पा |
| Status | स्थिती |
| Store | स्टोअर |
| Tag | टॅग |
| Team / Teammate | टीम / टीम सदस्य |
| Template | टेम्पलेट |
| Ticket | तिकीट |
| Unread | न वाचलेले |
| Verify | व्हेरिफाय करा |
| View (saved view) | व्ह्यू |
| Viewer | व्ह्यूअर |
| Webhook | वेबहुक |
| Working hours | कामाची वेळ |
| Workspace | वर्कस्पेस |

## Terms added in part 2

| English | Marathi |
| --- | --- |
| Action (noun) | कृती |
| Approved (template) | मंजूर |
| Archive | आर्काइव्ह करा |
| Assessment | मूल्यमापन |
| Audience | ऑडियन्स |
| Body (of a template) | मुख्य मजकूर |
| Booking page | बुकिंग पेज |
| Broadcast / Campaign | ब्रॉडकास्ट / कॅम्पेन |
| Category (of a template) | कॅटेगरी |
| Condition | अट |
| Confidence | खात्री |
| Dismiss | डिसमिस करा |
| Dry run | ड्राय रन |
| Expiry | मुदत |
| Fallback | फॉलबॅक |
| Footer / Header | फूटर / हेडर |
| Free times / Slot | रिकाम्या वेळा / वेळ |
| Goal | ध्येय |
| Hand over (to a person) | (व्यक्तीकडे) सोपवा |
| Hold (of a slot) | राखीव वेळ |
| In person / Online | प्रत्यक्ष / ऑनलाइन |
| Index / Reindex | इंडेक्स करा / पुन्हा इंडेक्स करा |
| Insights | इनसाइट्स |
| Interactive message | इंटरॅक्टिव्ह मेसेज |
| Key (API key) | की (API की) |
| Knowledge / Knowledge base / Knowledge source | नॉलेज / नॉलेज बेस / नॉलेज सोर्स |
| Learnings | शिकलेल्या गोष्टी |
| Location | लोकेशन |
| Marketing / Utility / Authentication | मार्केटिंग / युटिलिटी / ऑथेंटिकेशन |
| Node | नोड |
| No-show | नो-शो |
| Open (action) | उघडा |
| Outcome | निकाल |
| Pipeline / Stage | पाइपलाइन / टप्पा |
| Playground | प्लेग्राउंड |
| Practitioner | तज्ज्ञ |
| Publish | पब्लिश करा |
| Recipients | प्राप्तकर्ते |
| Review (by Meta) | पुनरावलोकन |
| Rule | नियम |
| Run (of a flow) | रन |
| Schedule (noun) | शेड्युल |
| Service | सेवा |
| Set live / Live | लाइव्ह करा / लाइव्ह |
| Step | पायरी |
| Subscriber | सबस्क्रायबर |
| Summary | सारांश |
| Timeout | टाइमआउट |
| Tone | सूर |
| Trash | ट्रॅश |
| Trigger | ट्रिगर |
| Undo / Redo | पूर्ववत करा / पुन्हा करा |
| Variable | व्हेरिएबल |
| Version | व्हर्जन |
| Won / Lost | जिंकले / गमावले |

An AI agent is "AI एजंट" where a team agent could be meant; on the Khaga AI screens plain "एजंट" is the AI one.

## Terms added in part 3

| English | Marathi |
| --- | --- |
| Ad / Ad set | जाहिरात / अ‍ॅड सेट |
| Add-on | अ‍ॅड-ऑन |
| Affiliate / Referral | अ‍ॅफिलिएट / रेफरल |
| Audience / Lookalike | ऑडियन्स / लुकअलाइक |
| Business verification | बिझनेस व्हेरिफिकेशन |
| Call / Missed call | कॉल / मिस्ड कॉल |
| Collection / Bundle | कलेक्शन / बंडल |
| Conversion | कन्व्हर्जन |
| Counter sale / Walk-in | काउंटर विक्री / वॉक-इन |
| Coupon / Discount | कूपन / सवलत |
| Courier / Pickup | कुरिअर / पिकअप |
| Credentials / Secret | क्रेडेन्शियल्स / सीक्रेट |
| Credit note | क्रेडिट नोट |
| Deployment / Server | डिप्लॉयमेंट / सर्व्हर |
| Display name | दिसणारे नाव |
| Encryption key | एन्क्रिप्शन की |
| Exchange (of goods) | एक्सचेंज |
| Exception | अपवाद |
| Expired | मुदत संपली |
| Field / Screen (of a form) | फील्ड / स्क्रीन |
| Grace period | वाढीव मुदत |
| Hold (a call) | होल्ड |
| Impressions / Reach | इम्प्रेशन्स / पोहोच |
| Invoice / Tax invoice / Receipt | इनव्हॉइस / टॅक्स इनव्हॉइस / पावती |
| Launcher / Teaser (website chat) | चॅट बटण / टीझर |
| Loyalty points / Store credit / Wallet | लॉयल्टी पॉइंट्स / स्टोअर क्रेडिट / वॉलेट |
| On hand / Reserved (stock) | शिल्लक / राखीव |
| Parcel / Shipment | पार्सल / शिपमेंट |
| Permission | परवानगी |
| Placement | प्लेसमेंट |
| Price list / Rate card | दर यादी / रेट कार्ड |
| Purchase order | खरेदी ऑर्डर |
| Quote | कोटेशन |
| Recording | रेकॉर्डिंग |
| Reconcile | ताळमेळ |
| Redirect | रीडायरेक्ट |
| Refund | रिफंड |
| Return (of goods) | रिटर्न |
| Revenue / Spend | महसूल / खर्च |
| Routing rule | रूटिंगचा नियम |
| Shop / Storefront | शॉप / स्टोअरफ्रंट |
| Starter question | सुरुवातीचा प्रश्न |
| Suspended | निलंबित |
| Tax | टॅक्स |
| Trial | ट्रायल |
| Two-step verification | दोन-टप्प्यांचे व्हेरिफिकेशन |
| Variant | व्हेरिएंट |
| Warehouse | गोदाम |
| Widget | विजेट |
| Request (API call) | विनंती |
| Queued | रांगेत |
| Resend | पुन्हा पाठवा |

## Kept in Latin script (part 3)

- Tax and money: GST, GSTIN, HSN, SAC, CGST, SGST, IGST, TDS, PAN, UPI, COD, currency codes, plan names (Free, Growth, Enterprise).
- Store: SKU, AWB, Razorpay, Shopify, WooCommerce, Shiprocket, Delhivery, Shipway, Zoom, Google Sheets.
- Ads: ROAS, CPM, Custom Audience, Conversions API, Advantage+.
- Meta's own screen names, so the reader finds them: Ads Manager, Events Manager, WhatsApp Manager, Business Settings, Phone Number ID, Embedded Signup.
- File types, API field names, codes and values a reader must type or match (`DELETE`, `send_webhook`, `template_name`).

## Terms added for Polish (v1.3-g)

| English | Marathi |
| --- | --- |
| Polish (a message) | (मेसेज) सुधारा |
| Brand tone | ब्रँडचा सूर |
| Prompt (saved instruction) | निर्देश |
| Dictate | बोलून लिहा |

## Terms added for tracked chat links (v1.3-j)

| English | Marathi |
| --- | --- |
| Tracked link | ट्रॅक लिंक |
| Click (on a link) | क्लिक |
| Pre-filled message | आधीच भरलेला मेसेज |
| Robot (link preview) | रोबोट |

## Terms added for links per person or team (v1.3-k)

| English | Marathi |
| --- | --- |
| Routing rules | रूटिंगचे नियम |
| Assigned by link | लिंकने असाइन |
| QR sheet | QR शीट |
| Take turns (a team) | आळीपाळीने |

## Settled in the last read

| English | Marathi |
| --- | --- |
| (optional) | (ऐच्छिक), not पर्यायी |
| Error | त्रुटी |
| Mark as read / unread / spam | … म्हणून खूण करा |
| Conversation starters | संभाषण सुरू करणारे प्रश्न |
