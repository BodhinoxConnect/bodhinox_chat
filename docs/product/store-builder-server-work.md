# Store builder: the server work

**Status 2026-12-23.** System B built most of this itself, with additive migrations, on `ui/overhaul-shell-cleanup` (not pushed). The text below is the list as it was written on 2026-12-16.

- **Done:** 5.1 to 5.3 (several drafts, publishing later, preview links); a video on a product by address; 7.1 (changes in plain words); 8.1 to 8.3 (filters, search words, collection and category pictures); shop languages for the shop's own words; web forms with a notice to the team; the blog; festival looks.
- **Left out, because it needs money or checkout code that also changed on main:** gift cards, coupons for free shipping or chosen products, a note in the cart, sections on the thank-you page, the wish list of a buyer who came by a checkout link and did not sign in (`checkout-panel.tsx` empties the browser's list), and discount counts that survive a new name.
- **Left for later:** upload of a video, results per section, Instagram posts, questions from chats, campaign pages, AI picture editing, typing mistakes in search, Meta and Google measuring by a fixed id with consent, own font files and fonts for Indian scripts, own texts per language, A/B tests, own data fields.

Written 2026-12-16 for System A. The screens of steps 1 to 4 of [the final plan](store-builder-final-plan.md) are built on the branch `ui/overhaul-shell-cleanup`, which is not pushed yet. This is what they still need from the server, then steps 5 to 9.

Rules for all of it: additive migrations with a timestamp later than main's, every query inside `withTenant`, fixed fields only, no code written by shop owners, and nothing reaches buyers before Publish.

## Small things the finished screens wait for

| What | Today | Needed |
|---|---|---|
| Room for a design | `shop_storefronts.document`, `.draft` and `shop_theme_versions.document` stop at 131,072 bytes. The app stops a little earlier: `SHOP_CONTENT_LIMITS.bytes` 120,000 and `draftBytes` 128,000 | A larger CHECK on the three columns, then the two numbers. Look first at how long a shop page takes to read with a full design |
| Room for a theme | `shop_storefronts.theme` and `shop_theme_versions.theme` stop at `pg_column_size` 8,192. Every design setting filled in measures 6,124 of the 8,000 the app allows. About ten links of 500 letters more (logo, pictures, social links) go over it | 16,384 in both tables, then `THEME_BYTES` in `shop-templates.ts`. The builder already refuses such a draft with a message |
| Photos of cart lines | `CartPreviewLine` has no picture | The photo of the variant, else of the product, from the same query |
| More suggested products | `SUGGESTION_LIMIT` is 4 | Up to 8. The design then allows more than 4 in a row of suggestions |
| Ways to pay | The owner types them, in the footer and in the Payment block | Optional: read which ones the shop has switched on, names only, never keys |
| Product pictures in the links check | A link to a product counts as gone only when the server looked for it | Nothing new, but keep `draftProductIds` in step when a new place for links is added |

### Found while building offers and cash on delivery

The product page now tells offers and cash on delivery as checkout gives them. Four places around it are still behind:

- Saving the delivery options does not call `revalidateShop`, so the shop shows the old answer for up to 90 seconds.
- Connecting or disconnecting Razorpay does not call it either. Offers for paying online appear or go that much later.
- The redirects of the buyer sign-in drop the `utm_` words, so a section for visitors of one campaign does not show after signing in from such a link.
- The policy pages look only at the cash on delivery switch, not at whether any delivery area allows it.

## Step 5. Drafts, preview, results

1. Several drafts with names, for example Diwali beside daily work. `draft` is one column today, and automatic saving compares `draft_version` and the account: both have to hold for each draft.
2. Publishing at a set time, and going back by itself. Through the queue, with the version that was checked, never "whatever the draft is by then".
3. A preview link that expires, to open the draft on a real phone. Long random value, stored as a hash, revocable, `noindex`, never in the cache of public shop pages, no checkout.
4. Upload of a video for a section, and a short video on a product. Today a video behind a section is an https address of someone else's server, which sees the visitors.
5. Result of each section: seen and clicked, counted per day and section, without storing who.

## Step 6. Inbox, Instagram and campaigns

1. Questions from real chats: staff approve a question and its answer, with no names or numbers, then it can be shown in the shop and used by the AI.
2. Product, size, color and cart beside the chat when a buyer presses "Ask about this".
3. Instagram posts to buy from: a post linked to products, its picture kept in our storage.
4. A page for each campaign, linked to the message and its offer, with the result in one place.
5. Photos from customers, only after their yes, which is stored.

## Step 7. AI

1. Changes in plain words. The AI returns a list of changes to known fields, read by the same parser as a save; the owner takes or leaves each one.
2. A first shop from the owner's own products, logo and Instagram.
3. Picture editing. Needs a model, a limit on cost, and storage.

## Step 8. Finding products, languages, own address

1. Filters: several choices, in stock, brand, tag, rating. On collections and search too.
2. Search: other words for the same thing (kurti, kurta), typing mistakes, sold out last.
3. Picture and Google text for collections and categories. Related products picked by hand.
4. Own web address. Meta and Google measuring by a fixed id, with consent.
5. Shop in several languages, Hindi first. Needs more room for a design.
6. Forms whose answers arrive in the inbox. Blog. Font files of the shop's own.

## Step 9. Festival kit

Look of the shop, WhatsApp campaign, Instagram answer and discount start and end together. Needs steps 5.1 and 5.2.

## Suggested order

1. The small things above, in one migration.
2. Several drafts and planned publishing, then the preview link.
3. "Ask about this" beside the chat, and a page for each campaign: these two set us apart most for the least work.
4. Filters and search, then own web address.
5. The rest.

## Before this branch meets main

`checkout.ts`, `storefront.ts`, the checkout screens and `messages/*.json` also changed on main. The texts need a careful merge. Nothing here has gone through vitest, the database tests, Playwright or the build yet. Run in particular, against a real database: publishing a draft that holds own CSS or a video address which today's rules refuse (`runThemeAction` in `shop-theme.ts` cleans it first), and automatic saving from two tabs and two shops.

## From the whole-app redesign (December 2026, System B)

The redesign in `redesign-plan-2026-12.md` is UI only. These three parts need server work, so they wait for System A:

1. **Real Tasks.** Leads › Tasks shows sample data with a Preview label. It needs a tasks table (account_id, owner, due date, lead or contact link, done), routes behind withTenant, and reminders through the queue.
2. **Ad rules as Automation triggers.** Campaigns › Ads › More › Rules stays its own list for now. To fold it into Automation, flows need an "ad result changed" trigger fed by the Meta insights job.
3. **Meta lead forms beside WhatsApp forms.** Campaigns › Forms lists WhatsApp forms; Meta lead forms live under Ads › More › Forms. One list needs a shared read model of both kinds.

Also from the redesign, for labels only: the settings search index (`src/lib/settings/settings-index.ts`) still lists "quality" and "learnings" under AI activity, which are now their own Khaga AI tabs.
