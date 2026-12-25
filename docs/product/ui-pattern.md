# Bodhinox UI pattern (one shape for every screen)

Applies to every screen except Inbox and Automation, which are the reference and are not changed.
Decided 2026-12-12: roll out module by module; pop-up windows stay; "Campaign" is the one word for a bulk send; top tabs, at most 4 per module.

## 1. The frame
- Left menu: at most 5 groups (Home, Inbox, Contacts, then Grow, Sell, Insights, Settings). No new top-level item without removing one.
- Header tabs: at most 4 per module, pill style as in Inbox. A fifth page goes under a "More" tab.
- One accent colour (blue) for buttons, links and selection. Shortcut and template icons on Home each sit on their own solid color with a white icon, one meaning per color (contacts blue, leads indigo, campaigns green, automations violet); amber stays for "needs a look". The ads picture sits on a blue-violet wash. Status pills use four tones only: green (good), amber (needs a look), red (problem), grey (neutral).

### Home (AiSensy's layout, decided 2026-12-16)
- Home says where the workspace stands and what to do next. It holds no statistics, charts or activity; those are in Analytics (today's tiles behind "More metrics", pipeline and recent activity in Overview; message volume, reply time and Operations in Conversations). Message volume and Operations follow the period picked in the header (the nearest 7, 30 or 90 days); every moved section names its own period.
- First line: the WhatsApp Business API status in words with a dot and its fix (Connect or Try again), and the current plan with "View plans" for owners and admins. Then "Hey name, welcome to Bodhinox" with quiet links to the setup guide, Support and Analytics.
- Left two thirds while setup is open: the setup card ("N steps left", the next step with what it needs, its guide and its button, the rest under "All steps"), the Add shortcuts, the large cards, the templates. Once set up: the Add shortcuts first, then the large cards (campaign, ads that open WhatsApp), channel status, the templates. Where the campaign card shows, its shortcut is Open inbox instead. On phones the large cards sit side by side to swipe. Each large card has one job, one small picture drawn from our own parts and one button. Where the column has room it is a wide banner, the words and button on the left and the picture on the right; the product photo shows whole, never zoomed or cut.
- Right third: the business (its plan is in the first line only), usage bars (a full, quiet bar when unlimited; "Upgrade plan" only from 80% of a limit), then WhatsApp link and QR code, website chat button and online store, as the plan and role allow. On phones it follows the left column.
- One filled button: the next setup step, else the first large card's, else Open inbox. Card pictures are examples; never put a number or a result in them that reads as the workspace's own.

- The card pictures move (one 10 second loop each, built from our own parts). Anything that moves by itself has a pause button, stops for people who ask for less motion, and then still shows a finished picture.

### Online store and its builder (Shopify's layout, decided 2026-12-16)
- Online store page: the live shop large, on a computer and a phone, with "View store" and one filled "Edit theme"; then the themes, drawn with the shop's own products; then the store details as rows with "Change".
- Builder: full screen. Sections, Theme and Modules are in the top bar (along the bottom on phones), the pages in its page menu ("Manage pages" opens their list), history in "...". One narrow panel on the left, the real shop with all the remaining room. The settings of what is selected open under the list in that panel, and beside the shop from 1680 pixels; in a low window they take the list's place; on a phone they slide up under the preview, and a first tap selects while a second one types. The panels can be dragged wider, and hidden to give the shop the whole window.
- Sections is a tree: Header, Sections, Footer. A section opens to show its blocks, with "Add block" under them and "Add section" at the end. A line's tools (hide, drag) show when it is pointed at, and always on touch screens.
- The settings show one thing only: a section, or one block with the way back to its section. They have two tabs: Content (words, pictures, what it shows) and Design (colors, background, space, edge, size, movement). Small controls sit beside their name, words and pictures below it. Everything else about a section is in its "..." menu; Remove is at the end, in red.
- Easy first: click words on the page and type; "+" between sections adds one there; change, move, copy, hide or remove from the row under the section; ready color sets before single colors; "Write my shop with AI" fills a draft from one description. Nothing reaches buyers before Publish, and every step can be undone.
- A group is a block that holds others. In the outline it opens to show them, set in a little; "Add block" stands at the end of each group. A block's "..." has everything that can be done to it, and a right click on its line opens the same menu. Hidden blocks stay in the list, paler, with "Hidden". A change that would not fit is not offered.
- A section or module with nothing in it shows neutral pictures and sample words in the builder only, never in the live shop.
- A blank section holds one to six columns of blocks (heading, text, picture, button, product, video, icon, WhatsApp, line, product list, list, quote, question, countdown, label, social links and more). Every list of blocks works the same way: drag to order, pick one to edit it, Add block below. Settings few people need wait behind More options.
- "Add section" has three tabs: Sections (the plain types), Ready-made (whole layouts drawn in the shop's own colors) and Saved. A search looks in all three. Ready-made words are true for any shop: no numbers, reviews, discounts or delivery promises, and their example pictures are never added to the shop.
- A saved section can go to another shop as a code: "Copy code" there, "Import a section" here, with the section shown before it is added. Pictures, products and links stay with the shop they belong to. "Module" means the switches under Modules only; these are sections.
- A section that shows products says where their photos and prices come from, with a link to Products.
- The shop's own pages sit beside Home in Pages. A page starts from a ready layout, and its address follows its name until the owner writes one.
- The product page, the lists and the cart have a main part (the product, the products, the cart) that is one line of the outline: sections are dragged over it or under it. The settings of the product hold the order of what stands beside the photos; a part buyers need (name, options, buttons, legal note) can be moved, never switched off.
- "Page designs" in Pages are other designs of the product page or a list for chosen products, categories or collections. The canvas shows a design with a product it is for.
- A section can have a day it shows from and until (Design). The builder always shows it, and its line in the outline says "From ..." or "Ended".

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
