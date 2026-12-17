# Redesign report (17 December 2026)

The approved plan is in `redesign-plan-2026-12.md`. Everything below is UI only, in local commits on `ui/overhaul-shell-cleanup`, not pushed.

## Done

| Area | What changed |
| --- | --- |
| Menu | Groups Work, Grow (Campaigns, Automation, Khaga AI), Sell (Leads, Orders, Products, Online store). Four tabs a row, the rest under More. Sample pages carry a Preview label. On phones the tab row scrolls inside itself. |
| Campaigns | One status row. Template and form rows have one "..." menu. Ads: Ads, Leads, Audiences, Results, then More. "Send for review". One setup checklist. |
| Automation | Search plus one Filters panel with removable chips. "Add automation" on every tab. Flow editor bar: Undo/Redo, Preview, Set live, one menu. "Always-on replies". "Deleted" for the bin. |
| Contacts | Search, Filters, View. Segments, Lists and Tags are rows with one "..." menu (counts keep their size). Companies carries Preview. |
| Inbox | One warning banner, the rest behind "N more". Bubble and panel skeletons while loading. |
| Khaga AI | Title "Khaga AI". Agents, Knowledge, Activity, then More. A setup card instead of jumping to Setup. One "Add agent". |
| Leads | Pipeline picker with Manage stages inside, search, Filters (owner), summary folds on phones. Appointments opens on the Schedule; Services, Team and Booking settings in the "..." menu. |
| Orders, Products, Store | Orders, Returns, Quotes as one switch; Payments as Links / Received with Exceptions and Reconciliation in the menu. Products, Categories, Collections, Stock as one switch; Meta catalogue in the menu. Filters panels with chips. One warning banner. |
| Analytics | Calendar period and Custom in one menu, Done instead of Apply, empty states. Store tab. |
| Settings | Groups You, Workspace, Channels, Inbox, Shop, Connections. Shop settings live here; old links redirect. |
| Header | Search in the same place on every desktop page. |
| Words | Add instead of New/Create on buttons, Lead instead of Deal, Done instead of Apply, in English, Spanish, Portuguese and Korean. All four files hold the same keys. |

## Checked

- Type check: 0 errors across every changed file. Lint: no errors (three old warnings remain).
- Unit tests run one file at a time with the stand-in runner where touched (sections, search, lists, banners, help areas, settings). The full vitest, database, Playwright and build runs were not done, as asked.
- On screen at 1290 and 320 wide in light mode, by each section helper and by a final Impeccable critique (score 28/40). Every page measured at 320 had no sideways page scroll after the fixes. Dark mode was not checked (it would change your saved setting).
- `form-components.test.tsx` fails 3 checks in the stand-in runner; its files did not change today.

## Not seen on screen

- The Khaga AI setup card (AI is already set up in the test workspace) and the admin-only Khaga AI item in Settings and the Analytics Store header (the test account is not an admin).
- The "N more" banner button on Inbox and Orders (the test data never has two banners); covered by unit tests only.
- The flow editor at 320.

## Changes the helpers made beyond the plan (can each be put back)

- Appointments: "Booking links" folded into Booking settings (same panel).
- Ads: Rules and Automation are one "Rules" item (same panel).
- Contacts: the table/list switch removed (the View menu does the same).
- Settings: workspace attributes moved to API & webhooks; the Khaga AI item moved to Connections; Razorpay moved to Payment providers; Ads stays as a card in Integrations (moving it would loop back to Settings).
- Words: "Create paused" is "Save paused"; on Reviews "Customer" is "Buyer"; bulk set-field "Apply" is "Done".
- Analytics: the "Cost" link opens Khaga AI Usage instead of Activity.

## Left for later

From the final critique (bigger than a quick fix):

- Appointments: four filter dropdowns and two "Add appointment" buttons; make one Filters panel.
- Products: category chips sit outside Filters; Stock has switches three levels deep; Stock and Payments tables are too wide on phones (show rows as cards).
- Inbox: the top warning banner and the "also in this chat" notice show together in an open chat.
- Templates and Ads › Leads: many filter controls instead of one Filters panel.
- Analytics: five stat tiles in a row; Custom dates opens a dialog.
- Navigation: Contacts uses a left sub-menu while other sections use top tabs.
- Flow editor menu has 12 items with both Remove and Delete; "Add step" is filled next to "Set live".

Other:


- Ads still has its own Campaigns / Ad sets / Ads switch, so "Campaigns" shows twice there.
- Ads › Rules and Booking settings each show two filled buttons (as before).
- Orders has no sort menu (the server has no sort).
- "New message" and "Create and send" stay; "Customer" stays in sentences about a buyer.
- Server work: real Tasks, ad rules as Automation triggers, one forms list. Listed in `store-builder-server-work.md`.
- Before merging with main: `sections.ts`, `settings-sections.ts` and `messages/*.json` also changed on main.
