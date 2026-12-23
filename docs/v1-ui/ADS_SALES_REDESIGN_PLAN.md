# Ads, Leads, Orders, Products: redesign plan (2026-12-24)

## Ads: found by checking every screen
- [x] Agent: "who should see it" opens People and budget first and is shown there (it went only into the brief)
- [x] Add ad starts empty after an ad was made, and after an agent ad
- [x] A new question from the Ads view does not reuse the last offer, people, website
- [x] A question asked while Khaga writes is not dropped silently
- [x] Made in Bodhinox: no all-ads performance or pickers that do nothing there
- [x] Made in Bodhinox: not "in review" for ever
- [x] Cost per lead and per conversation: not all spend divided by one result
- [x] Agent on a phone: long text does not push the page sideways
- [x] Agent on desktop: the brief stays in view beside the cards
- [x] Agent names the ad account its pictures belong to
- [x] A failed ad gets a plain reason and a way to try again
- [x] Last sync is said where the numbers are
- [x] Focus stays on the card after a picture is added
- [x] Instagram ads never send a hidden description


Campaigns, Results, Rules, Conversions: being fixed in a second pass.

### Needs server work (System A)
- Results counts only chats and leads: sales and traffic campaigns look like they got nothing (`getAdsOverview` must also return purchases and use the Ads list's rule).
- Rules: a "cost per result" pause rule can match every website-traffic ad, because link clicks are never results (`src/lib/meta-ads/rules.ts`). Urgent: it pauses live ads.
- Campaigns "30 days" includes today, Ads and Results end yesterday (`src/lib/meta-ads/manage.ts`).
- Campaigns returns one currency for all accounts (`manage.ts`): wrong when accounts bill differently.
- Cost per lead and per conversation need the spend of the ads bought for that result; the two lines are gone until then.
- "Made in Bodhinox" shows "Sent to Meta": Meta's live status is not in that list's data.

## Screens and pop-ups to redesign
### Leads
- [ ] Board (toolbar, summary, stage columns, cards, card menu)
- [ ] Lead window (new, open, won, lost, notes, tasks, payment link)
- [ ] Pipeline settings; new pipeline; delete lead; CSV window; mark as lost
- [ ] Quotes; Appointments; Tasks
### Orders
- [ ] Orders list, filters, bulk bar, row menu, attention banner; Returns; Quotes
- [ ] Order page: summary, items, payment, shipment, returns, tax invoice, tags, timeline, edit
- [ ] New order; counter sale; order settings; bulk dispatch
- [ ] Payments: links, in chat, received; create link, refund, offline payment, exceptions, reconciliation
- [ ] Abandoned carts; Customers; Reviews; Insights; Discounts
### Products
- [ ] Products list and grid, filters, bulk edit; Categories; Collections; Stock (inventory, purchase orders, locations)
- [ ] Product page: sections, photos, options, writer, search listing, preview
- [ ] CSV, platform import, new arrivals, Meta link and sync; send product; product picker

## The one pattern
1. The top bar names the page. The page does not say it again: its title is read out only, and its buttons sit in the toolbar row.
2. One toolbar row: view switch, search, Filters, then the actions on the right. Nothing stacked in between.
3. Lists: name and one quiet detail line on the left, figures aligned right, one status per column.
4. Detail pages: main work on the left, status, customer and facts in a narrower column on the right.
5. Windows: plain title, grouped rows (label left, control right), one blue button, delete last.
6. Icons grey, blue only when selected. Colour only for a state.

## Choices made for you
- Ads: a question asked on the Ads view starts clean; one asked while Khaga writes is written next, not dropped.
- Ads: after an ad is made, or an agent ad is closed, Add ad opens empty. A half-made ad you closed yourself is kept.
- Ads: "women 25 to 40 in Jaipur" is shown where the people are chosen, not turned into settings by guesswork.
- Repeated page titles are read out only on computers, where the top bar already names the page. Phones keep the title.
