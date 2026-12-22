# Bengali glossary

Status: **pending native review** (machine translation, whole app). **Money and tax wording needs the closest look:** `Billing`, `Payments`, `Commerce` and `Settings.plan`. `APP_EXTRA_LOCALES` does not include `bn` in production until the owner says so.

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

## Terms added for the whole app (catch-up 35)

One word for one thing. Where a table above already has the term, that word stands: Customer is কাস্টমার (the shop's buyer; "buyer" is ক্রেতা), Contact কনট্যাক্ট, Reply রিপ্লাই (not উত্তর for a chat reply), Draft ড্রাফ্ট (a saved object; "draft a reply" is খসড়া বানান), Settings সেটিংস.

### Campaigns, templates, numbers, social

| English | Bengali |
| --- | --- |
| Template message / Sample | টেমপ্লেট মেসেজ / নমুনা |
| Header / Quick reply button / Call-to-action | হেডার / কুইক রিপ্লাই বোতাম / অ্যাকশন বোতাম |
| Submit (for review) | জমা দিন |
| Approve / Reject | অনুমোদন করুন / প্রত্যাখ্যান করুন |
| Sent / Read / Replied / Skipped | পাঠানো হয়েছে / পড়া হয়েছে / রিপ্লাই করেছেন / বাদ গেছে |
| Messaging limit / Messaging tier | মেসেজিং সীমা / মেসেজিং টিয়ার |
| Quality / Quality rating | কোয়ালিটি / কোয়ালিটি রেটিং |
| Sender / Number (phone) | প্রেরক / নম্বর |
| 24-hour window | 24 ঘণ্টার উইন্ডো |
| Post / Story / Reel / Follower | পোস্ট / স্টোরি / রিল / ফলোয়ার |
| Comment reply / Auto-reply | কমেন্টের রিপ্লাই / অটো-রিপ্লাই |
| Media / Image / Video / Audio / Voice note / Document / File / Folder | মিডিয়া / ছবি / ভিডিও / অডিও / ভয়েস নোট / ডকুমেন্ট / ফাইল / ফোল্ডার |

### Flows and automations

| English | Bengali |
| --- | --- |
| Flow builder / Block / Branch (of a flow) | ফ্লো বিল্ডার / ব্লক / শাখা |
| Wait / Delay | অপেক্ষা / দেরি |
| Pause / Resume / Stop | থামান / আবার চালু করুন / বন্ধ করুন |
| Turn on / Turn off / On / Off | চালু করুন / বন্ধ করুন / চালু / বন্ধ |
| Enabled / Disabled | চালু / বন্ধ |
| Running / Paused / Stopped / Completed | চলছে / থামানো / বন্ধ / সম্পূর্ণ |
| Keyword / Trigger word | কীওয়ার্ড / ট্রিগার শব্দ |
| Answer (to a question) / Question | উত্তর / প্রশ্ন |

### Shop, orders, stock, shipping

| English | Bengali |
| --- | --- |
| Item / Category / Collection | জিনিস / ক্যাটাগরি / কালেকশন |
| Cart / Abandoned cart / Checkout | কার্ট / ফেলে যাওয়া কার্ট / চেকআউট |
| Price / Cost / Amount / Total / Subtotal | দাম / খরচ / টাকার অঙ্ক / মোট / উপমোট |
| Quantity / Unit / Stock / Low stock / Out of stock | পরিমাণ / একক / স্টক / স্টক কম / স্টক নেই |
| Inventory / Supplier / Branch / Staff | ইনভেন্টরি / সাপ্লায়ার / ব্রাঞ্চ / স্টাফ |
| Offer / Reward / Redeem (coupon, points) | অফার / পুরস্কার / রিডিম করুন |
| Shipping / Delivery / Dispatched / Delivered | শিপিং / ডেলিভারি / রওনা হয়েছে / ডেলিভার হয়েছে |
| Delivery address / Pincode | ডেলিভারি ঠিকানা / পিন কোড |
| Cash on delivery | ক্যাশ অন ডেলিভারি (COD stays COD) |
| Tracking / Label (shipping) | ট্র্যাকিং / লেবেল |
| Cancellation / Cancelled | বাতিল / বাতিল হয়েছে |

### Payments, tax, billing

| English | Bengali |
| --- | --- |
| Payment link / Pay / Paid / Unpaid | পেমেন্ট লিংক / পেমেন্ট করুন / পেমেন্ট হয়েছে / পেমেন্ট বাকি |
| Due / Overdue / Balance | বাকি / দেরি / ব্যালেন্স |
| Fee / Charge (noun) / Charge (verb) | ফি / চার্জ / টাকা কাটা |
| Captured (money) / Settlement | আদায় হয়েছে / সেটেলমেন্ট |
| Bank account / Commission | ব্যাংক অ্যাকাউন্ট / কমিশন |
| Tax rate / Tax inclusive / Excluding tax | ট্যাক্সের হার / ট্যাক্স সহ / ট্যাক্স ছাড়া |
| Billing / Subscription / Renew / Renewal | বিলিং / সাবস্ক্রিপশন / রিনিউ করুন / রিনিউয়াল |
| Upgrade / Downgrade | আপগ্রেড / ডাউনগ্রেড |
| Credit (AI or message credit) / Top up | ক্রেডিট / রিচার্জ করুন |
| Usage / Limit / Quota | ব্যবহার / সীমা / কোটা |
| Seat (team) | সিট |
| Monthly / Yearly / Period | মাসিক / বার্ষিক / সময়কাল |
| Currency | মুদ্রা |
| Estimate / Estimated | আনুমানিক হিসাব / আনুমানিক |

Tax is ট্যাক্স everywhere (never কর). GST, HSN, CGST, SGST, IGST stay in Latin letters.

### Bookings, AI, calls

| English | Bengali |
| --- | --- |
| Reschedule / Confirm / Confirmed | সময় বদলান / নিশ্চিত করুন / নিশ্চিত |
| Availability / Calendar | খালি থাকার সময় / ক্যালেন্ডার |
| AI Assistant | AI অ্যাসিস্ট্যান্ট |
| Handoff (noun) | হস্তান্তর |
| AI provider / Model / Token | AI প্রোভাইডার / মডেল / টোকেন |
| Score / Lead score | স্কোর / লিড স্কোর |
| Voice / Transcript | ভয়েস / ট্রান্সক্রিপ্ট |
| Incoming / Outgoing / Answered (call) | ইনকামিং / আউটগোয়িং / ধরা হয়েছে |
| Call back / Duration | কল ব্যাক করুন / কলের সময় |
| Suggestion / Translate / Translation | পরামর্শ / অনুবাদ করুন / অনুবাদ |

### Integrations, reports, security

| English | Bengali |
| --- | --- |
| Connect / Disconnect / Reconnect | কানেক্ট করুন / ডিসকানেক্ট করুন / আবার কানেক্ট করুন |
| Sync | সিঙ্ক |
| Secret / Token / Password | সিক্রেট / টোকেন / পাসওয়ার্ড |
| Event / Source / History / Activity | ইভেন্ট / উৎস / ইতিহাস / কাজকর্ম |
| Audit log / Record (noun) / Record (verb) | অডিট লগ / রেকর্ড / রেকর্ড করুন |
| Chart / Trend / Date range / Average / Rate (%) | চার্ট / ট্রেন্ড / তারিখের সীমা / গড় / হার |
| Session / Device / Code | সেশন / ডিভাইস / কোড |
| Privacy / Access / Security | প্রাইভেসি / অ্যাক্সেস / সুরক্ষা |
| Member / Admins | মেম্বার / অ্যাডমিনরা |
| Provider (outside service) | প্রোভাইডার |
| Download / Upload / Preview / Test | ডাউনলোড করুন / আপলোড করুন / প্রিভিউ / টেস্ট |
| Error / Warning / Optional / Required | সমস্যা (Unknown error: অজানা ত্রুটি) / সতর্কতা / ঐচ্ছিক / আবশ্যক |
| Loading… / Saving… / Sending… | লোড হচ্ছে… / সেভ হচ্ছে… / পাঠানো হচ্ছে… |

## Settled in the catch-up 35 final read

| English | Bengali |
| --- | --- |
| Task | টাস্ক |
| Median | মধ্যক |
| Any | যেকোনো |
| Page (of a list) | পেজ |
