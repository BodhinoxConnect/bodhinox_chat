# Malayalam glossary

Status: **pending native review** (every catalogue screen that is translated). **Money and tax wording needs the closest look:** `Billing`, `Payments`, `Commerce` (tax, refunds, credit notes, store credit), `Storefront`, `ShopPublic`, `Settings.plan`, `Validation.payments` and `Platform.subscription`. `ml` stays out of `APP_EXTRA_LOCALES` in production until a native speaker has reviewed `messages/ml.json` and this list.

## Rules

- Address the reader as formal നിങ്ങൾ. Buttons and menu items use the polite imperative: സേവ് ചെയ്യുക, ചേർക്കുക, ഉണ്ടാക്കുക.
- Natural, short, everyday Malayalam, as a good local app says it. Not literal, not literary. A label takes the shortest natural form; if the Malayalam word is more than twice as long as the English one, use the English word in Malayalam letters.
- Use atomic chillu letters (ൻ, ർ, ൽ, ൾ, ൺ), never consonant + virama + joiner.
- Latin digits (24, not ൨൪). Keep 24-hour as "24 മണിക്കൂർ".
- Brand and technical words stay in Latin script: WhatsApp, Instagram, Facebook, Messenger, Meta, Google, Bodhinox, Bodhinox Connect, Khaga, Shopify, WooCommerce, Razorpay, Zoom (the app), Calendly, Zoho, IndiaMART, AI, API, CRM, CSV, PDF, URL, ID, OTP, UPI, GST, GSTIN, SMS, QR, STOP, START. Add Malayalam endings after a hyphen only when needed (WhatsApp-ൽ).
- Product words everyone says in English are written in Malayalam letters (table below). Everyday words are Malayalam.
- End a sentence with ".". Labels and buttons have no full stop.
- Something that failed: "… കഴിഞ്ഞില്ല. വീണ്ടും ശ്രമിക്കുക." Never blame the reader.
- "This cannot be undone": ഇത് തിരികെ എടുക്കാനാകില്ല (deletes and actions).
- Copy ICU arguments (`{count}`), tags (`<strong>`) and template tokens (`{{1}}`) exactly. A plural keeps `one` and `other`, even when both read the same.
- Text that is sent to customers, or saved into something they receive, is left out of `ml.json` (`HI_KEEP_ENGLISH` in `src/lib/i18n/coverage.ts`). The customer booking pages are translated.

## Terms

| English | Malayalam |
| --- | --- |
| Account | അക്കൗണ്ട് |
| Admin | അഡ്മിൻ |
| Ads | പരസ്യങ്ങൾ |
| Agent | ഏജന്റ് |
| Alert | അലർട്ട് |
| Analytics | അനലിറ്റിക്സ് |
| Appearance | രൂപം |
| Appointment | അപ്പോയിന്റ്മെന്റ് |
| Approved / Rejected | അംഗീകരിച്ചു / നിരസിച്ചു |
| Assign / Unassign | അസൈൻ ചെയ്യുക / അസൈൻ മാറ്റുക |
| Assignee | അസൈൻ ചെയ്തത് |
| Attachment | അറ്റാച്ച്മെന്റ് |
| Automation | ഓട്ടോമേഷൻ |
| Available / Away | ലഭ്യം / ലഭ്യമല്ല |
| Block / Unblock | ബ്ലോക്ക് ചെയ്യുക / അൺബ്ലോക്ക് ചെയ്യുക |
| Blocked word | ബ്ലോക്ക് ചെയ്ത വാക്ക് |
| Booking | ബുക്കിംഗ് |
| Broadcast | ബ്രോഡ്കാസ്റ്റ് |
| Button | ബട്ടൺ |
| Campaign | ക്യാമ്പെയ്ൻ |
| Cancel | റദ്ദാക്കുക |
| Catalogue | കാറ്റലോഗ് |
| Channel | ചാനൽ |
| Chat | ചാറ്റ് |
| Close | അടയ്ക്കുക |
| Comment | കമന്റ് |
| Commerce | കൊമേഴ്സ് |
| Connected / Disconnected | കണക്റ്റ് ആയി / ഡിസ്കണക്റ്റ് ആയി |
| Consent | സമ്മതം |
| Contact | കോൺടാക്റ്റ് |
| Conversation | സംഭാഷണം |
| Custom field | കസ്റ്റം ഫീൽഡ് |
| Customer | ഉപഭോക്താവ് |
| Dashboard | ഡാഷ്ബോർഡ് |
| Default | ഡിഫോൾട്ട് |
| Delete / Remove | ഡിലീറ്റ് ചെയ്യുക / നീക്കം ചെയ്യുക |
| Delivered | ഡെലിവർ ആയി |
| Draft | ഡ്രാഫ്റ്റ് |
| Duplicate (noun) | ഡ്യൂപ്ലിക്കേറ്റ് |
| Edit | എഡിറ്റ് ചെയ്യുക |
| Email digest | ഇമെയിൽ ഡൈജസ്റ്റ് |
| Export / Import | എക്സ്പോർട്ട് ചെയ്യുക / ഇംപോർട്ട് ചെയ്യുക |
| Failed | പരാജയപ്പെട്ടു |
| Filter | ഫിൽട്ടർ |
| Flow | ഫ്ലോ |
| Follow-up | ഫോളോ-അപ്പ് |
| Form | ഫോം |
| Inbox | ഇൻബോക്സ് |
| Integration | ഇന്റഗ്രേഷൻ |
| Internal note | ടീം നോട്ട് |
| Invitation | ക്ഷണം |
| Keyword | കീവേഡ് |
| Label | ലേബൽ |
| Language | ഭാഷ |
| Lead / deal | ലീഡ് |
| Link | ലിങ്ക് |
| List | ലിസ്റ്റ് |
| Mention | മെൻഷൻ |
| Merge | ലയിപ്പിക്കുക |
| Message log | മെസേജ് ലോഗ് |
| Message | മെസേജ് |
| Messaging window | മെസേജിംഗ് വിൻഡോ |
| Notification | അറിയിപ്പ് |
| Open (status) | തുറന്നത് |
| Opt in / Opt out | ഓപ്റ്റ്-ഇൻ / ഓപ്റ്റ്-ഔട്ട് |
| Order | ഓർഡർ |
| Overview | അവലോകനം |
| Owner (of the workspace) | ഓണർ |
| Owner (of a contact) | ചുമതലക്കാരൻ |
| Password | പാസ്‌വേഡ് |
| Payment | പേയ്മെന്റ് |
| Pending | തീർപ്പാകാത്തത് |
| Pin / Unpin | പിൻ ചെയ്യുക / അൺപിൻ ചെയ്യുക |
| Pipeline | പൈപ്പ്‌ലൈൻ |
| Plan | പ്ലാൻ |
| Product | ഉൽപ്പന്നം |
| Profile | പ്രൊഫൈൽ |
| Quick reply | ക്വിക്ക് റിപ്ലൈ |
| Quiet hours | ശാന്ത സമയം |
| Reminder | റിമൈൻഡർ |
| Reply | മറുപടി |
| Report | റിപ്പോർട്ട് |
| Resolve / Resolved | പരിഹരിക്കുക / പരിഹരിച്ചു |
| Retry / Try again | വീണ്ടും ശ്രമിക്കുക / വീണ്ടും ശ്രമിക്കുക |
| Role | റോൾ |
| Save | സേവ് ചെയ്യുക |
| Schedule | ഷെഡ്യൂൾ ചെയ്യുക |
| Search | തിരയുക |
| Segment | സെഗ്മെന്റ് |
| Send | അയയ്ക്കുക |
| Send again | വീണ്ടും അയയ്ക്കുക |
| Sequence | സീക്വൻസ് |
| Settings | ക്രമീകരണങ്ങൾ |
| Sign in / Sign out / Sign up | സൈൻ ഇൻ / സൈൻ ഔട്ട് / സൈൻ അപ്പ് ചെയ്യുക |
| Spam / Not spam | സ്പാം / സ്പാം അല്ല |
| Stage (of a lead) | ഘട്ടം |
| Status | സ്റ്റാറ്റസ് |
| Store | സ്റ്റോർ |
| Tag | ടാഗ് |
| Team / Teammate | ടീം / ടീം അംഗം |
| Template | ടെംപ്ലേറ്റ് |
| Ticket | ടിക്കറ്റ് |
| Unread | വായിക്കാത്തത് |
| Verify | വെരിഫൈ ചെയ്യുക |
| View (saved view) | വ്യൂ |
| Viewer | വ്യൂവർ |
| Webhook | വെബ്ഹുക്ക് |
| Working hours | പ്രവൃത്തി സമയം |
| Workspace | വർക്ക്‌സ്പേസ് |

## Terms added in part 2

| English | Malayalam |
| --- | --- |
| Action (noun) | ആക്ഷൻ |
| Approved (template) | അംഗീകരിച്ചു |
| Archive | ആർക്കൈവ് ചെയ്യുക |
| Assessment | വിലയിരുത്തൽ |
| Audience | ഓഡിയൻസ് |
| Body (of a template) | പ്രധാന ടെക്സ്റ്റ് |
| Booking page | ബുക്കിംഗ് പേജ് |
| Broadcast / Campaign | ബ്രോഡ്കാസ്റ്റ് / ക്യാമ്പെയ്ൻ |
| Category (of a template) | വിഭാഗം |
| Condition | നിബന്ധന |
| Confidence | ഉറപ്പ് |
| Dismiss | ഒഴിവാക്കുക |
| Dry run | ട്രയൽ റൺ |
| Expiry | കാലാവധി |
| Fallback | ഫാൾബാക്ക് |
| Footer / Header | ഫൂട്ടർ / ഹെഡർ |
| Free times / Slot | ഒഴിവു സമയങ്ങൾ / സ്ലോട്ട് |
| Goal | ലക്ഷ്യം |
| Hand over (to a person) | (ഒരാൾക്ക്) കൈമാറുക |
| Hold (of a slot) | പിടിച്ചുവെച്ച സമയം |
| In person / Online | നേരിട്ട് / ഓൺലൈൻ |
| Index / Reindex | ഇൻഡെക്സ് ചെയ്യുക / വീണ്ടും ഇൻഡെക്സ് ചെയ്യുക |
| Insights | ഇൻസൈറ്റുകൾ |
| Interactive message | ഇന്ററാക്ടീവ് മെസേജ് |
| Key (API key) | കീ (API കീ) |
| Knowledge / Knowledge base / Knowledge source | അറിവ് / നോളജ് ബേസ് / അറിവിന്റെ ഉറവിടം |
| Learnings | പഠിച്ച കാര്യങ്ങൾ |
| Location | ലൊക്കേഷൻ |
| Marketing / Utility / Authentication | മാർക്കറ്റിംഗ് / യൂട്ടിലിറ്റി / ഓതന്റിക്കേഷൻ |
| Node | നോഡ് |
| No-show | വന്നില്ല |
| Open (action) | തുറക്കുക |
| Outcome | ഫലം |
| Pipeline / Stage | പൈപ്പ്‌ലൈൻ / ഘട്ടം |
| Playground | പ്ലേഗ്രൗണ്ട് |
| Practitioner | വിദഗ്ധൻ |
| Publish | പബ്ലിഷ് ചെയ്യുക |
| Recipients | സ്വീകർത്താക്കൾ |
| Review (by Meta) | പരിശോധന |
| Rule | നിയമം |
| Run (of a flow) | റൺ |
| Schedule (noun) | ഷെഡ്യൂൾ |
| Service | സേവനം |
| Set live / Live | ലൈവ് ആക്കുക / ലൈവ് |
| Step | സ്റ്റെപ്പ് |
| Subscriber | സബ്സ്ക്രൈബർ |
| Summary | ചുരുക്കം |
| Timeout | ടൈംഔട്ട് |
| Tone | ശൈലി |
| Trash | ട്രാഷ് |
| Trigger | ട്രിഗർ |
| Undo / Redo | പഴയപടിയാക്കുക / വീണ്ടും ചെയ്യുക |
| Variable | വേരിയബിൾ |
| Version | പതിപ്പ് |
| Won / Lost | നേടി / നഷ്ടമായി |

An AI agent is "AI ഏജന്റ്" where a team agent could be meant; on the Khaga AI screens plain "ഏജന്റ്" is the AI one. "Step" (automation) is സ്റ്റെപ്പ്; "stage" (pipelines) is ഘട്ടം.

## Terms added in part 3

| English | Malayalam |
| --- | --- |
| Ad / Ad set | പരസ്യം / ആഡ് സെറ്റ് |
| Add-on | ആഡ്-ഓൺ |
| Affiliate / Referral | അഫിലിയേറ്റ് / റഫറൽ |
| Audience / Lookalike | ഓഡിയൻസ് / ലുക്ക്എലൈക്ക് |
| Business verification | ബിസിനസ് വെരിഫിക്കേഷൻ |
| Call / Missed call | കോൾ / മിസ്ഡ് കോൾ |
| Collection / Bundle | കളക്ഷൻ / ബണ്ടിൽ |
| Conversion | കൺവേർഷൻ |
| Counter sale / Walk-in | കൗണ്ടർ വിൽപ്പന / വാക്ക്-ഇൻ |
| Coupon / Discount | കൂപ്പൺ / കിഴിവ് |
| Courier / Pickup | കൊറിയർ / പിക്കപ്പ് |
| Credentials / Secret | ക്രെഡൻഷ്യലുകൾ / സീക്രട്ട് |
| Credit note | ക്രെഡിറ്റ് നോട്ട് |
| Deployment / Server | ഡിപ്ലോയ്മെന്റ് / സെർവർ |
| Display name | ഡിസ്പ്ലേ പേര് |
| Encryption key | എൻക്രിപ്ഷൻ കീ |
| Exchange (of goods) | എക്സ്ചേഞ്ച് |
| Exception (payment or shipment to check) | പ്രശ്നം |
| Net (money) | നെറ്റ് |
| Paid by | പണമടച്ച രീതി |
| Expired | കാലാവധി കഴിഞ്ഞു |
| Field / Screen (of a form) | ഫീൽഡ് / സ്ക്രീൻ |
| Grace period | ഇളവ് കാലം |
| Hold (a call) | ഹോൾഡ് |
| Impressions / Reach | ഇംപ്രഷൻ / റീച്ച് |
| Invoice / Tax invoice / Receipt | ഇൻവോയ്സ് / ടാക്സ് ഇൻവോയ്സ് / രസീത് |
| Launcher / Teaser (website chat) | ചാറ്റ് ബട്ടൺ / ടീസർ |
| Loyalty points / Store credit / Wallet | ലോയൽറ്റി പോയിന്റ് / സ്റ്റോർ ക്രെഡിറ്റ് / വാലറ്റ് |
| On hand / Reserved (stock) | സ്റ്റോക്കിലുള്ളത് / റിസർവ് ചെയ്തത് |
| Parcel / Shipment | പാർസൽ / ഷിപ്പ്മെന്റ് |
| Permission | അനുമതി |
| Placement | പ്ലേസ്മെന്റ് |
| Price list / Rate card | വില പട്ടിക / റേറ്റ് കാർഡ് |
| Purchase order | പർച്ചേസ് ഓർഡർ |
| Quote | ക്വട്ടേഷൻ |
| Recording | റെക്കോർഡിംഗ് |
| Reconcile | ഒത്തുനോക്കുക |
| Redirect | റീഡയറക്ട് |
| Refund | റീഫണ്ട് |
| Return (of goods) | റിട്ടേൺ |
| Revenue / Spend | വരുമാനം / ചെലവ് |
| Routing rule | റൂട്ടിംഗ് നിയമം |
| Shop / Storefront | ഷോപ്പ് / സ്റ്റോർഫ്രണ്ട് |
| Starter question | തുടക്ക ചോദ്യം |
| Suspended | സസ്പെൻഡ് ചെയ്തു |
| Tax | നികുതി |
| Trial | ട്രയൽ |
| Two-step verification | ടു-സ്റ്റെപ്പ് വെരിഫിക്കേഷൻ |
| Variant | വേരിയന്റ് |
| Warehouse | വെയർഹൗസ് |
| Widget | വിജറ്റ് |
| Request (API call) | അഭ്യർത്ഥന |
| Queued | ക്യൂവിൽ |
| Resend | വീണ്ടും അയയ്ക്കുക |

"Tax invoice" is ടാക്സ് ഇൻവോയ്സ്; "tax" on its own is നികുതി.

## Kept in Latin script (part 3)

- Tax and money: GST, GSTIN, HSN, SAC, CGST, SGST, IGST, TDS, PAN, UPI, COD, currency codes, plan names (Free, Growth, Enterprise).
- Store: SKU, AWB, Razorpay, Shopify, WooCommerce, Shiprocket, Delhivery, Shipway, Zoom, Google Sheets.
- Ads: ROAS, CPM, Custom Audience, Conversions API, Advantage+.
- Meta's own screen names, so the reader finds them: Ads Manager, Events Manager, WhatsApp Manager, Business Settings, Phone Number ID, Embedded Signup.
- File types, API field names, codes and values a reader must type or match (`DELETE`, `send_webhook`, `template_name`).

## Terms added for Polish (v1.3-g)

| English | Malayalam |
| --- | --- |
| Polish (a message) | (മെസേജ്) മെച്ചപ്പെടുത്തുക |
| Brand tone | ബ്രാൻഡ് ശൈലി |
| Prompt (saved instruction) | നിർദ്ദേശം |
| Dictate | പറഞ്ഞ് എഴുതുക |

## Terms added for tracked chat links (v1.3-j)

| English | Malayalam |
| --- | --- |
| Tracked link | ട്രാക്ക് ലിങ്ക് |
| Click (on a link) | ക്ലിക്ക് |
| Pre-filled message | മുൻകൂട്ടി പൂരിപ്പിച്ച മെസേജ് |
| Robot (link preview) | റോബോട്ട് |

## Terms added for links per person or team (v1.3-k)

| English | Malayalam |
| --- | --- |
| Routing rules | റൂട്ടിംഗ് നിയമങ്ങൾ |
| Assigned by link | ലിങ്ക് വഴി അസൈൻ ചെയ്തത് |
| QR sheet | QR ഷീറ്റ് |
| Take turns (a team) | ഊഴമിട്ട് |
