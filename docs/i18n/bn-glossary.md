# Bengali glossary

Status: **pending native review** (machine translation, daily screens). **Money and tax wording needs the closest look:** `Billing`, `Payments`, `Commerce` and `Settings.plan`. `APP_EXTRA_LOCALES` does not include `bn` in production until the owner says so.

## Rules

- Address the reader as formal আপনি. Buttons and menu items use the polite imperative: সেভ করুন, মুছুন, তৈরি করুন.
- Natural, short, everyday Bengali (standard চলিত ভাষা, never সাধু ভাষা), as a shop owner would say it. Not word for word.
- Latin digits (24, not ২৪). Keep 24-hour as "24 ঘণ্টা".
- These stay in Latin letters, exactly as written: WhatsApp, Instagram, Facebook, Messenger, Meta, Google, Bodhinox Connect, Bodhinox, Khaga, Shopify, WooCommerce, Razorpay, Zoom (the app; the verb "zoom" may be translated), Calendly, Zoho, IndiaMART, AI, API, CRM, CSV, PDF, URL, ID, OTP, UPI, GST, GSTIN, SMS, QR, STOP, START.
- A word ending may follow a Latin name directly: WhatsApp-এ, Meta-র, CSV-তে.
- Product words people say in English are written in Bengali letters (table below). Everyday words are Bengali.
- A label takes the shortest natural form. If the native word is more than twice as long as the English, use the English word in Bengali letters.
- End a sentence with the দাঁড়ি (।). Labels and buttons have no full stop.
- Something that failed: "… করা যায়নি / পাঠানো যায়নি। আবার চেষ্টা করুন।" Never blame the reader.
- "This cannot be undone": এটি আর ফিরিয়ে আনা যাবে না (deletes) or এটি আর বাতিল করা যাবে না (actions).
- Copy ICU arguments (`{count}`), tags (`<strong>`), links and template tokens (`{{1}}`) exactly. A plural keeps the same branches as the English, even when they read the same.
- Keep the line breaks and the spaces at the start and end of the English.
- Text that is sent to customers, or saved into something they receive (`HI_KEEP_ENGLISH` in `src/lib/i18n/coverage.ts`), is not translated.
- The customer booking pages (`BookingPublic`, `BookingManage`) are translated: they follow the visitor's own language.

## Terms

| English | Bengali |
| --- | --- |
| Account | অ্যাকাউন্ট |
| Admin | অ্যাডমিন |
| Ads | বিজ্ঞাপন |
| Agent | এজেন্ট |
| Alert | অ্যালার্ট |
| Analytics | অ্যানালিটিক্স |
| Appearance | চেহারা |
| Appointment | অ্যাপয়েন্টমেন্ট |
| Approved / Rejected | অনুমোদিত / বাতিল হয়েছে |
| Assign / Unassign | অ্যাসাইন করুন / অ্যাসাইন সরান |
| Assignee | যাকে অ্যাসাইন করা |
| Attachment | অ্যাটাচমেন্ট |
| Automation | অটোমেশন |
| Available / Away | উপলব্ধ / অনুপস্থিত |
| Block / Unblock | ব্লক করুন / আনব্লক করুন |
| Blocked word | ব্লক করা শব্দ |
| Booking | বুকিং |
| Broadcast | ব্রডকাস্ট |
| Button | বোতাম |
| Campaign | ক্যাম্পেইন |
| Cancel | বাতিল করুন |
| Catalogue | ক্যাটালগ |
| Channel | চ্যানেল |
| Chat | চ্যাট |
| Close | বন্ধ করুন |
| Comment | কমেন্ট |
| Commerce | কমার্স |
| Connected / Disconnected | কানেক্ট আছে / ডিসকানেক্ট |
| Consent | সম্মতি |
| Contact | কনট্যাক্ট |
| Conversation | কথাবার্তা |
| Custom field | কাস্টম ফিল্ড |
| Customer | কাস্টমার |
| Dashboard | ড্যাশবোর্ড |
| Default | ডিফল্ট |
| Delete / Remove | মুছুন / সরান |
| Delivered | ডেলিভার হয়েছে |
| Draft | ড্রাফ্ট |
| Duplicate (noun) | ডুপ্লিকেট |
| Edit | এডিট করুন |
| Email digest | ইমেল ডাইজেস্ট |
| Export / Import | এক্সপোর্ট করুন / ইম্পোর্ট করুন |
| Failed | ব্যর্থ |
| Filter | ফিল্টার |
| Flow | ফ্লো |
| Follow-up | ফলো-আপ |
| Form | ফর্ম |
| Inbox | ইনবক্স |
| Integration | ইন্টিগ্রেশন |
| Internal note | ভেতরের নোট |
| Invitation | আমন্ত্রণ |
| Keyword | কীওয়ার্ড |
| Label | লেবেল |
| Language | ভাষা |
| Lead / deal | লিড / ডিল |
| Link | লিংক |
| List | লিস্ট |
| Mention | মেনশন |
| Merge | মার্জ করুন |
| Message log | মেসেজ লগ |
| Message | মেসেজ |
| Messaging window | মেসেজিং উইন্ডো |
| Notification | নোটিফিকেশন |
| Open (status) | খোলা |
| Opt in / Opt out | অপ্ট-ইন / অপ্ট-আউট |
| Order | অর্ডার |
| Overview | ওভারভিউ |
| Owner (of the workspace) | ওনার |
| Owner (of a contact) | দায়িত্বে |
| Password | পাসওয়ার্ড |
| Payment | পেমেন্ট |
| Pending | পেন্ডিং |
| Pin / Unpin | পিন করুন / আনপিন করুন |
| Pipeline | পাইপলাইন |
| Plan | প্ল্যান |
| Product | প্রোডাক্ট |
| Profile | প্রোফাইল |
| Quick reply | কুইক রিপ্লাই |
| Quiet hours | নীরব সময় |
| Reminder | রিমাইন্ডার |
| Reply | রিপ্লাই |
| Report | রিপোর্ট |
| Resolve / Resolved | সমাধান করুন / সমাধান হয়েছে |
| Retry / Try again | রিট্রাই করুন / আবার চেষ্টা করুন |
| Role | ভূমিকা |
| Save | সেভ করুন |
| Schedule | শিডিউল করুন |
| Search | খুঁজুন |
| Segment | সেগমেন্ট |
| Send | পাঠান |
| Send again | আবার পাঠান |
| Sequence | সিকোয়েন্স |
| Settings | সেটিংস |
| Sign in / Sign out / Sign up | সাইন ইন / সাইন আউট / সাইন আপ করুন |
| Spam / Not spam | স্প্যাম / স্প্যাম নয় |
| Stage (of a lead) | স্টেজ |
| Status | স্ট্যাটাস |
| Store | স্টোর |
| Tag | ট্যাগ |
| Team / Teammate | টিম / টিমমেট |
| Template | টেমপ্লেট |
| Ticket | টিকিট |
| Unread | না-পড়া |
| Verify | ভেরিফাই করুন |
| View (saved view) | ভিউ |
| Viewer | ভিউয়ার |
| Webhook | ওয়েবহুক |
| Working hours | কাজের সময় |
| Workspace | ওয়ার্কস্পেস |

## Terms added in part 2

| English | Bengali |
| --- | --- |
| Action (noun) | অ্যাকশন |
| Approved (template) | অনুমোদিত |
| Archive | আর্কাইভ করুন |
| Assessment | মূল্যায়ন |
| Audience | অডিয়েন্স |
| Body (of a template) | মূল লেখা |
| Booking page | বুকিং পেজ |
| Broadcast / Campaign | ব্রডকাস্ট / ক্যাম্পেইন |
| Category (of a template) | ক্যাটাগরি |
| Condition | শর্ত |
| Confidence | আস্থা |
| Dismiss | খারিজ করুন |
| Dry run | ড্রাই রান |
| Expiry | মেয়াদ |
| Fallback | ফলব্যাক |
| Footer / Header | ফুটার / হেডার |
| Free times / Slot | খালি সময় / স্লট |
| Goal | লক্ষ্য |
| Hand over (to a person) | (কোনো ব্যক্তিকে) হস্তান্তর করুন |
| Hold (of a slot) | ধরে রাখা সময় |
| In person / Online | সামনাসামনি / অনলাইন |
| Index / Reindex | ইনডেক্স করুন / আবার ইনডেক্স করুন |
| Insights | ইনসাইটস |
| Interactive message | ইন্টারঅ্যাক্টিভ মেসেজ |
| Key (API key) | কী (API কী) |
| Knowledge / Knowledge base / Knowledge source | নলেজ / নলেজ বেস / নলেজ সোর্স |
| Learnings | শিক্ষা |
| Location | লোকেশন |
| Marketing / Utility / Authentication | মার্কেটিং / ইউটিলিটি / অথেন্টিকেশন |
| Node | নোড |
| No-show | নো-শো |
| Open (action) | খুলুন |
| Outcome | ফলাফল |
| Pipeline / Stage | পাইপলাইন / স্টেজ |
| Playground | প্লেগ্রাউন্ড |
| Practitioner | বিশেষজ্ঞ |
| Publish | পাবলিশ করুন |
| Recipients | প্রাপক |
| Review (by Meta) | রিভিউ |
| Rule | নিয়ম |
| Run (of a flow) | রান |
| Schedule (noun) | শিডিউল |
| Service | পরিষেবা |
| Set live / Live | লাইভ করুন / লাইভ |
| Step | ধাপ |
| Subscriber | সাবস্ক্রাইবার |
| Summary | সারাংশ |
| Timeout | টাইমআউট |
| Tone | সুর |
| Trash | ট্র্যাশ |
| Trigger | ট্রিগার |
| Undo / Redo | আনডু করুন / রিডু করুন |
| Variable | ভেরিয়েবল |
| Version | ভার্সন |
| Won / Lost | জিতেছে / হেরেছে |

An AI agent is "AI এজেন্ট" where a team agent could be meant; on the Khaga AI screens plain "এজেন্ট" is the AI one. "Step" (automation) is ধাপ; "stage" (pipelines) is স্টেজ.

## Terms added in part 3

| English | Bengali |
| --- | --- |
| Ad / Ad set | বিজ্ঞাপন / অ্যাড সেট |
| Add-on | অ্যাড-অন |
| Affiliate / Referral | অ্যাফিলিয়েট / রেফারেল |
| Audience / Lookalike | অডিয়েন্স / লুকঅ্যালাইক |
| Business verification | বিজনেস ভেরিফিকেশন |
| Call / Missed call | কল / মিসড কল |
| Collection / Bundle | কালেকশন / বান্ডল |
| Conversion | কনভার্সন |
| Counter sale / Walk-in | কাউন্টার সেল / ওয়াক-ইন |
| Coupon / Discount | কুপন / ছাড় |
| Courier / Pickup | কুরিয়ার / পিকআপ |
| Credentials / Secret | ক্রেডেনশিয়াল / সিক্রেট |
| Credit note | ক্রেডিট নোট |
| Deployment / Server | ডিপ্লয়মেন্ট / সার্ভার |
| Display name | প্রদর্শিত নাম |
| Encryption key | এনক্রিপশন কী |
| Exchange (of goods) | এক্সচেঞ্জ |
| Exception | ব্যতিক্রম |
| Expired | মেয়াদ শেষ |
| Field / Screen (of a form) | ফিল্ড / স্ক্রিন |
| Grace period | গ্রেস পিরিয়ড |
| Hold (a call) | হোল্ড |
| Impressions / Reach | ইম্প্রেশন / রিচ |
| Invoice / Tax invoice / Receipt | ইনভয়েস / ট্যাক্স ইনভয়েস / রসিদ |
| Launcher / Teaser (website chat) | চ্যাট বোতাম / টিজার |
| Loyalty points / Store credit / Wallet | লয়্যালটি পয়েন্ট / স্টোর ক্রেডিট / ওয়ালেট |
| On hand / Reserved (stock) | হাতে আছে / রিজার্ভ |
| Parcel / Shipment | পার্সেল / শিপমেন্ট |
| Permission | অনুমতি |
| Placement | প্লেসমেন্ট |
| Price list / Rate card | প্রাইস লিস্ট / রেট কার্ড |
| Purchase order | পারচেজ অর্ডার |
| Quote | কোটেশন |
| Recording | রেকর্ডিং |
| Reconcile | হিসাব মেলান |
| Redirect | রিডাইরেক্ট |
| Refund | রিফান্ড |
| Return (of goods) | রিটার্ন |
| Revenue / Spend | আয় / খরচ |
| Routing rule | রাউটিং নিয়ম |
| Shop / Storefront | শপ / স্টোরফ্রন্ট |
| Starter question | শুরুর প্রশ্ন |
| Suspended | স্থগিত |
| Tax | ট্যাক্স |
| Trial | ট্রায়াল |
| Two-step verification | দুই-ধাপের ভেরিফিকেশন |
| Variant | ভেরিয়েন্ট |
| Warehouse | ওয়্যারহাউস |
| Widget | উইজেট |
| Request (API call) | অনুরোধ |
| Queued | লাইনে আছে |
| Resend | আবার পাঠান |

## Kept in Latin script (part 3)

- Tax and money: GST, GSTIN, HSN, SAC, CGST, SGST, IGST, TDS, PAN, UPI, COD, currency codes, plan names (Free, Growth, Enterprise).
- Store: SKU, AWB, Razorpay, Shopify, WooCommerce, Shiprocket, Delhivery, Shipway, Zoom, Google Sheets.
- Ads: ROAS, CPM, Custom Audience, Conversions API, Advantage+.
- Meta's own screen names, so the reader finds them: Ads Manager, Events Manager, WhatsApp Manager, Business Settings, Phone Number ID, Embedded Signup.
- File types, API field names, codes and values a reader must type or match (`DELETE`, `send_webhook`, `template_name`).

## Terms added for Polish (v1.3-g)

| English | Bengali |
| --- | --- |
| Polish (a message) | (মেসেজ) পরিমার্জন করুন |
| Brand tone | ব্র্যান্ডের সুর |
| Prompt (saved instruction) | নির্দেশ |
| Dictate | বলে লিখুন |

## Terms added for tracked chat links (v1.3-j)

| English | Bengali |
| --- | --- |
| Tracked link | ট্র্যাক লিংক |
| Click (on a link) | ক্লিক |
| Pre-filled message | আগে থেকে লেখা মেসেজ |
| Robot (link preview) | রোবট |

## Terms added for links per person or team (v1.3-k)

| English | Bengali |
| --- | --- |
| Routing rules | রাউটিং নিয়ম |
| Assigned by link | লিংক থেকে অ্যাসাইন |
| QR sheet | QR শিট |
| Take turns (a team) | পালা করে |

## Terms settled in review

| English | Bengali |
| --- | --- |
| Favourites | ফেভারিট |
| People | লোকজন |
| Mark as read / unread | পড়া / না-পড়া হিসেবে চিহ্নিত করুন |
| Needs attention | নজর দরকার |
| Active (on) | চালু |
| Not set | সেট করা নেই |
| Clear filters | ফিল্টার সরান |
