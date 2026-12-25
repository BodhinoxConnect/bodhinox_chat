# Whole-app redesign plan (December 2026)

Status: **approved 2026-12-17.** The owner approved the sidebar (1), every rename (10), every move (10b), and sample-data pages stay with a "Preview" label. Built step by step (11).

Goal: every section easy to find and easy to use, looking like one product. The best of three apps:
**AiSensy** for chat and marketing (WhatsApp first, simple words), **ManyChat** for automation (one list, one editor, clear triggers),
**Shopify** for selling (Orders, Products and the online store side by side, one settings place).

## 0. Rules that stay

- Text, buttons and cards never get smaller than today; 12px is the smallest text. Phones at 320px work without cut-offs.
- Words: Add (never New or Create), Filters, Save / Cancel / Done, Remove / Delete. Lead, never Deal. Simple words, no em dashes, in English, Spanish, Portuguese and Korean.
- One filled button per screen. One warning banner at a time. Loading shows the page's shape (skeleton), not a spinner.
- At most 4 tabs per section, a fifth page goes under **More**. No tabs inside tabs: a page has at most one switch of its own.
- A toolbar holds at most: search, **Filters** (one panel with every filter), and one view or sort menu.
- Each row has its name, its state and one "..." menu, instead of many small buttons.
- Nothing that works today is removed. Pages only move, merge or get a clearer name, and every old link keeps working (redirects).
- UI only. No database, no server routes, no tests or pushes, as agreed. Server items go to `store-builder-server-work.md` for System A.

## 1. The new sidebar

| Group | Section | Tabs (More = under "More") |
|---|---|---|
| (top) | Home | none |
| | Inbox | none (channel picker inside, as today) |
| | Contacts | People, Segments, Lists, Tags, More: Custom fields, Duplicates |
| Grow | Campaigns | Campaigns, Templates, Ads, Forms |
| | Automation | Automations (flows, sequences and rules in one list), Always-on replies, Keywords |
| | Khaga AI | Agents, Knowledge, Activity, More: the rest (see 6) |
| Sell | Leads (was Sales) | Pipelines, Appointments, Tasks |
| | Orders | Orders, Payments, More: Returns, Quotes |
| | Products | Products, Categories, Collections, Stock |
| | Online store | Store, Reviews |

The first tab of a section takes the name "All ..." where it would repeat the section (Campaigns › All campaigns, Products › All products), so the breadcrumb never says the same word twice.
| Insights | Analytics | Overview, Conversations, Campaigns, Shop, More: Team, Reports |
| (bottom) | Settings | one left list, see 9 |

What moves, in short:
- **Orders and Payments** leave Sales and become their own **Orders** section next to Products and the store (Shopify).
- **Sales becomes Leads**: pipelines, appointments and tasks are about leads, not money.
- **Shop reports** move from the store into Analytics as the **Shop** tab, so all numbers are in one place.
- **Store settings** move into Settings under one **Shop** group, so there is one settings place.
- **WhatsApp sync** becomes a part of Products (the "Meta catalogue" panel), not a second product list.
- **Basic** in Automation is renamed **Always-on replies** (welcome, away, menu, ice breakers); the Instagram-only pages for those fold into it.

## 2. Inbox (AiSensy and ManyChat look alike here)

- One banner at a time above the conversations; the most urgent one shows, the rest sit behind "1 more".
- "Inbox" always opens `/inbox`, with the channel picked inside the list (All, WhatsApp, Instagram), whatever is set up.
- Contact panel on the right keeps its place; its sections fold.
- Loading: list and thread skeletons.

## 3. Contacts

- **People**: toolbar = search, Filters, View. Segment and list choices move into Filters; editing a segment or list happens on its own tab.
- **Segments / Lists**: one list each, row "..." menu (Edit, Duplicate, Delete), Add segment / Add list as the one filled button.
- **Tags**: a real list page (not a settings card), with an empty state.
- "Companies" sample page: hidden from the menu until it is real (see question 2).
- Words: "Filter by tags" becomes part of Filters; "Apply" becomes Done.

## 4. Campaigns

- Page title **Campaigns** stays, the first tab is **Campaigns** (code keeps "broadcasts").
- One status control (the segmented one, with "More" inside it), not two.
- **Templates**: header has Add template (filled) and a "..." with Sync from Meta, Template library, Write with AI. Each row: name, category, state, one "..." (Edit, Duplicate, Send for review, History, Delete). "Submit for Approval" becomes "Send for review".
- **Ads**: 9 inner tabs become 4 + More (Ads, Leads, Audiences, Results; More: Campaigns, Rules, Automation, Forms). The ads' own rules and lead forms stay inside Ads (they are other data than Automation and WhatsApp forms). Setup checklist shows once.
- **Forms**: uses the same page header as every page.

## 5. Automation (ManyChat)

- **Automations**: one list for flows, sequences and rules (today three tabs on the same list), with Type inside Filters. Toolbar = search, Filters, Sort; folders stay on the left. Old Sequences and Rules links open the list with that type picked.
- The main button is always **Add automation**, and asks the type in its first step (flow, sequence, rule, keyword) with a picture each, like ManyChat's "Start from scratch / template".
- **Always-on replies** (was Basic): one card per reply, per channel, editable in place.
- **Keywords**: table with row "..." menus; Add keyword.
- **Flow editor top bar**: Back, name, save state, Undo/Redo, Preview, then **Set live** (filled) and one "..." for everything else (Dry run, Settings, Runs, Logs, Duplicate, Delete). Settings open as a side panel, not a small pop-up.
- One sequence list and one rule editor link for every channel (old routes redirect).
- Sample "lead routing" card: hidden until real (question 2).

## 6. Khaga AI

- Sidebar name and page title both **Khaga AI**.
- 9 tabs become 3 + More: **Agents**, **Knowledge**, **Activity**; More: Behaviour, Quality, Learnings, Usage, Channels, Setup.
- First visit opens a short setup card on the Agents tab instead of jumping to another tab.
- Main button is always **Add agent**.

## 7. Leads (was Sales)

- **Pipelines**: toolbar = pipeline picker, search, Filters (owner inside), View. "Manage stages" lives in the pipeline picker only. Summary tiles fold behind "Show summary".
- **Appointments**: the 4 switch tabs become Schedule (page) with Services, Team and Booking settings behind "...". "New booking" becomes Add appointment.
- **Tasks**: today sample data only; it stays as it is, with the answer to question 2 (hidden or "Preview"). A real task list needs System A.

## 8. Orders, Products, Online store (Shopify)

- **Orders**: Orders list with one switch (All, Returns, Quotes) instead of tabs under tabs; one warning banner; Add order.
- **Payments**: Payment links and Received payments in one list with a switch; Exceptions and Reconciliation behind "...". Settings › Payments is renamed **Payment providers** so the two never mix up.
- **Products**: four tabs (Products, Categories, Collections, Stock), no inner tabs; the Meta catalogue sync shows as a panel on the Products tab.
- **Online store**: Store and Reviews. The builder stays as it is.

## 9. Analytics and Settings

- **Analytics**: the period and channel header stays on the tabs that use it. Shop reports join as **Shop**, with their own controls (they have no period today). Reports keeps its own page. Each campaign's own results stay on its page, and Analytics › Campaigns links to them.
- **Settings**, one left list with groups:
  - You: Profile, Login and security, Privacy
  - Workspace: General, Team, Notifications, Plan and billing, Invoices, Audit log
  - Channels: WhatsApp, Instagram
  - Inbox: Working hours, Assignment, Quick replies
  - Shop: Store, Selling, Customers, Other (today's Store settings groups, mounted as they are; checkout-panel and shop-checkout files are never edited)
  - Connections: Integrations, Payment providers, API and webhooks
- "Fields & tags" and "Ads" leave Settings (they already live in Contacts and Campaigns); "Deals & currency" becomes **Currency**; Media library moves under Workspace.
- **Header**: search always in the same place; the account menu holds Profile, Workspaces, Settings, Sign out (no second profile link); the bell's "See all" opens the full notifications page, which keeps its filters.

## 10. Renames to approve (the owner asked to hear these first)

| Today | New |
|---|---|
| Sales (section) | Leads |
| Basic (Automation tab) | Always-on replies |
| AI (page title) | Khaga AI |
| Submit for Approval | Send for review |
| Deals & currency | Currency |
| Settings › Payments | Payment providers |
| New ... / Create ... | Add ... |
| Workspace (Settings first tab) | General |
| Shop reports | Analytics › Shop |
| Store settings | Settings › Shop |
| Store (section) | Online store |
| Campaigns tab / Products tab | All campaigns / All products |

## 10b. Moves and merges to approve

| What | Moves into |
|---|---|
| Orders, Payments (from Sales) | a new Orders section in Sell |
| Store settings | Settings › Shop |
| Shop reports | Analytics › Shop |
| WhatsApp sync page | a panel on Products › All products (old link redirects) |
| Automation › Sequences and Rules tabs | Type filter in Automations (old links redirect) |
| Instagram default reply, menu, conversation starters pages | Automation › Always-on replies (old links redirect) |
| Ads: 9 inner tabs | 4 tabs + More |
| Appointments: 4 switch tabs | Schedule, with Services, Team, Booking settings behind "..." |
| Khaga AI: 9 inner tabs | 3 tabs + More |
| Settings › Fields & tags, Settings › Ads | removed from Settings (they live in Contacts and Campaigns already) |
| Orders: Returns, Quotes tabs | one switch on the Orders list |
| Settings › Media library | Settings › Workspace |

## 11. Build order

Each step is one local commit, checked on screen at desktop, 320px and dark, with type check and lint. Nothing is pushed.

Every step gets an Impeccable critique and polish pass (this is a restructure that keeps today's look, so no new visual world).

1. Shared parts: Filters panel, row "..." menu, skeletons, "More" tab, one-banner slot.
2. Sidebar and tabs (section 1), with redirects for every old link. Fix the tests that follow the menu (`sections.test.ts`, `page-search-navigation.test.ts`, e2e specs naming "Sales", "Basic", "Store").
3. Campaigns (Templates, Ads, Forms).
4. Automation and the flow editor top bar.
5. Contacts.
6. Inbox.
7. Khaga AI.
8. Leads.
9. Orders, Products, Online store.
10. Analytics and Settings, header.
11. Words in four languages, a last Impeccable review, the feature inventory and deployment runbook updated, a report.

Not UI-only, so for System A (added to `store-builder-server-work.md`): a real Tasks list, ad rules as Automation triggers, Meta lead forms beside WhatsApp forms.

Merge note: main has also changed `sections.ts`, `settings-sections.ts` and the language files since this branch began; those need careful merging when the branch is pushed.

## 12. Questions for the owner

1. Is the new sidebar (section 1) right?
2. Which renames (10) and which moves (10b) are approved?
3. Sample-data pages (Tasks, Quotes, Companies, lead routing card, AI skills preview, Instagram growth tools): hide them until they are real, or keep them with a "Preview" label?
