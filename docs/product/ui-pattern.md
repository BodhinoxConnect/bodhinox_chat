# Bodhinox UI pattern (one shape for every screen)

Applies to every screen except Inbox and Automation, which are the reference and are not changed.
Decided 2026-12-12: roll out module by module; pop-up windows stay; "Campaign" is the one word for a bulk send; top tabs, at most 4 per module.

## 1. The frame
- Left menu: at most 5 groups (Home, Inbox, Contacts, then Grow, Sell, Insights, Settings). No new top-level item without removing one.
- Header tabs: at most 4 per module, pill style as in Inbox. A fifth page goes under a "More" tab.
- One accent colour (blue). Status pills use four tones only: green (good), amber (needs a look), red (problem), grey (neutral).

## 2. A list page (Contacts, Leads, Orders, Products, Campaigns, Templates, ...)
1. Title on the left, **one** main button on the right (always "Add something"), and a "..." menu for everything else (import, export, settings).
2. One toolbar row: **Search** on the left, one **Filters** button (opens one panel, shows a count when active), view or sort on the right. Never more than these three kinds of control.
3. The list: one row = icon or avatar, a title, one line of detail, at most three columns. Click a row to open the detail. A "..." menu holds row actions.
4. Stats, if any: at most four tiles in one row, then "More metrics".
5. Banners (warnings) go below the title, never above it, and only one at a time.

## 3. A detail
- Opens as a side panel on the right where the screen is wide (like Inbox), as a full screen on phones.
- Sections are closed groups with a one-line summary; the three most used are open.

## 4. Windows (pop-ups)
- One shape: title, at most 6 fields, then a footer with Cancel on the left and the main action on the right.
- Never scroll inside a window. If it needs more, split it into steps (Step 1 of 3).
- Confirm questions are small windows with a plain sentence and two buttons.

## 5. Settings (ManyChat's layout, decided 2026-12-14)
- Title "Settings" with search on the right, no subtitle. Left rail: text only (no icons), seven groups, each a bold heading over its pages: You, Workspace (General, Notifications, Team members, Audit log), Billing (Plan & usage, Invoices, Billing details), Inbox (Working hours, Chat assignment, Quick replies), Channels (one entry per channel; each channel page starts with its own on/off switch, so a switched-off channel stays in the rail; WhatsApp and Instagram share one layout: the list of numbers or accounts with View, then a summary card for the one being viewed), Automation, Extensions. There is no Appearance page (light/dark is in the top bar, the accent colour is one row of colour circles in Your profile) and no "All channels" page. Settings opens on General. A settings section is a card that opens with an icon tile, its title, a one-line description and the action on the right, then its rows (`SettingsGroup` with `icon`); Your profile, General and Plan & usage start with a card holding the name and a strip of facts (`SettingsHero`). No coloured banners, gradients or shapes.
- The top bar shows no breadcrumb when it would only repeat the page's large title (Home, Settings, AI, Notifications, Workspaces); Inbox and Automation keep theirs.
- A page is one white card of rows split by hairlines. A wide row has three columns, title | control | hint (a quarter, two fifths, a third); a narrow row (a pop-up, a phone) puts the hint under the title and folds a sentence-long one behind an info button.
- Actions inside a row are outline buttons; a list page keeps one "Add ..." button. A locked feature shows an Upgrade label where its control would be.

## 6. Words (one word for one thing)
| Use | Never |
|---|---|
| Add (every "make a new thing" button: Add contact, Add lead, Add campaign, Add product) | New, Create |
| Lead | Deal |
| Campaign (a bulk send) | Broadcast, Blast |
| Template | Message template |
| Filters | Filter by, Refine |
| More | Other, Advanced (unless it is truly advanced) |
| Remove (take out of a list) / Delete (gone for good, asks first) | Trash, Discard |
| Save / Cancel / Done | Submit, Apply, OK |
| Contact | Customer, Client (in labels; a shop's buyer is a Customer only on an order) |

## 7. Every screen has these states, designed
Loading (skeleton, not a spinner), empty (one sentence and the main button), error (one sentence and Try again), no permission (says who can), very long names (cut with a tooltip), a lot of data (paged), 320px phone width, dark mode.

## 8. Never
- Shrink text, buttons or cards to fit more in. Remove or fold things instead.
- More than one focus ring, more than one scrollbar in a panel, more than one primary button on a screen.
