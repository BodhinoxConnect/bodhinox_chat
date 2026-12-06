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
- [x] Uppercase labels dropped across the builder, step forms, trigger picker and variable picker (entry badges are soft pills)
- [x] Every step editor and the variable picker: soft grey fields through one scoped rule (.soft-fields in studio.css on the side panel, the Simple builder column and the form popovers; invalid fields keep the red edge, focus keeps the blue edge); issue and warning notes as soft tinted cards; Timing as a soft disclosure; form groups rounded-xl with a lighter edge. Checked: Send buttons, Ask question, Tag contact, Handoff, the trigger editor, light and dark; fields inside a grey group (Timing, action and goal items) are white so they stay visible. AI, delay, randomizer, actions, commerce and integration editors were not opened (no demo flow uses them) and are covered by the shared rule only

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
- Automation list: `[data-testid=view-toggle]` (List view / Grid view radios, `wacrm:automation:view` in localStorage); new strings AutomationList.viewLabel, listView, gridView in all four locales. Basic: each basic is a grid card with an `h2` title and Edit / Open are the secondary button
- Tests that may need new selectors: Basic shows one channel at a time (rail / pills) instead of the accordion, and its rows are `li[data-basic]`; the `channel-filter` chips are hidden from 1280px (the rail has the channels); Trash moved to the rail; the folder chips became the rail; `header.test.tsx` covers where the tabs sit
- A draft "Default reply" WhatsApp flow (8bde5389…) was created by mistake during the audit on System B's local database only
