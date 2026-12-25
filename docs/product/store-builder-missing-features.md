# Missing features of the store builder

**Status 2026-12-23: many rows below are built now.** What is done, left out and left for later is at the top of [the server work](store-builder-server-work.md); the details are in the two rows dated 2026-12-23 of the [feature inventory](../architecture/bodhinox-functionality.md). The lists here are as they were on 2026-12-16.

Made 2026-12-16. First what is fully missing, then what is there only partly. Compared with all 470 settings of Shopify's Horizon theme, its sections, blocks, pages and editor tools, and with Wix, Squarespace, Webflow, Framer and Elementor. The build order is in [the plan](store-builder-full-customization-plan.md); every setting, also the ones we have, is in [the full list](shopify-horizon-checklist.md).

| | Missing | Partly |
|---|---|---|
| Theme settings | 59 | 30 |
| Section and block settings | 172 | 114 |
| Sections | 16 | 30 |
| Blocks | 30 | 38 |
| Pages | 7 | 10 |
| Editor tools | 42 | 19 |
| Larger features, from all six builders | 44 | 60 |

The parts overlap: one missing feature can show up as a feature, a block and several settings. Do not add the numbers up.

## Fully missing

### Larger features

| Feature | Value | Server work | What is missing |
|---|---|---|---|
| Product video and 3D views | High | Yes | A product holds pictures only. A short video in the gallery is the valuable part (clothes, jewellery, food); it needs a media kind, upload limits and a public route. Leave out 3D and AR. |
| Preview link for others, with comments | High | Yes | The owner cannot open the draft on a real phone or send it to a partner on WhatsApp. A signed link that expires is the valuable part; comments pinned to elements are large and can wait. |
| Shop in several languages and per market | High | Yes | The shop shows one text per field and its fixed words only in four languages, none Indian. Missing: choosing the shop's language, a switch for buyers, own texts and pictures per language, automatic translation. First step: the shop's own language setting with Hindi. Own designs per country are low value. |
| Contact, enquiry and newsletter forms on a page | High | Yes | Nothing a visitor types is stored. WhatsApp buttons cover much of it, but custom orders, bulk enquiries and email sign-up need a form block with own fields, consent, spam protection and a message to the inbox. The small option sends the answers as a ready WhatsApp message, without server work. |
| Offers shown on the product page | High | No | Buyers see 'buy 2 get 1', prepaid discount or free delivery only in the cart. An offers box on the product page, with codes the owner chooses to show, is common in Indian shops. The product page has to load the active offers, without a new route or table. |
| Section with the shop's real reviews | High | No | Published product reviews cannot be shown on the home page or an own page. Needed: choose the newest or best, for the whole shop or one collection, with the average. The page has to load them; no new table or route. |
| Own page without the shop's header and footer | High | No | A landing page for an ad or a WhatsApp campaign needs no menu, or only the logo. A choice per own page: usual, logo only, none. |
| Automatic saving of the draft | High | No | A closed phone tab or an empty battery loses everything since the last press on Save. The save route exists; it has to wait for half-typed values and keep undo. |
| Own web address for the shop | High | Yes | The shop only lives at /s/<name> on the app's address. For many owners this is the first sign of an own brand. Needs address checking, certificates, cookies and search addresses per shop. |
| Ad and visitor measuring codes | High | Yes | A shop that advertises cannot tell Meta or Google about visits, carts and orders from its pages. Only fixed fields for an id, never free code, with consent and an allowance in the security rules; sending orders from the server is safer. |
| Global sections and components with per-copy overrides | Medium | No | One section used on many pages that changes everywhere at once does not exist. The small option is a linked section without overrides, plus "detach"; overrides per copy are the large part. |
| Sections of its own in the header and footer area | Medium | No | The footer has fixed parts: one list of links, no second column, pictures, payment icons or sign-up block. Letting a blank section stand in the footer closes it. |
| Mega menu with pictures, columns or any content | Medium | No | Useful for shops with many categories. The small option is fixed: link columns plus one or two pictures or products, instead of a freely drawn panel. |
| Own font files and fonts for Indian scripts | Medium | Yes | Uploading a font needs an upload check and a public route. The smaller and more useful option for India is to self-host a few Devanagari, Tamil, Telugu and Bengali families, which needs no server work. |
| Quick order list for bulk buyers | Medium | No | Wholesale price lists exist, but the shop has no table to type quantities for many variants at once. Useful for wholesalers on WhatsApp. Showing the buyer's own list price there would need server work. |
| Collection and category picture, search listing and publish date | Medium | Yes | A collection has a title, text and a published switch; a category only a name. Missing: own picture, title and description for Google, sharing picture, and a publish date (products already have dates). The design per collection exists. |
| Promotion card at set places in a product list | Medium | No | A picture or offer between the products, for example every sixth card. Fits in the list settings as optional JSON. |
| Load more or endless scroll | Medium | Yes | Lists go page by page, 24 at a time, which loses the place on phones. A "Show more" button that adds to the list needs a small public list route, or page loading on the client. |
| Control over what search returns | Medium | Yes | No boosted products, no other words for the same thing, no typing mistakes, no sold-out last, and tags, brand and details are not searched. Own words matter in India (kurti / kurta). |
| AI picture editing | Medium | Yes | No background removal or new backgrounds in the store. High appeal for shops with phone photos, but it needs an image model, cost limits and storage. The ads picture maker is a start. |
| Video behind a section, with picture for phones | Medium | No | A silent looping video behind a banner or section, with a still picture on phones. A video from an https address needs no server work; uploading one does, and that is its own row. |
| Shaped section edges | Medium | No | Waves, curves or slants at the top or bottom of a section. A fixed set drawn by us fits the safety rules; uploaded SVG files do not. |
| Tabs that hold content | Medium | No | Tabs such as "Women / Men / Kids" with a product list each, or description / delivery / reviews, do not exist. Boxes with several states are not worth adding. |
| Several draft themes, backup copies, staging | Medium | Yes | There is one draft. A Diwali design cannot be prepared beside small daily changes. Needs a table of named drafts, with duplicate and publish; a staging address is not needed. |
| Sections for some visitors only | Medium | Yes | No rules for signed-in, returning, first-time or customer-group visitors, or for where they came from. Pages are cached per shop, so it needs its own loading. Rules by link source or first visit can be done in the browser and are the small option. |
| Blog with posts, authors and dates | Medium | Yes | Helps to be found on Google. Own pages cover a few articles. A blog needs its own table, list page, tags, dates, sitemap and search data. |
| Panel or window opened from any button | Medium | No | A button cannot open a window with own content, such as a video, a size help or an offer. A link type "open this window", filled with one of the shop's own pages, closes it. |
| Cart page put together from parts | Medium | No | Sections can stand over and under the cart, but its own parts (pincode, coupon, WhatsApp order, suggestions, summary) cannot be moved, left out or reworded. |
| Sections on the About, Contact, FAQ and policy pages | Medium | No | These seven pages have a title and text only. The owner has to build a second About page to get a design. They also have no search title or sharing picture of their own. |
| Thank-you, order tracking, order and link-in-bio pages | Medium | No | They follow the shop's colors, but cannot hold sections and are not shown in the builder. The thank-you page is the best place for a WhatsApp, review or repeat-order button. |
| Header icons, contact line and button | Medium | No | The account icon cannot be hidden, and there is no phone number, WhatsApp icon or highlighted button such as 'Book now' in the header. Cart icon shape and letters of the menu cannot be chosen either. |
| Phone menu and bottom bar of the shop's own | Medium | No | Most buyers are on phones. Missing: a full-height menu with pictures, contact and social links, a different menu for phones, and choosing the tabs of the bottom bar, for example WhatsApp or Offers. |
| Tables in texts | Medium | No | Size charts, price lists and food values have to be pictures today, which are hard to read on phones. A table block, also usable in the size guide, closes it. |
| Check before publishing | Medium | No | Nothing names links to removed pages or products, empty sections, pictures without a description, an offer that has ended or a missing WhatsApp number, nor lists what differs from the live shop. |
| Cut and adjust pictures, and a free picture library | Medium | Yes | No cutting, turning, brightness or text-safe size advice, and no ready pictures for a shop that has none. The cut copy has to be uploaded; a picture library is an outside service with license terms. |
| Section with the shop's Instagram posts | Medium | Yes | Instagram can be connected to the app, but its posts cannot be shown in the shop. Needs a regular fetch, storage of the pictures and links to products. |
| Advanced block animation: click and loop triggers, text by letter, rotate and transform | Low | No | Delay, text by word or letter, effects on another element, and rotation do not exist. Rotation and a start delay are the only small, useful pieces. |
| Store-wide style of inputs, option pills, pop-ups, drawers and drop-downs | Low | No | These parts follow the shop's colors and corners but have no design of their own. The option pills on the product page are the part buyers see most. |
| Gift cards and a recipient form | Low | Yes | No gift card product. Store credit and gift messages exist. It needs codes, balances and timed sending; the store credit ledger is the base to build on. |
| Moving background art | Low | No | Animated patterns or gradients do not exist. A few still patterns made with CSS are the small option. |
| Free placement with overlap and exact position | Low | No | Blocks stand under each other in columns. Dragging anywhere breaks easily on phones, where most buyers are. The small option is text or a label placed on a picture block and a little overlap upwards. |
| Own breakpoints | Low | No | Fixed phone, tablet and computer widths. A small shop gains nothing from adding its own. |
| A/B test of designs or pages | Low | Yes | Small shops rarely have enough visitors for a fair result, and the shop's pages are cached per shop. Not worth building now. |
| Form rules, steps, and what happens after sending | Low | Yes | Depends on the form block. A success message, own link after sending and a notice to the team belong to the first version; conditions, steps and file upload can wait. |

### Sections

| Name | What it does | What is missing |
|---|---|---|
| Contact form | Form that sends a message to the shop | No form with fields and own button words |
| Collection links: Spotlight | List of collection names; picture changes when pointing | Whole section is missing |
| Collection list: Editorial | Collections in an uneven magazine layout | No uneven layout |
| Blog posts: Carousel | Blog posts that slide | Needs a blog first |
| Blog posts: Grid | Blog posts in a grid | Needs a blog first |
| Blog posts: Editorial | Blog posts in a magazine layout | Needs a blog first |
| Layered slideshow | Slides stacked like cards, opening one by one | Whole section is missing |
| Featured collection: Editorial | Products in an uneven magazine layout | No uneven layout |
| Quick order list | Table to order many variants at once | Useful for wholesale only |
| Slideshow: Inset | Slides with the next ones visible at the sides | On phones the next slide peeks in by itself |
| Blog post main part | One article with its blocks | Needs a blog first |
| Blog main part | List of all articles | Needs a blog first |
| Collection list main part | List of all collections on one page | No page that lists all collections by itself |
| Password footer | Bottom line of the closed shop screen | No footer there |
| Search popover | Window with search suggestions | No blocks, starting products or design |
| Quick add window | Choose options without leaving the list | Products with options open the product page |

### Blocks

| Name | What it does | What is missing |
|---|---|---|
| Blog post card | Article in a list | Needs a blog first |
| Blog post content | Text of the article | Needs a blog first |
| Blog post description | Short text of the article | Needs a blog first |
| Blog post featured image | Main picture of the article | Needs a blog first |
| Blog post details | Date and writer of the article | Needs a blog first |
| Blog post title | Title of the article | Needs a blog first |
| Featured blog card, image and title | Parts of an article card on other pages | Needs a blog first |
| Cart items | Products in the cart with their look | No picture size, letters or dividers |
| Cart summary | Total and checkout box | No own colors, border or corners |
| Cart title | Heading of the cart | No letters, size or item count |
| Collection image | Picture of the collection being viewed | Picture must be set by hand in a section |
| Collection info | Title and text box on a collection page | No place, width or own blocks |
| Collection link | One link in the Collection links section | Belongs to a section we do not have |
| Group | Box that holds other blocks, with own layout | No block inside a block; no own direction, gap or background |
| Featured product price | Price in the Product highlight | No letters or color there |
| Layered slide | One slide of the stacked slideshow | Belongs to a section we do not have |
| Marquee block | Running text inside a picture section | Not a block |
| Product card group | Box on the card that holds parts | No box, side-by-side parts or added text |
| View all button | Button to the whole collection | No on/off, words or place |
| Search input | Search box | Not a block; no width or look |
| Contact form | Fields for name, email and message | WhatsApp button only |
| Submit button | Send button of the contact form | Needs the form first |
| Email signup block | Email field inside a section | No block and no email field |
| Copyright | Year and shop name at the bottom | No copyright line or own words |
| Page content | Text of the page being viewed | No separate page text to place |
| Page block | Text of another page shown here | Text must be copied |
| Payment icons | Symbols of accepted payments | Could be a picture in a section, not in the footer |
| Special instructions | Field where buyers write a wish | No text field for engraving or gift words |
| Quantity | Box to choose how many | Cannot be moved or hidden |
| SKU | Product code | Buyers do not see the code |

### Pages

| Name | What it does | What is missing |
|---|---|---|
| Collections list page | Page with all collections | Not filled by itself |
| Blog page | Page with all articles | Whole blog is missing |
| Blog post page | Page of one article | Whole blog is missing |
| Gift card page | Page that shows a bought gift card | Needs gift cards first |
| Checkout and thank-you page | Design of paying and after paying | No own logo place, sections or layout |
| Extra designs for blogs | Different design for chosen articles | Needs a blog first |
| Metaobject pages | Pages made from own data, such as designers | No own data types |

### Editor tools

| Name | What it does | What is missing |
|---|---|---|
| Nested blocks | Blocks inside blocks, up to 8 levels | No groups |
| Move a block to another section | Drag or move a block elsewhere | Must be made again there |
| Rename a block | Give a block your own name | Name comes from its kind |
| Hide a block | Switch off a block without deleting | No full off |
| Copy and paste a block | Take a block to another section | The block itself cannot |
| Right-click menu | Actions at the mouse pointer | No menu on right click |
| Inspector off, browse the shop | Use links and buttons inside the preview | No switch to browse |
| Choose the previewed product | See the design with another product | No picker |
| Create products and collections in the editor | Make or change them without leaving | No window inside the builder |
| A/B test (Rollouts) | Compare two designs with real visitors | Left out on purpose: too few visitors |
| Share a preview | Link to show an unpublished design | Only people with access see the draft |
| See-through colors | Make a color partly transparent | No see-through setting in the picker |
| Color dropper | Take a color from the screen | Code must be typed |
| Recently used colors | Pick the last colors again | No list of recent colors |
| Dynamic sources | Fill a field from product or own data | Words must be typed by hand |
| Custom data (metafields, metaobjects) | Own fields for products and pages | No own data types to show |
| AI assistant that edits the design | Ask in plain words to change anything | No chat that changes colors or layout |
| AI picture tools | Make or edit pictures with AI | Pictures only from link or upload |
| Canvas overview | All pages side by side on one board | No board view |
| Market versions | Different content per country | No setting per country |
| Business buyer versions (B2B) | Different content for company buyers | No setting |
| Languages | Translate the shop's words | No second language for own texts |
| Preview by country or language | See the shop as another visitor | Needs markets and languages |
| Change fixed words | Rewrite words such as Add to cart | All other fixed words stay |
| Theme library | Keep several designs side by side | A festival design cannot wait beside the daily one |
| Duplicate a theme | Copy the whole design to work on | Needs several drafts |
| Rename a theme | Give a design your own name | Needs several drafts |
| Custom CSS | Own style code for shop or section | Left out on purpose for safety |
| Theme setting: Favicon | Small picture in the browser tab | No own picture |
| Theme setting: Pills | Corners of small round labels | Follow the shop's corners |
| Theme setting: Cart note | Buyer writes a note to the seller | No field for the buyer |
| Theme setting: Discount in cart | Field for a discount code | No on/off |
| Theme setting: Empty cart link | Where the empty cart button leads | No own link |
| Theme setting: Cart pictures and letters | Border, corners and case in the cart | Follow the shop's corners |
| Theme setting: Drawers | Colors of side panels | Use the shop colors by themselves |
| Theme setting: Icons | Thin or thick icon lines | One thickness |
| Theme setting: Input fields | Look of boxes to type in | No colors, border or corners |
| Theme setting: Popups and windows | Colors, corners and shadow of windows | Use the shop colors by themselves |
| Theme setting: Currency code | Show INR or USD beside prices | Only the currency sign is shown |
| Theme setting: Photo slides on cards | Swipe through photos on the card | Only first and second photo |
| Theme setting: Search | Products in empty search; corners and case | No starting products or look |
| Theme setting: Variant buttons | Colors and corners of size buttons | Use the shop colors and corners |

### Theme settings

| Group | Setting | Choices in Shopify | What is missing |
|---|---|---|---|
| Logo and favicon | Inverse logo |  | No second logo for a see-through header on a dark picture; the same logo is always used. |
| Logo and favicon | Mobile height | 12-100px | No own logo size for phones; the shop makes a large logo smaller there by itself. |
| Logo and favicon | Favicon |  | No own picture for the browser tab; the logo is always used. |
| Typography | Fonts: Subheading |  | No subheading font; there are only a heading font and a body font. |
| Typography | Fonts: Accent |  | No accent font; there are only a heading font and a body font. |
| Animations | Page transition |  | No smooth change from one page to the next; only sections can fade in. |
| Animations | Product card to product page transition |  | No moving picture from the product card to the product page. |
| Animations | Add to cart |  | No add-to-cart animation to switch on or off. |
| Badges | Typography: Font | Body, Subheading, Heading, Accent | No font choice for badges; they always use the body font. |
| Cart | Product title case | Default, Uppercase | No setting for capital letters in product names in the cart. |
| Cart | Price font | Body, Subheading, Heading, Accent | No font choice for prices in the cart. |
| Cart | Cart features: Open note to seller by default |  | No choice to show the note box open or closed. |
| Cart | Cart features: Allow discounts in cart |  | The coupon box is always on the cart page and never in the side cart; there is no switch. |
| Cart | Cart features: Accelerated checkout buttons |  | No fast payment buttons in the cart and no switch for them. |
| Cart | Cart features: Empty cart button link |  | The button of an empty cart always goes to the home page; its link cannot be changed. |
| Cart | Product media: Border style | None, Solid | Cart lines show no product photo, so there is no border to set. |
| Cart | Product media: Border thickness | 0-10px | Cart lines show no product photo, so there is no border thickness to set. |
| Cart | Product media: Border opacity | 0-100% | Cart lines show no product photo, so there is no border opacity to set. |
| Cart | Product media: Corner radius | 0-100px | Cart lines show no product photo, so there are no corners to set. |
| Drawers | Background color |  | The side cart has no own background color; it follows the shop's card color. |
| Drawers | Text color |  | The side cart has no own text color; it follows the shop's text color. |
| Drawers | Border color |  | The lines in the side cart are always light grey; no color setting. |
| Icons | Stroke | Thin, Default, Heavy | No choice of thin or heavy icon lines. |
| Input fields | Background |  | No background color for input fields; most are always white and the search box uses the card color. |
| Input fields | Text |  | No text color for input fields; it is fixed. |
| Input fields | Borders |  | No border color for input fields; it is always light grey. |
| Input fields | Border thickness | 0-4px | No border thickness for input fields; it is always 1 px. |
| Input fields | Corner radius | 0-32px | No own corners for input fields; they follow the one corner size of the whole shop. |
| Input fields | Text preset | Default, Paragraph, Heading 1, Heading 2, Heading 3, Heading 4, Heading 5, Heading 6 | No choice of text style for input fields. |
| Popovers and modals | Background color |  | No background color for popups and menus; they follow the shop's card color. |
| Popovers and modals | Text color |  | No text color for popups and menus; they follow the shop's text color. |
| Popovers and modals | Corner radius | 0-16px | No own corners for popups and menus; they follow the one corner size of the whole shop. |
| Popovers and modals | Border color |  | No border color for popups and menus. |
| Popovers and modals | Border thickness | 0-10px | No border thickness for popups and menus. |
| Popovers and modals | Drop shadow |  | Popups and menus always have a shadow; it cannot be switched off. |
| Popovers and modals | Shadow |  | No shadow color for popups and menus. |
| Prices | Currency code: Product pages |  | No switch to show the currency code (like INR) next to the price on product pages. |
| Prices | Currency code: Product cards |  | No switch to show the currency code on product cards. |
| Prices | Currency code: Cart items |  | No switch to show the currency code on cart items. |
| Prices | Currency code: Cart total |  | No switch to show the currency code on the cart total. |
| Product cards | Mobile quick add |  | No own switch for phones; the button shows on phones and computers alike. |
| Product cards | Media: Show carousel |  | Photos on a product card cannot be swiped like a slider. |
| Search | Search popover: Product corner radius | 0-32px | Search suggestions show names without product photos, so there are no corners to set. |
| Search | Search popover: Card corner radius | 0-16px | No own corners for the search suggestions; they follow the one corner size of the whole shop. |
| Search | Search popover: Product and card title case | Default, Uppercase | No setting for capital letters in the search suggestions. |
| Swatches | Width | 16-100px | The width of color circles is fixed. |
| Swatches | Height | 16-100px | The height of color circles is fixed. |
| Swatches | Borders | None, Solid | Color circles always have a thin border; it cannot be switched off. |
| Swatches | Border thickness | 0-10px | The border thickness of color circles is fixed at 1 px. |
| Swatches | Border opacity | 0-100% | The border opacity of color circles is fixed. |
| Variant pickers | Variant settings: Background |  | Option buttons have no own background color; they follow the shop's card color. |
| Variant pickers | Variant settings: Text |  | Option buttons have no own text color; they follow the shop's text color. |
| Variant pickers | Variant settings: Borders |  | The border of option buttons is always light grey; no color setting. |
| Variant pickers | Selected variants: Background |  | The chosen option has no own background color; it follows the shop's main color. |
| Variant pickers | Selected variants: Text |  | The chosen option has no own text color; black or white is picked by itself. |
| Variant pickers | Selected variants: Borders |  | The chosen option has no own border color; it follows the shop's main color. |
| Variant pickers | Buttons: Border thickness | 0-4px | The border of option buttons is always 1 px. |
| Variant pickers | Buttons: Corner radius | 0-100px | Option buttons have no own corners; they follow the one corner size of the whole shop. |
| Variant pickers | Buttons: Width | Fit, Fill | Option buttons are always as wide as their words; they cannot fill the row. |

### Section and block settings

| Used in | Setting | Choices in Shopify | What is missing |
|---|---|---|---|
| Section, Hero, Card and 3 more | Align text baseline |  | No setting to line up text on its baseline. |
| Section, Card, Media and 3 more | Video position | Cover, Contain | No choice between fill and whole for a video. |
| Section, Card, Group and 2 more | Image position | Cover, Fit | A picture behind a section always fills it; only a picture block can show the whole picture. |
| Section, Hero, Product hotspots and 4 more | Overlay color |  | The layer over a picture is always black. |
| Section, Hero, Product hotspots and 4 more | Overlay style | Solid, Gradient | The shop decides itself between an even layer and a fading one. |
| Section, Hero, Product hotspots and 4 more | Gradient direction | Up, Down | The direction of the fade cannot be chosen. |
| Section, Featured image, Carousel content and 12 more | Opacity | 0-100% | No see-through setting for a border. |
| Carousel, Collection list, Blog posts and 2 more | Icon | Arrows, Chevrons, Large arrows, Large chevrons, None | Card sliders always have the same arrows. |
| Carousel, Collection list, Blog posts and 3 more | Icon background | None, Circle, Square | The arrows always stand in a circle. |
| Collection links | Layout | Spotlight, Text | There is no section of collection links with a picture beside the names. |
| Collection links | Image position | Left, Right | There is no section of collection links with a picture, so no side to choose. |
| Collection list, Blog posts, Featured collection and 1 more | Carousel on mobile |  | A slider is for all screens, not for phones only. |
| Divider | Corner radius | Square, Rounded | The ends of a line cannot be made round. |
| Blog posts | Blog |  | The shop has no blog. |
| Blog posts | Post count | 2-10 | The shop has no blog. |
| Blog posts | Mobile card size | 1, 2 | The shop has no blog. |
| Featured product, Product information | Limit product details width |  | The width of the product details cannot be limited. |
| Featured product, Product information | Gap | 0-48px | The room between photos and details is fixed. |
| Policies and links, Announcement bar, Header | Divider thickness | 0-5px | No line can be set for the footer, the top bar or between the header rows. |
| Announcement bar | Time to next announcement | 2-10sec | The top bar always changes after 5 seconds. |
| Header | Customer account menu |  | The account icon always opens the account page; no menu can be picked for it. |
| Header, Comparison slider | Position | Left, Right | The side of the search icon and of the before and after words is fixed. |
| Header | Country/Region |  | Buyers have no country choice. |
| Header | Flag |  | There are no flags, as there is no country choice. |
| Header | Language selector |  | Buyers have no language choice. |
| Header | Font | Heading, Subheading, Body, Accent | No font choice for the icons and links at the side of the header. |
| Header, Copyright, Policy links | Size | 10px, 12px, 14px, 16px, 18px | The size of the footer's policy links and small text cannot be set. |
| Header | Divider width | Page, Full | No width for a line between header rows. |
| Header | Menu style | Icons, Text | Account and cart are always icons, never words. |
| Header | Size | 12px, 14px, 16px, 18px | There are no words for account and cart, so no size. |
| Header | Bubble style | Default, Custom | The number on the cart has one fixed look. |
| Header | Inverse logo |  | No second logo for a see-through header. |
| Hero | Stack media |  | A banner has one picture, so there is nothing to stack. |
| Hero, Card, Group and 3 more | Open link in new tab |  | Links to other sites always open in a new tab, and links in the shop never do; there is no choice. |
| Hero | Blurred reflection |  | No blurred mirror picture under a banner. |
| Hero | Reflection opacity | 0-100% | There is no mirror picture, so no strength for it. |
| Layered slideshow, Cart products, Search input and 4 more | Border thickness | 0-4px | Input fields have no border thickness. |
| Logo | Use inverse logo |  | There is only one logo. |
| Logo, Spacer | Unit | Pixel, Percent | No choice between pixels and percent for logo or empty space. |
| Logo, Spacer | Custom mobile size |  | Phones get a smaller size by themselves; it cannot be set. |
| Logo | Height | 16-160px | The logo has no own height for phones. |
| Collection, Search results | Type | Grid, Editorial | Product lists have no editorial layout. |
| Collection, Search results | Auto load products on scroll |  | More products do not load by scrolling; there are page links. |
| Collection, Search results | Products per page | 8-36 | A page always has 24 products. |
| Collection, Search results | Horizontal gap | 0-50px | The room between products in a list is fixed. |
| Collection, Search results | Left padding | 0-100px | No side room for product lists. |
| Collection, Search results | Right padding | 0-100px | No side room for product lists. |
| Collection, Search results | Top padding | 0-100px | No room above the product list can be set. |
| Collection, Search results | Bottom padding | 0-100px | No room below the product list can be set. |
| Marquee | Motion direction | Forward, Reverse | The running line always moves the same way; only its speed can be set. |
| Media with text, Product media | Extend media to screen edge |  | The picture cannot run to the screen's edge in picture with text or on the product page. |
| Product hotspots | Hotspot color |  | The points on the lookbook picture are always white until opened. |
| Product hotspots | Inner color |  | The number in a point has a fixed color. |
| Product hotspots | Product title typography | Default, Paragraph, Heading 4, Heading 5, Heading 6 | The product name in the lookbook card has a fixed size. |
| Product hotspots | Product price typography | Default, Paragraph, Heading 4, Heading 5, Heading 6 | The price in the lookbook card has a fixed size. |
| Product information | Sticky add to cart bar |  | The buy bar shows by itself on phones, never on computers, and cannot be turned off. |
| Recommended products | Type | Related, Complementary | The shop itself shows products bought together, or else related ones; only on or off. |
| Recommended products | Style | Grid, Carousel | Recommended products have no choice between grid and slider. |
| Recommended products | Product count | 3-10 | The number of recommended products cannot be set. |
| Quick order list | Variants per page | 5-50 | There is no quick order list. |
| Quick order list | Image |  | There is no quick order list. |
| Quick order list | SKUs |  | There is no quick order list. |
| Slideshow | Gap | 0-30px | The gap between slides is fixed. |
| Slideshow | Content position | On media, Below media | The words of a slide are always on the picture. |
| Slideshow | Pagination | None, Dots, Counter | The slideshow has no dots or counter. |
| Accordion row, Icon | Image icon |  | An icon cannot be a picture of the shop's own. |
| Description, Title, Heading and 3 more | Wrap | Pretty, Balance, None | No setting for how lines of text break. |
| Featured image, Group, Details and 4 more | Mobile width | Fit, Fill, Custom | No own width for phones; one width counts on all screens. |
| Featured image, Details, Comparison slider and 1 more | Height | Fit, Fill | A picture or the product details cannot be set to fill the height. |
| Image | Height | Small, Medium, Large | A picture has a shape and a width but no small, medium or large height, and there is no blog. |
| Image, Blog card | Border thickness | 0-10px | There is no blog, so no blog picture or blog card border. |
| Image | Border opacity | 0-100% | There is no blog, and our borders have no see-through setting. |
| Details | Date |  | There is no blog, so no post date. |
| Details | Author |  | There is no blog, so no post author. |
| Carousel content | Card height | Fit, Fill | Cards in a slider cannot be set to fit or fill the height. |
| Cart products | Gap | 8-36px | The space between cart products is fixed. |
| Cart products | Aspect ratio | Auto, Portrait, Square | Cart products show no photo at all, so there is no photo shape. |
| Cart products, Menu, Accordion and 1 more | Dividers |  | No switch for lines between cart products, questions or menu links. |
| Cart products | Vendor |  | The brand name cannot be shown in the cart. |
| Cart products, Search input, Contact form and 2 more | Style | Default, Custom | Input boxes (search, quantity, cart) have no design of their own. |
| Summary | Extend to screen edge |  | The cart summary cannot run to the edge of the screen. |
| Title | Cart |  | The word over the cart is fixed. |
| Title | Cart count |  | No switch for the number of items beside the cart title. |
| Collection image | Height | 0-100% | A collection picture has no own height. |
| Collection info | Navigation | Above carousel, Inside carousel | The place of the slider arrows is fixed. |
| Collection info | Background | None, Circle, Square | The slider arrows always stand on a circle. |
| Collection | Show count |  | The number of products in a collection cannot be shown in a list of collections. |
| Blog card | Borders | None, Solid | There is no blog, so no blog card. |
| Product media | Constrain to screen height | Off, Maintain aspect ratio, Crop to fit | Product photos cannot be limited to the height of the screen. |
| Product media | Constrain to screen height |  | Product photos cannot be limited to the height of the screen. |
| Product media | Media fit | Cover, Contain | Product photos always fill their frame and are cut; showing the whole photo is not a choice. |
| Product media | Video looping |  | Products have photos only, no videos. |
| Product media | Hide unselected variant media |  | The photo of the chosen option opens, but the other photos cannot be hidden. |
| Product media | Icons | Arrows, Chevrons, Large arrows, Large chevrons | The product photos have no arrows on the page, so no arrow look. |
| Product media | Pagination | Dots, Counter, Thumbnails | Always small photos under the large one; no dots or counter. |
| Product media | Mobile pagination | Dots, Counter, Hint, Thumbnails | Always small photos on phones too; no dots, counter or hint. |
| Product media | Desktop position | Left, Bottom, Right | The small photos are always below the large one. |
| Product media | Desktop width | 44-72px | The size of the small photos is fixed. |
| Price | Show sale price first |  | The order of sale price and old price is fixed. |
| Logo | Hide logo on home page |  | The logo cannot be hidden on the home page. |
| Menu | Top level size | 10px, 12px, 14px, 16px, 18px | The top menu letters have no size of their own; they only grow or shrink together with the normal text of the whole shop, bodySize). |
| Menu | Submenu size | Small, Medium, Large | The size of the letters in the opened menu cannot be set. |
| Menu | Media type | None, Collection images, Featured products, Featured collections | The opened menu shows links only, no collection pictures or products. |
| Menu | Image ratio | Auto, Portrait, Square | The menu has no product pictures. |
| Menu | Image ratio | Auto, Landscape, Square | The menu has no collection pictures. |
| Menu | Image corner radius | 0-32px | The menu has no pictures, so no corners for them. |
| Menu | Navigation bar |  | No bar with menu links on phones; our bottom tab bar is another thing with five fixed links. |
| Menu | Navigation bar background color |  | There is no phone bar with menu links, so no background color. |
| Menu | Navigation bar text color |  | There is no phone bar with menu links, so no text color. |
| Menu | Accordion |  | Links under a link always fold in the phone menu; there is no switch. |
| Menu | Expand first group |  | The first group of the phone menu cannot start open. |
| Slide | Media type | Image, Video | Slides take pictures only, no video. |
| Media | Loop |  | A video cannot be set to repeat. |
| Media, Video | Autoplay |  | A video cannot be set to play by itself. |
| Group, Header | Height | Fit, Fill, Custom | There are no groups of blocks with their own height; only a whole section has one. |
| View all button, Button, Submit button and 1 more | Mobile width | Fit, Custom | A button has no own width for phones. |
| Product media | Type | Grid, Carousel | The product page always shows one large photo with small ones; a photo grid is not a choice. |
| Product media | Columns | 1, 2 | There is no product photo grid, so no columns. |
| Product media | Full width first image |  | There is no product photo grid, so no wide first photo. |
| Product media | Desktop pagination | Dots, Counter, Thumbnails | Always small photos; no dots or counter. |
| Accordion, Disclosures, Menu | Icon | Caret, Plus | The sign beside a question is always a plus. |
| Buy buttons | Always stack buttons |  | The place of "Add to cart" and "Buy now" is fixed. |
| Buy buttons | Show pickup availability |  | Store pickup is only at checkout; it cannot be shown on the product page. |
| Buy buttons | Show physical stores |  | A list of physical stores cannot be shown on the product page. |
| Buy buttons | Gift card form |  | There are no gift cards, so no form for who gets one. |
| Buy buttons | Button style | Default, Custom | There are no gift cards, so no button style for them. |
| Buy buttons | Selected button style | Default, Custom | There are no gift cards, so no style for the chosen button. |
| Buy buttons | Input style | Input field, Custom | There are no gift cards, so no input style for them. |
| Comparison slider | Text on images |  | The words on the before/after pictures are always shown. |
| Comparison slider | Image 1 |  | The word on the first picture is fixed. |
| Comparison slider | Image 2 |  | The word on the second picture is fixed. |
| Comparison slider | Position | Top, Bottom | The before/after words are always at the bottom. |
| Comparison slider | Slider color |  | The before/after line is always white. |
| Comparison slider | Slider inner color |  | The sign on the before/after handle is always black on white. |
| Disclosures | Title preset | Default, Paragraph, Heading 1, Heading 2, Heading 3, Heading 4, Heading 5, Heading 6 | The question words have no size or text style. |
| Email signup | Border | All, Underline, None | Our sign-up opens WhatsApp and has no email box, so no border for it. |
| Email signup | Display | Text, Arrow | The sign-up button always shows words; an arrow alone is not a choice. |
| Email signup | Integrated button |  | Our sign-up has no email box the button could stand in. |
| Filtering and sorting | Text label case | Default, Uppercase | No capital letters setting for the filter words. |
| Filtering and sorting | Text labels for swatches |  | The option filter is a plain list without color circles. |
| Filtering and sorting | Text labels for applied filters |  | Chosen filters are not shown as labels, so there is no setting. |
| Filtering and sorting | Grid layout control |  | Buyers get no button to change the size of the grid. |
| Jumbo text | Repeat animation |  | No setting to play the movement again. |
| Menu | Show as accordion on mobile |  | Footer links cannot fold on phones. |
| Menu | Link preset | Default, Paragraph, Heading 1, Heading 2, Heading 3, Heading 4, Heading 5, Heading 6 | Footer links have no size or text style of their own; they only change together with the normal text of the whole shop. |
| Page | Page |  | The content of a page cannot be shown inside a section. |
| Popup link | Behavior | Default, Drawer | There is no general popup link, and the size guide always opens as a window, not from the side. |
| Price | Tax information |  | No switch to show tax words under the price; they are only in the cart. |
| Special instructions | Description |  | The extra fields at checkout have no description, and the product page has no such field. |
| Special instructions | Max characters | 25-250 | The longest answer is fixed at 200 letters. |
| Special instructions | Placeholder text |  | Extra fields have no example text inside the box. |
| Special instructions | Placeholder text |  | Extra fields have no example text inside the box. |
| Product inventory | Low stock threshold | 0-100 | "Only N left" always starts at 5; the limit in the stock list does not change what buyers see. |
| Recommended products | Product count | 2-10 | The number of suggested products on the product page is fixed. |
| Review stars | Style | Outline, Shaded, Single | The stars have one fixed look. |
| Review stars | Review count |  | The number of reviews is always shown beside the stars. |
| Review stars | Preset | Paragraph, Heading 1, Heading 2, Heading 3, Heading 4, Heading 5, Heading 6 | The stars have no size or text style. |
| Social media links | TikTok |  | No TikTok link. |
| Social media links | Threads |  | No Threads link. |
| Social media links | Bluesky |  | No Bluesky link. |
| Social media links | Snapchat |  | No Snapchat link. |
| Social media links | Tumblr |  | No Tumblr link. |
| Social media links | Vimeo |  | No Vimeo link. |
| Social media links | Custom link |  | No free link among the social profiles; only known sites are accepted. |
| Swatches | Mobile alignment | Left, Center, Right | Color circles on cards have no own place for phones. |
| Variant picker | Style | Dropdowns, Buttons | Options are always buttons; a dropdown is not a choice. |
| Variant picker | Variant style | Default, Custom | The option buttons have no design of their own. |
| Variant picker | Selected variant style | Default, Custom | The chosen option button has no design of its own. |
| Video | Loop video |  | A video cannot be set to repeat. |
| Video | Cover image |  | No own cover picture for a video. |
| Video | Alt text |  | A video has a visible caption but no hidden description. |
| Video | Mobile width | 0-100% | A video has no own width for phones. |

## Partly there

### Larger features

| Feature | Value | Server work | What is missing |
|---|---|---|---|
| Product page put together from parts | High | No | Parts can be moved or left out. Missing: own blocks (text, picture, fold) between them, free placement, and a price-on-request page, since the buy button cannot be switched off. |
| Collapsible rows on the product page | High | No | Folds exist only in sections over or under the product. Missing: folding description, details, delivery and returns beside the photos, with icons. Own text per product needs the product-data row. |
| Size chart pop-up, also different per product | High | No | One size guide for the whole shop, so a shoe shop with shirts cannot use it properly. Letting a product page design carry its own guide closes most of it. |
| Buy now button | High | No | Built as a switch with its own words. Missing: on or off for some products only, on the featured product section, and on the phone's sticky buy bar. |
| Related and pairs-well-with products, also picked by hand | High | No | The row says own title, number, slider and hand-picking are missing. They work today for a group of products: switch off the automatic list and put a section with a hand-picked collection on that group's page design. Missing: title, number and slider for the automatic list, and a simple picker on the product itself. Only that last part needs a stored list per product. |
| Quick add and quick view from the card | High | No | One tap adds a product without options. Missing: a panel to pick size and color from the card, with photos and price. The card already has the variants, so no new route should be needed. |
| Filters on lists, collections and search | High | Yes | Price, one option and sorting on categories and all products. Missing: several choices together, in stock, brand, type, tag, rating, filters on collections and search, removable chips, color circles, own names and order. Needs the product queries extended. |
| Video from the shop's own files | High | Yes | A video must be a YouTube link (opens YouTube) or an https file. Owners with a video on their phone cannot upload it. Needs the public media route to serve video in parts, with size limits. |
| Own settings per screen size | High | No | Phones have their own picture, letter size, alignment, space, column behavior and visibility, and large text shrinks by itself. Missing: other block order, width, own padding, slider on phones but grid on computers, and any tablet values. |
| Planned design changes that end by themselves | High | Yes | Single sections can start and end at a set time, which covers a festival banner. Missing: a whole theme, menu, offer bar or popup with dates. Dates on modules need no server work; a planned publish needs a background job. |
| Build a whole store by describing it | High | Yes | One description picks a theme and writes home page texts in the draft. Missing: choosing sections by itself, other pages, colors from a logo, and pictures. |
| Change any built-in wording | High | No | Not fully missing: six modules and every section title already take the shop's own words. Still fixed: Add to cart, Sold out, Checkout, In stock, Save, Share, Ask, filter and sort words, the titles of reviews and related products, and the policy link names. |
| Popups with triggers, page rules and repeat timing | High | No | One welcome popup with a code. Missing: more than one, opening on leaving or at a scroll point, chosen pages or devices, start and end dates, showing again after some days, and a small teaser. All of it can run in the browser. |
| Product photo gallery layouts and swiping | High | No | On phones the large photo cannot be swiped to the next one. Missing: small photos at the side, a grid or stack of all photos, dots or a counter, and showing the whole photo without cutting it. |
| More at the price: percent saved, tax line, rating, brand | High | No | Missing under the name and price: stars that lead to the reviews, '20% off', 'inclusive of all taxes', brand and code, and a choice of when 'only a few left' shows. The stars, saving and tax setting are known already; brand only has to be added to the product query. |
| Saved products page and heart on the cards | High | No | A buyer can save a product but never see the saved ones. Missing: a page with them, a heart with a count in the header, and a heart on the cards. Saved ids are of variants, so the existing cart or product answer has to be used or slightly widened. |
| Blocks inside blocks (nested containers, stacks with their own box) | Medium | No | A blank section has up to six columns with blocks, but a block cannot hold others. Missing: a group block with its own direction, gap, background and border. One level of grouping is the small option. |
| Duplicate, copy, paste and rename sections and blocks | Medium | No | Sections can be duplicated, pasted on any page and renamed. Missing for blocks: copying a whole block into another section (only its look is copied), dragging it to another section, and naming it. |
| Hide without deleting | Medium | No | Sections have an eye button. A single block, slide or question cannot be hidden for everyone; it has to be deleted. |
| Announcement bar with several rotating lines | Medium | No | Lines rotate with a pause button. Missing: chosen speed, the bar's own colors, start and end dates, and social icons in it. |
| Logo and browser tab icon | Medium | No | Logo upload and size are there. The tab icon is always the logo, which is unreadable when it is wide; a separate square icon is missing. So is a light logo for a see-through header. |
| Multi-level drop-down menus | Medium | No | A top link can open one list of links. The second nested level is missing. The menu also holds at most 8 top links. |
| Menu links to anything | Medium | No | Home, lists, categories, collections, products, pages, sections by name and https links work. Missing: search, customer account, email, phone and a list already filtered. |
| Color palette and named colors | Medium | No | Sections with a color scheme, and buttons and labels with a tone, do change with the palette. Only single color fields (block fill, text, border, own section color) are frozen as a hex value, and there are no extra named colors. |
| Product order inside a collection | Medium | Yes | Built: own order for hand-picked collections, price, name and newest. Best selling is missing as an order for a collection or list; a best sellers section exists. |
| Different page designs for products and lists, with rules | Medium | No | Built: own product and list pages for chosen products, categories with sub-categories, and collections. Missing: rules by tag, brand or price, "all except", and dates. |
| Own product card and blocks filled with live product data | Medium | No | The card's parts, order and look can be set, but a block cannot show just one product's title, price or stock in a free layout. A free card builder is large; more card parts (brand, stock left, detail row) is the small option. |
| Search suggestions while typing | Medium | Yes | Suggestions work from two letters. Missing: the photo and price in them, and categories or collections as results. The route's answer has to carry more. |
| Cart panel look, empty cart and free delivery bar | Medium | No | Missing: products or a button in an empty cart, suggestions in the panel (the cart page has them), own colors, and an "add this much more for free delivery" bar. The bar has to read the shipping rates from the cart answer. |
| Order note | Medium | No | Built at checkout, with gift message, delivery date and own fields. Missing: a note on the cart page and a changeable label for it. |
| Checkout look | Medium | No | Checkout uses the shop's logo, colors and fonts. Missing: its own settings such as a trust line, payment icons, a simpler header without the menu, and it is not shown in the builder. |
| Picture that keeps its main part in view | Medium | No | The picture block has an exact point; banners and slides have five places; the picture behind a section, galleries and product photos have none. Missing: the same point everywhere, and one for phones. |
| More icons | Medium | No | Only 8 icons for trust badges, notes and icon blocks. A larger fixed set (food, gifts, hand-made, organic, payment, sizes) is simple; uploading own icon files is a safety risk, and a picture does the job. |
| Own grid with items that span rows and columns | Medium | No | Column shares and one collage are fixed. Missing: mixed grids where a picture takes two rows or columns. More ready collage layouts are the small option. |
| Sticky parts and header that hides on scroll down | Medium | No | The header sticks or not, and the phone has a sticky buy bar. Missing: a header that hides when scrolling down and comes back, and a block or column that stays while the rest scrolls. |
| Preview a page design with any product or category | Medium | No | The builder chooses the example. The owner cannot choose which product, category or collection is shown, for example one with long text, many options or sold out. |
| New sections and text by AI, changes in plain words | Medium | Yes | AI can make or rewrite one section from a description. Missing: help inside a single text field (shorter, translate), and orders such as "make the buttons green and move reviews up". New block types by AI stay out, as the fixed contract allows none. |
| Own product data on the page, and pages from entries | Medium | Yes | Products have detail rows shown as a table. Missing: named fields such as care or wash guide that a block can show, and pages made for every entry. A "show this detail row" block is the small option, without server work. |
| Designed password and coming-soon page | Medium | No | Works with logo, colors and a message. Missing: sections on it, a picture, a countdown to the opening and a "Tell me on WhatsApp" button. It must keep hiding the rest of the shop. |
| Hand-picked products straight in a section | Medium | No | To show six chosen products the owner first has to leave the builder and make a collection. A product list field with a picker and drag order closes it. |
| Fixed lines in the footer | Medium | No | The four policy links cannot be renamed, moved or grouped, the name cannot be the logo, and there is no copyright or company line. Columns of links have no titles. |
| Look of the WhatsApp chat button | Medium | No | Missing: own color, words on phones, only on chosen pages, opening hours, and a message that names the product on a product page. |
| Letter weights and italics that really show | Medium | No | Light looks like normal, and bold and black look the same, because the font files do not exist. Add the missing weights, or offer only those that work. |
| More layouts for the ready sections | Medium | No | Questions, trust badges, numbers, steps, offer and quote have one look each. Missing: two columns, beside a picture, icons on top or at the side, a row that moves by itself, and more than four badges or numbers. |
| Room for a larger design | Medium | Yes | Theme, all pages, designs and saved sections share one 128 KB draft. Second languages, own wording, popups and more designs will fill it. Needs a larger limit or separate storage for saved sections and translations. |
| Block picker with categories, search and preview | Low | No | Blocks are grouped by category with icons. Missing: search and a small preview of the block. With 16 kinds this matters little. |
| Layers panel with search | Low | No | The outline lists every section and its blocks, with drag, hide and rename for sections. Only searching in the list and the block-level tools are missing. |
| Account sign-in in the header without leaving the page | Low | No | There is an account icon and a sign-in page with a WhatsApp code. Missing: a sign-in panel over the page and own links in the account menu. |
| Gradient backgrounds | Low | No | Two colors with an angle on sections. Missing: radial, color positions, see-through, presets, and gradients on blocks or buttons. |
| Color picker with eyedropper and recent colors | Low | No | Slider, hex and the shop's colors work. Missing: an eyedropper, recent colors and RGB entry. |
| Page width and spacing | Low | No | Named steps for the whole shop and pixels per section. Missing: an exact page width and the space between product cards. |
| Scroll-linked movement with start and end values | Low | No | Entry and one background zoom follow the scroll. Missing: parallax, blur, turn or scale on any block, with chosen ranges. Mostly decoration, and a cost on cheap phones. |
| Design that changes at a scroll point | Low | No | It exists for one part, the see-through header, so 'missing' is too strong. For any other part two looks are not possible; a header that gets lower when scrolling is the only useful extra. |
| Scrolling text ticker | Low | No | Runs with three speeds, stops under the pointer and has a pause. Missing: links in it, direction, outlined or large letters, faded edges, pictures between texts. |
| Account and sign-in page look | Low | No | Sections can stand over and under the account page. Missing: a picture beside the sign-in and products for a buyer without orders. |
| Pictures cut to a shape | Low | No | Five shapes. Missing: arch, oval, blob, hexagon and the like from a fixed list. |
| Hide a part when its data is empty | Low | No | Empty pictures, reviews, descriptions and lists already disappear. Own conditions such as "only when on sale" or "only with tag X" are missing. |
| Map and several shop addresses | Low | No | No list of branches with own hours, phone and directions, and no map picture. A list of addresses with a picture and a directions button is enough; a live map loads an outside site. |
| Two people in the builder at the same time | Low | No | Nothing is overwritten, but the second person only gets an error and has to reload and lose their changes. Offer to look at the newer draft and to keep one's own part. |
| Move a whole design to another shop | Low | No | An owner with two shops can carry sections over one at a time, not the theme, menus and pages together. Pictures of the first shop's library do not come along. |

### Sections

| Name | What it does | What is missing |
|---|---|---|
| Custom section | Empty section filled with any blocks | No groups inside groups, no video behind, gap and height only in steps |
| Video | Video in its own section | No upload, autoplay, loop or own cover; YouTube opens on YouTube |
| Email signup | Visitors leave an email for news | No email field |
| Split showcase | Two pictures with words side by side | No words on top of each picture in columns |
| Image compare | Before and after picture with a slider | Only sideways; no own labels, shape, start place or slider colors |
| Large logo | Big logo in a section | Not linked to the shop logo; must be chosen again |
| Carousel | Cards with any content that slide sideways | Cards hold only picture, heading, text and button; no arrow styles |
| Cart drawer | Cart that opens from the side | No own blocks, colors or order of parts |
| Collection links: Text | Collection names as large text links | Categories only; no large text look and no product count |
| Collection list: Bento | Collections in boxes of mixed size | Max 3 boxes; not filled from collections |
| Featured product | One full product to buy on any page | One photo; no options, quantity or own blocks |
| Policies and links | Bottom line with copyright, policies and social links | No copyright line, no own settings |
| Footer | Bottom of every page | No blocks, own colors, logo size, payment icons or sign-up |
| Announcement bar | Thin bar with messages at the top | Time fixed at 5 seconds; no own colors, letters or width |
| Header | Top bar with logo, menu, search and cart | No logo right, hide while scrolling, search place, second logo, language or country |
| Hero | Large opening picture with words and buttons | No video, second picture, own blocks, overlay color, or link on all |
| Hero: Marquee | Large picture with running text on it | Running text cannot stand on the picture |
| Logo section | Shop logo alone, with size and space | Not linked to the shop logo |
| Marquee | Text that runs sideways | No icons, logos, direction or gap |
| Media with text: Editorial | Large picture or video beside own blocks | No video, height choice or picture to the screen edge |
| Media with text: Jumbo text | Picture beside very large words | Words do not fit the width by themselves |
| Recommended products | Products that fit the one being viewed | No count, layout, heading or place; cannot be added as a section |
| Slideshow: Full frame | Large pictures that change | No video, dots, counter or words below the picture |
| 404 main part | Message when a page is not found | Main words, buttons and colors cannot be changed |
| Cart main part | Products and total on the cart page | No own settings, colors or order of parts |
| Collection main part | Products of a collection with filters | No gaps, page width choice or uneven layouts |
| Product information | Photos and all details of a product | No own blocks between parts, no widths or gaps |
| Password main part | Screen of a closed shop | No blocks, picture or own design |
| Search header | Title and search box on the search page | No align, width or letters |
| Search results | Found products in a grid | No own columns, gaps or filters for the search page |

### Blocks

| Name | What it does | What is missing |
|---|---|---|
| Accordion | Group of rows that open and close | No icon choice, dividers or letters for the group |
| Accordion row | One row that opens, with any blocks inside | Holds only text; no icon |
| Announcement | One message in the top bar | No letters or size |
| Card | Box in a carousel with own blocks and background | No other blocks, no own background per card |
| Carousel content | Number of cards, gap and arrows | No gap or arrow style |
| Collection card | One collection with picture and name | No single card block; no words on the picture choice, border or colors |
| Collection card image | Picture of a collection card | No overlay, border or corners of its own |
| Collection title | Name of a collection as text | No separate block that follows the collection's name |
| Product media | Photos and videos of the product | No grid, carousel, thumbnail place, video or corners |
| Featured product media | Photos in the Featured product section | One photo; no slides or own shape |
| Header logo | Logo in the top bar | No own space or second logo for the see-through header |
| Header menu | Menu in the top bar | One level under; no pictures, products, letters or colors of its own |
| Image | Picture with size, shape, link and border | No separate width on phones |
| Slide | One slide with own blocks | No own blocks, video, place or overlay per slide |
| Media | Picture or video beside words | No video there |
| Product card media | Photo on the product card | No border or own shape per list |
| Product details | Column with name, price and buy part | No width, gap, color or own blocks |
| Product list header | Title row above a product list | No own blocks or layout |
| Social link | Link to one social account | No TikTok, Threads, Snapchat, Vimeo or own link |
| Social media links | Row of social icons | Same accounts everywhere; fewer networks, no icon size |
| Buy buttons | Quantity, add to cart and fast pay together | No side-by-side choice, gift card form or store pickup |
| Comparison slider | Before and after picture as a block | Not a block; no upright slider, own labels or colors |
| Disclosures | Legal facts about the product | No look settings |
| Filtering and sorting | Filters above or beside the products | No grid size switch, color circles or several choices; no own colors |
| Policy links | Links to shipping, return and privacy pages | No on/off, names or letters |
| Icon | Small symbol, with own file and link | Few icons; no own icon or link |
| Jumbo text | Words as wide as the page | Does not fit the width by itself |
| Logo block | Shop logo anywhere | Not linked to the shop logo |
| Menu | List of links with a title | Footer only; one list, no title, not a block |
| Popup link | Link that opens a window with own blocks | Only on the product page; one window, no own blocks |
| Price | Price with old price and tax line | No tax line, unit price choice or letters on the product page |
| Product description | Text of the product | No letters, size or color of its own |
| Product inventory | Line that says how many are left | Shows from 5 left, number is fixed; no exact-stock choice |
| Recommended products block | Fitting products inside another section | Not a block; no count or layout |
| Product title | Name of the product | On the product page only the shop's shared heading letters |
| Review stars | Stars and number of reviews | No star color or size; not near the price |
| Variant picker | Buyer chooses size and color | No drop-down; no own colors, width or alignment |
| Video block | Video between other blocks | No upload, autoplay, loop, cover or shape |

### Pages

| Name | What it does | What is missing |
|---|---|---|
| Product page | Page of one product | No own blocks between the parts |
| Collection page | Page with the products of a collection | Fewer layouts; no own blocks in the main part |
| Cart page | Page with the chosen products | The cart itself has no settings |
| Search page | Page with search results | No settings for box and results |
| Page not found (404) | Page for wrong addresses | Main words are fixed |
| Contact page | Page with a contact form | No form |
| Password page | Page of a closed shop | No sections or pictures |
| Customer account pages | Sign-in, orders and addresses | Orders and addresses cannot be designed |
| Policy pages | Shipping, returns, privacy and terms | The ready text cannot be rewritten; no sections |
| Header and footer groups | Sections shown on every page | No added sections there |

### Editor tools

| Name | What it does | What is missing |
|---|---|---|
| Add a block | Pick a block, with search | No search |
| Page menu | Choose which page to edit, with search | No search |
| Scheduled changes (Rollouts) | Design goes live and ends at chosen times | Not for a whole design, colors or header |
| Color palette | Own colors that change everywhere at once | Cannot add more; a picked dot is a copy and does not follow |
| Color schemes | Ready color sets for sections (up to 21) | Cannot add or change a set |
| Gradients | Background that blends colors | No round blend, more colors, position or see-through |
| AI text | AI writes or improves words in a field | No AI button at each field |
| AI blocks | AI makes a new block from a description | Only from our known sections, nothing new |
| Theme store | Choose a ready design | Fewer themes |
| Try a theme | See a design with own products first | Takes the place of the current draft |
| Export a theme | Download the whole design | Not the whole design |
| Upload a theme | Bring in a design from a file | Not a whole design |
| Google title and description | Words shown in search results | Not for collections and categories |
| Theme setting: Logo | Logo, light logo and heights | No light logo; no own height on phones |
| Theme setting: Fonts | Fonts for text, headings and accents | Few fonts; no subheading or accent font |
| Theme setting: Text sizes | Size, height, spacing and case per heading level | Fewer levels; no own font for each level |
| Theme setting: Animations | Page changes, card hover, add to cart movement | No page change or add to cart movement setting |
| Theme setting: Quick add | Add button on product cards | No separate phone choice or own colors for it |
| Theme setting: Swatches | Size, corners and border of color circles | No size or border |

### Theme settings

| Group | Setting | Choices in Shopify | What is missing |
|---|---|---|---|
| Color palette | Color palette |  | Always five fixed colors; the owner cannot add more colors to the palette. |
| Typography | Fonts: Body |  | Only ten fonts to choose from, and no choice of the font's weight or style. |
| Typography | Fonts: Heading |  | Only ten fonts to choose from, and no choice of the font's weight or style. |
| Typography | Heading 1: Font | Heading, Accent | No font choice per heading level for the whole shop, and no accent font. |
| Typography | Heading 1: Case | Default, Uppercase | Cannot be set for this heading level alone. |
| Typography | Heading 2: Font | Heading, Accent | No font choice per heading level for the whole shop, and no accent font. |
| Typography | Heading 2: Case | Default, Uppercase | Cannot be set for this heading level alone. |
| Typography | Heading 3: Font | Heading, Accent, Subheading, Body | No font choice per heading level for the whole shop, and no subheading or accent font. |
| Typography | Heading 3: Case | Default, Uppercase | Cannot be set for this heading level alone. |
| Typography | Heading 4: Font | Heading, Accent, Subheading, Body | No font choice per heading level for the whole shop, and no subheading or accent font. |
| Typography | Heading 4: Case | Default, Uppercase | Cannot be set for this heading level alone. |
| Typography | Heading 5: Font | Heading, Accent, Subheading, Body | There is no fifth heading level for the whole shop, so its font cannot be set. |
| Typography | Heading 5: Size | 10px, 12px, 14px, 16px, 18px, 20px, 24px, 32px, 40px, 48px, 56px, 72px, 88px, 120px, 152px, 184px | There are four heading levels for the whole shop; a fifth one is missing. |
| Typography | Heading 5: Line height | Tight, Normal, Loose | There are four heading levels for the whole shop; a fifth one is missing. |
| Typography | Heading 5: Letter spacing | Tight, Normal, Loose | There are four heading levels for the whole shop; a fifth one is missing. |
| Typography | Heading 5: Case | Default, Uppercase | There is no fifth heading level, so its letters cannot be set alone. |
| Typography | Heading 6: Font | Heading, Accent, Subheading, Body | There is no sixth heading level for the whole shop, so its font cannot be set. |
| Typography | Heading 6: Size | 10px, 12px, 14px, 16px, 18px, 20px, 24px, 32px, 40px, 48px, 56px, 72px, 88px, 120px, 152px, 184px | There are four heading levels for the whole shop; a sixth one is missing. |
| Typography | Heading 6: Line height | Tight, Normal, Loose | There are four heading levels for the whole shop; a sixth one is missing. |
| Typography | Heading 6: Letter spacing | Tight, Normal, Loose | There are four heading levels for the whole shop; a sixth one is missing. |
| Typography | Heading 6: Case | Default, Uppercase | There is no sixth heading level, so its letters cannot be set alone. |
| Page | Page width | Narrow, Normal, Wide | No narrow page for the whole shop; only single sections can be made narrow. |
| Buttons | Pills: Corner radius | 0-40px | No one setting for all small pill labels, and category chips are always fully round. |
| Cart | "Add to cart" auto-opens drawer |  | When the side cart is on it always opens after adding a product; to stop that, the whole side cart must be switched off. |
| Cart | Cart features: Allow note to seller |  | The note box is shown at checkout only, not in the cart or side cart. |
| Product cards | Background |  | The quick add button has no color of its own; it changes together with all main buttons. |
| Product cards | Text |  | The quick add button has no text color of its own; it changes together with all main buttons. |
| Search | Empty state collection |  | It always shows there, not only before a search, and never in the search suggestions. |
| Swatches | Variant images |  | Only on the product page; product cards always show plain color circles. |
| Swatches | Corner radius | 0-100px | Only round or square on the product page; no corner size, photos stay square and circles on cards stay round. |

### Section and block settings

| Used in | Setting | Choices in Shopify | What is missing |
|---|---|---|---|
| Section, Hero, Card and 3 more | Direction | Vertical, Horizontal | Only in a blank section; blocks inside a column always stand under each other, and banners, slides and cards have no choice. |
| Section, Hero, Card and 3 more | Vertical on mobile |  | Only in a blank section. |
| Section, Hero, Card and 4 more | Alignment | Left, Center, Right, Space between | No "space between"; banner and picture with text have fewer choices or none. |
| Section, Hero, 404 and 7 more | Position | Top, Center, Bottom | Not for collection cards, picture with text or the product page. |
| Section, Collection links, Divider and 13 more | Alignment | Left, Center, Right | Not for product list titles, collection tiles, the search page or a divider. |
| Section, Hero, Card and 4 more | Position | Top, Center, Bottom, Space between | No "space between", and not for cards, collection tiles or groups of blocks. |
| Section, Collection list, Blog posts and 17 more | Gap | 0-100px | Four steps instead of pixels; not for other sections, the footer or the cart. |
| Section, Carousel, Collection links and 21 more | Width | Page, Full | Not for the header, footer, product page, product lists or cart by themselves. |
| Section, Hero, Group and 1 more | Custom height | 0-100% | Only fixed steps, no free percent, and nothing for a group or card inside a section. |
| Section, Card, Group and 2 more | Background media | None, Image, Video | No video behind a section; single blocks can only have a color. |
| Section, Carousel, Collection links and 49 more | Background color |  | Not for the footer, top bar, cart or the main part of product and list pages; the footer only has three looks. |
| Section, Hero, Card and 6 more | Video |  | Not in a banner, a slide or behind a section; a YouTube video only opens on YouTube. |
| Section, Hero, Product hotspots and 7 more | Image |  | No second banner picture beside the first, and no picture behind one column, block or the product details. |
| Section, Group | Background overlay |  | Only for whole sections; a single block or column cannot have a picture behind it, so no layer either. |
| Section, Featured image, Carousel content and 10 more | Style | None, Solid | Not for collection tiles, the cart summary, the photo on a product card or the product details. |
| Section, Featured image, Summary and 9 more | Thickness | 0-100px | Not for collection tiles, the cart summary or the product details; 12 px at most. |
| Section, Divider, Featured image and 18 more | Color |  | Not for collection tiles, the cart summary or the product details. |
| Section, Featured image, Image and 12 more | Corner radius | 0-100px | No own setting for collection tiles, the cart summary or the photos on the product page. |
| Section, Carousel, Collection links and 59 more | Top | 0-100px | Not for the footer, the top bar or the main part of the product, list and cart pages. |
| Section, Carousel, Collection links and 59 more | Bottom | 0-100px | Not for the footer, the top bar or the main part of the product, list and cart pages. |
| Carousel, Collection list, Blog posts and 2 more | Columns | 1-8 | Not for recommended products, and never 7 or 8. |
| Carousel, Collection list, Blog posts and 2 more | Mobile columns | 1, 2 | Not for sections on a page. |
| Carousel, Collection list, Blog posts and 2 more | Horizontal gap | 0-100px | Not for product, collection or text cards. |
| Collection list | Type | Grid, Carousel, Bento, Editorial | No bento or editorial layout for collections. |
| Collection list, Blog posts, Featured collection and 1 more | Vertical gap | 0-100px | Not for product, collection or text cards. |
| Collection list | Collection count | 1-16 | At most 8 instead of 16. |
| Blog posts, Featured collection | Type | Grid, Carousel, Editorial | No editorial layout, and no blog posts. |
| Featured product, Product information | Equal columns |  | The featured product is always in equal halves. |
| Policies and links, Announcement bar, Header and 3 more | Divider color |  | Not for the lines in the footer, top bar, phone menu or questions. |
| Announcement bar, Media with text | Section width | Page, Full | At full width only its background runs to the edges; the top bar has no choice. |
| Header | Position | Left, Center, Right | No logo on the right; neither works in the header look with search first. |
| Header | Row | Top, Bottom | No language or country choice to place. |
| Header | Search icon |  | Search cannot be turned off. |
| Header | Sticky header | Always, On scroll up, Never | No "only when scrolling up". |
| Header, Announcement, Description and 11 more | Case | Default, Uppercase | Not for the menu, the top bar, one collection title or the footer. |
| Header | Bottom row background |  | The menu row cannot have a color of its own. |
| Header | Bottom row text |  | The menu row cannot have a color of its own. |
| Header, Cart products, View all button and 9 more | Background |  | Not for the cart number, input fields or the search field. |
| Header, Cart products, View all button and 9 more | Text |  | Not for the cart number, input fields or the search field. |
| Header | Transparent header text |  | No color setting of its own. |
| Hero, Media, Slide | Type | Image, Video | A banner or slide can only have a picture. |
| Hero, Announcement, Card and 6 more | Link |  | A whole banner, card, group or icon cannot be a link. |
| Hero, Product hotspots, Card and 2 more | Media overlay |  | Not for slides, collection tiles or the lookbook. |
| Layered slideshow, Product hotspots | Height | Auto, Small, Medium, Large | The lookbook picture keeps its own height. |
| Layered slideshow, Product media, Image and 2 more | Corner radius | 0-32px | The product page photo only follows the corners of the whole shop. |
| Logo, Announcement, Description and 9 more | Font | Body, Subheading, Heading, Accent | Only two fonts instead of four, and not for the menu, top bar or one collection title. |
| Logo | Height | 16-320px | There is no logo section or block, and at most 100 px. |
| Logo | Width | 10-100% | No real logo block, and no own width for phones. |
| 404 | Height | Auto, Small, Medium, Large, Full screen | The not-found message itself has no height. |
| Cart, Announcement, Content and 22 more | Text color |  | Not for the cart, its title or its summary by themselves. |
| Collection, Search results, Slideshow | Full width on mobile |  | For all screens at once, not only phones, and not for product lists. |
| Collection, Product hotspots, Search results and 4 more | Vertical gap | 0-50px | Not between rows of a list, nor in the lookbook card, collection tiles or menu. |
| Media with text | Media height | Auto, Small, Medium, Large, Full screen | No small, medium, large or full-screen height for the picture. |
| Slideshow | Layout | Full frame, With hints | No setting of its own, and on computers slides are always whole, so no hint of the next one there. |
| Slideshow, Cart products, Product media and 4 more | Corner radius | 0-50px | Not for input fields, the quantity field or the small product photos. |
| Slideshow, Collection info | Icons | Arrows, Chevrons, Large arrows, Large chevrons, None | Only one kind of arrow. |
| Accordion row, Disclosures, Menu and 1 more | Heading |  | Footer menus have no heading, and there is no box for a buyer's note with a product. |
| Accordion row, Icon | Icon | None, Apple, Arrow, Banana, Bottle, Box, Carrot, Chat bubble, Check box, Clipboard, Dairy, Dairy free, Dryer, Eye, Fire, Gluten free, Heart, Iron, Leaf, Leather, Lightning bolt, Lipstick, Lock, Map pin, Nut free, Pants, Paw print, Pepper, Perfume, Plane, Plant, Price tag, Question mark, Recycle, Return, Ruler, Serving dish, Shirt, Shoe, Silhouette, Social: Bluesky, Social: Facebook, Social: Instagram, Social: LinkedIn, Social: Pinterest, Social: Snapchat, Social: Spotify, Social: Threads, Social: TikTok, Social: Tumblr, Social: X (Twitter), Social: Vimeo, Social: YouTube, Social: WhatsApp, Snowflake, Star, Stopwatch, Truck, Washing | Far fewer icons, and none beside a question. |
| Accordion row, Icon | Width | 12-200px | Not over 120 px, and there are no icons beside questions. |
| Announcement, Description, Title and 6 more | Size | Default, 10px, 12px, 14px, 16px, 18px, 20px, 24px, 32px, 40px, 48px, 56px, 72px, 88px, 120px, 152px, 184px | Not for the top bar, or for one title in a ready section. |
| Announcement, Collection title, Text | Weight | Default, Thin, Light, Regular, Medium, Semibold, Bold, Black | No thin or semibold, and not for the top bar or one collection title. |
| Announcement, Description, Title and 7 more | Letter spacing | Tight, Normal, Loose | Not for the top bar or one title by itself. |
| Blog post, Details, Title and 9 more | Alignment |  | Not for the cart title, page titles, or the product page's name, price and description. |
| Description, Title, Heading and 5 more | Preset | Default, Paragraph, Heading 1, Heading 2, Heading 3, Heading 4, Heading 5, Heading 6, Custom | No list of heading styles to pick from, and not for the price or cart title. |
| Description, Title, Heading and 6 more | Line height | Tight, Normal, Loose | Not for one title in a ready section or the price by itself. |
| Description, Featured image, Details and 34 more | Left | 0-100px | No own value for the left side, and nothing for the cart, product page parts or menus. |
| Description, Featured image, Details and 34 more | Right | 0-100px | No own value for the right side, and nothing for the cart, product page parts or menus. |
| Featured image, Card, Image and 4 more | Aspect ratio | Auto, Portrait, Square, Landscape | Product photos are only square or portrait, and before/after and video have a fixed shape. |
| Featured image, Comparison slider, Image and 1 more | Desktop width | Fit, Fill, Custom | Before/after pictures have only three steps and no percent, and the single product card has no width of its own (only its column's). |
| Featured image, Group, Details and 7 more | Custom width | 0-100% | Buttons are only normal or full width; search box, product details, before/after and product card have none. |
| Image, Comparison slider | Border | None, Solid | No border on the before/after pictures themselves, and there is no blog. |
| Details, Title, Comparison slider and 1 more | Preset | Default, Paragraph, Heading 1, Heading 2, Heading 3, Heading 4, Heading 5, Heading 6 | No text style for the cart title alone, the before/after words or a popup link. |
| Title, Heading, Collection title and 1 more | Text |  | Headings are plain text only, and the product description comes from the catalogue as plain text. |
| Title, Collection title, Price and 4 more | Width | Fit, Fill | No fit or fill choice, and nothing for product title, price, SKU or stars. |
| Title, Collection title, Page and 2 more | Max width | Narrow, Normal, None | Not for product title, product description or collection title. |
| Title, Collection title, Comparison slider and 2 more | Background |  | Not behind the product title, product description, collection title or before/after words. |
| Title, Collection title, Comparison slider and 2 more | Corner radius | 0-50 | No pixels, and not for product title, collection title or before/after words. |
| Carousel content, Product image | Thickness | 0-4px | No border on the product photo alone or on slider cards. |
| Carousel content, Collection image, Product image and 2 more | Top | 0-50px | No own value for the top; collection pictures, slider cards and color circles have none. |
| Carousel content, Collection image, Product image and 2 more | Bottom | 0-50px | No own value for the bottom; collection pictures, slider cards and color circles have none. |
| Carousel content, Collection image, Product image and 2 more | Left | 0-50px | No own value for the left; collection pictures, slider cards and color circles have none. |
| Carousel content, Collection image, Product image and 2 more | Right | 0-50px | No own value for the right; collection pictures, slider cards and color circles have none. |
| Cart products, View all button, Search input and 8 more | Borders |  | No border color for input boxes, the quantity box or the option buttons. |
| Collection card | Placement | On image, Below image | Collection cards always have the name below the picture. |
| Collection image, Submit button, Contact form and 1 more | Width | 0-100% | Not for collection pictures, and there is no contact form. |
| Collection info | Placement | Above carousel, Next to carousel | The ready collection sections always have the title above the products. |
| Product media | Enable zoom |  | Not in the featured product section. |
| Price, Email signup | Text preset | Default, Paragraph, Heading 1, Heading 2, Heading 3, Heading 4, Heading 5, Heading 6 | Not for the featured product's price, and our sign-up has no input box. |
| Menu | Menu |  | No more menus to choose from, and no menu block to place in a section or the footer. |
| Text, Email signup, Popup link | Text |  | There is no general popup link with its own words, only the size guide. |
| Media | Image position | Cover, Contain | The whole picture cannot be shown inside a fixed shape with empty room around it. |
| Group, Details, Header | Width | Fit, Fill, Custom | No groups of blocks with a free width, and no own width for the product details. |
| View all button, Button, Submit button and 1 more | Label |  | The "View all" words are fixed, and there is no contact form button. |
| View all button, Button, Email signup | Style | Primary, Secondary, Link, Custom | The "View all" link and the sign-up button have one fixed kind. |
| View all button, Button, Email signup | Link text color |  | Not for the "View all" link or the sign-up. |
| View all button, Button, Submit button and 1 more | Desktop width | Fit, Custom | No width in percent; not for "View all", and there is no contact form. |
| Search input, Email signup | Width | Fill, Custom | The search box has no width setting. |
| Accordion, Disclosures, Menu | Heading preset | Default, Paragraph, Heading 1, Heading 2, Heading 3, Heading 4, Heading 5, Heading 6 | Only for the title over the questions, not for each question or for menu headings. |
| Add to cart, Submit button | Style | Primary, Secondary, Custom | "Add to cart" cannot get its own style apart from the others, and there is no contact form. |
| Comparison slider, Filtering and sorting | Direction | Horizontal, Vertical | Before/after slides only from side to side, not up and down. |
| Email signup | Custom width | 20-100% | Only three steps (normal, medium, narrow), no percent. |
| Filtering and sorting | Filters |  | Collections and search results have no price or option filter at all. |
| Special instructions | Property name |  | Once for the whole order at checkout, not for each product on its page. |
| Special instructions | Input type | Text, Checkbox | At checkout only, not on the product page. |
| Special instructions | Checkbox label |  | At checkout only, not on the product page. |
| Special instructions | Input required to add item to cart |  | It is needed to place the order, not to add a product to the cart. |
| Product inventory | Show low stock quantity |  | The switch hides the whole stock line, with "In stock" and the shipping date; the number left cannot be hidden alone, and it always shows at 5 or fewer. |
| Spacer | Size | 0-100% | No percent, and no own size for phones. |
| Spacer | Size | 0-400px | Not up to 400 px, and no own size for phones (it gets smaller there by itself). |
| Video | Source | Uploaded, External URL | A video cannot be uploaded or picked in the builder. |
| Video | URL |  | Only a link to a video file plays in the shop; YouTube opens on YouTube, and Vimeo links do not work. |
| Video | Bottom | 0-32px | No own value for the bottom. |
| Video | Left | 0-32px | No own value for the left. |
| Video | Right | 0-32px | No own value for the right. |

## Left out on purpose

- App store and free code (Liquid, scripts): buyers sign in and pay on the same address.
- Own CSS: missing today. A protected version (design only, inside its own section, never at checkout or sign-in) is possible and waits for a decision.
- Shop Pay, follow on Shop and app blocks: they only work inside Shopify.
