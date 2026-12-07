# Automation UI redesign: the Inbox look everywhere

The goal is to make every Automation screen look and behave like the Inbox. The Inbox pattern is:

- one header bar, with the main action at its right
- a full-height left rail: soft grey picked row, grouped soft card sections with coloured tiles, « to fold
- the list's own search at the top of the list
- outline filter buttons (`rounded-lg`, 8px tall)
- soft rounded rows with no divider lines, and round avatars with a channel badge

The redesign is UI only: no data, API, tenancy or security changes.

Status key: [x] done · [ ] to do · (?) waiting on the user's decision.

## Audit: 2026-12-06, System B, 1440px light (every list page, its menus and dialogs, and the builder's top controls)

### My Automations, Sequences, Rules (`flow-list.tsx`)
- [x] Inbox rail: All / channels / Trash + Folders card, folds to icons (b59c902e)
- [x] List search at the top of the list, outline pills, soft rows, channel badge on the row icon
- [x] Sequences column headings run together ("SUBSCRIBEROPEN RATE"): drop the uppercase headings
- [x] Search placeholder says "Search automations" on Sequences and Rules: use each tab's own word
- [x] Trigger filter cuts names off ("Appointment booke…"): widen its list
- [x] Trash view: empty state shows a search icon and "Clear filters"; show a Trash icon and no clear button
- [x] The status filter offers "Archived" next to the rail's Trash: drop the option from the filter on desktop
- [x] ⋯ (More) only repeats Trash and New folder, which the rail already has: hide ⋯ when the rail shows
- [x] Row menu: Rename uses a tag icon; use a pencil-line icon
- [x] Delete confirmation says "restore it from the Archived state": say Trash
- [x] Move to folder uses a dropdown inside the dialog: use a tap-to-pick list of folders (ghost Cancel, as the name dialogs)
- [x] Folder name and Rename dialogs: soft field, ghost Cancel (delete keeps the app-wide confirm)
- [x] List / grid switch beside the filters (sm and up, remembered on this device): the grid shows each automation as a card (avatar, name, what starts it, status, runs, CTR, open rate for sequences, the switch and ⋯)
- [x] Phone: the More menu, the folder picker and the channel pills, checked at 320px and 375px (fixed: the phone tab strip was shrunk to its content in the Inbox-style pages and pushed the page sideways when a menu opened; studio.css keeps it full width)

### New automation dialog (`new-automation-dialog.tsx`, `ai-generate-dialog.tsx`)
- [x] The whole dialog scrolls: keep the header and categories still and scroll only the template grid; fixed height across views
- [x] Categories column: make it look like the rail (soft grey pick)
- [x] Template details: "Back to templates" sits at the bottom; move it to the top-left as on Start from scratch
- [x] Template details: the Cancel footer repeats ✕: dropped (and the gallery's own Cancel)
- [x] Start with AI is a view inside the same dialog
- [x] Channel picker looks different in each dialog: one segmented control with the channel badges
- [x] Start from scratch, the Instagram tab, and Blank rule / Blank sequence views

### Basic (`automation-basics.tsx`)
- [x] Drop the large "Basic" title (the tab names the page), and the card-in-card boxes
- [x] Inbox look: rail with WhatsApp / Instagram; the rows in one soft list with coloured tiles; consistent Set up / Edit / On / Always on badges
- [x] Basics as a grid of cards (1 column on phones, 2 from sm, 3 from xl): tile and title, the full explanation, state and action at the foot; no pictures. Edit / Open use the soft grey button (the outline one vanished on a white card)
- [x] Check every row's Set up (handlers unchanged; hints now show under each title instead of ⓘ) / Edit target, the ⓘ tips and the section chevrons (read the handlers for rows that create things)

### Keywords (`keyword-list.tsx`)
- [x] Old layout (large title, boxed table, the whole page scrolls): Inbox shell with rail (All / WhatsApp / Instagram / Clashes), list search, sticky headings, soft rows, New keyword in the header
- [x] The clash chip and badge, and rule rows
- [x] New keyword dialog: Match as a tap-to-pick control; the same channel control as the other dialogs

### Rule and sequence editors, logs (`/whatsapp/automations/:id`, sequence editor, automation logs)
- [x] Rule editor: soft trigger and step cards with coloured tiles, channel glyph on Runs on, plain headings (6e3c821f)
- [x] Logs: soft rows with an initial, trigger and step names in words, status pills (6e3c821f)
- [x] Sequence editor: status pill, rounded cards, channel glyphs on the channel control, soft subscriber rows with an initial, soft fields in the step, add, rename and delay forms

### Flow builder (`flow-editor-shell.tsx`, `header.tsx`, `flow-builder.tsx`, `flow-canvas.tsx`, forms/*)
- [x] Two header bars merged: from lg the builder bar sits in the app header (EditorSlot); phones keep it under the header
- [x] Summary: a floating card over the canvas, only as tall as its content (fitting the view leaves room for it), 300px wide: the name as a small title, channel / status / triggers / steps as one line of small chips, a 2-line description field. The standing issues bar under the builder is gone (as ManyChat): Set live opens each error in turn
- [x] Flow settings popover (soft fields, outline 8px upload buttons), dry run sheet (soft fields; light-mode colours for notes and issues), Test mode, + add step (soft tiles and search, plain group heading), issues bar (soft tinted card, turning chevron), Simple builder (soft grey pick, channel chip with glyph, rounded step cards, plain headings). Preview (phone mock-up), ⋯ and the Draft chip were checked and kept
- [x] Phone preview drawn as a real handset: status bar (9:41, signal, Wi-Fi, battery) round the camera island, chat header (back, lettered avatar, name, video and call buttons), dotted chat background (WhatsApp) or white Direct thread (Instagram), a Today chip, the message bar (emoji, Message, attach, camera, mic) when the preview has no reply box, and the home indicator (flows/phone-frame.tsx: flow, rule and template previews; new PhoneFrame.today / message strings)
- [x] Uppercase labels dropped across the builder, step forms, trigger picker and variable picker (entry badges are soft pills)
- [x] Every step editor and the variable picker: soft grey fields through one scoped rule (.soft-fields in studio.css on the side panel, the Simple builder column and the form popovers; invalid fields keep the red edge, focus keeps the blue edge); issue and warning notes as soft tinted cards; Timing as a soft disclosure; form groups rounded-xl with a lighter edge. Checked: Send buttons, Ask question, Tag contact, Handoff, the trigger editor, light and dark; fields inside a grey group (Timing, action and goal items) are white so they stay visible. AI, delay, randomizer, actions, commerce and integration editors were not opened (no demo flow uses them) and are covered by the shared rule only

### Too many choices: audit 2026-12-07 (trigger list, add-step menu, step editors)
Counts today: a WhatsApp flow offers 24 triggers and 30 steps (plus Note and New trigger); an Instagram flow 14 triggers and about 26 steps; the Actions step offers 13 to 16 action types; the keyword trigger has 6 match modes.

Done (UI only):
- [x] Trigger list in short sections instead of one "Contact events" wall of 17: WhatsApp (7), Contacts (3), Orders and payments (7), Forms and leads (2), Appointments (5)
- [x] Canvas no longer offers "shares your post to their story" while that feature is off (the list view already hid it)
- [x] Start step folded into "When…" in the Simple builder too (as on the canvas): not listed, the step after it is the first step, the Starting step picker moves the Start's arrow
- [x] "Set as entry" on the canvas follows the When card's first step (it showed on the first step of a flow with a Start step, and clicking it orphaned the Start)
- [x] The 24-hour window control is hidden where it cannot switch (Send buttons, Send list, templates with routed replies); the raw step key is no longer printed in the canvas step panel

Waiting on the user's decision (each changes what users can build, not just how it looks):
- (?) Remove End completely (as ManyChat). The engine already stops when a step has no next step, but the checker calls a step without a next step an error (13 "needs a next step" rules, src/lib/flows/validate.ts), so End is only there to satisfy it. Plan: System A relaxes those rules (a missing next step = the flow ends), then End leaves the add-step menu and existing End steps are hidden like Start
- [x] Trigger select shows the channel's triggers and Contacts (10 on WhatsApp); orders, forms and leads, and appointments (14) wait behind "More triggers", shown at once when the picked trigger is one of them; the list is as wide as its longest name
- [x] Keyword match shows is / contains / begins with (and the picked mode); whole word, does not contain and pattern wait behind "More"
- (?) Same thing in two places: Assign agent vs Handoff to agent; the Actions step's add tag, set field, start flow and conversion vs the Tag contact, Set attribute, Start another automation and Conversion event steps; "New contact is created" vs "Customer's first ever inbound message"; the Default reply, Off-hours and Welcome triggers vs the Basic page rows
- (?) Move rarely used step settings (Timing, reply ids) behind one "More options" per step

## Shared pieces to build first
- [x] `AutomationRail` exported (folders optional) and reused by Keywords; the list shell (bar, sticky headings, soft rows), moved out of `flow-list.tsx` for Keywords and Basic to reuse
- One channel segmented control (with `ChannelGlyph`) for every dialog

## Checks for each change (memory: ui-checklist)
- Every FlowList page after any FlowList change: My Automations, Sequences, Rules
- Light and dark, 1440 / 1024 / 375 / 320, typing into each field, tabbing through (one focus ring), no dialog scroll
- A second full sweep from a fresh reload at the end

## For System A
- Tag contact shows the tag's id instead of its name when the tag lookup misses (seen on Welcome menu, tag_lead), and its Action select reads "add" in lowercase: not a style change, left for a functional fix
- Step and trigger editors carry a `soft-fields` class (studio.css); tests matching `uppercase` classes on builder labels will need updating (labels are plain case now)
- The builder bar renders inside `[data-header-editor]` from 1024px (portal); `header.test.tsx` may need the editor slot
- New automation dialog: the gallery and details views lost their Cancel footer (✕ closes); Start with AI is now an inline view (`[data-ai-view]`, goal field `#ai-flow-goal`) instead of a second dialog, and the dialog will not close while AI is drafting; `template-gallery.test.tsx` covers AutomationGallery (Back moved to the top of the details view)
- Trigger sections: TriggerGroup gained orders, leads and appointments (trigger-stack.test.ts updated to match); the Simple builder folds a Start step (EntryPicker now takes value / onChange); canvas Set as entry calls setFirstStep; SendWindowLine renders nothing when it cannot switch
- Automation list: `[data-testid=view-toggle]` (List view / Grid view radios, `wacrm:automation:view` in localStorage); new strings AutomationList.viewLabel, listView, gridView in all four locales. Basic: each basic is a grid card with an `h2` title and Edit / Open are the secondary button
- Tests that may need new selectors: Basic shows one channel at a time (rail / pills) instead of the accordion, and its rows are `li[data-basic]`; the `channel-filter` chips are hidden from 1280px (the rail has the channels); Trash moved to the rail; the folder chips became the rail; `header.test.tsx` covers where the tabs sit
- A draft "Default reply" WhatsApp flow (8bde5389…) was created by mistake during the audit on System B's local database only

- Preview panel (2026-12-07): Close/Restart are a light pill bar above the phone (title, Restart preview, close X) instead of dark squares beside it that were cut off at the right edge; the phone shrinks to fit the height.
- Phone sizes (2026-12-07): the step phone ("What the customer sees") fits its column (no fixed 560px height, no scroll that cut the top off); message text 13.5px, buttons 13px, cards 176px so they stay inside the screen; step notes (waits, checks a condition) are small chips like Today.

## The chat inside the phone: plan, 2026-12-07 (sizes stay as they are)

Text, bubble, button and phone sizes do not change. Only how the chat inside reads, so it looks like a real WhatsApp or Instagram thread.

1. Messages sit at the bottom, near the message bar, as in a real chat (today they start at the top and leave a white gap below).
2. One avatar per run of business messages, beside the last one (today every message repeats it).
3. WhatsApp: the real incoming bubble colour (#202c33) with a small tail, the time and ticks at the bottom right inside the bubble; reply buttons as rows joined under the bubble in the same colour with teal text, not grey pills.
4. Instagram: text and its buttons as one grey card with the buttons as rows split by thin lines (how a button reply looks in Direct); quick replies as small pills above the message bar; "Seen" under the customer's last message.
5. Step notes ("Waits, then continues", "Checks a condition") are not something the customer sees: a wait shows as the typing dots, a condition shows nothing in the chat (the step list already says it). (?) Or keep them as a small chip with an icon.
6. Cards: an image space on top even with no image (grey with a picture icon), and the next card peeking in when there are several.
7. The customer's own replies in the interactive Preview: WhatsApp green bubble (#005c4b) with ticks, Instagram purple; the reply box looks like the phone's message bar.
- Built 2026-12-07: all 7 above. WhatsApp shows no avatar beside messages (a real 1:1 chat has none); Instagram one per run. Flow reply buttons on Instagram go out as quick replies (channel-send ig.quick_replies), so they show as pills under the newest question only. New: PhoneThread in flow-preview.tsx (Preview, step phone, template gallery); i18n PhoneFrame.seen, Flows.builder.preview.quickReplies. phone-preview.test.tsx updated (bubble colour #202c33), not run.

## Phone size: plan, 2026-12-07 (one fixed size, never shrinks)

What is there now (three phone pieces, five sizes):

| Where | Piece | Size now |
| --- | --- | --- |
| Flow Preview (Simple builder and Canvas) | flows/phone-frame | 304 wide, up to 632 tall, **shrinks with the window** (the user's screenshot: short and squashed) |
| Flow step phone "What the customer sees" | flows/phone-frame | 304 wide, up to 632 tall, shrinks with the window |
| Rule builder phone | flows/phone-frame | 304 x 560 fixed |
| Flow templates gallery | flows/phone-frame | 264 x 480 |
| Inbox form/template pickers, interactive builder | flows/phone-frame | 248 x up to 430, shrinks with the window |
| Quick automations wizard (Post, Comments, DM) | instagram/android-phone | 288 x 480 + frame, dark Instagram, its own status bar, header and bubbles |
| Campaigns, templates, AI test chat, catalogue | ui/phone-frame | 270 wide themed card (not a handset) |

Plan:
1. One handset size for every flow and automation phone: **304 x 632, fixed**. It never shrinks; when the window is short, the column beside it scrolls instead (the phone keeps its shape). Preview's Restart/Close bar stays on top.
2. The step phone, rule phone and templates gallery use the same 304 x 632 (templates gallery today 264 x 480).
3. Quick automations wizard: draw the same handset (flows/phone-frame) so the status bar, header, bubbles, quick-reply pills, card and message bar match the flow Preview. Keep its Post / Comments / DM tabs; Post and Comments keep their own content inside the same frame. (?) Keep its dark Instagram look (Instagram's dark mode), or the light Direct look the flow Preview uses.
4. Inbox pickers and the interactive builder keep their smaller phone (they sit inside dialogs) but stop shrinking: fixed 248 x 430. (?) Or the same 304 x 632.
5. Campaigns / templates / AI test (ui/phone-frame) are a different, themed card on purpose; leave as is unless you want them as handsets too.
- Built 2026-12-07: phones follow the app light/dark mode (PHONE_SKIN in flows/phone-frame: WhatsApp light #efeae2 chat / dark #0b141a, Instagram white / black). One Handset shell (304 x 632, never shrinks; the column scrolls). Flow Preview and step phone use it at full size; Quick automations wizard (instagram/android-phone) now draws the same Handset, its posts/comments/DM in light and dark. Kept as they were (fixed sizes inside dialogs/pages, no dialog scroll): rule phone 304 x 560, templates gallery 264 x 480, inbox pickers and interactive builder 248 x up to 430.

## Simple builder, made simple: plan, 2026-12-07 (after ManyChat's Basic Builder)

ManyChat's Basic Builder is "a linear, message-by-message view": you write a message, add buttons under it, and for each button pick what happens next (a new message or an existing step). Nothing else is on screen until you ask for it.

What makes ours hard today (Walkthrough flow, Send buttons step):
- "Add step" opens a long scrolling menu (Content, AI, Logic, Extras: 20+ step types) before you have written anything.
- Each button has a small ">" you must find to pick its next step; until then a red list says "send_buttons Button 1 needs a next node" (raw step key, engine words).
- The step header shows the raw key chip, four tools (up, down, duplicate, delete), and the body ends with "Timing" and "Show advanced" (the step key field).
- A separate "Starting step: send_buttons" bar under the trigger repeats what the "First step" badge already says, with the raw key.
- "End" is a step you have to add, though a flow already stops when nothing comes next.

Plan (UI only, sizes unchanged):
1. **Add step: four big choices** - Message, Ask a question, Wait, Condition - and "More steps" that opens today's full list. The channel's product steps stay under More.
2. **Every button says where it goes, in place**: under each button a row "Then -> [step name v]" with "New message" (creates the step right after and links it), "Ask a question", and the existing steps by name. An unlinked button reads "Choose what happens next" in amber on that row. No ">" icon, no red list.
3. **A message without buttons ends with the same "Then -> [v]" row**, with "End here" as a choice (empty next = the flow stops).
4. **Step header: name and one "..." menu** (Move up, Move down, Duplicate, Set as first step, Delete). No raw key chip.
5. **"Timing" and "Show advanced" fold into one "More options"** at the bottom of the step, closed by default.
6. **Remove the "Starting step" bar**: the first step is the top of the list (First step badge); "Set as first step" lives in the step's "..." menu.
7. **Steps list on the left reads as the conversation**: each message shows its first line, its buttons nested under it as "Yes -> Send card", so you can see the path at a glance; click to jump.
8. **Problems in words where they are** (on the button, on Then), never step keys; Set live still jumps to the first one.

Waiting on a decision:
- (?) **One "Message" step instead of three** (Send message / Send buttons / Send list): "Add buttons" inside a message would switch it to Send buttons keeping the text, and back when the last button is removed. UI-only change in the builder state, but it changes the step type saved; needs your OK.
- (?) **No End step at all** in the Simple builder: needs System A to relax the "needs a next step" checks in src/lib/flows/validate.ts so an empty next means "end".

### Simple builder build notes (2026-12-07)

- Built: four quick step tiles plus "More steps"; a "Then" row under every step, button and list row (with "New message" / "New question" made in place); one … menu per step (move, duplicate, set as first step, delete); "More options" hides timing and the step key; no Starting step bar; button paths nested in the steps list; problems in plain words, and button/row problems shown only beside the button, not repeated in the list or the canvas panel; a compact composer.
- An empty Then row reads "Choose what happens next", not "End here": the validator still needs a next step after a message (System A's change to `src/lib/flows/validate.ts` is still open).
- Still waiting: one Message step (send message, buttons and list merged) needs the user's OK.

## Canvas redesign plan: a premium SaaS canvas (2026-12-07, plan only)

What I saw on "Welcome menu" (9 steps, 1440x900, light and dark):

- The layout is messy. Lines cross, the When card's "Then" line loops back into the left of the next card, button lines run left to "Talk to us" and "Track my order", and the path labels ("Shop new arrivals") float in the middle of nowhere.
- The lines are thin grey `var(--border)` at 1.5px. In dark mode they all but vanish.
- Every card has a pastel band in its group colour (green When, pink messages, amber handoff/tag), so the canvas looks like a patchwork and not one product. "WhatsApp" is printed as small text above each step name.
- The tools are scattered: a lock button and a "Select a step to edit it" chip top left, six round buttons down the right, and a mini-map toggle.
- The step panel opens flush on the left and pushes the canvas; it doesn't float.
- The full-width amber "A WhatsApp number needs attention" bar takes a whole row above the canvas.
- Dark mode (forced through the class): the header's back arrow, title and Preview button lose contrast, and the step headers turn muddy. This needs re-checking with the real theme toggle.

Look we're aiming for: ManyChat's readable cards plus the calm of n8n, Linear and Vercel. Neutral cards, one accent colour, tidy left-to-right lines, floating glass tools, and nothing that shouts. **No text, bubble or button gets smaller** (keep-ui-sizes); the card stays 280px wide.

1. **Tidy layout.** Arrange left to right with each button's line leaving from its own row, in order, top to bottom, so lines don't cross or turn back. Use rounded right-angle lines (smoothstep, 16px corners) in place of loose curves. Add a "Tidy up" tool that re-runs it (with undo). The layout code (`@/lib/flows/layout`) stays; only its options and the edge type change.
2. **Lines you can see.** 2px, neutral-300 light / neutral-600 dark, with a small arrow. Hover or selection tints the line and its two ports in the accent. Path labels become small pills that sit on the line near its start ("Shop new arrivals"), not halfway. A "+" on a hovered line inserts a step there.
3. **One calm card.** A white (dark: neutral-900) card, a hairline border, 16px corners and a soft two-layer shadow. The header shows the step's icon in a coloured rounded chip, then the step name in normal foreground text. No pastel band: colour lives only in the icon chip and the port. The channel shows as a tiny WhatsApp/Instagram logo beside the name, not the word. "First step" becomes an accent pill, run counts ("48 runs") a quiet grey chip, and problems a red dot with a count on the card's corner (the details stay in the panel).
4. **Ports and "next step".** 12px round ports that grow on hover. An unconnected output shows a short dashed stub ending in a "+" pill ("Next step"), as ManyChat does. Clicking it opens the step tiles from the Simple builder (message, question, wait, condition, More steps).
5. **Canvas surface.** A soft cool-grey surface (#f7f8fa light / #0c0d10 dark) with a fainter dot grid and a very light vignette at the edges. The canvas fills the page edge to edge, with rounded inner corners only.
6. **One floating toolbar.** One glass pill at the bottom centre: undo, redo | zoom out, zoom %, zoom in, fit | tidy up, map, lock. The primary "+ Add step" stays top right. The "Select a step to edit it" chip goes; an empty canvas gets a centred "Choose the first step" card with the tiles.
7. **Floating step panel on the right.** A sheet 12px in from the edges with 20px corners and a shadow, sliding over the canvas (which doesn't jump). The header holds the icon chip, step name and the ⋯ menu (move, duplicate, set as first step, delete), the same as the Simple builder. The body is the same compact composer and "Then" rows, at today's widths and text sizes.
8. **Header bar.** Title (click to rename) and a status pill (Draft / Live v1); Canvas | Simple builder | Preview as one segmented control; "Set live" or "Update live" as the one primary button; ⋯ for flow settings. The amber channel warning becomes a small amber pill in the header ("WhatsApp needs attention · Fix it") and not a full-width bar.
9. **Dark mode pass.** Cards, lines, ports, header and toolbar get their own dark values (no washed-out pastels), and the title and back arrow are checked for contrast with the real theme toggle.
10. **States.** A selected card gets an accent ring and lifts 2px. While dragging, the card tilts slightly with a bigger shadow, and a dragged connection shows valid targets in the accent. The flash on "jump to step" uses the accent and not amber.

Files: `flow-canvas.tsx` (FlowNodeCard, DeletableEdge, edge styles at ~684-710, the panels and toolbar), `canvas-extras.tsx` (When, Note, First step cards), `header.tsx`, `studio.css` (`.flow-studio-card`), `canvas-layout.ts`. Each item changes only how things look; validation, saving and the flow data stay as they are.

Motion on the canvas (lines drawing in, cards settling, the panel sliding) belongs to the product-wide animations list that comes next, so it is built once with the same timings.

Open questions:
- Step panel on the **right**, floating (ManyChat, n8n), or keep it on the left?
- Drop the pastel header bands for icon-chip-only colour?
- Toolbar at the bottom centre (Figma/Miro style)?

Queued after this: the product-wide animations list, then a login page and "commercial" polish across the product (AiSensy / ManyChat level), planned first.

### Canvas redesign build notes (2026-12-07)

All 10 built, in slices (20c05abd, bd349f24, 91d64e9e, eda0325d, 9e28b849). The open questions took the plan's defaults: the panel on the right, no pastel bands, the toolbar at the bottom centre. Text, bubble and button sizes are unchanged, and the card is still 280px.

Where the build differs from the plan:
- Path labels show in a pill at the middle of the line on hover or select, together with "+" and "×". They don't sit on every line, because each button's name is already beside its port on the card, and a pill near the start would repeat it.
- Undo and redo stay in the header and aren't repeated in the bottom toolbar.
- The step panel's ⋯ menu holds Set as first step and Delete. The canvas has no Duplicate yet.
- The empty "Then" stub is a round dashed "+" for every output (the port's own label says what it is), not a "Next step" pill.
- Tidy up doesn't run by itself on saved flows. Only a never-arranged flow is laid out (now left to right). Welcome menu keeps its saved positions until someone clicks Tidy up.
- 4c24e7bd: with Preview open, a step panel pushes the phone left of the panel and the "+ Add step" button. The When line of a comment flow (fixed first step) has no "+", and a step inserted on a line links onward only where the private-reply rule allows.

Not built yet (from the plan):
- Preview is still its own toggle button in the header, not moved into the ⋯ menu.
- Flow settings is not in ⋯ either, and the Live / status pill is unchanged.
- At 1440 the header's channel pill shows only "⚠ Fix it". Its short text ("WhatsApp needs attention") shows from 80rem of header width.
- The empty canvas still shows the dashed "Add your first step" card, not the tile card from the Simple builder.
- "+" (stub, line or toolbar) opens the existing step list, not the Simple builder's tiles.
- Ports don't take the colour of their line, and run counts look the same as before.
- Inserting a step on a line takes 4 undo steps instead of 1.

## UI gap audit: Automation, after the canvas redesign (2026-12-07, System B, report only)

How it was checked:
- 1440×900 light: every Automation tab, the canvas, the AI, Smart delay, Randomizer, Actions, If / else and End panels (added to the empty Walkthrough flow, then undone), the Simple builder, the editor header, Flow settings, Dry run, the ⋯ menu, Runs, the rule editor, rule logs, the sequence editor, Instagram Quick automations and one guided setup, New automation and New keyword, an empty search, and Trash.
- Dark (real toggle): the list, the Simple builder and the canvas with Preview.
- 320×640: My Automations, Keywords, Basic and the flow editor. 768×1024: My Automations. 900×620: the canvas with Preview and a step panel. 1062×620: New automation.
- A script in the page measured sideways scroll, clipped elements, scrolling dialogs, raw keys and uppercase text. The four locale files have the same keys (diffed by script). The focus ring was tried with the keyboard on the canvas and with the mouse on list search.
- Not checked: the 17 WhatsApp message kinds and the Tag, Set attribute, Conversion, API request, Assign agent, Handoff, Google Sheets and Note panels; the trigger panel; an Instagram comment flow with a locked first step; Set live / Update live, Versions, AI generate, New rule, New sequence, Move to folder, delete confirm, the row ⋯ menu; Clashes; the delay Date picker and time fields (points 4 and 6); Basic's Instagram Set up / Edit targets; dark and narrow on the editors, runs and Quick automations.
Severity: **H** = broken, or wrong text in front of users; **M** = looks unfinished or inconsistent; **L** = polish. ✓ = checklist point (memory ui-checklist). [B] = UI-only fix (System B). [A] = needs System A (data, validator or engine).

### Lists: My Automations, Rules, Sequences (`flow-list.tsx`)
| # | Where / state | Gap | ✓ | Fix | Sev |
|---|---|---|---|---|---|
| L1 | All three, while loading | The skeleton has no rail, search or filters, so the page jumps when it loads. The header shows "User" / "U" until the profile arrives (also on Keywords) | 8 | [B] Draw the rail and the filter bar in the skeleton. Show an avatar shimmer, not "User" | M |
| L2 | Cards | A card opens on click but isn't a link: no keyboard focus, no middle-click or open in new tab (`find` sees only ⋯ and the switch) | – | [B] Make the card title an `<a href>` or `Link` (stretched link) | M |
| L3 | Rules, Sequences rail | No Trash row, while My Automations has one | 8 | [B] The same rail on all three (All / channels / Trash) | M |
| L4 | Sequences card, 1440 | The stats wrap ("CTR —" drops to a second line on Post-purchase), so cards have uneven heights | 8 | [B] Keep stats on one line (`flex-nowrap`, smaller gap) or drop CTR when empty | L |
| L5 | Default reply cards | Their summary reads "No other automation replies". Two "Default reply" cards (WA and IG) differ only by a 12px glyph | – | [B] Say "Replies when nothing else does". Name the channel in the subtitle | L |
| L6 | 320×640 | The tab strip cuts "Se(quences)", with no fade or arrow to show it scrolls. The channel pills squeeze to "Al" beside search, the placeholder reads "Search automat", and the header title reads "My Automa…" | 7 | [B] Put search on its own row under 400px, the pills under it, and a fade on the tab strip's edge | M |
| L8 | List search, mouse focus | Clicking into search shows no change at all (no ring, no border change). Only keyboard focus has a ring | 1, 8 | [B] A soft focus border on the field for mouse focus too | L |
| L9 | Trash banner | "Deleted automations that were live. Restore one from its menu." ("that were live" is wrong for drafts) | 9 | [B] "Deleted automations stay here for 30 days. Restore one from its menu." (check the real retention with System A) | L |

### Basic (`automation-basics.tsx`)
| # | Where / state | Gap | ✓ | Fix | Sev |
|---|---|---|---|---|---|
| B1 | Card footers | Four different footers: switch + Edit (Default reply), an "Off" chip + Set up (Ice breakers), Set up only (Off-hours) and "Always on" (Opt-out) | 8 | [B] One footer: a status pill on the left (Off / On / Always on) and one button on the right (Set up / Edit) | M |
| B2 | Ice breakers | The text says "Set per number in Settings › WhatsApp", but the card has its own Set up button | – | [B] Drop the sentence, or make Set up open that settings page | L |
| B3 | Header | A search icon button shows on Basic only. It is the only tab with a subtitle row | 8 | [B] The same header on every tab | L |
| B4 | Loading | The skeleton shows for about 5s and the rail shows WhatsApp only until the load ends | 8 | [B] Draw both channel rows from the start | L |

### Keywords (`keyword-list.tsx`)
| # | Where / state | Gap | ✓ | Fix | Sev |
|---|---|---|---|---|---|
| K1 | Rows | Every row has the same "T" tile, so it adds nothing | 8 | [B] Use the channel glyph or the match-type icon, or no tile | L |
| K3 | "Starts" column | Rules are marked with a plain-text "(rule)" suffix | 8 | [B] Use a small "Rule" pill | L |
| K4 | While the role loads (several seconds) | "+ New keyword" is disabled with the tooltip "Read-only — your role can't create flows", a wrong claim for an owner, and it says "flows" on the Keywords page. The rail shows only All / Clashes until the load ends | 9 | [B] While the role loads, show a shimmer and no tooltip. The tooltip names the page's own thing ("keywords") | M |

### Canvas (`flow-canvas.tsx`, `canvas-extras.tsx`)
| # | Where / state | Gap | ✓ | Fix | Sev |
|---|---|---|---|---|---|
| C1 | "+ Add step" (top right) | Every new step lands at the same spot in the middle of the view. Five added in a row stack on top of each other and over the When card | – | [B] Place each new step beside the selected step, or offset each one (+40/+40) to the first free spot | H |
| C2 | First-step picker | It is a different picker (a list with "Add a step here" and "Search blocks…") from the "+" picker (a tile grid). It says "blocks", not "steps", and covers the card it came from | 5, 8 | [B] One picker everywhere (the tile grid). The title follows the action ("Choose first step"); the placeholder says "Search steps…"; it opens beside the card | M |
| C3 | Empty flow | The "Choose first step" card and the hint at the bottom ("Click + to add a step, or click Then…") say the same thing | 8 | [B] Drop the bottom hint when the empty card shows | L |
| C4 | Empty flow | The keyword trigger has no keywords, and the When card shows no problem dot (only the header's Fix it) | – | [B] The When card shows the same red dot as steps when its trigger is incomplete | M |
| C5 | Step selected near the right | Output "+" stubs sit under the step panel. Pan-into-view counts the card but not the stubs (about 40px) | – | [B] Add the stub width to the pan margin | L |
| C6 | Insert on a line | One insert takes 4 undo steps | – | [B] Group the insert into one history entry | M |
| C7 | Undo | Undo stopped once with one step left, and needed more presses (history is split per change) | – | [B] The same grouping as C6 | L |
| C8 | 900×620 with Preview and a step open | The phone and the panel cover the whole canvas. The bottom toolbar and the cards are hidden | 7 | [B] Below about 1100px, open Preview as a tab inside the step panel, or close the panel when Preview opens | M |
| C9 | Help "?" (bottom right) | It sits over cards when the canvas is panned there | – | [B] Move it into the bottom toolbar | L |
| C10 | Collapsed "›" handle (left edge) | A round button with no label next to the When card. Its purpose is unclear | 8 | [B] Give it a tooltip and label ("Show summary"), or make it a pill | L |

### Step panels (`forms/*`)
| # | Step | Gap | ✓ | Fix | Sev |
|---|---|---|---|---|---|
| S1 | Smart delay | The contact-field select shows the raw "\_\_none\_\_" | 9 | [B] `fields.tsx` already names the empty option. The delay form uses its own select: route it through the same helper | H |
| S2 | Smart delay | "1 hours" (the unit doesn't follow the number) | 9 | [B] ICU plural units | M |
| S3 | Smart delay | The Duration / Date switch is square, not a pill | 8 | [B] Use the pill segmented control (as the header's) | L |
| S4 | If / else | Developer error text: "Condition needs a subject_key (var name, tag id, or field name)", "Operator \"equals\" usually expects…", "Variable '' has not been collected…" | 9 | [A] The messages come from `validate.ts`; rewrite them as plain text ("Pick what to check") | H |
| S5 | If / else | Branches read "true" / "false" (lowercase) on the card and "If true — advance to" in the panel. The field label is "var name" | 9 | [B] Say "Yes" / "No", "If yes, go to", "Variable" | M |
| S6 | Randomizer | "Next node…" placeholder. Two identical "Choose what happens after this step." errors, with no A/B to tell them apart | 9 | [B] "Choose what happens next". [A] Name the path in the message ("Path A: choose…") | M |
| S7 | Actions | "Add at least one action." shows twice (red at the top, orange inline) | 8 | [B] Keep only the inline note | L |
| S8 | Khaga reply (AI) | Cramped: the knowledge-base switch row, "Answers in this step" and the help texts touch the next label. "Confidence threshold (0–1)" is developer wording. The selects cut off ("Choose what happen") | 8, 9 | [B] Space the groups (gap-3), say "How sure it must be", widen the "go to" selects to full width under their label | M |
| S9 | Khaga reply | The ports say "Answered" / "Handoff", but the panel says "When answered" / "When it hands off" | 9 | [B] The same two words in both places | L |
| S10 | End | "Terminal node. When the runner reaches this node the run is marked complete. No config needed." The step also shows a Timing section that does nothing | 9 | [B] "The flow stops here." Hide Timing on End | H |
| S11 | Ask question | "Variable key (stored in flow_runs.vars; alphanumeric + underscore)" and "After capturing, advance to" | 9 | [B] "Save the answer as" with an example, and "Then" (like other steps) | H |
| S12 | Step ⋯ menu | "Set as entry" (code word) vs the "First step" pill | 9 | [B] "Make this the first step" | M |
| S13 | `flow-message-composer.spec.ts:33` | The e2e test reads a `code` element in the step panel that the redesign no longer prints | – | [A] Update the spec (System A runs the e2e) | M |
| C11 | Welcome menu (positions saved top to bottom) | Ports are now left/right but the saved cards stand in a column, so lines loop out to the right and back into the next card's left side | 8 | [B] Offer "Tidy up this flow?" once on a flow whose layout was never tidied, or route lines top-to-bottom for column layouts | M |
| C12 | Preview open, no step selected (light and dark) | "+ Add step" touches Preview's close ✕ | – | [B] The same shift as with a step panel: move "+" left of the Preview, or put it in the bottom toolbar | M |
| C13 | Keyboard: Tab on the canvas | Tab moves focus from card to card, but a focused card shows no ring at all (outline none, no shadow) | 1 | [B] `.react-flow__node:focus-visible .flow-studio-card` gets the same accent ring as a selected card | M |
| C14 | Header channel pill at 1440 | Only "⚠ Fix it" shows, which reads like the flow's own errors. It is the WhatsApp connection (it links to Settings) | 9 | [B] Show the channel glyph in the pill and "WhatsApp" from 1280 | M |

### Editor header and sheets (`header.tsx`, `version-bar.tsx`, flow settings, dry run)
| # | Where / state | Gap | ✓ | Fix | Sev |
|---|---|---|---|---|---|
| E1 | Status pill while the versions load | It flashes "Live (republish to pin)" (`pill.liveUnpinned`) before "Live v1" | 9 | [B] Show "Live" while loading. Drop "republish to pin" | H |
| E2 | Title with Saving… and the channel pill | The title cuts to "Welcome men…" (1440 dark, 320) | 7 | [B] Give the title the room first; Saving… becomes an icon under 1280 | M |
| E3 | Simple builder: the Preview button | It swaps the "What the customer sees" phone for a second phone (Preview / Restart preview). Two phones, one place | 5 | [B] Show one phone in the Simple builder. Preview becomes "Play from start" on that phone | M |
| E4 | Flow settings popover | The description is a one-line input, so long text scrolls sideways ("hem to shopping…"). No title and no close | 8 | [B] Use a 2-line textarea and add a header ("Flow settings" ✕) | M |
| E5 | Flow settings at 620 tall | 508px tall from top 50, which fits only just. One more field and it overflows | 2 | [B] Keep it under 480px, or let the body scroll with the header fixed | L |
| E6 | Dry run sheet | Square, full-height, edge to edge (the step panel is now a rounded floating sheet). There is both a contact search and a "No contact" select. Start uses a refresh icon. The empty text says "Pick a version" when one is already picked | 8 | [B] The same floating sheet as the step panel, one contact picker, a Play icon, "Start the dry run to see each step" | M |
| E7 | ⋯ menu | "Archive" here vs "Trash" in the list rail. "Save now" when everything autosaves | 9 | [B] Say "Move to Trash". Show "Save now" only while a save failed | L |
| E8 | Simple builder, Tag contact, while tag names load | The summary shows the raw tag id ("Add tag 2895d8ba…"). The fallback is in `shared.tsx:821` (`tagId.slice(0, 8)…`) | 9 | [B] Show "Add tag" with a shimmer until the names load | M |
| E9 | 320 | Three header rows (title, undo row, Live + Update row) take about 170px before the form | 7 | [B] Phone: one row (back, title, ⋯). Undo, test and status go into ⋯, and Update live becomes a bottom bar | M |

### Runs and logs (`/flows/:id/runs`, rule logs)
| # | Where / state | Gap | ✓ | Fix | Sev |
|---|---|---|---|---|---|
| R1 | Flow runs, an expanded run | Developer log: "node_entered", "message_sent", "reply_received" and the step keys ("shop_link", "reply_id=shop") | 9 | [B] Show the step names and plain events ("Sent Send buttons", "Customer tapped Shop new arrivals"). Step names come from the flow version | H |
| R2 | Flow runs list | An "at: ask_order" chip (raw step key) | 9 | [B] "Waiting at Ask question" | H |
| R3 | Flow runs vs rule logs | Two looks. Runs: big title, boxed list, grey status pills, the page scrolls, the My Automations tab is lit. Logs: soft rows with coloured pills, "Execution logs", no filters | 8 | [B] One runs page in the Inbox shell: soft rows, coloured pills, the filters from Runs, "Runs" as the word | M |

### Rule and sequence editors
| # | Where / state | Gap | ✓ | Fix | Sev |
|---|---|---|---|---|---|
| Q1 | Rule editor | A full-screen page with no app rail or header, unlike the flow editor. It saves by hand (Save button) while flows autosave | 8 | [B] The flow editor's shell (EditorSlot header). Autosave is a System A question (rules save a whole document) | M |
| Q2 | Rule editor | "…then they get (1) ⓘ", "Send Message" (title case), and big empty space under two cards | 9 | [B] "Then", "Send message", centre the column | L |
| Q3 | Sequence editor | A full-width amber channel bar (the flow editor now uses the small header pill) | 8 | [B] The compact `ChannelStatusBanner` in the page header | M |
| Q4 | Sequence editor vs list | The status says "Paused" in the editor and "Stopped" on the list card | 9 | [B] One word for both ("Paused") | M |
| Q5 | Sequence editor | "No template: skipped after 24 hours" is plain grey text on every message. A big title and a boxed table, and the whole page scrolls | 8 | [B] Make it an amber note with "Pick template". Soft rows as the lists | M |

### Instagram Quick automations (`instagram/quick-automations/page.tsx`)
| # | Where / state | Gap | ✓ | Fix | Sev |
|---|---|---|---|---|---|
| I1 | Opening any guided setup | Console MISSING_MESSAGE for `defaults.commentLinks.rewardTitle / rewardButton / thanks`. `openWizard` builds the defaults for all three setups with the opened setup's key | – | [B] Build only the opened setup's defaults (move `d()` calls inside each case) | M |
| I2 | Page | The old look: big title, grey boxed cards, "Guided setups" tight under the subtitle, a plain "Loading..." text, square Start buttons | 8 | [B] Inbox shell: soft cards, pill buttons, skeleton | M |
| I3 | Guided setup vs template | "Auto-DM links from comments" (guided) and "Auto-DM a link from comments" (template) sit on the same page with almost the same name | 9 | [B] Hide templates that a guided setup covers, or label the guided one "2-minute setup" | L |

### Dialogs and states
| # | Where / state | Gap | ✓ | Fix | Sev |
|---|---|---|---|---|---|
| D1 | New automation at 1062×620 | The AI banner takes room, so only one row of templates shows. The category rail scrolls too, with a thick grey scrollbar | 2, 3 | [B] Shrink the AI banner to one line in short windows and give the rail the slim scrollbar | M |
| D2 | New automation categories | "Keyword", "Keyword match", "New message received" and "First message" overlap as trigger groups | 9 | [B] Merge them into Keyword / First message / Any message | L |
| D3 | Lists at 768 | The channel pills show, but "Instagram" is cut off under the list/grid switch. "Any status" and "Any trigger" don't show at all at this width | 7 | [B] Let the filter row wrap to a second line under 1024, or put the pills in a "Channel" select | M |
| D4 | Dark, card switches (Off) | The off track is almost invisible on the dark card | 8 | [B] A lighter off track in dark (`bg-white/15`) | L |

### Re-check of the 2026-12-06 audit and earlier seed list
The 2026-12-06 [x] items were not re-checked one by one. L3, L6, D3 and K4 touch the same areas and are new or wider gaps. These earlier seed items are still open and appear above as: S1 (\_\_none\_\_), S2 (1 hours), S10 (Terminal node), S11 (flow_runs.vars, After capturing), S12 (Set as entry), I1 (Instagram strings), C2 (picker title), C6 (4 undo steps), C9 (help "?"), S13 (e2e spec), E2 (title cut).

### Totals
66 findings: **H 8** (C1, S1, S4, S10, S11, E1, R1, R2), **M 35**, **L 23**. Fixable on System B (UI only): 63. Needs System A: S4 (validator messages), S6 (path name in the message), S13 (e2e spec). Q1 rule autosave and L9 Trash retention are questions for System A. End-step removal is already listed above.
Suggested order: (1) the H copy fixes, which are small text and helper changes (S1, S10, S11, E1, R2, plus E8), then C1 placement and R1 run events; (2) one picker and one runs page (C2, R3); (3) lists and editors on the Inbox shell (L1–L6, Q1–Q5, I2); (4) narrow and short (E9, D1, D3, C8); (5) polish (L).

### Fix status (2026-12-07, System B, commits d6faab61, ae1abf62, 985139b3, 128230ef; local, not pushed)
**Done (29):** S1, S2, S3, S4, S5, S8, S9, S10, S11, S12, E1, E7, E8, R1, R2, C1, C3, C5, C10, C12, C13, C14, K1, K3, L8, L9, Q4, D4, I1.
**Partly done (7):**
- K4: no wrong "read-only" tooltip while the role loads, on every GatedButton. Still to do: the shimmer, and the rail that shows only All / Clashes while loading.
- L5: "Replies when nothing else does". Still to do: the channel name in the subtitle.
- Q2: "Then (n)", "Send message". Still to do: centring the column.
- S6: "Choose what happens next". Still to do [A]: the path name in the message.
- C2, E6, R3: wording only ("Search steps…", the dry-run empty text, "Runs" for rule logs). The merges are waiting for an OK.
**Open (30):** L1, L2, L3, L4, L6, B1, B2, B3, B4, C4, C6, C7, C8, C9, C11, S7, S13, E2, E3, E4, E5, E9, Q1, Q3, Q5, I2, I3, D1, D2, D3.
- S7 stays because `stage5-components.test.tsx` checks the inline note. The fix is to drop the duplicate at the top of the panel instead.

**Notes for System A**
- **S4:** done in the message files only (`Validation.flows.*`). The API's validation text changed as well. `unknownNodeType` still names the step type, because the AI generator's retry prompt reads it.
- **R1:** step names come from the flow's current draft, not the run's version. A step removed since then reads its key as words ("Ask order").
- **Tests edited, not run:**
  - `src/lib/flows/validate.test.ts`: two message matches.
  - `e2e/flows.spec.ts`: "Save the answer as".
  - `e2e/flow-builder-canvas.spec.ts`: "Search steps…".
- **Still waiting on System A:** S13 (`flow-message-composer.spec.ts`), L9 (the real Trash retention) and Q1 (rule autosave).

**Label changes made to match the rest of the app (veto any):**
- "Stopped" → "Paused" (list and editor).
- "Archive" → "Move to Trash"; the Archived pill → "In Trash".
- "Execution logs" → "Runs".
- If / else "true" / "false" → "Yes" / "No".
- "Set as entry" → "Make this the first step".

**Also found and fixed while checking**
- Every closed select in the app printed its raw value ("number", "all", "present"). `components/ui/select.tsx` now reads each item's label.
- The run detail page showed "Ended: completed" and send statuses as code.
- `flow-canvas.tsx` and `flow-preview.tsx` had type errors from earlier commits.

**Found, not fixed:** the If / else card summary reads "var.order_no exists" (developer text).

**Waiting for the user's OK:**
- Merges: C2 one picker, R3 one runs page, E3 one phone, E6 one contact picker, D2 trigger groups, I3 duplicate setups.
- Shell redesigns: Q1, E9, I2, C8, C11.
