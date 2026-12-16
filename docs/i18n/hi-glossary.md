# Hindi glossary

Status: **pending native review** (v1.1-m, part 1: the daily screens; v1.1-n, part 2: campaigns, templates, automation, AI agents, pipelines, appointments). `APP_EXTRA_LOCALES` stays unset in production until a native speaker has reviewed `messages/hi.json` and this list.

## Rules

- Address the reader as formal आप. Buttons and menu items use the polite imperative: सहेजें, हटाएँ, बनाएँ.
- Latin digits (24, not २४). Keep 24-hour as "24 घंटे".
- Brand and technical words stay in Latin script: WhatsApp, Instagram, Meta, Google, Bodhinox Connect, Khaga, AI, API, CRM, CSV, URL, ID, OTP, UPI, STOP, START.
- Product words everyone says in English are transliterated (table below). Everyday words are Hindi.
- End a sentence with the danda (।). Labels and buttons have no full stop.
- Something that failed: "… नहीं हो सका / नहीं जा सका। दोबारा कोशिश करें।" Never blame the reader.
- "This cannot be undone": इसे वापस नहीं लाया जा सकता (deletes) or वापस नहीं लिया जा सकता (actions).
- Copy ICU arguments (`{count}`), tags (`<strong>`) and template tokens (`{{1}}`) exactly. A plural keeps `one` and `other`, even when both read the same.
- Text sent to customers stays in English until reviewed: the suggested opt-out and opt-in replies (`SettingsRedesign.consentKeywords.suggested*`) and the payment-link message (`Inbox.sendPaymentLink.defaultMessage`) carry the English text in `hi.json`.
- Text that is sent to customers or saved into a flow, rule, template or agent is left out of `hi.json` altogether, so a Hindi screen gives the same English default as an English one. The list is `HI_KEEP_ENGLISH` in `src/lib/i18n/coverage.ts`: starter flows and rules, the template library, appointment and order notices, the AI holding message, the Instagram quick-automation flows, default button and option labels, the Book appointment step's prompts and "Any free practitioner" row (so that option is also English in the builder), the date calendar form, the one-sentence agent name and instructions and the suggested business types (saved as text; the health safety check reads them in English).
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
| Sequence | सीक्वेंस |
| Settings | सेटिंग्स |
| Sign in / Sign out / Sign up | साइन इन / साइन आउट / साइन अप करें |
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
| Key (API key) | की (API की) |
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
