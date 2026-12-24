# Every screen: audit and polish plan

Started 24 December 2026 on `ui/overhaul-shell-cleanup`. Settings, Ads, Leads, Orders and Products are checked in other sessions.

A screen line is ticked once it was seen working at 1024px, at 320px and in dark mode, with its problems fixed. A pop-up line is ticked once it was opened at 1024px; only some were also opened at 320px or in dark mode. Lines without a tick say why. Problems found are written beside the line.

## Shell: top bar, side list, search, profile menu, notifications

- [x] `/notifications`
- [x] `/workspaces`

Pop-ups:

- [x] account-menu (menu)
- [x] page-search (dialog)
- [x] section-tabs (menu)
- [x] notifications-panel (popover)
- [x] create-workspace (dialog)
- [ ] ios-install-sheet (sheet): not opened: only shows on an iPhone.

## Home

- [x] `/dashboard`

Pop-ups:

- [x] setup-guide (sheet)

## Inbox

- [x] `/inbox`: Left: two look-alike search icons in the top bar at 1024px; blue focus ring on the + button shows only at its corners.
- [ ] `/inbox/open`: only its "could not be opened" state was seen, at 1024px light.
- [x] `/inbox/calls`
- [ ] `/inbox/calls/permissions`: fixed two back buttons on phones; seen at 320px light and 1024px dark, not 1024px light.

Pop-ups:

- [x] ai-translate (menu)
- [x] ai-thread-banner (menu): opened in round 2 at 320px, light and dark.
- [x] bot-pause-control (menu)
- [x] composer-extras (popover)
- [x] consent (menu)
- [x] conversation-list (5 menus): Fixed: filter names were cut.
- [x] follow-up-bar (2 dialogs): Reminders and Schedule send opened, nothing saved.
- [x] inbox-filter-picker (popover)
- [x] inbox-view (dialog)
- [x] instagram-template-picker (dialog)
- [ ] lead-stage-section (menu): the contact panel was opened, but its Lead part was not unfolded.
- [x] location-dialog (dialog)
- [x] media-picker (dialog): Opened from the store editor, not from a chat.
- [ ] media-lightbox (dialog): not reached: no photo or video in the chats opened.
- [x] message-actions (popover)
- [x] message-composer (dialog, 2 menus): round 2 opened every window in its More menu at 320px.
- [x] message-thread (dialog, 3 menus): round 2 opened both Block windows (closed with Cancel).
- [x] new-message-dialog (dialog)
- [ ] ticket-preview (menu): not reached: the ticket part did not show in the contact panel.
- [x] quick-reply-picker (dialog)
- [x] rail-create-dialog (dialog)
- [x] saved-filters-menu (2 dialogs, menu)
- [ ] inbox-search (menu): only the search box was opened, not its menu.
- [x] send-form-dialog (dialog)
- [x] send-payment-link-dialog (dialog)
- [x] send-storefront-link-dialog (dialog)
- [ ] session-rail (menu): not reached: its menu did not show in the chats opened.
- [ ] spam-banner (dialog): not opened: it needs a chat marked as spam, which would change the data.
- [x] template-picker (dialog)
- [ ] permission-dialog (dialog): not opened: it asks a real customer for permission to call.
- [ ] send-to-menu (popover): cannot be opened without a live call.

## Contacts

- [x] `/contacts`: Fixed: filter names were cut. Left: page buttons take two rows at 320px, search hint is cut.
- [x] `/contacts/[id]`
- [x] `/contacts/segments`
- [x] `/contacts/lists`
- [x] `/contacts/tags`
- [x] `/contacts/fields`
- [x] `/contacts/companies`
- [x] `/contacts/duplicates`: Fixed: two back buttons on phones.
- [x] `/contacts/calls`: Fixed: names were cut, two back buttons on phones.

Pop-ups:

- [x] contact-form (dialog)
- [x] contact-profile (2 menus)
- [x] custom-fields-tab (dialog)
- [x] import-modal (dialog)
- [ ] link-identity-dialog (dialog): not opened: needs a contact with a second identity.
- [x] manage-rows (menu)
- [x] new-list-dialog (dialog)
- [ ] profile-section (dialog): not opened; the small windows on Segments and Custom fields use the same part.
- [x] segment-builder-dialog (sheet)

## Broadcasts, templates and forms

- [x] `/broadcasts`
- [x] `/broadcasts/new`
- [x] `/broadcasts/[id]`: Fixed: extra dots on phones.
- [x] `/templates`
- [x] `/forms`
- [x] `/forms/[id]`: Fixed: name on its own row, second back arrow gone on phones, "No responses yet" said once.
- [x] `/forms/web`: Fixed: list was wider than a phone screen.
- [x] `/forms/web/[id]`: Left: second back arrow on phones, because it goes to a different place.

Pop-ups:

- [x] api-campaign-dialog (dialog)
- [ ] broadcast-actions (2 dialogs, menu): menu and Delete window opened; its other confirm window was not.
- [x] campaign-ui (menu)
- [x] combined-report-dialog (dialog)
- [x] new-broadcast-menu (menu)
- [x] campaign-preview (dialog): The link and QR code window opened, nothing copied or saved.
- [ ] step4-schedule-send (dialog): not opened: it is the last step before sending.
- [x] template-ai-dialog (dialog)
- [x] template-editor-dialog (dialog): Left: the long form scrolls inside the window.
- [x] template-language-select (popover): Fixed: long language names were cut.
- [x] template-library-dialog (dialog)
- [x] question-list (menu)

## Automation, flows and builder

- [x] `/automation`: Fixed: Add automation opens on the picked channel.
- [x] `/automation/basic`
- [x] `/automation/keywords`
- [x] `/automation/sequences`: Left: the button says Add automation, its window says Add sequence.
- [x] `/automation/rules`: Left: the button says Add automation, its window says Add rule.
- [x] `/automation/health`
- [x] `/automations/new`
- [x] `/automations/[id]/edit`: Fixed: name on its own row on phones.
- [x] `/automations/[id]/logs`: Fixed: two back buttons on phones.
- [x] `/flows/[id]`
- [x] `/flows/[id]/runs`: Fixed: status words were nearly invisible in light mode, squashed back arrow and stray dots on phones, wrong hint on the empty list. Left: second back arrow on phones, because it goes to a different place.
- [x] `/flows/[id]/runs/[runId]`: Fixed: same status colours and back arrow; "Completed" was said twice; the note about "Unknown" shows only when there is a list.
- [x] `/whatsapp/sequences/[id]`: Fixed: two back buttons on phones, button says Add message.
- [x] `/instagram/sequences/[id]`: Same page as WhatsApp sequences.

Pop-ups:

- [x] automation-basics (dialog): opened in round 2 at 320px.
- [x] copy-to-flow-dialog (dialog)
- [x] why-failing-sheet (sheet)
- [x] keyword-list (dialog)
- [x] new-automation-dialog (dialog)
- [x] rename-dialog (dialog)
- [x] rules-moving-banner (dialog)
- [x] automation-builder (popover, menu): Add step opened.
- [ ] ai-generate-dialog (dialog): not opened: writing a flow with AI spends AI messages.
- [x] dry-run-panel (sheet)
- [x] flow-builder (2 menus): Fixed: the simple builder said When twice; its trigger name was cut. Menus and five step forms opened.
- [x] flow-canvas (dialog, popover, menu): Fixed: the trigger panel said the trigger three times. Add step, details and canvas help opened.
- [ ] flow-list (3 dialogs, popover, 3 menus): menus, Delete and Rename opened; not its third window.
- [ ] actions-form (dialog): the Actions step was opened, not its window.
- [x] fields (popover)
- [ ] message-bubble (menu): reactions opened; its menu was not.
- [ ] question-forms (popover): the Ask question step was opened, not its own small list.
- [x] variable-picker (popover): Fixed: plain names instead of raw code that was cut off.
- [ ] header (2 dialogs, sheet, menu): Dry run, Test mode, Flow settings, Why is this failing and Move to Deleted opened; Delete forever did not open.
- [ ] trigger-stack (dialog): could not be opened: the demo flow shows no Add trigger button.
- [ ] version-bar (dialog, sheet, menu): versions list opened; its confirm window was not.
- [x] sequence-editor (2 sheets, menu): Fixed: Rename is a small window.
- [x] sequence-list (sheet)
- [x] whatsapp-step (sheet)

## Instagram tools

- [x] `/instagram/home`: Left: arrows after "Set up".
- [x] `/instagram/basics`: Opens Automation, Always-on replies.
- [x] `/instagram/comments`
- [x] `/instagram/conversation-starters`
- [x] `/instagram/default-reply`
- [x] `/instagram/growth-tools`
- [x] `/instagram/insights`: Left: filters take two rows at 1024px; "By post" repeats the picker.
- [x] `/instagram/link-page`
- [x] `/instagram/menu`: Fixed: its note is now its own.
- [x] `/instagram/quick-automations`: Opens the Add automation window.
- [x] `/instagram/ref-links`
- [x] `/instagram/subscription`: Left: info icon sits far right at 320px.

Pop-ups:

- [ ] comment-catchup-dialog (dialog): not opened: the button was not on the page in the demo.
- [x] comment-rules-editor (sheet, menu)
- [x] guided-setup-sheet (sheet)

## Khaga AI

- [x] `/agents`: Left: phone tabs are black, Automation uses white ones; header buttons take a second row on phones.

Pop-ups:

- [x] agent-dialog (sheet)
- [x] agents-panel (menu)
- [x] knowledge-panel (2 menus)
- [x] source-dialogs (dialog, sheet)
- [x] quality-panel (dialog)
- [ ] ai-activity (dialog): not opened: the demo has no activity in the period shown.

## Help and support

- [x] `/support`: Left: plain browser list for the area (an end-to-end test uses it).
- [x] `side panel: Khaga Support`: round 2 opened it at 320px, light and dark.

Pop-ups:

- [x] support-center (2 sheets): Ask a question opened, not sent.

## Store builder and store screens

- [x] `/commerce/store`
- [x] `/commerce/store/editor`: Left: "Featured colle..." is cut at 320px. Publish was never pressed.
- [x] `/commerce/store/files`
- [x] `/commerce/store/posts`
- [x] `/commerce/settings`: Goes to Settings, which another session checked.

Pop-ups:

- [x] builder-ai-change (dialog)
- [x] builder-block-menu (menu): Block menu opened.
- [x] builder-board (dialog, 2 menus)
- [x] builder-canvas-menu (dialog, menu): The same menu was opened by right-clicking a section in the list, not on the picture of the shop.
- [ ] builder-create (dialog): only the Add page menu was opened; this window makes a real product or collection.
- [x] builder-drafts (dialog, menu)
- [ ] builder-example (popover): not reached: it shows only on the product page design.
- [x] builder-fields (popover)
- [x] builder-find (dialog)
- [x] builder-inspector (2 menus)
- [x] builder-panels (menu)
- [x] builder-shortcuts (dialog)
- [x] builder-writer (dialog)
- [x] redirects-card (sheet)
- [x] store-current-theme (dialog): Large preview opened.
- [x] store-dialogs (dialog)
- [ ] theme-editor (2 menus): theme settings opened; its two menus were not.
- [x] theme-gallery (dialog)
- [ ] files-library (dialog): not opened here; the same library was opened from the store editor.
- [ ] store-settings-panel (dialog): belongs to Settings, which another session handled.

## Sign-in and onboarding

- [x] `/login`
- [x] `/signup`
- [x] `/forgot-password`
- [x] `/reset-password`
- [x] `/verify-email`
- [ ] `/mfa`: seen at 1024px and 320px in light only, without a real code request.
- [x] `/device-approval`
- [ ] `/join/[token]`: only a wrong link was seen, at 320px light.

## Analytics and reports (in nobody's list, so taken here last)

- [x] `/analytics`
- [x] `/analytics/custom`
- [x] `/analytics/conversations`: Left: the tab says Overview on this sub-page.
- [x] `/analytics/campaigns`: Left: the tab says Overview on this sub-page.
- [x] `/analytics/team`: Left: the tab says Overview on this sub-page.
- [x] `/analytics/calls`: Left: the tab says Overview on this sub-page.
- [x] `/analytics/failures`: Left: the tab says Overview on this sub-page.
- [x] `/analytics/message-log`: Left: the tab says Overview on this sub-page.
- [x] `/analytics/webchat`: Left: the tab says Overview on this sub-page.
- [x] `/reports`: Fixed: description was said twice; second part is now "Download a report".

Pop-ups:

- [x] board-menu (menu)
- [x] bookmarks (menu)
- [x] card-editor (dialog)
- [x] card-view (menu)
- [x] dashboard-page (menu)
- [x] filter-picker (popover)
- [x] focus-view (dialog)
- [x] kind-menu (menu)
- [ ] mark-menu (menu): not opened: it belongs to charts on a custom dashboard.
- [x] note-editor (dialog)
- [x] analytics-header (popover)
- [x] bucket-sheet (sheet)
- [x] campaigns-tab (dialog)
- [x] message-log-tab (dialog)
- [x] point-sheet (sheet): Opened from a label row.
- [x] team-tab (dialog)
- [ ] saved-reports (dialog, 2 sheets, 2 menus): Build report and its lists opened; saved report windows were not.
- [x] template-analytics-dialog (dialog)

## Not covered, and why

- Platform admin (`/platform/...`): staff-only pages, not part of the customer app's areas in this task.
- Marketing, legal and status pages: public website, not app screens.
- Public shop, booking, web form and chat widget pages: customer-facing; the shop's checkout files and the demo shop are off limits.

## Left on purpose, for a later choice

- Phone top bar shortens "Campaigns" and "Automation" at 320px, because the round back button and icons share the row.
- "color" and "colour", "shop" and "store" are mixed across the app.
- Two settings labels still say New: website chat and incoming links.
- Round 1 opened windows at 1024px in light mode. Round 2 opened about 100 windows, menus and lists again at 320px, in light and dark; windows named in neither round's notes were not opened again on a phone.

## Round 2 (second full round, 24 December 2026)

Checked: Hallmark's slop check on every file changed in round 1; about 41 screens at 320px and 56 at 1024px, in light and dark; the windows and menus above at 320px. Sign in, create account, reset password and an expired reset link were looked at again at 320px in light mode, signed out.

Fixed:

- Faint counts, call lengths, badges and letter counters darkened; faint tag names (about 2 to 1 contrast) now readable in light and dark.
- Words no longer cut: notification titles, Instagram account defaults and time saved, Inbox filter choices on a phone, the small tiles in both chat menus ("Unread", "Remind", "Booking").
- "Top automations" and "Why they failed" give names more room; the longest still end in "..." with the full name on hover.
- The spend condition in segments is typed and shown as normal money in the shop's own currency, including ones without decimals such as yen. Saved segments keep the same meaning.
- The Ice breakers window no longer says its name and explanation twice.
- Call history on the narrowest phones shows the whole call result instead of a cut number name; the choices in "Add keyword" are no longer cut.
- "Interactive message" no longer opens with a red error before anything is typed.
- Bigger remove buttons on keywords and a bigger tap area on "Fix it".
- Leftover arrow and dash decorations removed; empty lists say what to add first.

Second look: the changed Inbox menus, filter, message window, tags, segment money box, Instagram home, notifications and Top automations were seen again after the change. The slop check was run again on all round 2 files. What it still reports is the settled look or a false alarm: reduced motion is handled once for the whole app in `studio.css`.

## Choices made for you

- White words on the blue and red buttons stay as they are (contrast 3.0 to 3.6). It is the theme's own colour; changing it changes every screen.
- One-line list descriptions and long chart names may still end in "...". Two lines everywhere would make the lists much longer.
- The phone top bar still shortens "Campaigns" and "Automation" at 320px.
- A button that repeats its window's title ("Add keyword" opens "Add keyword") stays: it confirms the right window opened.
- "The store" and "Message" appear twice in two builder windows: once as the field's name or value, once in the preview. Kept.
- One-line keyword rows still cut the automation's name on phones; the row opens the automation.
- Hallmark's own look (its fonts, colours and stamp) was not used; only its checks were.

## Changed parts that also show on other screens

- The interactive message builder (also used by quick replies in Settings), the "WhatsApp needs attention" banner, the Inbox filter picker (also used in Contacts).

## Changed, not opened again afterwards

- Remove buttons on keyword and product chips inside the flow builder, the sending audience's tag buttons in a campaign, the automation log line, tag colours in Edit contact and Import contacts. Type check, lint and tests pass on them.

## Found, not changed (another session's files)

- Send products window (`src/components/commerce/catalog/send-product-dialog.tsx`) at 320px: its three tabs are cut to "One ...", "Prod...", "Catal...", its headings are in capitals and product names are cut.
- Instagram subscription settings: small information text.
- Add appointment window at 320px: "Shared calendar" is cut.
