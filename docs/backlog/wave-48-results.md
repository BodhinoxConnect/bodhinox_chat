# Wave 48 results

Three batches: v3.1-b, v3.1-c and v3.1-e. All are off by default. Seven additive migrations, `20270322100000` to `20270322200300`. They must finish before web deploys: the contact lists screen reads a new column with the switches on or off.

## What each batch gives

- **v3.1-b, audience tools.** A CSV import can put everyone in the file into an existing or new list. A saved segment can be frozen as a list named with the date, which no longer changes; above 5,000 people the copy runs in the background. Segments, campaigns and flows can pick people who tapped a certain button on a campaign, or chose a certain answer in a WhatsApp form.
- **v3.1-c, tidy campaign list.** Campaigns can carry labels, and the Broadcasts list can be filtered by one. Drafts and finished or cancelled campaigns can be archived and brought back. Archiving never stops or starts a send, and is refused while a campaign is scheduled, sending or paused, or while a message's outcome is unknown. The order count on a campaign opens the orders behind it.
- **v3.1-e, AI help for templates.** Admins get Rewrite, Shorter and Longer for the body (with Undo), and a suggested category with a one-line reason. A free check lists what Meta is likely to reject and asks once before Submit. AI text only lands in the editor; nothing is saved, submitted or sent by itself.

## Switches

Each must be exactly `true`; unset means off.

| Switch | Where | What it does |
| --- | --- | --- |
| `AUDIENCE_TOOLS_ENABLED` | worker first, then web, after both run this release | import into a list, freeze a segment, the two new conditions |
| `CAMPAIGN_ORGANISE_ENABLED` | web | labels, archive, the orders list |
| `TEMPLATE_AI_TOOLS_ENABLED` | web | AI help and the structure check in the template editor |

## Live at merge, without a switch

- The deploy builds the index `messages_button_reply_idx` on the messages table with CREATE INDEX CONCURRENTLY. Messages keep flowing, but the migration step takes longer than usual.
- `contact_lists.freeze_state`, `broadcasts.archived_at`, the empty table `broadcast_labels` and a trigger that acts only on archived campaigns. There are no archived campaigns until the switch has been on.
- `GET /api/lists` also returns `freeze_state` (always empty), and the contact import answer also has `listed` (always 0).
- The Broadcasts pages make one extra request per page load, which answers 404. Opening the template editor makes one that answers `enabled: false`.
- The worker knows the new job `audience.freeze_segment`; nothing queues it while the switch is off.

## What the owner must do or decide

1. **Audience tools:** set the switch only when web and worker both show SUCCESS on this release, worker first. Then follow the check in `docs/deployment/railway.md`, "Audience tools".
2. **Tidy campaign list:** look at the label chips, the label filter at phone width and the orders window in a browser before the switch. Nobody has checked them visually yet.
3. **AI help for templates:** try it once with a real AI key after turning it on; it was tested only with the AI provider faked. Two numbers differ from the master plan: the output limit is 8,192 tokens (plan: 1,500) and the variable check warns below 1.5 words per variable (plan: 3).

## Known limits

- **v3.1-b:** a list that is still being copied, or whose copy failed, cannot be used yet. The list pickers leave it out and its members cannot be changed. A campaign, preview, freeze or new segment that names it is refused; a saved segment with "not in" that list matches nobody, and a flow gets no answer for the segment. A scheduled send that starts before the copy is done is refused too, not delayed.
- **v3.1-b:** a segment that grows between the size check and the copy can copy slightly more than 5,000 people in the request. An import into a new list that adds nobody leaves the empty list, with a warning. If the background queue is over 30 minutes behind, a waiting list shows as failed until its job fills it. A copy running longer than the 90-second job lease was not tested, and the screens were not checked in a browser.
- **v3.1-c:** a send left open by a crashed worker blocks archiving until an admin settles it in Settings > Needs review. An API campaign archived between batches comes back to the list with its next batch; the screen does not say so. If a campaign is cancelled and archived just before the worker records a send already started, a later unknown outcome leaves it archived, but it still shows in Needs review. The orders window shows the newest 1,000 orders. Audience pickers, the combined report, the wizard and the public API still list archived campaigns.
- **v3.1-e:** a rewrite that drops or changes a web address or an @name is refused, and that try is still charged. Suggest category sends the header, body, footer and button texts to the AI provider as written. How the editor applies a rewrite, Undo, the locks during a rewrite and the "Use this" button have no automated test. The words-per-variable limit is our own estimate, because Meta publishes none; it only warns.
- **Languages:** the new texts exist in English, Spanish, Korean, Portuguese and Hindi. The other 12 languages show them in English.

## Combining the batches

Conflicts were only in lists both sides added to (job types and lanes, imports on the campaign page, the Prisma schema, a contract test, checksums, docs); both sides were kept. No SQL function or check is redefined, and no migration was renamed. The new freeze route was missing from the cross-tenant route test; it was added and passes.
