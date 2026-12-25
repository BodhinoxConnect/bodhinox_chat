# Settings clean-up plan

## A. Save buttons (where each moves)

| Page | Now | After |
|---|---|---|
| Inbox (working hours) | One filled Save floats between cards and saves 4 cards | Outline Save at the bottom of the first reply / auto-resolve card |
| Inbox (Reply time) | "Save target" sits at the top of the card | Outline Save under the field. Hint becomes "From 1 to 1440." |
| Inbox (Automations after reply) | Save at the top of the card | Outline Save under "Resume automations" |
| Khaga AI | Two filled Saves at the top of their cards ("Save cap", Instagram goals) | Outline "Save" at the bottom of each card |
| Leads & currency | Filled Save floats under the card | Save becomes the last row of the card (it stays the only filled button) |
| Plan (billing profile) | Filled Save at the top of the card | Outline Save under the last field |
| Plan (plans and add-ons) | Every plan and "Buy" button is filled | All outline. Pay stays filled only when a payment is overdue |
| Integrations (Razorpay, Shiprocket, Delhivery, Shipway, WooCommerce, Shopify, Shopify rules) | Connect/Save sits at the top of each card | Outline button under the last field of each card |
| Conversion events | Filled rename Save inside the row | Outline Save |
| Shared save bar (Profile, General, Notifications) | "Save changes" / "Discard" | "Save" / "Cancel". The leave prompt says "Leave without saving" |
| Needs review | Filled "Was sent" on every row | Outline |
| Notifications | Filled "Turn on" | Outline |
| Privacy (support access) | Filled Approve and red Revoke | Both outline (Revoke in red text) |
| Instagram | Two filled buttons (Connect another account, Continue with Facebook) | Facebook buttons become outline |

## B. Labels to change

| Page | Now | After |
|---|---|---|
| General | Title "Workspace" + subtitle | "General", no subtitle (needs OK) |
| Notifications | Title "Notification preferences" | "Notifications" (needs OK) |
| All channels | Title "Channels" | "All channels" (needs OK) |
| WhatsApp | Title "WhatsApp connection" | "WhatsApp". Description: "Your WhatsApp Business numbers and their settings." (needs OK) |
| API & webhooks | Two big titles, "API keys" and "Webhooks" | One title, "API & webhooks". The other two become card titles (needs OK) |
| Inbox | Rail item "Inbox" inside the group "Inbox" | "Inbox rules" (needs OK) |
| Khaga AI | No page title. Card title "Khaga AI assistant" with a sparkle icon | Page title "Khaga AI", card title "Features" |
| Instagram | No page title. Small "@ Instagram" card title | Page title "Instagram" with its logo. Card title "Accounts" |
| Inbox | "First reply target (minutes)" (sounds like "Reply target") | "Alert if no first reply after (minutes)" (needs OK) |
| Login & security | "You will stay signed in after changing it" (wrong: you get signed out) | "You'll be asked to sign in again after changing it." |
| Login & security | "Authenticator or recovery code (if enabled)", shown to everyone | "Two-step code", shown only when two-step verification is on |
| WhatsApp | Red "Not Connected" banner while the number shows Connected | Amber "Connection check failed". It points to "Add number", not "Connect WhatsApp" |
| WhatsApp | Number button "Show" / "Showing" | "View" / check icon + "Viewing" |
| WhatsApp | "Attachment Storage" + two long hints | "Attachments" + one short hint |
| Plan | "Current plan: Enterprise" with an empty space beside it | Row "Plan", with "Enterprise" on the right. Remove "under Billing below" |
| Leads & currency | "Currency" shown 3 times, 5-line hint | One row "Default currency": "Used for new leads and totals. Existing leads keep their currency." |
| General | Link and time zone hints of 3-4 lines | "Changing it breaks the old link" / "Used for every date and time in this workspace" |
| Media library | "8 files in the library (7.6 MB)" | "8 files" |
| Fields & tags | Long custom fields hint | "Extra details on every contact, like ZIP code or lead source. Use them in flows." |
| Fields & tags | Page info says "Two ways…" (there are three) | Remove it, or say "Tags, custom fields and workspace attributes" |
| API & webhooks | "Delete" on a key that is only revoked | "Revoke", in a "..." menu |
| Ads | Row title is a full sentence | "Report lead stages" + a short hint |
| Integrations (Razorpay, Zoom, Sheets, Shopify rules) | First row repeats the card title | "Status" / "Send this message" |
| All channels | Every row says "Disconnect … before turning it off" | Neutral hint, or no hint |
| Appearance | Accent taglines are design notes ("B2B-SaaS blue…") | Removed. Name and colour only |
| Quick replies | "Quick reply created." / "Create one…" | "Quick reply added." / "Add one to reuse it in chats." |
| Audit log | Raw ID line under each entry | Second line only when there are real details |

## C. Things to remove

| Page | What | Why |
|---|---|---|
| Notifications, Appearance, All channels, Inbox, Plan, General | "Soon" groups with greyed-out buttons | They do nothing and nearly double the page length (needs OK) |
| WhatsApp, Instagram | "Soon" rows for features that already work (Default reply, Opt-out, Conversation starters) | Duplicate text |
| Inbox | Holiday dates and Customer rating preview cards | They look real but save nothing (needs OK) |
| Plan | Preview price table (no checkout) | Plans shown twice (needs OK) |
| Integrations | "Coming soon" preview section | Buttons only show an error (needs OK) |
| Integrations | Top tile grid (at least Meta ads, Webhooks, API keys tiles) | Repeats the cards below and the left menu (needs OK) |
| Appearance | "Install the app" preview card | Not about appearance (needs OK) |
| Profile | 6 greyed-out "preview" languages | Can't be picked (needs OK) |
| Delhivery, Shipway | "Not tested live" badge | Developer wording. Use "Beta" or hide it once connected (needs OK) |
| Profile | Email line in the header. "User" badge | Duplicate text. Show the workspace role instead |
| Profile | "Account details" card with one row | Move User ID into the main card |
| Team members | "6 members" under the "Members 6" tab | Duplicate text |
| Team members | Second "Add member" button in the empty invites list | Duplicate button |
| Media library | Card title repeating "Media library" | Duplicate text |
| Fields & tags | "Admin" badge on Custom fields | Clutter |
| Inbox | "Working hours and away message" heading over a one-row card | Duplicate heading |
| Privacy | Long export text when export is not available | Shown only when export works, as one line |
| Settings group titles | Decorative icons (key, log-out, truck, video, bag, card, sheet, megaphone, @, sparkle) | Match the rest of Settings |
| Integrations | Extra big "Payments" and "WooCommerce" page titles in the middle of the page | Page already has one title |

## D. Layout fixes

- Team members: put the page title (with Add member) above the tabs, so it shows on every tab.
- General: move Leave and Delete workspace into their own last card, at the bottom.
- Login & security: two-step verification becomes a normal row right after Password, with a "Manage" button, and is translated.
- Login & security: show the owner-only "Send test" email check as a normal row.
- WhatsApp: move "Verify with Meta" into the Registration cell so names and IDs are no longer cut off. Drop the repeated status.
- Instagram: put the handle and badge on one line, move the "..." menu to the right, and show the expiry line only when it matters.
- Appearance: drop the "Active" badge and fix the empty column under Mode. Tile size stays.
- Conversion events: put the add form and the list inside one card with an outline "Add event".
- Fields & tags: all three cards use the same small "Add" button at the top. Attribute delete moves into a "..." menu.
- Needs review: use the same card and row style as other pages.
- Inbox: the jump links cover every section, in page order.
- Overview: group pages the same way the left menu does, with the WhatsApp and Instagram logos.
- Ads: normal spacing under the page title.
- Every page: page descriptions always sit behind the (i), never as a grey subtitle.

## E. Needs your OK

1. Remove all "Soon" groups (Notifications, Appearance, All channels, Inbox, Plan, General, including "Clone workspace" and "Create workspace template").
2. Remove the preview cards: Holiday dates, Customer rating, the Plan price table, Integrations "Coming soon" and Appearance "Install the app".
3. Make each page title match its menu name: General, Notifications, All channels, WhatsApp, API & webhooks.
4. Rename the Inbox menu item to "Inbox rules".
5. Rename "First reply target" to "Alert if no first reply after (minutes)".
6. Keep working hours on one page only (General or Inbox), with a link from the other.
7. Merge the two sign-out cards on Login & security into one.
8. Move the owner's "Send verification test" from Login & security to General or Integrations.
9. Move "Add another workspace" off Privacy & access.
10. Merge the two browser notification cards into one, and say "contact" instead of "customer".
11. Remove the greyed-out preview languages from Profile.
12. Turn the Appearance tiles into a row card (tile size kept).
13. Show the subscription status inside the Plan row and remove the second plan title.
14. WhatsApp "Not registered": move the reason under the Registration pill and fold the checklist into Details.
15. Remove or shrink the Integrations tile grid (at least drop Meta ads, Webhooks and API keys).
16. Replace the "Not tested live" badge with "Beta", or show it only before connecting.
