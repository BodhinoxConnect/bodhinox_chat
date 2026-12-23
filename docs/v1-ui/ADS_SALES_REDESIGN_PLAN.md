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

- Campaigns: purchases and link clicks per line; the ad account on each change; a search for conversion events.
- "All ad accounts": every budget is shown and edited in the main account's currency.
- Conversions: the "Outcome unknown" filter still lists events already answered.
- Leads: the date filter and the CSV export use UTC days (`src/lib/meta-ads/leads.ts`).
- A server list of all ads with leads; lead count and last lead date per form.

## Screens and pop-ups to redesign
### Leads
- [x] Board (toolbar, summary, stage columns, cards, card menu)
- [x] Lead window (new, open, won, lost, notes, tasks, payment link)
- [x] Pipeline settings; new pipeline; delete lead; CSV window; mark as lost
- [x] Quotes; Appointments; Tasks
### Orders
- [x] Orders list, filters, bulk bar, row menu, attention banner; Returns; Quotes
- [x] Order page: summary, items, payment, shipment, returns, tax invoice, tags, timeline, edit
- [x] New order; counter sale; order settings; bulk dispatch
- [x] Payments: links, in chat, received; create link, refund, offline payment, exceptions, reconciliation
- [x] Abandoned carts; Customers; Reviews; Insights (Discounts belongs to Store: see ALL_SCREENS_POLISH_PLAN.md)
### Products
- [x] Products list and grid, filters, bulk edit; Categories; Collections; Stock (inventory, purchase orders, locations)
- [x] Product page: sections, photos, options, writer, search listing, preview
- [x] CSV, platform import, new arrivals, Meta link and sync; send product; product picker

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
- Money: rupees are grouped in lakhs in Ads too; tiles from 1,000 up drop the paise so the amount stays on one line.
- Phones: names, sizes and colours wrap instead of being cut; an appointment row says the name first, then time, service and place.
- Appointment window: the time is said once, in the heading; the main button comes first and Cancel appointment last.
- Orders, Quotes tab: the blue button is Add quote; Add order moves to the menu.
- Translations no screen uses any more were removed; the password hint was corrected in German, French, Chinese, Arabic and Hindi.

## Rounds
1. Checked every screen and window, fixed, then measured at 320px (dark) and looked at 1024px (light). Impeccable: 0 findings. Hallmark: no new real fault.
2. Checked again at 320px and 1024px in light and dark, fixed what was cut off or repeated, looked again.

Still open: Hindi lacks about 2,700 words and German, French, Chinese and Arabic about 4% of the daily screens (shown in English).
