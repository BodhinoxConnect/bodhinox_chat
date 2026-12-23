# Wave 45 results

Four batches: v3.0-a, v3.0-c, v3.0-g and v3.0-h. All are off by default. Nine additive migrations, `20270319100000` to `20270319400000`. They must finish before web and worker deploy: every inbound message insert names a new `messages` column, and reading the inbox settings names new columns, with the switches on or off.

## What each batch gives

- **v3.0-a, resolve and archive.** Resolving a chat can give it back to the bot: the pause ends and, where the AI answers that channel, the chat is unassigned. The resolve itself sends nothing; the bot answers from their next message on, and a sequence or waiting flow the pause was holding goes on. Resolving a single chat can also write one private AI summary note for the team. Agents can archive resolved chats, singly or in bulk; they show only under Archived and return when the customer writes again.
- **v3.0-c, holidays, hours and shifts.** Settings > Inbox gets holidays (single or yearly), separate hours for a WhatsApp number or a team, and members' shifts. The away reply, outside-hours routing rules and flows, a flow's Date answer, and the website chat's away state follow the holidays. The away reply can be written as a private note instead of being sent.
- **v3.0-g, message sound and default alerts.** Each member can turn on a short chime for new customer messages, with a volume. It is silent in quiet hours and for the chat open in that tab, and plays at most once every 3 seconds across tabs. Admins can save default alerts for members who join later.
- **v3.0-h, product questions and carousel.** When a customer uses "Message business" on a catalogue product, the chat shows the product above the message, or "Product not found". The team can send a carousel of 2 to 10 catalogue products from Send products.

## Switches

Each must be exactly `true`; unset means off.

| Switch | Where | What it does |
| --- | --- | --- |
| `RESOLVE_HANDBACK_ENABLED` | web | a resolved chat goes back to the bot |
| `RESOLVE_SUMMARY_ENABLED` | worker first, then web | AI summary note on a single resolve |
| `INBOX_ARCHIVE_ENABLED` | web | archive, and the Archived view |
| `WORKING_HOURS_V2_ENABLED` | worker first, then web | holidays, number and team hours, shifts, away note |
| `MESSAGE_SOUND_ENABLED` | web | message sound, default alerts for new members |
| `PRODUCT_INQUIRY_ENABLED` | worker first, then web | "Asked about this product" card |
| `PRODUCT_CAROUSEL_ENABLED` | web | the server accepts a product carousel |
| `NEXT_PUBLIC_PRODUCT_CAROUSEL_ENABLED` | web build variable, needs a redeploy | shows the Carousel tab |

## What the owner must do or decide

1. **Handback applies to every workspace at once** when switched on. The workspace setting starts on, it covers bulk resolves, and it switches AI replies back on where a flow or the AI had handed the chat to a person. Confirm this is wanted, and tell customers whose AI answers chats.
2. **Confirm two choices the plan does not specify:** AI summaries are off in each workspace until an admin turns them on, and bulk resolves never write summaries.
3. **Message sound:** check that the push (VAPID) keys are set on Railway web and worker (not checked in this build), and listen to the chime in a desktop browser and on a phone, also after locking the phone.
4. **Carousel:** send one real carousel from a test number to a current WhatsApp client before customers get it.
5. **Working hours:** when it is on for good, have a `holidays` entry added to `src/lib/settings/settings-index.ts` so the settings search finds the new cards.

## Known limits

- No screen of this wave was checked in a real browser; the sound was tested only with a fake audio device; the product card and carousel were not tried against live WhatsApp.
- **v3.0-a:** if saving a summary note fails after the AI answered, a retry (at most two) asks the AI again; the workspace is not charged twice, but the platform's AI key is. Resolving, reopening and resolving again queues a new summary each time, limited by the 120 per minute route limit and the workspace AI budget. `summary_queued` can be true with no note later (too few messages, or no AI quota left). Resolves by a flow, auto-resolve, the data gateway or the phone apps only close the chat. A chat archived first and marked as spam later shows in Spam, and returns to Archived when taken out. The cross-tenant route test covers only unarchive; archiving another workspace's chat is tested at library level.
- **v3.0-c:** shifts are stored but routing does not use them yet. The website chat follows workspace hours and holidays only. A private away note may show in an open chat only after a reload. Inbox cards still resend the time zone, week and away text as they were when loaded, as before this wave.
- **v3.0-g:** new-member defaults apply at the member's first dashboard load, so alerts raised between joining and that load use the built-in defaults, email included. A second tab on another page still chimes for a chat open in the first. Other browsers and devices pick up a changed sound choice at their next page load. A tab nobody has clicked in stays silent.
- **v3.0-h:** product questions that arrived before the worker switch was on show no card. The carousel is not available in flows or AI replies, and Meta's `catalog_id` is not stored.

## Fixed after the review

- Turning `WORKING_HOURS_V2_ENABLED` off during a closed period no longer sends a second away reply.
- A chat handed back on resolve still counts as resolved by the member who held it, in every per-member and per-team figure.
- The texts about the handback now say that a sequence or waiting flow goes on.
- An archived chat a member had snoozed shows in their Archived view.
- Saved quiet hours reach the member's other open tabs, so those stay silent too.
- One message no longer chimes in two tabs at once (Web Lock).

Left as it was before this wave: a **spam** chat a member had snoozed is in none of that member's views until the snooze ends.

## Fixed while combining the batches

The new "After a chat is resolved" card (v3.0-a) would have sent the away reply choice (v3.0-c) back with its own save, and could have undone a private-note choice changed at the same moment. It now leaves that setting out, as the other Inbox cards do.
