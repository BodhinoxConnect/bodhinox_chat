# Store builder: plan for full customization

Written 2026-12-16. The order is now decided in [the final plan](store-builder-final-plan.md); this file holds the details.

How it was made: 139 abilities were read from the official guides of Shopify, Wix Studio, Squarespace, Webflow, Framer and Elementor, merged into 97 and compared with our code. 20 we have fully, 77 partly or not at all. A second reading corrected 5 of those and found 28 more. A few findings were checked again by hand (photo swiping, automatic saving, offers, saved products, ad codes, size limit).

Rules for every step: a saved shop looks the same until the owner changes something; new settings are optional fields with a fixed type and limit, never customer code; nothing reaches buyers before Publish; every screen works at 320 pixels, in dark and in four languages; rare options stay behind "More options".

## Step 0. The settings Shopify has and we do not (screen work)

Found by comparing all 470 settings of Shopify's Horizon theme ([the full list](shopify-horizon-checklist.md)). These come first, as later steps use them.

1. Colors: linked to the palette, see-through, dropper, last used colors, extra palette colors.
2. Own design of option buttons, color circles, pills, input fields, windows, side panels, the cart and the search window.
3. Icons thin or bold, currency code at prices, separate tab icon, light logo, logo size on phones.
4. Two more fonts (subheading, accent), and font and capitals for each heading level.
5. Photo slides on cards, movement when something is added to the cart.
6. Groups: blocks inside a block, with direction, space, place, size, background, border and overlay. Hide, name, copy and move single blocks.
7. Missing blocks: quantity, SKU, note, payment icons, copyright, cart parts.

## Step 1. Pages that sell (screen work)

1. Draft saves by itself.
2. Product photos: swipe on phones, small photos at the side, all photos in a grid or a stack, counter.
3. At the price: "20% off", "inclusive of all taxes", stars that lead to the reviews, brand, when "only a few left" shows.
4. Offers box on the product page: "buy 2 get 1", prepaid discount, codes the owner chooses to show.
5. Own blocks between the parts of the product page, and folding rows (delivery, care, returns). Tables. A size guide per page design.
6. Quick view from a card: pick size and color without leaving the list.
7. Heart on the cards and a page with the saved products.
8. Section with the shop's real reviews. Products picked by hand in a section.
9. Cart: order of its parts, "add ₹200 more for free delivery", products in an empty cart, note.
10. Own words for "Add to cart", "Sold out" and the other fixed texts.
11. Picture or offer between the products of a list. Table to order many sizes at once.

Items 3 (brand), 4 and 8 (reviews) need the shop pages to read a little more from the database, inside the existing tenant rules. No new table or route.

## Step 2. Header, menus, popups and every page (screen work)

1. Phone menu over the full height with pictures, contact and social links. Own tabs in the bottom bar.
2. Second menu level and a large menu with columns and pictures. Links to search, account, phone and email.
3. Header: phone number, WhatsApp, a highlighted button, hide the account icon, hide while scrolling down. Separate tab icon, light logo for the see-through header.
4. Footer from blocks: titled columns, pictures, payment icons, own copyright line. Renamed policy links.
5. Offer bar with own colors, speed and dates.
6. Several popups: when leaving, after scrolling, on chosen pages, with dates. A window that any button can open.
7. Landing page without header and footer.
8. Sections on About, Contact, FAQ, policies, thank-you, order tracking, link page, sign-in and coming soon. Checkout: trust line and a simpler header; payment, consent and order data stay as they are.
9. Form block that sends the answers as a ready WhatsApp message. Several shop addresses.
10. Look of the chat button: color, pages, opening hours, product name in the message.

## Step 3. Free design (screen work)

1. Groups: moved to step 0.
2. Linked sections: change once, changes on every page.
3. Blocks: hide, name, copy to another section, drag to another section.
4. Own values per screen: order, width and space on phones, slider on phones and grid on computers.
5. Tabs with content, mixed grids, more layouts for questions, badges, numbers, steps, offer and quote.
6. Colors that stay tied to the shop's palette, extra named colors, more kinds of blends.
7. Fonts for Hindi, Tamil, Telugu and Bengali. Letter weights that really show (today light looks like normal and black like bold).
8. Silent video behind a section (from an https address), the main point of every picture, more icons, shaped edges, picture shapes.
9. Design of option pills, inputs and windows. Exact page width and space between cards.
10. Check before publishing: broken links, empty sections, ended offers. Preview with any product.
11. Page designs by tag, brand or price.

## Step 4. Preview, drafts and video (server work)

1. Preview link that expires, to open the draft on a real phone or send it to a partner.
2. Upload a video for a section, and a short video on a product.
3. Several drafts (Diwali beside daily work) and a planned publish that ends by itself.
4. More room for a design: theme, pages and saved sections share 128 KB today.
5. Cut and adjust pictures. Own font file.

## Step 5. Finding products, languages, own brand (server work)

1. Filters: several choices, in stock, brand, tag, rating; on collections and search too.
2. Search: photos in the suggestions, other words for the same thing (kurti, kurta), typing mistakes, products on top.
3. "Show more" in lists. Picture and Google text for collections and categories. Related products picked by hand.
4. Own web address. Meta and Google measuring by a fixed id, with consent.
5. Shop in several languages, starting with Hindi. Needs step 1.10 and step 4.4.
6. Forms whose answers arrive in the inbox. Blog.

## Step 6. AI and special cases (mostly server work)

1. AI builds the whole shop from a description; plain words change it. After steps 1 to 3, so that it can use the new layouts.
2. AI picture editing. Own product data on the page. Sections for some visitors. Instagram posts. Gift cards.

## Better left out

Free CSS or code (buyers sign in and pay on the same address; a short list of CSS for one section is built, see step 4 of the final plan), an app store, own breakpoints, A/B tests (too few visitors), parts dragged anywhere on the page (breaks on phones), moving background art and scroll effects (slow on cheap phones), 3D.
