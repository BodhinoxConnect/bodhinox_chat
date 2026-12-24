# Store builder: the final plan

Written 2026-12-16. Goal: everything a shop owner can do in Shopify's builder, made in our own way, and then further, because inbox, WhatsApp, Instagram, campaigns, orders, AI and shop are one product here. Details of steps 1 to 4 are in [the first plan](store-builder-full-customization-plan.md); this file decides the order.

Done: design of cards, buttons, badges, text sizes and header; colors linked to the palette, see-through colors, dropper, last used colors.

## What goes further than Shopify

Compared with Shopify's official pages. "Not proven" means: we did not find it there, which does not prove that it is missing.

| Idea | Why it is better | Server work |
|---|---|---|
| Questions section from real chats | One checked answer serves the shop, WhatsApp and Instagram. Shopify says its own FAQs are not shown in the shop | Yes |
| Page made with each campaign or ad | Message, page, offer and result are one thing (not proven) | Yes |
| Sections by where the visitor came from | By campaign, ad, Instagram link or partner. Shopify does it by market and business buyer | No |
| Cash on delivery and "pay now and save" block | Delivery, fee and discount in one place at the price (not proven) | A little reading |
| First shop from catalogue, logo and Instagram | The owner sees their own goods at once. Shopify starts from a written description | Yes |
| Change the design by plain words | Shopify has this. Ours: a list of changes to take or leave, only safe fields, works on the phone | Yes |
| Check before publishing with one-tap repair | Knows shop facts: sold out, ended offer, missing WhatsApp number | Mostly no |
| Result of each section | Seen and clicked, without storing who | Yes |
| Instagram posts to buy from | Post, answer to a comment and shop show the same goods | Yes |
| Real reviews, later customer photos from WhatsApp | Proof from real orders | Reviews: a little reading. Photos: yes |
| "Ask about exactly this" | Product, size, color and cart beside the chat, so staff can send the pay link | Second part |
| Shop and chat in the buyer's language | The choice goes along into chat and order messages. Hindi first | Yes |
| Festival kit | Shop look, WhatsApp campaign, Instagram answer and discount start and end together | Yes |

## Order

1. **Base and groups.** Blocks inside a block, linked sections, values per screen. Hide, name, copy and move blocks. Missing blocks and theme settings. First, because all later steps store their settings this way. System A: more room for a design (128 KB today).
2. **Pages that sell.** Automatic saving, photo swiping, quick view, saved products, offers, folding rows, cart parts, own words, real reviews, cash on delivery block, size and color in the WhatsApp question.
3. **Header, menus, every page.** Phone menu, large menu, footer, popups, landing page, sections on all pages, sections by visitor source.
4. **Free design and the check.** Tabs, more layouts, video behind a section, Indian fonts, protected own CSS, check before publishing with repair.
5. **Drafts, preview, results (server).** Several drafts, planned publishing, preview link, product video, result of each section.
6. **Inbox, Instagram and campaigns meet the shop (server).** Questions from chats, product and cart beside the chat, Instagram posts, page per campaign, customer photos.
7. **AI that builds and changes the shop (server).** Plain words with before and after, first shop from own goods, picture editing.
8. **Finding products, languages, own address (server).** Filters, search, Hindi, own web address, stored forms, blog.
9. **Festival kit (server).**

Steps 1 to 4 are screen work, apart from the few points named. Each step is saved and shown by itself.

## Projects to study

License files opened again on 2026-12-16. "Reuse" means small parts, with the license notice.

| Project | License | Use | For |
|---|---|---|---|
| Puck | MIT | Reuse | Step 1: blocks inside blocks, drop rules, layer list |
| Craft.js | MIT, quiet since early 2025 | Rewrite the idea | Step 1: undo that stores only changes |
| GrapesJS | BSD 3-Clause | Idea | Step 1: linked sections with own values |
| Builder.io | MIT | Idea | Steps 1 and 3: values per screen, sections for some visitors |
| vercel/shop | MIT | Reuse | Steps 2 and 8: quick view, filters, search, side cart (our stack) |
| Medusa starter | MIT | Reuse | Step 2: photos that follow the color, buy bar |
| Hydrogen | MIT | Reuse | Steps 2 and 8: cart forms, filters, search while typing |
| PhotoSwipe | MIT | Package, if needed | Step 2: full-screen photos |
| Payload | MIT | Idea | Step 5: drafts, planned publishing, preview |
| json-render | Apache 2.0 | Reuse | Step 7: AI sends small checked changes |
| Onlook | Apache 2.0, parts differ | Idea | Step 7: small AI tools with limits |
| CSSTree | MIT | Package, if needed | Step 4: protected own CSS |
| Plasmic editor, Webstudio | AGPL | Idea only, no code | Shared colors and fonts, where a value comes from |
| Saleor storefront | FSL 1.1 | Idea only, no code | Quick view when a choice does not fit |
| Shopify Horizon | Only for themes that work with Shopify | Do not open the code | Compare with what the editor shows |

## Left out

Changing the shop by a WhatsApp message (no login or role check there), copying Shopify's code or look, free code, parts dragged anywhere on the page, tests with two versions (too few visitors).
