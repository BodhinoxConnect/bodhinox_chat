# Bodhinox Connect: user guide

This guide describes the application as implemented in this repository on 15 October 2026. It distinguishes features visible in the application from connections that still need credentials and live testing. Bodhinox Connect uses the **official Meta WhatsApp Cloud API**. WasenderAPI is not connected.

## 1. What works today, and what is still required

| Item | Current state | What you can do |
| --- | --- | --- |
| Login | Implemented with password, JWT sessions, and optional TOTP/recovery code | Sign in with an **existing verified** account |
| Create account | `/signup` exists, creates an owner workspace, and requires email verification | Resend SMTP is configured for local development and Railway production with `no-reply@bodhinox.com`. Complete a real signup/delivery test before onboarding users. |
| Invite a teammate | Settings → Team members offers one-time invitation links | A new person chooses **Create account & join** (or Continue with Google from the sign-in page), verifies their email and lands in your workspace with the invited role; no separate workspace is created for them. An existing user signs in and accepts. Each link works once; a used or expired link is refused, so create a new one. Copy the link when created; it is not displayed again. |
| CRM, flows, automations, AI settings | Screens and backend are implemented | Configure in an authenticated workspace; actual WhatsApp/AI delivery needs the providers and worker |
| WhatsApp | Official Cloud API integration is implemented | Needs a Meta app, token, WABA/phone-number IDs, public HTTPS webhook, `META_APP_SECRET`, and an end-to-end test |
| AI | OpenAI, Anthropic, or an OpenAI-compatible provider can be configured | Needs a provider key and an explicit test before enabling automatic replies |
| Background jobs | Dedicated worker implemented | Run `npm run worker` alongside the web app for incoming events, broadcasts, scheduled/delayed work, and webhook deliveries |
| Production | Railway web and worker report successful online deployments | Resend SMTP is configured on the web service; verify HTTP health and the full signup flow before onboarding real users |

The earlier local preview used an **isolated synthetic test account**, not a production owner account. Do not use its data or credentials for your real workspace. Check that a local server is running before opening `http://localhost:3001`; it is not guaranteed to remain running between sessions.

## 2. Start locally and create the first real account

1. Follow the [README local setup](../README.md) to install Node.js 24.11+ and dependencies, populate `.env.local` from `.env.local.example`, and configure the constrained Railway PostgreSQL role URLs. Do not put passwords, tokens, or signing keys in Git or browser code.
2. Set `APP_URL`, `NEXT_PUBLIC_SITE_URL`, and `AUTH_JWT_ISSUER` to the exact local origin you use (`http://localhost:3000` by default, or `http://localhost:3001` if running on port 3001). Use the same origin in verification links.
3. Keep `SMTP_URL` and `AUTH_EMAIL_FROM` in the ignored `.env.local` for local development and in the Railway web service environment for production. The current setup uses Resend SMTP and `no-reply@bodhinox.com`. **Railway disables outbound SMTP on Free, Trial and Hobby plans**, so those deployments require an HTTPS email-API adapter before real signup can work. Railway Pro can use SMTP. See [Railway's outbound networking policy](https://docs.railway.com/networking/outbound-networking).
4. In one terminal, run `npm run dev` (or `npm run dev -- --port 3001`). In another, run `npm run worker`. Open the matching local URL. A database connection and migrations must already be in place.
5. Go to `/signup`, enter full name, email, and a password of at least 12 characters. The application creates your owner workspace and emails a 24-hour verification link. Follow it, then sign in at `/login` with email and password. If privileged MFA is required, complete `/mfa` and save recovery codes securely.
6. An existing verified user goes straight to `/login`; use **Forgot password** only after SMTP is working. Your session uses JWT access and rotating refresh cookies; the UI does not require you to copy a token.

For a new Railway production workspace, deploy and verify the web/worker first, configure a working email delivery method for your Railway plan and the exact production `APP_URL`, then sign up through the **production** `/signup`. The isolated preview owner is not a production account. The deployment sequence and current approval state are in the [Railway runbook](deployment/railway.md).

### Email delivery choices

- **Local development, free and open source:** [Mailpit](https://mailpit.axllent.org/docs/install/docker/) captures mail on your own computer. With Docker installed, run `docker run --rm --name bodhinox-mailpit -p 127.0.0.1:1025:1025 -p 127.0.0.1:8025:8025 axllent/mailpit`. Set `SMTP_URL=smtp://127.0.0.1:1025` and `AUTH_EMAIL_FROM=Bodhinox Connect <no-reply@example.test>` in `.env.local`, restart Next.js, then inspect the verification email at `http://localhost:8025`. Mailpit does **not** deliver mail to real inboxes; use it only for local testing.
- **Railway Pro:** the current deployment uses Resend SMTP and `Bodhinox Chat <no-reply@bodhinox.com>`. Both `bodhinox.com` and `bodhinox.in` are verified in Resend, but the app currently has one `AUTH_EMAIL_FROM` sender. Keep the real SMTP URL/key only in Railway's web-service variables or local ignored environment files. Railway says SMTP is available only on Pro and above. Follow the [Railway Pro SMTP setup](deployment/smtp-on-railway.md).
- **Railway Free/Trial/Hobby:** use a provider's **HTTPS email API**, not SMTP. [Resend's free tier](https://resend.com/pricing) currently lists 3,000 transactional emails per month, capped at 100 per day; [Brevo's free tier](https://help.brevo.com/hc/en-us/articles/208589409-About-Brevo-s-pricing-plans) lists 300 emails per day. This repository **does not yet have an HTTPS email adapter**, so adding a provider API key alone will not enable signup. The application email-sending code must be extended, deployed, and tested first. Provider limits and terms can change.
- **Self-hosted production mail:** [Docker Mailserver](https://docker-mailserver.github.io/docker-mailserver/latest/) is an open-source SMTP/IMAP stack. It needs a suitable server/network, domain/DNS records, TLS, SPF/DKIM/DMARC, anti-abuse controls, monitoring and backup. It does not bypass Railway's outbound SMTP restriction on the non-Pro plans. It is more operational work than the small amount of account email this app currently sends.

## 3. Find your way around the application

The sidebar has three groups. Each section shows up to four tabs; the rest sit under **More** (Khaga AI shows all five of its tabs in one row, with no More menu). Pages that still show sample data carry a **Preview** label.
| Page | Purpose | First useful action |
| --- | --- | --- |
| Dashboard `/dashboard` | Conversation, contact, message and deal overview | Review activity after adding data |
| Inbox `/inbox` | Read/reply, assign conversations, mark unread/status, use media/templates and human handoff | Open an incoming conversation; assign it to a teammate |
| Notifications `/notifications` | Work alerts | Review new items; enable browser notifications if desired |
| Contacts `/contacts` | Customer records, CSV import, search, tags and custom fields | Add one test contact with an authorized phone number |
| Pipelines `/pipelines` | Sales stages, deal cards, values and analytics | Add a deal linked to that contact |
| Broadcasts `/broadcasts` | Template campaign wizard, delivery status and retries | Start with one opted-in test recipient |
| Automations `/automations` | Event/keyword/schedule rules and logs | Clone a starter automation, then review its steps |
| Flows `/flows` | Multi-step conversation journeys and run history | Clone Welcome menu or build a keyword flow |
| Khaga AI `/agents` | Agents, Knowledge, Activity, Quality, Learnings (Activity and Quality for admins). AI setup, behaviour, channels and usage are in Settings | Follow the setup card, then **Add agent** |
| Settings `/settings` | You, Workspace, Channels, Inbox, Khaga AI (AI setup, AI behaviour, AI channels, AI usage), Shop (Store, Selling, Customers, Other), Connections. Switches and choices save at once; typed changes wait for the **Save** bar at the bottom | Configure owner security and WhatsApp |

| Group | Section | Tabs (More in brackets) | First useful action |
| --- | --- | --- | --- |
| Work | Home `/dashboard` | Shortcuts, banners, channel health, setup checklist | Follow the setup checklist |
| Work | Inbox `/inbox` | One list for WhatsApp and Instagram; one warning banner at a time ("N more" shows the rest) | Open an incoming conversation; assign it to a teammate |
| Work | Contacts `/contacts` | All contacts, Segments, Lists, Tags (Custom fields, Companies *Preview*) | Add one test contact; narrow the list with **Filters** |
| Grow | Campaigns `/broadcasts` | All campaigns, Templates, Forms | Add a template and send it for review |
| Grow | Khaga Ads Manager `/ads` | Side menu: Ads, Ads agent (admins), Campaigns, Results, Leads (switch: From forms, From chats), Forms, Audiences, Rules, Conversions (admins), Setup | Follow the setup steps on the page |
| Grow | Automation `/automation` | Automations, Always-on replies, Keywords (Sequences, Rules) | **Add automation**; filter the list with **Filters** |
| Grow | Khaga AI `/agents` | Agents, Knowledge, Activity, Quality, Learnings (Activity and Quality for admins) | Follow the setup card, then **Add agent** |
| Sell | Leads `/pipelines` | Pipelines, Appointments, Tasks *Preview* | Add a lead to a pipeline |
| Sell | Orders `/commerce/orders` | Orders (switch: Orders, Returns, Quotes), Payments (switch: Payment links, Received payments; Exceptions and Reconciliation in the "..." menu), More (Customers, Abandoned carts) | Add an order |
| Sell | Products `/commerce/catalogue` | Products, Categories, Collections, Stock (WhatsApp sync) | Add a product; Meta catalogue is in the "..." menu |
| Sell | Online store `/commerce/store` | Store, Discounts, Blog, Reviews, More (Files, Store settings) | Open the store builder |
| | Analytics `/analytics` | Overview, My dashboards, Conversations, Store (under More: Campaign results, Team, Reports) | Pick a period |
| | Settings `/settings` | You, Workspace, Channels, Inbox, Khaga AI (AI setup, AI behaviour, AI channels, AI usage), Shop, Connections. Switches and choices save at once; typed changes wait for the **Save** bar at the bottom | Configure owner security and WhatsApp |

Old links still work: `/commerce/settings?section=…` opens Settings › Shop, `/settings?tab=tags` and `?tab=custom-fields` open the Contacts pages, `/settings?tab=ads` opens the Meta card inside Settings › Integrations, and `/agents?tab=setup|features|channels|usage` open the AI pages now in Settings.

Owner and admin can manage account-wide settings and team members. Agent can work on operational records, messages, deals and workflows. Viewer is read-only. The **Team** page in Settings is for people; **Khaga AI** is for AI agents. Owner-only operations include ownership transfer and account deletion. In production, privileged owner/admin access requires MFA.

**Quick chats in the inbox.** A row of up to ten avatars sits above the chat list (in the top bar on a computer) so you can jump to a chat in one click. Your pinned chats always come first, marked with a pin. Use the menu beside the row to choose who fills the rest: **Expiring soon** (chats waiting for your reply, the 24-hour window closing soonest first; the default), **Most recent**, **Unread**, **Assigned to me** or **Pinned only**. Your choice is yours alone and follows you to every device. Five avatars show at a time: use the arrows on a computer, or swipe on a phone or tablet. The ring around an avatar drains as the customer's 24-hour window runs out (green, then amber under 2 hours, red under 30 minutes); a thin grey ring means the window has closed. Hover an avatar to see the name and time left. With the keyboard, Tab reaches the row once, then the arrow keys, Home and End move between avatars and Enter opens the chat.

## 4. Connect the official WhatsApp Cloud API

Bodhinox Connect is a Meta WhatsApp Tech Provider. You connect your own WhatsApp number with your Facebook login, in a few minutes, without developer tools. Your business owns its WhatsApp account and pays Meta directly for messages.

**What you need before you start**

- A Facebook login with **full control** of your business portfolio (Meta Business Suite). If you do not have a business portfolio yet, the Facebook window creates one.
- A phone number that is **not active on WhatsApp**, and a phone that can receive an SMS or a call on it. Numbers still in use on the WhatsApp Business app (or the WhatsApp app) are not supported yet: use another number, or delete the WhatsApp account on that number first.
- A **display name** for your business (the name customers see). Meta reviews it.
- A **payment method** in WhatsApp Manager. You can add it after connecting, but you cannot send until it is there.

**Connect with Facebook (owners and admins)**

1. Open **Settings → WhatsApp** and press **Connect WhatsApp**.
2. Choose **A number not on WhatsApp yet**. If the number already has a two-step verification PIN, enter it; otherwise leave it empty.
3. Press **Continue with Facebook**. In the Facebook window, log in, choose or create your business portfolio and WhatsApp Business account, enter your display name and phone number, and confirm the code Meta sends by SMS or call. Allow pop-ups for this site if the window does not open.
4. When the window closes, Bodhinox finishes the connection. If we set a new two-step PIN, we show it **once**: save it somewhere safe. You need it to move the number later, and we do not keep it.
5. The number appears under **Connected numbers** with a **Finish setting up** checklist. Work through it:
   - **Add a payment method** in [WhatsApp Manager](https://business.facebook.com/wa/manage/home/) (Meta's guide: [add a payment method](https://www.facebook.com/business/help/488291839463771)). Until you do, the number shows *Add a payment method in WhatsApp Manager before you can send.*
   - **Display name approved**: Meta usually reviews it within a day or two.
   - **Verify your business** in Meta Business Settings → Security center. This raises your messaging limits.
   - **Get a template approved** in **Templates**. You need one to start conversations.
   - **Send a test message**: message the number from your own phone and reply from **Inbox**.
   The checklist reads each step's status from Meta every six hours; **Check again** refreshes it now. **Hide** removes it for that number. Each number also shows its payment method, business verification and account review status next to quality and limit.

**Common problems**

- **The Facebook window does not open, or closes at once:** allow pop-ups for this site and make sure facebook.com is not blocked, then try again.
- **"This number is in use on the WhatsApp Business app":** that number is still on WhatsApp. Use a different number for now.
- **"Meta did not accept the signup code":** the signup took too long. Press **Connect WhatsApp** and start again.
- **"The phone number you picked is not in the WhatsApp Business Account you picked":** start again and choose the number inside the same WhatsApp Business account.
- **"This WhatsApp number is already connected to another workspace":** disconnect it there first, or use another number.
- **Wrong or locked two-step PIN:** enter the number's current PIN in the box shown (no need to log in with Facebook again). After too many wrong PINs Meta locks attempts for a while; wait, then try again. If you have lost the PIN, reset it in WhatsApp Manager → Phone numbers → Two-step verification.
- **Connected but messages fail to send:** check the number for *Add a payment method in WhatsApp Manager before you can send.*, and that your display name is approved.
- **Connected but nothing arrives in Inbox:** message the number from your own phone. If nothing appears after a few minutes, contact support from **Help**.

Review Meta's current policies, customer opt-in, template approval, sender limits and pricing for your business before a real campaign. A free-form reply is normally tied to an open customer-service window; business-initiated or out-of-window sends need an approved template.

**Advanced: connect with an access token**

For businesses that already manage their own WhatsApp app in Meta for Developers. Once Connect with Facebook is available, workspace owners find this under **Connect WhatsApp → Advanced: connect with an access token**; numbers already connected this way keep working unchanged.

1. In [Meta for Developers](https://developers.facebook.com/documentation/business-messaging/whatsapp/get-started), create/select a business app with WhatsApp, a WhatsApp Business Account (WABA), and a sending phone number. Keep the **Phone number ID** and **WABA ID** distinct from the visible phone number.
2. Generate a permanent System User access token with the whatsapp_business_management and whatsapp_business_messaging permissions. Temporary dashboard tokens expire after 24 hours.
3. Open **Settings → WhatsApp → Connect WhatsApp → Advanced: connect with an access token**. Enter **Phone Number ID**, **WABA ID**, **Access Token**, and a strong **Webhook Verify Token** that you choose. Supply the six-digit two-step PIN only when registering a real number. Save, then use **Test API Connection** and, where shown, **Verify with Meta**.
4. In your Meta app's WhatsApp webhook settings, set the **Webhook URL** shown in Settings (`<your-app-origin>/api/whatsapp/webhook`) and the **exact same Verify Token**; subscribe to the `messages` field.
5. Message the number from a test phone, check it appears in **Inbox**, and reply.

**If the token check works but Inbox stays empty:** verify the exact verify token, the `messages` subscription, the WABA subscription and the sender IDs. A green token check alone does not prove inbound delivery. See WhatsApp connection troubleshooting for Meta's error codes.

## 5. Set up contacts, team and a sales pipeline

1. In **Contacts → Tags**, create `New lead`, `Qualified`, and `Follow-up`. Add any custom fields you need in **Contacts → Custom fields**, such as `Product interest`.
2. In **Contacts**, add one test contact (for example, *Asha Rao*) with the correct country-code phone number. Add `New lead`; optionally import a small, consented CSV. Search and phone identity matching help prevent duplicate records.
3. In **Pipelines**, the first workspace can seed a default pipeline with **New lead → Qualified → Proposal sent → Negotiation → Won**. Owner/admin can open the **…** menu and choose **Manage pipeline** to rename, add, reorder or remove empty stages. Choose a currency in **Settings → General**.
4. Choose **Add lead**, for example `Asha — Annual plan`, value `₹25,000`, link Asha's contact, select **New lead**, assign an agent and set the **Close date**. Move the lead across the board as sales work advances; open it to edit value, notes, outcome or linked conversation. Pipeline analytics summarize the board.
5. In **Settings → Team members**, create a one-time invitation link for an `agent`, `admin` or `viewer`; choose expiry (1, 7 or 30 days). Copy/share it immediately. A new invitee signs up from the link and, after verifying their email, signs in straight into your workspace as that role; an existing user signs in from the link and accepts. People in several workspaces return to the one they used last. An agent can take the conversation, manually reply, and update the lead. Manual sending pauses bot/flow replies for that conversation until someone explicitly resumes automation.

## 6. Create a visual Flow

A **Flow** is a structured WhatsApp conversation with nodes and branches. It starts on a keyword, a contact's first inbound message, or a manual trigger. A Flow is different from an **Automation**, which is a general event rule with a sequence of actions.

1. Open **Flows → Create**, or clone a starter: **Welcome menu**, **FAQ bot**, or **Lead capture**. A new blank flow starts as a draft.
2. Give it a name and trigger. For example, set trigger **Keyword** to `pricing`. A keyword trigger can match when the message contains a keyword, is exactly a keyword, contains it as a whole word (`price` matches "the price?" but not "priceless"), begins with it, contains none of the keywords, or matches a pattern (regex). "Contains none" starts the flow on almost every message, ahead of the default reply, so the builder warns about it.
3. In the builder, connect **Start → Send buttons** with the text `Which plan would you like?` and buttons `Basic` and `Enterprise`. Route each button to a different **Send message** node. Optionally add **Collect input** (`company_size`), **Condition**, **Set tag**, **Send media**, or **Handoff**, then an **End** node. Pick an entry node and configure fallback/timeout behavior in the builder.
   On the canvas, the round **+** at the top right is where you add a step. Its groups (Starting step, Content, AI, Logic, Extras) fold open one at a time, with Content open first. Searching opens every group that has a match. A step whose provider is not set up yet shows a **Set up** link instead.
   A message step is edited as the message itself. Its text sits in a grey bubble, with a small toolbar for emoji, variables and the characters left. Reply buttons hang under the bubble: type a button's title in place, and press **>** to choose where it leads (or to remove it). **+ Add button** adds one, up to three. A list message is the same bubble with its button title, and its options appear below it. On WhatsApp, **Send within 24 hour window** at the top explains the 24-hour rule. It also turns a plain text step into a template step for customers outside the window, and back. **Preview** shows the flow in a phone beside the canvas; tap its buttons to walk through it.
   The editor has two views of the same draft, switched at the top: **Canvas** (steps as cards you connect) and **Simple builder**. The Simple builder shows three columns. On the left are **When…** (the triggers), the steps a customer can reach in the order they are reached, and any steps nothing leads to (listed apart as **Not connected**, because they never run), plus **Add node**. The middle shows the settings of whatever you pick. On wide screens, the right shows the picked step in a phone as the customer will see it; nothing is sent. The first step you add to an empty flow becomes its entry. Hover a step (or tab to it) to delete it. On a phone, only the Simple builder is offered, with the list above the settings.
   The steps under **Then…** are numbered. A step's header has **Move up**, **Move down**, **Duplicate** and **Delete**. Moving works for steps in a straight line; a step after buttons or a condition is reordered by changing its links. A duplicate is placed right after the original. **Undo** reverses any of these.
   Besides keywords, a flow can start when **a new contact is created** (their first message ever), when **a tag is added** to a contact (in the conversation it was added in), or on **a message outside working hours** (set your hours in Settings → Inbox; without them it never starts).
4. Save and resolve issues in the validation panel, use **Dry run** to check it without sending anything, then **Publish**. Open **Runs** after testing to inspect what happened. Edits stay in your draft until you publish again, and people already in the flow finish on the version they started (see section 9f).
5. Test from a permitted phone: send `pricing`, tap a button and check the resulting messages, tag, run log and handoff. A human can take over in Inbox; bot sends should remain paused until explicitly resumed.

Example journey: `pricing` → buttons `Basic` / `Enterprise` → `Enterprise` asks for company size → adds `Qualified` tag → handoff to a human agent. Configure the exact nodes/links in the editor; this example is not preloaded as a complete production journey.

## 7. Create an Automation

The **Automation** section has five tabs, each covering WhatsApp and Instagram: **My automations** (flows), **Basic** (always-on replies such as the default reply, welcome message and ice breakers), **Keywords** (every word that starts a flow or rule; **Clashes** shows a word that would start two live automations, so you can change one), **Sequences** and **Rules**. Each list has a rail on the left (all automations, each channel, **Trash** and your folders) and a list or grid view. Each row has a **Live** switch: turning it on publishes or activates it, and an automation with problems stays off with a message saying how many (open it to fix them); turning it off shows **Paused**. The row menu renames, duplicates, shows a rule's **Runs** and deletes; a flow that was ever live goes to **Trash** (**Move to Trash**), where its menu restores it. **New automation** asks how you want to start: **Use a template**, **Build a flow with Khaga** (WhatsApp; describe it and Khaga drafts it), **Start from scratch** (a name, the type and the channel; or a blank rule or sequence) and, on Instagram, **Guided setup**: answer a few questions in a side panel with a phone preview, and it is ready. With a folder picked, a new automation is saved in that folder, and an empty folder offers **Create automation**. Khaga takes up to 5,000 characters. A flow needs no End step: a step with nothing after it ends the conversation (a question still waits for the answer and saves it first). On **Basic**, **Set up** creates a draft you finish and set live; members who cannot edit see the cards without switches.

An **Automation** runs when a trigger fires and performs steps. The builder supports message received, first inbound, keyword match, interactive reply, new contact, assigned conversation, added tag, and time-based triggers. Steps include message/buttons/list/template, add/remove tag, assign conversation, update contact field, create deal, wait, condition, signed outbound webhook, and close conversation. Scheduled/delayed work requires the worker.

1. Open **Automations → New**, or start from **Welcome message**, **Out of office**, **Lead qualifier**, or **Follow-up reminder**. Give the rule a clear name.
2. Example **Lead qualifier**: choose **Keyword match**, keywords `pricing` or `demo`, and a match mode. Add **Send message**: `Thanks for your interest. Which plan are you considering?`; optionally **Wait** 10 minutes; **Add tag** `Qualified`; **Create deal** in the sales pipeline; **Assign conversation** round-robin. Save and switch the rule **Active**.
3. Send a test keyword from a permitted phone. Confirm the message, contact tag, deal and assignment. Open the automation's **Logs** to inspect failures or partial outcomes. Pause the rule before changing it.
4. For an after-hours reply, clone **Out of office** and configure its time-of-day condition. For a periodic task, choose **Time based**, a five-field schedule/timezone, and an explicit contact audience if the actions affect contacts; use an approved template for recipients outside the service window.

Keep one active responder for a given trigger while testing. A Flow, Automation and AI auto-reply can all react to incoming messages; coordinate their triggers and handoff rules to avoid duplicate responses.

## 8. Configure AI Agents

The **AI** page (`/agents`) has five tabs in one row: **Agents**, **Knowledge**, **Activity** (admins), **Quality** (admins) and **Learnings** (anyone who can send messages). The set-once pages are in Settings under **Khaga AI**: **AI setup** (`/settings?tab=ai-setup`: your provider or Bodhinox AI, then the setup wizard; everyone can read it, admins and owners edit), **AI behaviour** (`/settings?tab=ai`: assistant switches, token budget, holding message, Instagram goals and the 30-day suggested-reply counts; admins and owners), **AI channels** (`/settings?tab=ai-channels`: where the AI answers; everyone can read it, admins edit) and **AI usage** (`/settings?tab=ai-usage`; admins and owners). Old links keep working: `/agents?tab=setup`, `?tab=features`, `?tab=channels` and `?tab=usage` open these Settings pages.

- **Khaga.** The top of **Agents** shows Khaga with one line about what needs you, and the button that does it: open AI setup, wake Khaga up, reconnect an account, choose an agent, or teach an answer it did not know. With nothing to do it says so.
- **AI answers customers: On / Off.** The first line of **Agents** is the master switch for the whole workspace. Off, nobody gets an automatic reply and every number and account below says "Paused".
- **Settings › AI channels: where the AI answers.** One row per WhatsApp number and per Instagram account, grouped under WhatsApp and Instagram. Each row has an On/Off switch, the agent that answers there (when you have more than one agent) and one line in plain words: "AI answers here with Sales agent", "Off: messages go to your team", "Not set up: add a model in Settings › AI setup", "Disconnected. Reconnect to use." An Instagram account connected with Unified Login that has no linked Facebook Page yet says DMs may need that Page, with a link to Settings → Instagram. Turning a row off means messages on that number or account go to your team (the activity log records a once-a-day "Channel off" row per conversation). Picking an agent on a row makes that agent alone answer there. Numbers and accounts you connect later are answered by default (as before) until you switch them off. The same list appears in each agent's editor as **Where this agent answers**, with this agent's own switches. Turning the first account of a channel on also turns that channel on (only that account starts answering); turning the last one off turns the channel off. Members see the list read-only; admins edit.

- **Agents.** A workspace can have several named AI agents (up to 20). Agents are cards, side by side on a laptop. Each card shows the agent's role, goal, where it answers as counts (for example "WhatsApp 1 of 2 · Instagram 2 of 2"), working hours, conversations handled and the share solved without a person in the last 30 days, plus an on/off switch. With more than six agents you can also filter by All, On or Off, or search. The **⋯** menu has Test, Edit, Duplicate, Move up/down and Delete. **New agent** (page header) opens one form with name, role, goal, tone, channels (WhatsApp, Instagram; after creating it, choose the exact numbers and accounts under **Where this agent answers**), handover rules (keywords, maximum AI turns, hand over when unsure) and when it replies: always, only between two times, or only outside them (in the workspace time zone from inbox settings). Exactly one agent answers each customer message: the agent that already answered the conversation if it is still on for that channel and hour, otherwise the first agent in list order that is; an agent chosen for the conversation's own number or Instagram account goes before agents that cover it only by default, and an agent switched off there never answers it. When no agent is on for the channel and hour, nobody replies automatically. Your existing single agent becomes the default agent (**Assistant**) the first time an admin opens the tab: its goal, tone and rules are the setup wizard's profile, so the wizard keeps working, and it cannot be deleted. **Test** opens a side chat for that agent, with starter questions for its role, a **From:** line naming the knowledge used, and a handover that ends the test until **Start again**.
- **More your agent can do** (preview, not connected yet). Below the agents, one card per extra skill with a picture of what it does: fill contact details, sales agent, voice notes, rich replies, customer memory, and actions in your other systems. The picture is grey while the skill is off and plays once when you switch it on.
- **Knowledge.** **Ask the knowledge base** shows the best-matching passage, its source and a match percentage (no AI call, nothing saved), warns when the source is team-only, and offers **Write an answer** when nothing matches. **Add source** (page header) opens a panel; pick the kind at the top: Website, Sitemap, Upload a file, Write Q&A (a question and its answer) or Text. Sources are listed in groups (Websites, Documents, Q&A), with chips and a search box to narrow them. A row opens the source; its **In replies** switch decides whether the AI may use it with customers. A row says more only when something needs saying: syncing with its progress, failed with the reason and **Try again**, or off. Each row's menu has View content, Edit answer (Q&A and text), Copy address, Sync again and Delete.
- **Settings › AI behaviour** (admins and owners). Seven switches: summaries, suggested replies, intent and lead assessment, business insights, **Auto-labelling** (adds up to two of your conversation labels to a new conversation from the customer's first messages; a label a person added first wins), **Translation** (in the inbox, translate the customer's messages into the team language you pick, and your draft back into the customer's language before you press Send) and **Route to staff** (a health or other sensitive question pauses the bot and hands the conversation to a person in every conversation, not only those the AI agent answers). The budget card shows tokens used of the monthly limit with On track / Running low / Used up, the reset date, preset limits and **Pause the AI when the budget is used up**: on, the assistant features (including auto-labelling, translation and route to staff) stop at your limit; off, only your plan's limit applies. **Where tokens went** breaks this month's tokens down by feature.
- **Quality** (admins, a tab on the AI page). The last 30 days of suggested replies: sent as written, edited, rejected and not used, as one bar with a figure for each; suggestions shown each day; safety checks that fired; the team's helpful share from ratings; and recent AI replies (suggestions and agent replies) with Suggestions, Agent replies, Not helpful and Not rated filters. Each member rates a reply helpful or not helpful once (changing it replaces it). Opening a reply shows the question and answer, and **Write a better answer** opens a new Q&A source with that question.
- **Khaga.** The top of **Agents** shows Khaga with one line about what needs you, and the button that does it: open AI setup, wake Khaga up, reconnect an account, choose an agent, or teach an answer it did not know. With nothing to do it says so.

1. Open **Settings › AI setup**. Choose OpenAI, Anthropic, or OpenAI-compatible; enter the model and API key (plus base URL for a compatible provider). Set a clear system prompt and, if using knowledge search, its embedding credential and knowledge documents.
2. Use **Test** to check the provider credentials, then **Save**. On **Agents**, open an agent's **Test** chat and ask a sample customer question, for example `What is your annual plan?` Verify the draft against your approved business facts.
3. Start with human-reviewed drafts. Only then turn on **AI answers customers** on Agents and the numbers and accounts in **Settings › AI channels**, set a per-conversation reply maximum, and choose a human handoff teammate/queue. Keep the worker and WhatsApp connection healthy. **Settings › AI usage** is visible to owner/admin.
4. Example: add a knowledge document describing Basic and Enterprise plans. Asha asks `What is included in Enterprise?`; the AI may draft an answer for an agent to review. Automatic sending is a separate switch and should be enabled only after real test conversations and clear escalation rules.

No AI vendor credentials are preconfigured. The model can only answer accurately from material you provide and approve.

## 9. Templates and Broadcasts

1. In **Campaigns → Templates**, create a WhatsApp template with name, language, category, body and any variables/media, then submit it to Meta. You can also **Sync from Meta**. Wait for an **approved** status before using it for business-initiated or out-of-window sends.
2. In **Broadcasts → New**, choose an approved template. Select **All**, **Tags**, **Custom field**, or **CSV** audience, then exclude unsuitable tags and map template variables to static/contact/custom-field values. Start with one opted-in test contact and review the estimated reach.
3. Name and confirm the broadcast. Watch its detail page for recipient, delivery/read/reply state and retry controls. The current wizard labels its last stage **Schedule / Send**, but it **does not expose a future-date scheduler**; confirmation starts the send. Campaigns are limited to 1,000 recipients per campaign in this foundation.
4. Do not use broad audiences until Meta, opt-in, template variables, worker processing, and a one-recipient send have all passed on the real sender. An uncertain provider result must be reconciled before retrying to avoid duplicates.

## 9a. Click-to-WhatsApp ads

**Khaga Ads Manager** (sidebar) collects what happens after someone taps a click-to-WhatsApp ad.

1. **Not enabled yet.** Until the platform's Meta app is approved for ads and an administrator turns ads on for the deployment, the Ads page and **Settings → Integrations → Ads** say so. Nothing on these screens contacts Facebook while they are off. Conversations that customers start from your ads are still recorded from the WhatsApp messages themselves; they show as **Started from an ad** in **Analytics → Overview** under conversations by source.
2. **Set up (admins).** Until Meta is connected, the Ads page shows **Setup**, and you do the steps right there. Choose **Connect with Facebook** and sign in, then pick one ad account and one Facebook Page for the workspace. **Accept the lead form terms** opens Facebook; it asks once for each Page before lead form ads can run, and Bodhinox cannot see whether you have done it. For your WhatsApp number, the button takes you to WhatsApp settings; also link the number to your Page on Facebook. The permission row shows whether you can make ads, and **Add ad** makes your first one. You can link more ad accounts below the list. To use another Page, or if a permission is missing, choose **Disconnect** and connect again. Disconnect stops lead delivery for the Page and removes the stored tokens. The same connection is also in **Settings → Integrations → Ads**.
3. **Ads, Campaigns and Results.** The list on the left (tabs on a phone) opens every part of the Ads Manager. At the top of **Ads**, switch between **All ads** and **Made in Bodhinox** (ads you created here); a number on it counts the ones that failed or need a check. **Campaigns** is where you pause, resume and change budgets, and **Results** shows totals and the daily trend. Open an ad in **Ads** to see its details, then **View leads** for the people it brought or **Open in Campaigns** to change it. Ads lists campaigns and ads with spend, clicks, conversations started (Meta's figure) and conversations that actually reached your inbox, plus purchases. Chats and purchases are counted on your workspace time zone's days. An ad that brought chats but has no synced Meta figures for the range is still listed, with spend, impressions and clicks shown as "-". **Retarget** opens the segment builder with a "clicked this ad" condition; save the segment and use it as a campaign audience. Opt-out and consent rules apply as for any campaign.
4. **Leads, Forms and Audiences.** **Forms** holds the lead forms themselves; you can search them by name, and each form's more menu has **Create an ad with this form**. A ready audience in **Audiences** has **Create an ad for this audience**. In **Leads**, the switch at the top opens **From forms** or **From chats**. From forms lists leads from your Facebook lead forms, filterable by form, ad and date. A lead with a phone number is matched to an existing contact or creates one, but it is **not** opted in to WhatsApp: ask for consent in the lead form. Owners and admins get an alert for each new lead (**Automation notices** in Settings → Notifications). **Broadcast to these leads** (agents and above) saves a lead-form segment and opens a new campaign with that segment already chosen as the audience. Admins can export the list as CSV (needs the contact export plan feature) and delete a lead when a person asks to be erased. Members whose phone numbers are masked see lead phone answers masked too.
5. **Conversions (admins).** Purchases (paid payment links and orders), lead-form submissions on WhatsApp and the **Conversion event** flow step (any event except Purchase, which is always reported from the order or payment link) are reported to Meta for customers who came from an ad in the last 7 days, once each, when the Conversions API is switched on for a WhatsApp number in **Conversions → Setup** (**Overview** beside it lists what was sent). If a send's outcome is unknown (for example a timeout), it waits under **Outcome unknown**, and the Ads page says how many need your answer: check Meta Events Manager and record whether it arrived. It is never re-sent automatically.
6. **Flows and automations.** The trigger **A customer messages you from an ad** starts a flow (or automation) when a message arrives from an ad, optionally only for listed ad IDs. A flow that is already running for that customer keeps running.

Admins can create ads here with **Add ad** once ad management is switched on.

**Let Khaga write the ad (Ads agent).** Open **Ads agent**, or type what you want to advertise in Khaga's box at the top of **Ads** (sending it writes the ads at once).

1. Fill in the blanks: what the ad is for, your offer and the people you want to reach. You can pick a product, the ad type, the tone and the picture shape.
2. Press **Write 3 ads**. Each press writes three and uses one AI message.
3. On the ad you like, add a picture: **Choose a picture** from your device, or **Make a picture** with AI (one more AI message; it needs your own Gemini or OpenAI key).
4. Set the daily budget. Use **Quick edits** to change the words.
5. Press **Run ad**. **Add ad** opens already filled in. Check it, then choose **Save paused** or **Publish**. Nothing runs or costs money at Meta before that.

The ads Khaga writes are not saved. They are gone when you leave the Ads page, so run the ones you want to keep first. Check the facts in each ad before you run it.

## 9b. Appointments and booking pages

The **Appointments** page (sidebar) books consultations, confirms them on WhatsApp and follows up after the visit.

1. **Set up (admins).** Add **Locations** (each with its own time zone), **Services** (duration, buffer, capacity, price, in person or online with a meeting link, and the days it can be booked: the *Offline free consultation: Monday only* preset allows Mondays only, judged on the location's local date), and **Staff & hours** (weekly hours per practitioner and location). A service at a location is either a shared calendar or offered by named practitioners, not both. Add **Holidays & exceptions** for closed days or changed hours.
2. **Booking page.** Under **Booking pages**, choose a slug, the services, optionally a location and the WhatsApp number, and share the link `/book/<slug>`. Visitors choose a service, place, practitioner (or any available), a date and a time (always shown in the location's time zone), optionally their name, city and state, and get a code. The slot is held for 15 minutes; it becomes a booking when they send `BOOK <code>` to your WhatsApp number from their own phone. The page never asks for a phone number.
3. **Customer link.** Confirmed customers receive a link to their booking. It shows the service, practitioner, place, time and price (and the meeting link from 24 hours before an online visit), and lets them cancel or move the booking until the cutoff set in settings (default 2 hours before). It never shows their name or phone, so it is safe if forwarded.
4. **Reminders.** Sent 24 hours and 2 hours before the visit when the toggles are on; a reminder that would be late is skipped, never sent late, and a booking that was moved or cancelled never gets the old reminder. Outside the 24-hour WhatsApp window you need approved **Utility** templates in settings.
5. **After the visit.** Mark **Completed** or **No-show** (recorded by staff). A no-show creates a follow-up task; a completed visit can send a feedback message and creates a rebooking task when the service has those settings. Do not record clinical details in the staff note.
6. **Flows and automations.** The **Book appointment** flow step lets customers book inside a WhatsApp conversation; the triggers *Appointment booked / cancelled / rescheduled / completed / no-show* start automations.

**Paid consultations**: in Appointments → Services, set a price and turn on **Require advance payment** (needs Razorpay connected under Payments and a plan with the storefront). Customers booking online see "Pay in advance"; after they send the WhatsApp code they receive a payment link, and the booking is confirmed automatically once the payment is verified. Bookings you make yourself are confirmed straight away and are not charged online.

## 9c. Store, orders and payments

Commerce in the sidebar holds **Orders**, **Catalogue**, **Meta catalogue** (the products mirrored from your WhatsApp catalogue), **Payments** and **Store settings** (these open **Settings › Shop**; old links still work).

### Catalogue

Commerce → Catalogue lists the products you sell. Admins add a product by name, then on its page fill in the
description, the disclosure (usage or regulatory notes shown with the product), the category, images (https links,
up to ten) and one or more variants. Each variant needs a SKU; add a price in your store currency (set the currency in
Store settings first), an optional tax rate (leave empty to use the store default), HSN code and weight. Untick
"Track stock" for made-to-order items. "Review and publish" makes the product available to storefront links and
records you as the reviewer; "Unpublish" takes it off the storefront, and "Archive" hides it for good while keeping past
orders intact.

Categories can be nested one level (for example Ayurveda → Oils).

The "Meta catalogue link" tab shows which variants match your WhatsApp (Meta) catalogue by SKU and content ID. You can
import Meta products you do not have yet as drafts; review their price before publishing.

### Inventory

The Inventory tab shows on hand, reserved (held for orders waiting for payment) and available stock. Use "Adjust
stock" to record received goods, write off damaged or expired units (a reason is required) or correct a count. If the
stock changed while the dialog was open, the change is refused and the list reloads, so check the count and try
again. Every change appears in the stock history with who made it. Agents can see stock; only admins whose role keeps
the "Adjust stock" permission can change it.

### Store settings

Commerce → Store settings holds the store currency, tax, how long a placed order holds stock while the customer pays,
the online checkout switch, the seller details printed on receipts, shipping rates and coupons. Only admins can change them.
The page is split into sections listed on the left (on a phone, tap a section to open it and Back to return): General,
Taxes and invoices, Checkout and payments, Shipping and delivery, Discounts and pricing, Buyers and accounts, Notifications
and messages, Marketing and Advanced. Each section has its own Save, and the app asks before you leave a section with
unsaved changes. A link can open one section directly with `?section=`, for example `/commerce/settings?section=shipping`.
Set the store currency in General first; the other sections open once it is saved. The currency cannot change once any variant has a price. If no tax rate applies to an item, or no shipping rate covers an
address, checkout refuses rather than charging zero.

**Cash on delivery (COD).** Turn on **Offer cash on delivery** in Store settings and, if you like, set a COD fee. Customers
then see "Pay online now" or "Cash on delivery" at checkout; COD appears only when every product in the cart allows it
(untick **Cash on delivery available** on a product to keep it prepaid). A COD order is confirmed at once and its stock
is held; it shows a **COD** badge in Orders. Ship it as usual. When the cash arrives, open the order and press **Record
cash received**. If the parcel comes back, cancel the order: its stock is returned.

### Online store: design and publish

Open **Online store** and choose **Edit theme**. Changes are saved to a draft; buyers see them only after **Publish**. The **More** menu holds:

- **Saved drafts:** keep up to 10 designs under a name, for example one for Diwali, and open one when you need it. Opening one takes the place of the draft you are working on, so save that first if you want to keep it.
- **Share a preview:** a link that shows a draft to someone without an account for 1, 7 or 30 days. They cannot order. **Turn off** ends it at once.
- **Publish later:** choose when a design goes live and, if you like, when your usual shop comes back. The plan keeps its own copy, so later changes to the draft are not in it. If you publish something else in between, that stays.
- **Version history:** give a version a name and bring it back into the draft.

**Change with AI** (in the section list) takes a request in plain words, such as "make the banner shorter and add questions about delivery". It changes the open page of your draft only. Read the list of changes, then press **Keep** or **Undo**. It uses one AI message, and it does not invent prices, links or customers' words.

**Languages** (Modules) sets the language of buttons and messages: English, Hindi, Spanish, Portuguese or Korean. With more than one, buyers choose in the footer. Your own texts and product names stay as you wrote them.

**Add section** also has ready-made festival looks, a web form, blog posts, a quick order table, tabs and your branches. Press Ctrl+K (Command+K on a Mac) to find a page, a section or a setting, and right-click a section for its actions.

### Online store: blog, discounts and files

- **Blog:** write an article with a picture, author, tags and products. Keep it as a draft, publish it now, or choose a time. It appears in the shop at `/blog`.
- **Discounts:** coupons, automatic discounts, discount rules and free gifts in one list, to pause, resume and see how often each was used.
- **Files:** the pictures of your shop and where each is used. A file that is in use leaves the library but stays in the shop.
- **Orders → Customers** lists buyers with what they ordered and paid; **Abandoned carts** lists carts without an order. Select orders to print **packing slips**.
- **Catalogue:** select products to change prices or tags together; you see the result before it is saved. A percentage applied twice counts twice. A product can also have a video and related products you pick.
- **Wish list:** buyers see what they saved from the heart at the top of the shop. Signed in, they also see what is kept with their account.

### Storefront links

In a conversation, open the composer menu and choose **Storefront link**. Pick whether the link opens the store or the
customer's latest order and how long it stays valid, then send. The customer must have written in the last 24 hours. Only
that customer can use the link; it never shows their other orders or details, and sending a new store link replaces the old
one. The customer adds items, enters a delivery address, sees tax and shipping, and pays on a secure Razorpay page. Their
items are held for the store's hold time; an unpaid order expires and releases its stock. An order becomes paid only after
the store verifies the payment, never because the customer reached the success page.

When a customer sends a WhatsApp cart while online checkout is on, they receive a checkout link for that cart automatically;
it is priced from your catalogue, not from the prices Meta shows.

### Orders

- **Orders.** An order is marked paid only when the payment gateway confirms it, or when an admin records an
  offline payment. The status menu no longer offers "Paid". A storefront order moves Awaiting payment → Paid →
  Dispatched → Delivered (the order shows whether each step was courier confirmed or staff recorded). Older orders without store pricing can still go Confirmed → Delivered.
- **Flows.** Add a "Storefront link" step to send the store (or the customer's latest order) from a flow. On a
  "Payment link" step, turn on "Charge the order from this flow" in flows started by an order to ask for exactly what
  the order still owes.
- **Permissions** (Settings → Permissions): "Adjust stock", "Refund customer payments" and "Record offline payments"
  are for admins and above; "Send storefront links" is for agents and above. Each can be turned off per role.
- **Dispatch / Deliver**: on a paid order, enter an optional tracking note and choose *Mark dispatched*; later *Mark delivered*. These are recorded by your team. The customer gets a WhatsApp notice when their 24-hour window is open.
- **Feedback**: after delivery, record the customer's score (1-5). Bodhinox asks the customer a day after delivery when it can.
- **Cancel and refund** (admins with the Refunds permission): refunds what is left on the order's payments and cancels it. Stock returns when Razorpay confirms the refund.
- **Returns**: open a return on a dispatched or delivered order, mark it received, choose restock or discard for each item, then refund it or close it (admins may close with restock).
- **Receipts**: each paid order gets a numbered receipt (Tax invoice when your GSTIN is set in Store settings); refunds get credit notes. Open them from the order's Documents list and print from the browser.

### Courier shipping (Shiprocket)

1. In Shiprocket: Settings → API → Create an API user (not your own login).
2. In Bodhinox: Settings → Integrations → Shiprocket. Enter the API user email and password, press **Check details**, choose the pickup location, optionally set a default package, and **Connect Shiprocket**.
3. Press **Generate token**, copy the webhook URL and the token (shown once) into Shiprocket → Settings → API → Webhooks.
4. On a paid order, **Create shipment**, check the package size and confirm. This charges your Shiprocket wallet. The AWB, courier and tracking status appear on the order; use **Track**, **Label**, **Cancel shipment** (before pickup) or **Assign courier again** (only after Shiprocket refused the courier assignment).
5. If Shiprocket did not confirm a shipment or a courier assignment, Bodhinox never repeats it automatically; it looks it up and, if it cannot find it, opens a shipment exception for an admin.

- **Courier tracking.** When Shiprocket is connected and an order has a shipment, tracking moves the order to Dispatched and Delivered by itself and sends the usual customer notices once. You can still record dispatch or delivery yourself; the order shows whether each step was **Courier confirmed**, **Staff recorded** or **Not confirmed**.
- **Cancelling a shipped order.** Cancel and refund is refused while a courier shipment is live. Cancel the shipment first, or, once it was picked up, use Returns.
- **Shipments that need attention** (admins, Orders page): tracking that changed after a final status, parcels returning to origin, lost or damaged parcels, and courier updates that disagree with the order. Accepting a correction updates the shipment only; the order's status never moves backwards, so use Returns for goods that come back.

### Order notice templates
Go to Commerce → Store settings → Order notice templates. Choose an approved template for:
- the dispatched notice, the delivered notice and the feedback request. These need **utility** templates;
- the reorder reminder. This needs a **marketing** template.

These templates are used only after the customer's 24-hour WhatsApp window has closed. Inside the window, Bodhinox sends a short text instead, and the dispatched text includes the courier tracking link when the order has a Shiprocket shipment. A warning appears when a chosen template is no longer approved. Only admins can change these settings.

### Reorder reminders
1. In the product editor, set **Reorder reminder after (days)**, for example 30 for a month's supply.
2. Choose a marketing template for **Reorder reminder** in Store settings.
3. Customers who tick "Send me reorder reminders and offers on WhatsApp" at checkout get one reminder that many days after delivery.

Customers who do not tick the box, and anyone who has ever replied STOP, never receive it. Orders placed before this checkbox existed never receive it either. On the order's timeline under Messages, a reminder that was not sent shows the reason, for example "no_marketing_consent".

### Payments → Customer payments
Every payment Razorpay confirmed (after Bodhinox checked it with Razorpay itself) and every offline payment recorded by staff. "Needs review" means it was not credited automatically; see Exceptions. Admins can refund from the row (Refund): choose the amount, a reason and, for an order not yet dispatched, whether to put the items back in stock. The refund shows "Pending at Razorpay" until Razorpay processes it. A refund shown as "Needs check" was sent but Razorpay's answer was unclear: use "Check with Razorpay"; it is never sent twice automatically. "Send again" appears only when Razorpay definitely did not make it.

### Record offline payment (order page)
For cash, UPI to a personal handle, bank transfer and similar. The amount must be exactly what the order still owes. Any open payment link for the order is cancelled first. The order shows the payment as recorded by you. Requires the "Record offline payments" permission (admins by default).

### Payments → Exceptions (admins)
Payments that arrived late (after the stock hold ended), for a cancelled order, twice, for the wrong amount or currency, or under old Razorpay keys, and refunds that failed or have an unknown outcome. Resolve held payments by refunding them in full and then "Mark refunded"; a late payment that found no stock can instead be accepted after adding stock ("Restock and accept").

### Payments → Reconciliation (admins)
Per day: money captured, refunds (including ones made in the Razorpay dashboard) and net, to compare with Razorpay's settlement report.

### Templates and analytics

- **Ayurvedic store template**: Flows → templates → "Ayurvedic store".
- **Commerce revenue**: Analytics shows net merchandise revenue, average order value, money collected (online and recorded by staff), refunds (including Razorpay dashboard refunds) and net collections for the chosen dates.

## 9d. Online meetings and courier shipping

- **Settings → Integrations** is where admins connect Zoom (online appointments) and Shiprocket (courier shipping). Both are optional and off until connected.
- Creating and cancelling courier shipments needs the **Create and cancel courier shipments** permission; connecting Zoom needs **Connect Zoom for online meetings**. Both can be taken away from admins in Settings → Team members → Feature permissions.

### Online meetings (Zoom)

- Settings → Integrations → Zoom → **Connect Zoom**. A Zoom account admin approves the app once. Meetings for confirmed online appointments are then created automatically. The host is the practitioner's Zoom host email (Appointments → Practitioners), or otherwise the admin who connected Zoom.
- If an appointment shows that its meeting needs attention, open its task. **Create again** makes a new Zoom meeting; **Use supplied link** goes back to the service's own meeting link.
- **Disconnect** stops Bodhinox from creating, moving or removing meetings. Links already sent keep working.
- After Zoom is connected (Settings → Integrations → Zoom), set a **Zoom host email** on each practitioner who hosts from their own Zoom user in your Zoom account; leave it blank to host from the account that connected Zoom.
- The appointment sheet shows the meeting state and, after the meeting, what Zoom recorded about joins. This is evidence only: mark the appointment completed or no-show yourself. A **Record outcome** task reminds the practitioner after Zoom reports the meeting ended.
- If the sheet says **Needs attention**, choose **Create again** (a new Zoom meeting and link) or **Use supplied link** (go back to the link you entered before Zoom).

## 9e. Instagram

- **Not enabled yet.** Until the platform's Instagram app is approved and an administrator turns Instagram on for the deployment, Settings → Instagram shows **Instagram: not enabled** with the reason, and the inbox has no Instagram filter or banner. Nothing contacts Instagram while it is off.
- **Connect (admins).** Settings → Instagram → **Connect Instagram**, sign in with the professional account and accept the permissions; you come back to Settings. Turn on **Also reply to comments** before connecting if you want comment rules. The card shows whether direct messages and comment replies are available, when the last message arrived and when access renews. If it says **Access expired** or **Permission missing**, press **Reconnect**. **Disconnect** stops new messages but keeps the conversations; you can't reply until you connect again. Other members see the card read-only.
- **Inbox.** Instagram conversations carry an Instagram badge, and you can filter by channel. Within 24 hours of the customer's last message you can reply with text (up to 1000 bytes), images, audio, video or PDF. Templates, forms, catalogue messages, location requests, replies-to and reactions are not available on Instagram. If a message shows **Delivery uncertain**, check Instagram before you send it again. A banner in the inbox tells you when an Instagram account needs reconnecting.
- **Flows.** In the flow editor, **Runs on** chooses WhatsApp, Instagram or both. A flow for Instagram cannot contain steps Instagram does not support, and the editor marks them. Send shop and payment links as text; storefront and payment links work in an Instagram conversation while its reply window is open.
- **Routing rules.** Settings → Inbox → Routing rules can match the **Channel** (WhatsApp or Instagram).
- **Comment replies (admins).** A comment rule sends one private message to someone who comments on your posts, optionally only for chosen posts or keywords. Press **Choose post** in the rule to pick one of your 50 most recent posts by its picture and caption (or leave it on **Any post**); you can still type a post ID under **Or enter a post ID**. Their reply continues in the inbox.
- **Linking a person's Instagram and WhatsApp (admins).** Bodhinox never joins them automatically, even when names match. Contacts → open a contact → **Channel identities** → **Link**, search for the other contact, add an optional note and confirm. The Instagram conversation moves to that contact and both histories are kept; **Unlink** undoes it. A linked person counts once in monthly active contacts.
- **Segments.** Add the condition **Instagram identity → has / has no Instagram identity**.

Broadcasts, automations, AI auto-replies, away messages and chat order or appointment notices are not available on Instagram.

## 9f. Publishing flows, dry runs, safer automations and reports

### Publishing a flow
- **Save vs Publish.** Save keeps your draft; customers never see it. **Publish** makes the saved draft the new live version (v1, v2, …). Save any edits before publishing. The bar under the flow's name shows Draft, Live vN, Paused vN or Archived, and **Unpublished changes** when your draft differs from the live version.
- **Customers stay on their version.** Someone midway through the flow finishes it the way it was when they started; edits only affect people who start later. To move people waiting at a question onto the new version, open **Versions** and choose **Move waiting runs** on the old version (only runs idle for a minute, waiting at a step the new version still has). You can also cancel an old version's runs.
- **Pause, Resume, Archive.** Pause stops new customers while people already in the flow finish; tick "also cancel" to stop everyone now. Resume publishes the draft again. Archive needs no one in the flow (or tick "cancel"). A flow that was ever published must be archived before it can be deleted.
- **Why publish can be refused.** A step that needs a provider your workspace has not set up (payments, appointments, AI, Conversions API, store checkout) is shown greyed out with a **Set up** link, and publishing refuses it. Connect flow steps that would bounce customers between flows with no reply in between are refused too.

### Dry run, run history and replay
- **Dry run vs live test.** **Dry run** (in the version bar) shows what the flow would do for a sample contact and sends nothing, calls nothing and charges nothing. It uses the *saved* draft or a published version. The live test (flow settings, test numbers) sends real WhatsApp messages to those numbers.
- **Run history.** Flows → a flow → **Runs** lists runs with their version; filter by status or version and open **Details** to see each step, what was sent and whether a message's delivery is uncertain.
- **Replay a failed run (admins).** On a failed run's details, **Replay failed step** appears when it is safe. If the page says a message "may already have been delivered", check the conversation first: Bodhinox never re-sends it automatically.
- **Permissions.** "Replay failed flow runs" (admins and owners by default) and "Publish automations" (agents and above by default) can be taken away from a role in Settings → Team members → Permissions.

### Automations
- **Avoiding loops.** Saving an active automation that would trigger itself through tags is refused, with the automations in the loop. Change one tag so the chain ends.
- **Webhooks.** Use JSON for the body, with placeholders inside quotes, for example `{"text": "{{message.text}}"}`. Only an admin can use a secret workspace value in a webhook header or body. Private or internal addresses are refused. If the destination does not answer, the step says so and does not send again: check the receiving system before you re-run anything.
- **Scheduled recipients.** **Contacts in a saved segment** re-reads the segment at every run (opted-out and blocked contacts are skipped). Turn on **Run once per contact** to reach each contact only once.
- **Notify team.** Sends a notice to the conversation's assignee or to the owners and admins. It is not a WhatsApp message. Each member chooses in-app and email digest for **Automation notices** in Settings → Notifications.

### Journey templates
- Flows → New flow → **Journeys**: start with **Journey menu** (a four-option list, plus "Type a number" for phones that do not show lists), clone the journeys you need (**Work From Home registration**, **Free consultation**, **Chiropractic visit**, **Ayurvedic store**), then replace each menu placeholder with a Connect flow step to that journey's flow. Set the workspace values `wfh_link` and `chiropractic_fee` in Settings.

### Analytics comparisons and reports
- **Calendar periods.** Besides Today / 7 / 30 / 90 days and Custom, **Calendar period** offers This week, Last week, This month and Last month in your workspace's timezone (weeks run Monday to Sunday). Reports offer the same periods.
- **Compare.** The Compare panel on Analytics shows 2-5 campaigns side by side, appointment outcomes per service (with the no-show rate), and, for agents and above, the top products by net revenue in the period.
- **Choose a format.** In Analytics → Reports, pick CSV or PDF. PDF is for reading and printing: it shows up to 2,000 rows, and characters its font cannot show (for example Korean) appear as "?". Use CSV for the complete data. New report kinds: product sales, appointments by service and collections by day.
- **Schedule a report (admins).** Under **Scheduled reports**, choose the report, format, how often (daily, weekly on Monday, monthly on the 1st) and the hour, then pick up to 10 admins or owners. Each report covers the previous complete day, week or month. Recipients get an email with a sign-in link. A recipient who is no longer an admin is skipped. If the person who created the schedule is no longer an admin, the schedule pauses.
- **Share a report (admins).** Next to a ready report, choose **Share**, pick who can open it (viewers, agents, or admins and above) and for how long (up to 7 days), then copy the link. Only people signed in to this workspace with that role can open it; the page shows the report and until when it opens. You can see how often it was opened and revoke it at any time. Someone signed in to a different workspace sees "not available" and should switch workspace first.

### My dashboards

Analytics → **My dashboards** lets you build your own charts.

1. Start from a ready-made dashboard (overview, sales, team, campaigns or ads) or a blank one.
2. Add a chart: choose what to measure (up to three figures) and how to group it, for example by day, channel, product or member.
3. Change the chart type whenever you like: number, gauge, line, area, columns, stacked, columns with lines, bars, stacked bars, pie, donut, treemap, map, funnel, waterfall, ribbon, radar, scatter, calendar or table. A type that cannot show your figures says why. The **map** shows India only, for one figure grouped by state: the darker a state, the more it has. Spellings and codes such as TN or Orissa count for the same state (an average is not added up: the full name is drawn and the others are listed), and whatever has no place on the map is listed under it.
4. Drag a chart by its title to move it, and pull an edge or a corner to make it any size. Double-click an edge to fill the empty space beside it. From a chart's menu you can also open a larger view, copy, resize, move, download it as CSV, save it as a picture (PNG) or remove it. The picture shows the whole chart, also the rows you would scroll to, with a line for its period and filters.

**Look closer**

- Click a bar, slice or point for a menu: filter the whole page by it, break it down by something else (for example one state by product), or see the chats behind it. Clicking the same mark again takes the filter away.
- **Add filter** above the charts filters the page by up to four things, such as state, product, label or campaign. A chart whose figures do not know a filter says "Not filtered by ...". In a chart's own settings you can add filters for that chart only.
- **Calculate** joins two figures in one chart: add, subtract, divide or show one as a percentage of the other, for example revenue minus ad spend.
- Under **Look** you can add lines for the average, median, highest, lowest and trend, show stacks as 100%, colour the cells of a table, set a goal and choose colours.

**Bookmarks** (the button beside the filters)

- **Bookmark this view** keeps the period, channel, WhatsApp number, **Compare**, the page's filters and the break-downs you have open, under a name. Choose it later to come back in one click, also while presenting.
- "30 days" always means the latest 30 days. Dates you picked yourself stay those dates.
- The menu can also update, rename or delete the bookmark you opened last. A dashboard holds up to 20.

**The whole dashboard** (the ... menu beside **Add chart**)

- **Add text** puts a heading or note between charts.
- **Present** shows the dashboard on the full screen. **Print or save as PDF** prints it with its name and period.
- **Color of the charts** changes every chart that has no colour of its own. **Lock layout** stops charts being moved or changed by accident.
- **Save as a file** and **Open a file** take a dashboard to another browser or person. The file holds the layout, not your figures. Bookmarks go along, without the WhatsApp number. Filters by team member are left out of it; the names in other filters (products, states, labels, campaigns) are in it.

- The period, the WhatsApp number and **Compare** above the page apply to your charts. Each chart can also be limited to one channel.
- On some chat charts you can click a point to see the chats behind it. You only see chats you are allowed to open, so the list can be shorter than the number on the chart.
- Some figures depend on your role (sales and ads need Agent or above, AI needs Admin) or your plan. The chart tells you.
- On a chart by day you can turn on the usual range and an estimate of the next days. Both come from your own past weeks. Treat the estimate as a guide, not a promise.
- **Sales by source** counts each order once: a referral code first, then an ad click, then a campaign message. **Ad return on spend** is Bodhinox's own figure, so it can differ from Meta's.
- Dashboards are saved in this browser only, for you. Other members do not see them, and they do not follow you to another device. Clearing the browser's data removes them.

## 9g. AI business assistant

The assistant helps your team; it never acts on its own. Summaries, suggested replies, assessments and insights are shown to members, and nothing reaches a customer until a member reviews it and presses Send. It never marks a payment, attendance or delivery as confirmed, never gives medical advice, and routes health questions to qualified staff. (AI auto-reply and the flow AI reply step, which already existed, still send without review; they now hand health questions and unsafe answers to staff instead.)

### Turning it on (admins)
- **Settings › AI behaviour** (admins and owners) has the assistant switches, including **Summaries**, **Suggested replies**, **Intent and lead assessment** and **Business insights**. All are off until you turn them on. You can also set a monthly AI token cap for the workspace (empty means only your plan's limit applies). The cap stops summaries, suggested replies, assessments and insights once reached; auto-replies, flow AI replies and Draft are counted towards it but are limited by your plan's monthly AI messages instead.
- A switched-on feature still needs an active AI key (Settings › AI setup). The status line on the page tells you when the key is missing or AI is turned off for the whole deployment.
- What each role can do is in Settings → Team members → Permissions: "AI summaries, suggested replies and drafts", "Refresh AI lead assessments", "Request AI business insights", "Control who can see knowledge sources" and "Manage AI assistant settings". Taking the first one away from agents also removes their ✨ Draft.

### In the inbox
- **Layout.** From 1280px a folder rail on the left lists All chats, Unassigned, Assigned to me, Reminders and the other views, then your labels, tags, saved views and team; collapse it with **«** at its bottom (it starts open from 1536px and remembers your choice). One toolbar above the list and chat holds select all, **Status** (Open, Closed or All chats, plus the stages Active, Requesting and Intervened), **Unread**, the channel (All inbox only), **+ Filter**, saved views, search and **New message**; filters in use show as chips under it. Narrower screens keep the toolbar and folder chips above the list. The open-window avatars in the header show the ten most recent windows. The thread header shows the assignee under the contact's name.
- **Summarize with AI** shows a summary of the conversation for staff only, with open questions and next steps. Any statement about a payment, refund, appointment or delivery is replaced with "[check the order/payment/appointment record]": always check the real record.
- **Suggested replies:** the ✨ button in the composer shows up to three replies with the knowledge they used. **Use** puts the text in the composer; edit it and press Send yourself. If suggested replies are off, ✨ gives the usual single AI draft.
- When the customer asks about a health topic (symptoms, treatment, dosage, emergencies, pregnancy), you see **Route to qualified staff** instead of text: assign the conversation from the control at the top of the thread.
- **Assessment** (contact panel): the customer's likely intent (pricing, purchase, booking, support, order status, complaint and so on), how sure it is, buying signals and a lead score from 0 to 100, with when it was assessed and whether it came from AI or keyword matching. **Refresh** reassesses now (once per 10 minutes). Keyword-only results have no score. The contacts list shows a small lead-score badge next to each name. Assessments are advice only: they never tag, create deals or send anything.

### Knowledge access (admins)
- Khaga AI → Knowledge: each source has **Visible to** (agents and above, or admins only) and **Use in customer replies**. Customer-facing text (Draft, suggested replies, auto-reply, flow AI replies) uses only sources marked for customer replies and visible to agents. Admin-only sources are never used for customers. Existing and uploaded sources start as visible to agents and used in customer replies.

### Business insights
- Analytics → **AI insights** (agents and above): pick an insight (conversation volume, response times, agent workload, campaign funnel, flow outcomes, template delivery, AI performance, commerce sales) and a period. The numbers come from the same reports as the Analytics page; a short written summary is added, by AI when it is available and every number it quotes matches the data, otherwise from a template. Each insight shows its data range, when it was read, how much of the period it covers, caveats, how certain it is, and a link to the report. Up to three insights can be waiting at once.

### AI quality (admins)
- At the bottom of **Settings › AI behaviour**, **AI quality** shows the last 30 days: how many suggested replies were sent as written, edited, rejected or left unused, how much people changed them, summaries, route-to-staff items, which safety checks fired, how many assessments used AI vs keywords, and AI tokens used this month. It shows counts only, never message text.

### Data kept
- Suggested reply text is cleared after 30 days and the records removed after 180; old assessments are removed after 30 days (all after 180), insights after 90 days and AI usage records after 400 days.

## 9h. Plans, usage, privacy and account

### Plan & usage
- Settings → **Plan & billing** shows each limit of your plan with its meter: contacts, connected integrations, messages sent this month, AI replies and tokens, members, flows, automations and more. Each finite limit says what happens when it is reached; **How limits work** explains it in full. Customers who message you are always added as contacts, even past the limit, and inbound messages, opt-outs and payment notifications always keep working.
- Owners and admins get one notice (and an email when email is configured) at 80% and at 100% of a limit each month.
- The subscription card explains what happens if a subscription ends or stays unpaid: the workspace moves to Free and nothing is deleted (extras are archived and come back on resubscribing). A plan's features and limits stay as they were when you subscribed, including at renewal.

### Integration health
- Settings → **Integrations** lists every tool with its state; choose one to open its own page. The **Integration health** card (each connected integration with its state, last success, last error and a link to fix it) is under **Advanced** at the bottom of the list.

### Privacy & access
- Settings → **Privacy & access**:
  - **Export workspace data** (owners and admins): a zip of your workspace's records, ready to download for 7 days. Needs a two-step code if you use two-step sign-in.
  - **Support access** (owners and admins): approve, shorten, deny or revoke a Bodhinox support request, or give access to a named support email. Support then sees statuses, counts and error codes only, never message text or contact details, and every view is in your audit log.
  - **Leave workspace** (everyone except the owner), **Create another workspace**, **Delete workspace** (owner; sending stops at once and the workspace is kept for 30 days, during which you can cancel) and **Delete my account**.
- When new terms of service are published, a banner asks you to accept them; you can choose Later.

### Getting started and help
- The dashboard shows a **Get started** checklist (connect WhatsApp, add a contact, create a template, a flow or automation, invite a teammate) until every step is done or you dismiss it.
- Help pages are at `/help`; the **?** link under Plan & usage opens the billing section.

## 10. Other functionality and where to go next

**Inbox:** use quick replies from Settings, send permitted text/media/templates or interactive choices, assign conversations, mark status/unread, and deliberately pause/resume bot handoff. **Contacts:** edit profile, tags, custom fields and notes. **Settings:** profile, password/security/MFA, appearance, browser notifications, account/team, WhatsApp, templates, quick replies, fields/tags, deals/currency and API keys. **Integrations:** public scoped API keys, outbound signed webhooks and an MCP API client are implemented for later integrations; use minimal scopes and test delivery. **Live updates:** authenticated server-sent events refresh the UI, while a separate worker handles durable jobs.

An end-to-end pilot in sensible order is: configure email and create the owner → (optional) enable MFA → invite one agent → connect Meta's **test** sender and webhook → receive/reply to one message → add/tag the contact → create and move a deal → activate one keyword Flow → inspect run logs → test one Automation → connect/test AI in Playground → submit/approve one template → send a one-recipient broadcast. Only then repeat with a real business number after Meta eligibility and policy checks.

For implementation detail and feature acceptance boundaries, see the [functionality matrix](architecture/bodhinox-functionality.md), [README](../README.md), [Railway runbook](deployment/railway.md), and [integration plan](integrations/2026-10-13-bodhinox-chat-integration-setup-guide.md).
