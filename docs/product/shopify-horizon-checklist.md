# Every Shopify setting beside ours

Made 2026-12-16 from the published Horizon theme (the editor compared on screen says 4.5.0) and the official guides. 1,639 settings, 470 of them different. Each was compared with our code and checked a second time. The score counts "partly" as half and leaves out what only works inside Shopify. A low score does not mean the shop looks wrong there, only that the owner cannot change it.

| Part | Have | Partly | Missing | Not for us | Score |
|---|---|---|---|---|---|
| Theme settings | 43 | 30 | 59 | 1 | 44% |
| Section and block settings | 44 | 114 | 172 | 7 | 31% |
| **All 470 settings** | 87 | 144 | 231 | 8 | 34% |
| Sections | 15 | 30 | 16 | 1 | 49% |
| Blocks | 10 | 38 | 30 | 3 | 37% |
| Pages | 4 | 10 | 7 | 0 | 43% |
| Editor tools | 30 | 19 | 42 | 5 | 43% |
| **All sections, blocks, pages and tools** | 59 | 97 | 95 | 9 | 43% |

## Theme settings

### Logo and favicon

| No. | Setting and choices | Ours | What is missing | Where |
|---|---|---|---|---|
| 1 | Default logo (image_picker) | Have |  | Header settings, Logo picture: src/components/commerce/store-site/builder-inspector.tsx:206; src/lib/commerce/shop-templates.ts:201 |
| 2 | Inverse logo (image_picker) | **Missing** | No second logo for a see-through header on a dark picture; the same logo is always used. |  |
| 3 | Desktop height (range: 12-100px) | Have | The smallest size is 20 px, not 12 px. | Header settings, Logo size 20 to 100 px: src/lib/commerce/shop-design.ts:67 |
| 4 | Mobile height (range: 12-100px) | **Missing** | No own logo size for phones; the shop makes a large logo smaller there by itself. |  |
| 5 | Favicon (image_picker) | **Missing** | No own picture for the browser tab; the logo is always used (src/app/s/[handle]/layout.tsx:34). |  |

### Color palette

| No. | Setting and choices | Ours | What is missing | Where |
|---|---|---|---|---|
| 6 | color_palette (color_palette) | Partly | Always five fixed colors; the owner cannot add more colors to the palette. | Theme, Colors: ready color sets and five shop colors (main, second, background, card, text): src/components/commerce/store-site/builder-theme.tsx:130-131; src/lib/commerce/shop-templates.ts:56 |

### Typography

| No. | Setting and choices | Ours | What is missing | Where |
|---|---|---|---|---|
| 7 | Colors: Text (color) | Have |  | Theme, Colors, Text: src/components/commerce/store-site/builder-theme.tsx:131; src/lib/commerce/shop-templates.ts:61 |
| 8 | Fonts: Body (font_picker) | Partly | Only ten fonts to choose from, and no choice of the font's weight or style. | Theme, body font: src/components/commerce/store-site/builder-theme.tsx:140; src/lib/commerce/shop-templates.ts:53 |
| 9 | Fonts: Subheading (font_picker) | **Missing** | No subheading font; there are only a heading font and a body font. |  |
| 10 | Fonts: Heading (font_picker) | Partly | Only ten fonts to choose from, and no choice of the font's weight or style. | Theme, heading font: src/components/commerce/store-site/builder-theme.tsx:140; src/lib/commerce/shop-templates.ts:53 |
| 11 | Fonts: Accent (font_picker) | **Missing** | No accent font; there are only a heading font and a body font. |  |
| 12 | Paragraph: Size (select: 10px, 12px, 14px, 16px, 18px) | Have | Sizes under 14 px are not allowed. | Theme, text sizes, Normal text 14 to 20 px: src/lib/commerce/shop-design.ts:62 |
| 13 | Paragraph: Line height (select: Tight, Normal, Loose) | Have |  | Theme, text sizes, line height of normal text (tight, normal, loose): src/lib/commerce/shop-design.ts:62 |
| 14 | Heading 1: Font (select: Heading, Accent) | Partly | No font choice per heading level for the whole shop, and no accent font. | Only on a single block of a blank section (heading or body font): src/lib/commerce/shop-sections.ts:116 |
| 15 | Heading 1: Size (select: 10px, 12px, 14px, 16px, 18px, 20px, 24px, 32px, 40px, 48px, 56px, 72px, 88px, 120px, 152px, 184px) | Have | The largest size is 120 px, not 184 px; headings in blank sections have their own size. | Theme, text sizes, Banner headings 24 to 120 px: src/lib/commerce/shop-design.ts:58 |
| 16 | Heading 1: Line height (select: Tight, Normal, Loose) | Have |  | Theme, text sizes, line height of banner headings: src/lib/commerce/shop-design.ts:58 |
| 17 | Heading 1: Letter spacing (select: Tight, Normal, Loose) | Have |  | Theme, text sizes, letter spacing of banner headings (tight, normal, wide, wider): src/lib/commerce/shop-design.ts:58 |
| 18 | Heading 1: Case (select: Default, Uppercase) | Partly | Cannot be set for this heading level alone. | Theme, one choice of normal or capital letters for all headings: src/lib/commerce/shop-templates.ts:115; single blocks: src/lib/commerce/shop-sections.ts:117 |
| 19 | Heading 2: Font (select: Heading, Accent) | Partly | No font choice per heading level for the whole shop, and no accent font. | Only on a single block of a blank section (heading or body font): src/lib/commerce/shop-sections.ts:116 |
| 20 | Heading 2: Size (select: 10px, 12px, 14px, 16px, 18px, 20px, 24px, 32px, 40px, 48px, 56px, 72px, 88px, 120px, 152px, 184px) | Have | The largest size is 80 px, not 184 px. | Theme, text sizes, Page titles 18 to 80 px: src/lib/commerce/shop-design.ts:59 |
| 21 | Heading 2: Line height (select: Tight, Normal, Loose) | Have |  | Theme, text sizes, line height of page titles: src/lib/commerce/shop-design.ts:59 |
| 22 | Heading 2: Letter spacing (select: Tight, Normal, Loose) | Have |  | Theme, text sizes, letter spacing of page titles: src/lib/commerce/shop-design.ts:59 |
| 23 | Heading 2: Case (select: Default, Uppercase) | Partly | Cannot be set for this heading level alone. | Theme, one choice of normal or capital letters for all headings: src/lib/commerce/shop-templates.ts:115; single blocks: src/lib/commerce/shop-sections.ts:117 |
| 24 | Heading 3: Font (select: Heading, Accent, Subheading, Body) | Partly | No font choice per heading level for the whole shop, and no subheading or accent font. | Only on a single block of a blank section (heading or body font): src/lib/commerce/shop-sections.ts:116 |
| 25 | Heading 3: Size (select: 10px, 12px, 14px, 16px, 18px, 20px, 24px, 32px, 40px, 48px, 56px, 72px, 88px, 120px, 152px, 184px) | Have | Only 16 to 64 px, not 10 to 184 px. | Theme, text sizes, Section headings 16 to 64 px: src/lib/commerce/shop-design.ts:60 |
| 26 | Heading 3: Line height (select: Tight, Normal, Loose) | Have |  | Theme, text sizes, line height of section headings: src/lib/commerce/shop-design.ts:60 |
| 27 | Heading 3: Letter spacing (select: Tight, Normal, Loose) | Have |  | Theme, text sizes, letter spacing of section headings: src/lib/commerce/shop-design.ts:60 |
| 28 | Heading 3: Case (select: Default, Uppercase) | Partly | Cannot be set for this heading level alone. | Theme, one choice of normal or capital letters for all headings: src/lib/commerce/shop-templates.ts:115; single blocks: src/lib/commerce/shop-sections.ts:117 |
| 29 | Heading 4: Font (select: Heading, Accent, Subheading, Body) | Partly | No font choice per heading level for the whole shop, and no subheading or accent font. | Only on a single block of a blank section (heading or body font): src/lib/commerce/shop-sections.ts:116 |
| 30 | Heading 4: Size (select: 10px, 12px, 14px, 16px, 18px, 20px, 24px, 32px, 40px, 48px, 56px, 72px, 88px, 120px, 152px, 184px) | Have | Only 14 to 40 px, not 10 to 184 px. | Theme, text sizes, Small headings 14 to 40 px: src/lib/commerce/shop-design.ts:61 |
| 31 | Heading 4: Line height (select: Tight, Normal, Loose) | Have |  | Theme, text sizes, line height of small headings: src/lib/commerce/shop-design.ts:61 |
| 32 | Heading 4: Letter spacing (select: Tight, Normal, Loose) | Have |  | Theme, text sizes, letter spacing of small headings: src/lib/commerce/shop-design.ts:61 |
| 33 | Heading 4: Case (select: Default, Uppercase) | Partly | Cannot be set for this heading level alone. | Theme, one choice of normal or capital letters for all headings: src/lib/commerce/shop-templates.ts:115; single blocks: src/lib/commerce/shop-sections.ts:117 |
| 34 | Heading 5: Font (select: Heading, Accent, Subheading, Body) | Partly | There is no fifth heading level for the whole shop, so its font cannot be set. | Only on a single block of a blank section (heading or body font): src/lib/commerce/shop-sections.ts:116 |
| 35 | Heading 5: Size (select: 10px, 12px, 14px, 16px, 18px, 20px, 24px, 32px, 40px, 48px, 56px, 72px, 88px, 120px, 152px, 184px) | Partly | There are four heading levels for the whole shop; a fifth one is missing. | Only on a single block of a blank section, size in px: src/lib/commerce/shop-sections.ts:116 |
| 36 | Heading 5: Line height (select: Tight, Normal, Loose) | Partly | There are four heading levels for the whole shop; a fifth one is missing. | Only on a single block of a blank section, line height: src/lib/commerce/shop-sections.ts:117 |
| 37 | Heading 5: Letter spacing (select: Tight, Normal, Loose) | Partly | There are four heading levels for the whole shop; a fifth one is missing. | Only on a single block of a blank section, letter spacing: src/lib/commerce/shop-sections.ts:117 |
| 38 | Heading 5: Case (select: Default, Uppercase) | Partly | There is no fifth heading level, so its letters cannot be set alone. | Theme, one choice of normal or capital letters for all headings: src/lib/commerce/shop-templates.ts:115; single blocks: src/lib/commerce/shop-sections.ts:117 |
| 39 | Heading 6: Font (select: Heading, Accent, Subheading, Body) | Partly | There is no sixth heading level for the whole shop, so its font cannot be set. | Only on a single block of a blank section (heading or body font): src/lib/commerce/shop-sections.ts:116 |
| 40 | Heading 6: Size (select: 10px, 12px, 14px, 16px, 18px, 20px, 24px, 32px, 40px, 48px, 56px, 72px, 88px, 120px, 152px, 184px) | Partly | There are four heading levels for the whole shop; a sixth one is missing. | Only on a single block of a blank section, size in px: src/lib/commerce/shop-sections.ts:116 |
| 41 | Heading 6: Line height (select: Tight, Normal, Loose) | Partly | There are four heading levels for the whole shop; a sixth one is missing. | Only on a single block of a blank section, line height: src/lib/commerce/shop-sections.ts:117 |
| 42 | Heading 6: Letter spacing (select: Tight, Normal, Loose) | Partly | There are four heading levels for the whole shop; a sixth one is missing. | Only on a single block of a blank section, letter spacing: src/lib/commerce/shop-sections.ts:117 |
| 43 | Heading 6: Case (select: Default, Uppercase) | Partly | There is no sixth heading level, so its letters cannot be set alone. | Theme, one choice of normal or capital letters for all headings: src/lib/commerce/shop-templates.ts:115; single blocks: src/lib/commerce/shop-sections.ts:117 |

### Page

| No. | Setting and choices | Ours | What is missing | Where |
|---|---|---|---|---|
| 44 | Background (color) | Have |  | Theme, Colors, Background: src/components/commerce/store-site/builder-theme.tsx:131; src/lib/commerce/shop-templates.ts:59 |
| 45 | Page width (select: Narrow, Normal, Wide) | Partly | No narrow page for the whole shop; only single sections can be made narrow (src/lib/commerce/shop-sections.ts:270). | Theme, Whole page, Width (normal or wide): src/lib/commerce/shop-templates.ts:111 |

### Animations

| No. | Setting and choices | Ours | What is missing | Where |
|---|---|---|---|---|
| 46 | Page transition (checkbox) | **Missing** | No smooth change from one page to the next; only sections can fade in. |  |
| 47 | Product card to product page transition (checkbox) | **Missing** | No moving picture from the product card to the product page. |  |
| 48 | Add to cart (checkbox) | **Missing** | No add-to-cart animation to switch on or off. |  |
| 49 | Card hover effect (select: None, Lift, Scale, Zoom) | Have | No separate Scale choice; our Lift makes the card slightly larger with a shadow. | Theme, Products, card under the pointer (nothing, rise, closer picture, second picture): src/lib/commerce/shop-templates.ts:127 |

### Badges

| No. | Setting and choices | Ours | What is missing | Where |
|---|---|---|---|---|
| 50 | Position on cards (select: Bottom left, Top left, Top right) | Have | Does nothing on the compact row card; on the overlay card only the top corners work. | Theme, Badges, Place (four corners): src/lib/commerce/shop-design.ts:53 |
| 51 | Corner radius (range: 0-100px) | Have | Up to 20 px, which is already fully round on a small badge; not on the row card. | Theme, Badges, Corners 0 to 20 px: src/lib/commerce/shop-design.ts:53 |
| 52 | Colors: Sale badge background (color) | Have | Not on the compact row card, where the badge is plain text. | Theme, Badges, sale color: src/lib/commerce/shop-design.ts:54 |
| 53 | Colors: Sale badge text (color) | Have | Not on the compact row card, where the badge is plain text. | Theme, Badges, sale text color: src/lib/commerce/shop-design.ts:54 |
| 54 | Colors: Sold out badge background (color) | Have | Not on the compact row card, where the badge is plain text. | Theme, Badges, sold out color: src/lib/commerce/shop-design.ts:54 |
| 55 | Colors: Sold out badge text (color) | Have | Not on the compact row card, where the badge is plain text. | Theme, Badges, sold out text color: src/lib/commerce/shop-design.ts:54 |
| 56 | Typography: Font (select: Body, Subheading, Heading, Accent) | **Missing** | No font choice for badges; they always use the body font. |  |
| 57 | Typography: Case (select: Default, Uppercase) | Have |  | Theme, Badges, Letters (normal or capitals): src/lib/commerce/shop-design.ts:53 |

### Buttons

| No. | Setting and choices | Ours | What is missing | Where |
|---|---|---|---|---|
| 58 | Primary button: Background (color) | Have |  | Theme, Buttons, Main button color: src/lib/commerce/shop-design.ts:33 and 50 |
| 59 | Primary button: Text (color) | Have |  | Theme, Buttons, Main button text color: src/lib/commerce/shop-design.ts:33 and 50 |
| 60 | Primary button: Borders (color) | Have |  | Theme, Buttons, Main button border color: src/lib/commerce/shop-design.ts:33 and 50 |
| 61 | Primary button: Border thickness (range: 0-4px) | Have |  | Theme, Buttons, Main button border 0 to 6 px: src/lib/commerce/shop-design.ts:33 and 50 |
| 62 | Primary button: Corner radius (range: 0-100px) | Have |  | Theme, Buttons, Main button corners 0 to 40 px, or fully round for all buttons: src/lib/commerce/shop-design.ts:33; src/components/commerce/store-site/builder-theme.tsx:157 |
| 63 | Primary button: Font (select: Body, Accent) | Have | The second choice is the heading font, because there is no accent font. | Theme, Buttons, Main button font (body or heading): src/lib/commerce/shop-design.ts:34 |
| 64 | Primary button: Text case (select: Default, Uppercase) | Have |  | Theme, Buttons, Main button letters (normal or capitals): src/lib/commerce/shop-design.ts:34 |
| 65 | Secondary button: Background (color) | Have |  | Theme, Buttons, Second button color: src/lib/commerce/shop-design.ts:33 and 51 |
| 66 | Secondary button: Text (color) | Have |  | Theme, Buttons, Second button text color: src/lib/commerce/shop-design.ts:33 and 51 |
| 67 | Secondary button: Borders (color) | Have |  | Theme, Buttons, Second button border color: src/lib/commerce/shop-design.ts:33 and 51 |
| 68 | Secondary button: Border thickness (range: 0-4px) | Have |  | Theme, Buttons, Second button border 0 to 6 px: src/lib/commerce/shop-design.ts:33 and 51 |
| 69 | Secondary button: Corner radius (range: 0-100px) | Have |  | Theme, Buttons, Second button corners 0 to 40 px, or fully round for all buttons: src/lib/commerce/shop-design.ts:33; src/components/commerce/store-site/builder-theme.tsx:157 |
| 70 | Secondary button: Font (select: Body, Accent) | Have | The second choice is the heading font, because there is no accent font. | Theme, Buttons, Second button font (body or heading): src/lib/commerce/shop-design.ts:34 |
| 71 | Secondary button: Text case (select: Default, Uppercase) | Have |  | Theme, Buttons, Second button letters (normal or capitals): src/lib/commerce/shop-design.ts:34 |
| 72 | Pills: Corner radius (range: 0-40px) | Partly | No one setting for all small pill labels, and category chips are always fully round. | Only the label block of a blank section has its own corners (none, small, medium, large, round): src/lib/commerce/shop-sections.ts:151 with :113; drawn in src/components/shop-public/shop-blocks-more.tsx (LabelBlock) |

### Cart

| No. | Setting and choices | Ours | What is missing | Where |
|---|---|---|---|---|
| 73 | Type (select: Page, Drawer) | Have |  | Modules, Side cart on or off (off opens the cart page): src/lib/commerce/shop-sections.ts:351 |
| 74 | Product title case (select: Default, Uppercase) | **Missing** | No setting for capital letters in product names in the cart. |  |
| 75 | Price font (select: Body, Subheading, Heading, Accent) | **Missing** | No font choice for prices in the cart. |  |
| 76 | "Add to cart" auto-opens drawer (checkbox) | Partly | When the side cart is on it always opens after adding a product; to stop that, the whole side cart must be switched off. | Modules, Side cart on or off (off at first): src/lib/commerce/shop-sections.ts:351; it opens after adding in src/components/shop-public/side-cart.tsx |
| 77 | Cart features: Allow note to seller (checkbox) | Partly | The note box is shown at checkout only, not in the cart or side cart. | Commerce buyer settings, not the builder: src/components/commerce/settings/buyer-settings-panel.tsx:90 |
| 78 | Cart features: Open note to seller by default (checkbox) | **Missing** | No choice to show the note box open or closed. |  |
| 79 | Cart features: Allow discounts in cart (checkbox) | **Missing** | The coupon box is always on the cart page and never in the side cart; there is no switch. |  |
| 80 | Cart features: Show Shop Pay payment options (checkbox) | Not for us | Shop Pay exists only on Shopify. |  |
| 81 | Cart features: Accelerated checkout buttons (checkbox) | **Missing** | No fast payment buttons in the cart and no switch for them. |  |
| 82 | Cart features: Empty cart button link (url) | **Missing** | The button of an empty cart always goes to the home page; its link cannot be changed. |  |
| 83 | Product media: Border style (select: None, Solid) | **Missing** | Cart lines show no product photo, so there is no border to set. |  |
| 84 | Product media: Border thickness (range: 0-10px) | **Missing** | Cart lines show no product photo, so there is no border thickness to set. |  |
| 85 | Product media: Border opacity (range: 0-100%) | **Missing** | Cart lines show no product photo, so there is no border opacity to set. |  |
| 86 | Product media: Corner radius (range: 0-100px) | **Missing** | Cart lines show no product photo, so there are no corners to set. |  |

### Drawers

| No. | Setting and choices | Ours | What is missing | Where |
|---|---|---|---|---|
| 87 | Background color (color) | **Missing** | The side cart has no own background color; it follows the shop's card color. |  |
| 88 | Text color (color) | **Missing** | The side cart has no own text color; it follows the shop's text color. |  |
| 89 | Border color (color) | **Missing** | The lines in the side cart are always light grey; no color setting. |  |

### Icons

| No. | Setting and choices | Ours | What is missing | Where |
|---|---|---|---|---|
| 90 | Stroke (select: Thin, Default, Heavy) | **Missing** | No choice of thin or heavy icon lines. |  |

### Input fields

| No. | Setting and choices | Ours | What is missing | Where |
|---|---|---|---|---|
| 91 | Background (color) | **Missing** | No background color for input fields; most are always white and the search box uses the card color. |  |
| 92 | Text (color) | **Missing** | No text color for input fields; it is fixed. |  |
| 93 | Borders (color) | **Missing** | No border color for input fields; it is always light grey. |  |
| 94 | Border thickness (range: 0-4px) | **Missing** | No border thickness for input fields; it is always 1 px. |  |
| 95 | Corner radius (range: 0-32px) | **Missing** | No own corners for input fields; they follow the one corner size of the whole shop. |  |
| 96 | Text preset (select: Default, Paragraph, Heading 1, Heading 2, Heading 3, Heading 4, Heading 5, Heading 6) | **Missing** | No choice of text style for input fields. |  |

### Popovers and modals

| No. | Setting and choices | Ours | What is missing | Where |
|---|---|---|---|---|
| 97 | Background color (color) | **Missing** | No background color for popups and menus; they follow the shop's card color. |  |
| 98 | Text color (color) | **Missing** | No text color for popups and menus; they follow the shop's text color. |  |
| 99 | Corner radius (range: 0-16px) | **Missing** | No own corners for popups and menus; they follow the one corner size of the whole shop. |  |
| 100 | Border color (color) | **Missing** | No border color for popups and menus. |  |
| 101 | Border thickness (range: 0-10px) | **Missing** | No border thickness for popups and menus. |  |
| 102 | Drop shadow (checkbox) | **Missing** | Popups and menus always have a shadow; it cannot be switched off. |  |
| 103 | Shadow (color) | **Missing** | No shadow color for popups and menus. |  |

### Prices

| No. | Setting and choices | Ours | What is missing | Where |
|---|---|---|---|---|
| 104 | Currency code: Product pages (checkbox) | **Missing** | No switch to show the currency code (like INR) next to the price on product pages. |  |
| 105 | Currency code: Product cards (checkbox) | **Missing** | No switch to show the currency code on product cards. |  |
| 106 | Currency code: Cart items (checkbox) | **Missing** | No switch to show the currency code on cart items. |  |
| 107 | Currency code: Cart total (checkbox) | **Missing** | No switch to show the currency code on the cart total. |  |

### Product cards

| No. | Setting and choices | Ours | What is missing | Where |
|---|---|---|---|---|
| 108 | Quick add (checkbox) | Have | A product with options opens its page instead of a quick choice window. | Theme, Products, card button show or hide, and Quick add of the product lists: src/lib/commerce/shop-design.ts:42; src/components/commerce/store-site/builder-main.tsx:139 |
| 109 | Mobile quick add (checkbox) | **Missing** | No own switch for phones; the button shows on phones and computers alike. |  |
| 110 | Background (color) | Partly | The quick add button has no color of its own; it changes together with all main buttons. | The card button takes the Main button color: src/lib/commerce/shop-design.ts:33 and 50 |
| 111 | Text (color) | Partly | The quick add button has no text color of its own; it changes together with all main buttons. | The card button takes the Main button text color: src/lib/commerce/shop-design.ts:33 and 50 |
| 112 | Media: Show second image on hover (checkbox) | Have | Cannot be used together with Lift or Zoom. | Theme, Products, card under the pointer, Second picture: src/lib/commerce/shop-templates.ts:127 |
| 113 | Media: Show carousel (checkbox) | **Missing** | Photos on a product card cannot be swiped like a slider. |  |

### Search

| No. | Setting and choices | Ours | What is missing | Where |
|---|---|---|---|---|
| 114 | Empty state collection (collection) | Partly | It always shows there, not only before a search, and never in the search suggestions. | A product section with a collection can be added to the search page: src/lib/commerce/shop-sections.ts:649 |
| 115 | Search popover: Product corner radius (range: 0-32px) | **Missing** | Search suggestions show names without product photos, so there are no corners to set. |  |
| 116 | Search popover: Card corner radius (range: 0-16px) | **Missing** | No own corners for the search suggestions; they follow the one corner size of the whole shop. |  |
| 117 | Search popover: Product and card title case (select: Default, Uppercase) | **Missing** | No setting for capital letters in the search suggestions. |  |

### Swatches

| No. | Setting and choices | Ours | What is missing | Where |
|---|---|---|---|---|
| 118 | Variant images (checkbox) | Partly | Only on the product page; product cards always show plain color circles. | Modules, Color circles, Look: photo: src/lib/commerce/shop-sections.ts:356 |
| 119 | Width (range: 16-100px) | **Missing** | The width of color circles is fixed. |  |
| 120 | Height (range: 16-100px) | **Missing** | The height of color circles is fixed. |  |
| 121 | Corner radius (range: 0-100px) | Partly | Only round or square on the product page; no corner size, photos stay square and circles on cards stay round. | Modules, Color circles, Look: circle or square: src/lib/commerce/shop-sections.ts:356 |
| 122 | Borders (select: None, Solid) | **Missing** | Color circles always have a thin border; it cannot be switched off. |  |
| 123 | Border thickness (range: 0-10px) | **Missing** | The border thickness of color circles is fixed at 1 px. |  |
| 124 | Border opacity (range: 0-100%) | **Missing** | The border opacity of color circles is fixed. |  |

### Variant pickers

| No. | Setting and choices | Ours | What is missing | Where |
|---|---|---|---|---|
| 125 | Variant settings: Background (color) | **Missing** | Option buttons have no own background color; they follow the shop's card color. |  |
| 126 | Variant settings: Text (color) | **Missing** | Option buttons have no own text color; they follow the shop's text color. |  |
| 127 | Variant settings: Borders (color) | **Missing** | The border of option buttons is always light grey; no color setting. |  |
| 128 | Selected variants: Background (color) | **Missing** | The chosen option has no own background color; it follows the shop's main color. |  |
| 129 | Selected variants: Text (color) | **Missing** | The chosen option has no own text color; black or white is picked by itself. |  |
| 130 | Selected variants: Borders (color) | **Missing** | The chosen option has no own border color; it follows the shop's main color. |  |
| 131 | Buttons: Border thickness (range: 0-4px) | **Missing** | The border of option buttons is always 1 px. |  |
| 132 | Buttons: Corner radius (range: 0-100px) | **Missing** | Option buttons have no own corners; they follow the one corner size of the whole shop. |  |
| 133 | Buttons: Width (select: Fit, Fill) | **Missing** | Option buttons are always as wide as their words; they cannot fill the row. |  |

## Section and block settings

| No. | Setting and choices | Used in | Ours | What is missing | Where |
|---|---|---|---|---|---|
| 134 | Direction (select: Vertical, Horizontal) | Section, Hero, Card, Slide, Group and 1 more | Partly | Only in a blank section; blocks inside a column always stand under each other, and banners, slides and cards have no choice. | Blank section: 1 to 6 columns side by side (shop-sections.ts:100, shop-sections.ts:231) |
| 135 | Vertical on mobile (checkbox) | Section, Hero, Card, Slide, Group and 1 more | Partly | Only in a blank section. | Blank section, columns on phones: stacked, reversed or side by side (shop-sections.ts:232) |
| 136 | Alignment (select: Left, Center, Right, Space between) | Section, Hero, Card, Slide, Group and 2 more | Partly | No "space between"; banner and picture with text have fewer choices or none. | Place of each block: left, center, right, also apart for phones (shop-sections.ts:110) |
| 137 | Position (select: Top, Center, Bottom) | Section, Hero, 404, Card, Carousel content and 5 more | Partly | Not for collection cards, picture with text or the product page. | Blank section: top, middle, bottom (shop-sections.ts:231); words of banner and slides: top, middle, bottom (shop-sections.ts:165, shop-sections.ts:168) |
| 138 | Align text baseline (checkbox) | Section, Hero, Card, Slide, Group and 1 more | **Missing** | No setting to line up text on its baseline. |  |
| 139 | Alignment (select: Left, Center, Right) | Section, Collection links, Divider, Hero, Logo and 11 more | Partly | Not for product list titles, collection tiles, the search page or a divider. | Blocks and slides: left, center, right (shop-sections.ts:110, shop-sections.ts:168); banner, text and columns: left or center (shop-sections.ts:164, shop-sections.ts:191, shop-sections.ts:206); product cards: all three (shop-design.ts:43) |
| 140 | Position (select: Top, Center, Bottom, Space between) | Section, Hero, Card, Content, Slide and 2 more | Partly | No "space between", and not for cards, collection tiles or groups of blocks. | Place of the words top, middle or bottom: banner (src/lib/commerce/shop-sections.ts:165), slideshow (src/lib/commerce/shop-sections.ts:168) and blank section (src/lib/commerce/shop-sections.ts:231) |
| 141 | Gap (range: 0-100px) | Section, Collection list, Blog posts, Policies and links, Footer and 15 more | Partly | Four steps instead of pixels; not for other sections, the footer or the cart. | Blank section and gallery: none, small, normal, large (shop-sections.ts:231, shop-sections.ts:197); extra room above a block 0-200 px (shop-sections.ts:124) |
| 142 | Width (select: Page, Full) | Section, Carousel, Collection links, Collection list, Custom Liquid and 19 more | Partly | Not for the header, footer, product page, product lists or cart by themselves. | Every section: page or full width (shop-sections.ts:263); whole shop: normal or wide (shop-templates.ts:111) |
| 143 | Height (select: Auto, Small, Medium, Large, Full screen, Custom) | Section, Hero | Have | No own percent value. | Every section: automatic, small, medium, large, full screen (shop-sections.ts:273); banner and slides have their own height (shop-sections.ts:164, shop-sections.ts:168) |
| 144 | Custom height (range: 0-100%) | Section, Hero, Group, Header | Partly | Only fixed steps, no free percent, and nothing for a group or card inside a section. | Height in named steps up to the whole screen: every section (src/lib/commerce/shop-sections.ts:273), banner (:164), slideshow (:168) and blank section (:232) |
| 145 | Background media (select: None, Image, Video) | Section, Card, Group, Details, Header | Partly | No video behind a section; single blocks can only have a color. | Every section: color, two colors or a picture behind it (shop-sections.ts:275) |
| 146 | Background color (color) | Section, Carousel, Collection links, Collection list, Custom Liquid and 47 more | Partly | Not for the footer, top bar, cart or the main part of product and list pages; the footer only has three looks. | Every section (shop-sections.ts:283), every block except the line (shop-sections.ts:124), product cards (shop-design.ts:46) and the header (shop-design.ts:68) |
| 147 | Video (video) | Section, Hero, Card, Slide, Media and 4 more | Partly | Not in a banner, a slide or behind a section; a YouTube video only opens on YouTube. | Video section and video block by a web address (shop-sections.ts:190, shop-sections.ts:142) |
| 148 | Video position (select: Cover, Contain) | Section, Card, Media, Group, Details and 1 more | **Missing** | No choice between fill and whole for a video. |  |
| 149 | Image (image_picker) | Section, Hero, Product hotspots, Card, Slide and 5 more | Partly | No second banner picture beside the first, and no picture behind one column, block or the product details. | Pictures in banner, slides, lookbook, picture block and behind any section (shop-sections.ts:57, shop-sections.ts:139, shop-sections.ts:221, shop-sections.ts:283) |
| 150 | Image position (select: Cover, Fit) | Section, Card, Group, Details, Header | **Missing** | A picture behind a section always fills it; only a picture block can show the whole picture. |  |
| 151 | Background overlay (checkbox) | Section, Group | Partly | Only for whole sections; a single block or column cannot have a picture behind it, so no layer either. | Dark layer over the picture behind any section, 0 to 90 percent (src/lib/commerce/shop-sections.ts:284), and in a blank section, 0 to 80 percent (src/lib/commerce/shop-sections.ts:233); 0 turns it off |
| 152 | Overlay color (color) | Section, Hero, Product hotspots, Card, Image and 2 more | **Missing** | The layer over a picture is always black. |  |
| 153 | Overlay style (select: Solid, Gradient) | Section, Hero, Product hotspots, Card, Image and 2 more | **Missing** | The shop decides itself between an even layer and a fading one. |  |
| 154 | Gradient direction (select: Up, Down) | Section, Hero, Product hotspots, Card, Image and 2 more | **Missing** | The direction of the fade cannot be chosen. |  |
| 155 | Style (select: None, Solid) | Section, Featured image, Carousel content, Summary, Image and 8 more | Partly | Not for collection tiles, the cart summary, the photo on a product card or the product details. | Sections (shop-sections.ts:284), blocks (shop-sections.ts:113, shop-sections.ts:124) and product cards (shop-design.ts:46): a thickness of 0 means no border |
| 156 | Thickness (range: 0-100px) | Section, Featured image, Summary, Image, Collection card and 7 more | Partly | Not for collection tiles, the cart summary or the product details; 12 px at most. | Sections and blocks 0-12 px (shop-sections.ts:284, shop-sections.ts:113), product cards 0-8 px (shop-design.ts:46) |
| 157 | Opacity (range: 0-100%) | Section, Featured image, Carousel content, Summary, Image and 10 more | **Missing** | No see-through setting for a border. |  |
| 158 | Color (color) | Section, Divider, Featured image, Image, Carousel content and 16 more | Partly | Not for collection tiles, the cart summary or the product details. | Border color of sections, blocks, product cards and header (shop-sections.ts:284, shop-sections.ts:113, shop-design.ts:46, shop-design.ts:68) and the color of a line block (shop-sections.ts:145) |
| 159 | Corner radius (range: 0-100px) | Section, Featured image, Image, Carousel content, Summary and 10 more | Partly | No own setting for collection tiles, the cart summary or the photos on the product page. | Sections and blocks in named steps (shop-sections.ts:276, shop-sections.ts:113); product cards and the photo on them 0-40 px (shop-design.ts:46, shop-design.ts:47); six steps for the whole shop (shop-templates.ts:101) |
| 160 | Top (range: 0-100px) | Section, Carousel, Collection links, Collection list, Custom Liquid and 57 more | Partly | Not for the footer, the top bar or the main part of the product, list and cart pages. | Every section: extra space above, 0-240 px (shop-sections.ts:283) |
| 161 | Bottom (range: 0-100px) | Section, Carousel, Collection links, Collection list, Custom Liquid and 57 more | Partly | Not for the footer, the top bar or the main part of the product, list and cart pages. | Every section: extra space below, 0-240 px (shop-sections.ts:283) |
| 162 | Columns (range: 1-8) | Carousel, Collection list, Blog posts, Featured collection, Recommended products | Partly | Not for recommended products, and never 7 or 8. | Product sections 2 to 5 in a row (shop-sections.ts:61); cards, collections and pictures 1 to 6 (shop-sections.ts:68) |
| 163 | Mobile columns (select: 1, 2) | Carousel, Collection list, Blog posts, Featured collection, Recommended products | Partly | Not for sections on a page. | Product list pages: 1 or 2 in a row on phones (shop-sections.ts:683) |
| 164 | Horizontal gap (range: 0-100px) | Carousel, Collection list, Blog posts, Featured collection, Recommended products | Partly | Not for product, collection or text cards. | Gallery pictures and blank section columns: none, small, normal, large (shop-sections.ts:197, shop-sections.ts:231) |
| 165 | Icon (select: Arrows, Chevrons, Large arrows, Large chevrons, None) | Carousel, Collection list, Blog posts, Featured collection, Recommended products | **Missing** | Card sliders always have the same arrows. |  |
| 166 | Icon background (select: None, Circle, Square) | Carousel, Collection list, Blog posts, Featured collection, Recommended products and 1 more | **Missing** | The arrows always stand in a circle. |  |
| 167 | Collections (collection_list) | Collection links, Collection list | Have | At most 8 in one section. | Collection tiles: the owner picks each collection (shop-sections.ts:212) |
| 168 | Layout (select: Spotlight, Text) | Collection links | **Missing** | There is no section of collection links with a picture beside the names. |  |
| 169 | Image position (select: Left, Right) | Collection links | **Missing** | There is no section of collection links with a picture, so no side to choose. |  |
| 170 | Type (select: Grid, Carousel, Bento, Editorial) | Collection list | Partly | No bento or editorial layout for collections. | Collection tiles: grid or slider (shop-sections.ts:69, shop-sections.ts:212); a collage of one large and two small pictures (shop-sections.ts:210) |
| 171 | Carousel on mobile (checkbox) | Collection list, Blog posts, Featured collection, Recommended products | **Missing** | A slider is for all screens, not for phones only. |  |
| 172 | Vertical gap (range: 0-100px) | Collection list, Blog posts, Featured collection, Recommended products | Partly | Not for product, collection or text cards. | Gallery pictures: none, small, normal, large (shop-sections.ts:197) |
| 173 | Collection count (range: 1-16) | Collection list | Partly | At most 8 instead of 16. | The number of collections added to the section (shop-sections.ts:212) |
| 174 | Liquid code (liquid) | Custom Liquid | Not for us |  |  |
| 175 | Thickness (range: 0.5-5px) | Divider | Have | Whole pixels only; the separate divider section has no thickness. | Line block in a blank section, 1-12 px (shop-sections.ts:145) |
| 176 | Corner radius (select: Square, Rounded) | Divider | **Missing** | The ends of a line cannot be made round. |  |
| 177 | Length (range: 5-100%) | Divider | Have | The separate divider section has no length. | Line block in a blank section: width 10-100 percent (shop-sections.ts:145) |
| 178 | Blog (blog) | Blog posts | **Missing** | The shop has no blog. |  |
| 179 | Type (select: Grid, Carousel, Editorial) | Blog posts, Featured collection | Partly | No editorial layout, and no blog posts. | Product sections: grid or slider (shop-sections.ts:61) |
| 180 | Post count (range: 2-10) | Blog posts | **Missing** | The shop has no blog. |  |
| 181 | Mobile card size (select: 1, 2) | Blog posts | **Missing** | The shop has no blog. |  |
| 182 | Product (product) | Featured product, Product highlight, Recommended products, Product card rendering, Hotspot and 1 more | Have | Not for recommended products, which follow the open product. | The owner picks the product in the featured product, the lookbook and the product block (shop-sections.ts:213, shop-sections.ts:222, shop-sections.ts:141) |
| 183 | Media position (select: Left, Right) | Featured product, Product highlight, Media with text, Product information | Have | Not when the product page has the photos on top. | Side of the picture in featured product and picture with text (shop-sections.ts:213, shop-sections.ts:186) and on the product page (shop-sections.ts:664) |
| 184 | Equal columns (checkbox) | Featured product, Product information | Partly | The featured product is always in equal halves. | Product page layout "split" has equal halves, the others do not (shop-templates.ts:104) |
| 185 | Limit product details width (checkbox) | Featured product, Product information | **Missing** | The width of the product details cannot be limited. |  |
| 186 | Gap (range: 0-48px) | Featured product, Product information | **Missing** | The room between photos and details is fixed. |  |
| 187 | Divider thickness (range: 0-5px) | Policies and links, Announcement bar, Header | **Missing** | No line can be set for the footer, the top bar or between the header rows. |  |
| 188 | Divider color (color) | Policies and links, Announcement bar, Header, Menu, Accordion and 1 more | Partly | Not for the lines in the footer, top bar, phone menu or questions. | Color of the line under the header: src/lib/commerce/shop-design.ts:68 (shown in src/components/commerce/store-site/builder-design.tsx, HeaderDesign) |
| 189 | Time to next announcement (range: 2-10sec) | Announcement bar | **Missing** | The top bar always changes after 5 seconds. |  |
| 190 | Section width (select: Page, Full) | Announcement bar, Media with text | Partly | At full width only its background runs to the edges; the top bar has no choice. | Picture with text: page or full width (shop-sections.ts:263) |
| 191 | Position (select: Left, Center, Right) | Header | Partly | No logo on the right; neither works in the header look with search first. | Header: logo left or center; menu left, center, right or below (shop-design.ts:66) |
| 192 | Row (select: Top, Bottom) | Header | Partly | No language or country choice to place. | Menu in the header row or below it (shop-design.ts:66); search as an icon in the header or a bar under it (shop-templates.ts:119) |
| 193 | Customer account menu (link_list) | Header | **Missing** | The account icon always opens the account page; no menu can be picked for it. |  |
| 194 | Search icon (checkbox) | Header | Partly | Search cannot be turned off. | Search as an icon or as a bar (shop-templates.ts:119) |
| 195 | Position (select: Left, Right) | Header, Comparison slider | **Missing** | The side of the search icon and of the before and after words is fixed. |  |
| 196 | Country/Region (checkbox) | Header | **Missing** | Buyers have no country choice. |  |
| 197 | Flag (checkbox) | Header | **Missing** | There are no flags, as there is no country choice. |  |
| 198 | Language selector (checkbox) | Header | **Missing** | Buyers have no language choice. |  |
| 199 | Font (select: Heading, Subheading, Body, Accent) | Header | **Missing** | No font choice for the icons and links at the side of the header. |  |
| 200 | Size (select: 10px, 12px, 14px, 16px, 18px) | Header, Copyright, Policy links | **Missing** | The size of the footer's policy links and small text cannot be set. |  |
| 201 | Height (select: Compact, Standard) | Header | Have |  | Header height, 48-140 px (shop-design.ts:67) |
| 202 | Sticky header (select: Always, On scroll up, Never) | Header | Partly | No "only when scrolling up". | Header stays always, or never (shop-templates.ts:123) |
| 203 | Divider width (select: Page, Full) | Header | **Missing** | No width for a line between header rows. |  |
| 204 | Border thickness (range: 0-5px) | Header | Have |  | Line under the header, 0-6 px (shop-design.ts:68) |
| 205 | Bottom border color (color) | Header | Have |  | Color of the line under the header (shop-design.ts:68) |
| 206 | Menu style (select: Icons, Text) | Header | **Missing** | Account and cart are always icons, never words. |  |
| 207 | Size (select: 12px, 14px, 16px, 18px) | Header | **Missing** | There are no words for account and cart, so no size. |  |
| 208 | Case (select: Default, Uppercase) | Header, Announcement, Description, Title, Menu and 9 more | Partly | Not for the menu, the top bar, one collection title or the footer. | Capitals for text blocks (shop-sections.ts:117), all headings (shop-templates.ts:115), buttons (shop-design.ts:34) and badges (shop-design.ts:53) |
| 209 | Top row background (color) | Header | Have | The same color is used for all rows. | Header background color (shop-design.ts:68) |
| 210 | Top row text (color) | Header | Have | The same color is used for all rows. | Header text color (shop-design.ts:68) |
| 211 | Bottom row background (color) | Header | Partly | The menu row cannot have a color of its own. | Header background color (shop-design.ts:68) |
| 212 | Bottom row text (color) | Header | Partly | The menu row cannot have a color of its own. | Header text color (shop-design.ts:68) |
| 213 | Bubble style (select: Default, Custom) | Header | **Missing** | The number on the cart has one fixed look. |  |
| 214 | Background (color) | Header, Cart products, View all button, Search input, Add to cart and 7 more | Partly | Not for the cart number, input fields or the search field. | Main and second button (shop-design.ts:33), and one button block (shop-sections.ts:124, shop-sections.ts:140) |
| 215 | Text (color) | Header, Cart products, View all button, Search input, Add to cart and 7 more | Partly | Not for the cart number, input fields or the search field. | Main and second button (shop-design.ts:33), and one button block (shop-sections.ts:124, shop-sections.ts:140) |
| 216 | Transparent background (checkbox) | Header, Marquee | Have | One switch for all other pages together, and only over a full-width first section with its own picture or color. | See-through header on the home page (shop-templates.ts:125) and on the other pages (shop-design.ts:70) |
| 217 | Inverse logo (checkbox) | Header | **Missing** | No second logo for a see-through header. |  |
| 218 | Transparent header text (color) | Header | Partly | No color setting of its own. | The text color of the page's first section is also used for the see-through header (shop-sections.ts:284) |
| 219 | Type (select: Image, Video) | Hero, Media, Slide | Partly | A banner or slide can only have a picture. | A blank section can hold a picture block or a video block (shop-sections.ts:139, shop-sections.ts:142) |
| 220 | Stack media (checkbox) | Hero | **Missing** | A banner has one picture, so there is nothing to stack. |  |
| 221 | Show different media on mobile (checkbox) | Hero | Have | Pictures only, no video. | Another picture for phones in banner and slides (shop-sections.ts:66) |
| 222 | Link (url) | Hero, Announcement, Card, Media, Group and 4 more | Partly | A whole banner, card, group or icon cannot be a link. | Links on buttons, picture blocks, gallery, collage, top bar lines and social profiles (shop-sections.ts:63, shop-sections.ts:139, shop-sections.ts:197, shop-sections.ts:210, shop-sections.ts:334, shop-templates.ts:192) |
| 223 | Open link in new tab (checkbox) | Hero, Card, Group, View all button, Button and 1 more | **Missing** | Links to other sites always open in a new tab, and links in the shop never do; there is no choice. |  |
| 224 | Media overlay (checkbox) | Hero, Product hotspots, Card, Image, Slide | Partly | Not for slides, collection tiles or the lookbook. | Dark layer on a banner, 0 to 80 percent (shop-sections.ts:165) |
| 225 | Blurred reflection (checkbox) | Hero | **Missing** | No blurred mirror picture under a banner. |  |
| 226 | Reflection opacity (range: 0-100%) | Hero | **Missing** | There is no mirror picture, so no strength for it. |  |
| 227 | Height (select: Auto, Small, Medium, Large) | Layered slideshow, Product hotspots | Partly | The lookbook picture keeps its own height. | Slideshow height: small, medium, large, full screen (shop-sections.ts:168) |
| 228 | Corner radius (range: 0-32px) | Layered slideshow, Product media, Image, Product card, Recommended products | Partly | The product page photo only follows the corners of the whole shop. | Product cards 0-40 px (shop-design.ts:46), picture blocks and slideshow in named steps (shop-sections.ts:113, shop-sections.ts:276) |
| 229 | Border thickness (range: 0-4px) | Layered slideshow, Cart products, Search input, Buy buttons, Contact form and 2 more | **Missing** | Input fields have no border thickness. |  |
| 230 | Drop shadow (checkbox) | Layered slideshow | Have | We have no layered slideshow. | Shadow of any section, also the slideshow: none, soft, medium, strong (shop-sections.ts:277) |
| 231 | Use inverse logo (checkbox) | Logo | **Missing** | There is only one logo. |  |
| 232 | Font (select: Body, Subheading, Heading, Accent) | Logo, Announcement, Description, Title, Menu and 7 more | Partly | Only two fonts instead of four, and not for the menu, top bar or one collection title. | Text blocks: heading or body font (shop-sections.ts:116); buttons the same (shop-design.ts:34) |
| 233 | Unit (select: Pixel, Percent) | Logo, Spacer | **Missing** | No choice between pixels and percent for logo or empty space. |  |
| 234 | Height (range: 16-320px) | Logo | Partly | There is no logo section or block, and at most 100 px. | Logo in the header, 20-100 px (shop-design.ts:67) |
| 235 | Width (range: 10-100%) | Logo | Partly | No real logo block, and no own width for phones. | The logo picture in a picture block, 10-100 percent wide (shop-sections.ts:127, shop-sections.ts:139) |
| 236 | Custom mobile size (checkbox) | Logo, Spacer | **Missing** | Phones get a smaller size by themselves; it cannot be set. |  |
| 237 | Height (range: 16-160px) | Logo | **Missing** | The logo has no own height for phones. |  |
| 238 | Direction (select: Vertical) | 404, Blog post, Page | Have | This is fixed; there is nothing to choose, as the setting has only one value. | Sections of a page always stand one under the other (src/components/shop-public/shop-sections.tsx:576) |
| 239 | Height (select: Auto, Small, Medium, Large, Full screen) | 404 | Partly | The not-found message itself has no height. | Sections added to the not-found page have a height (shop-sections.ts:273, shop-sections.ts:649) |
| 240 | Text color (color) | Cart, Announcement, Content, Description, Details and 20 more | Partly | Not for the cart, its title or its summary by themselves. | Every section (shop-sections.ts:284), text blocks (shop-sections.ts:124), product cards (shop-design.ts:46), header (shop-design.ts:68) and shop text (shop-templates.ts:61) |
| 241 | Type (select: Grid, Editorial) | Collection, Search results | **Missing** | Product lists have no editorial layout. |  |
| 242 | Card size (select: Small, Medium, Large, Extra large) | Collection, Search results | Have | Set as a number of cards, not as a size. | Product lists: 2 to 5 cards in a row on computers (shop-sections.ts:676) |
| 243 | Mobile card size (select: Small, Large) | Collection, Search results | Have |  | Product lists: 1 or 2 cards in a row on phones (shop-sections.ts:683) |
| 244 | Auto load products on scroll (checkbox) | Collection, Search results | **Missing** | More products do not load by scrolling; there are page links. |  |
| 245 | Products per page (range: 8-36) | Collection, Search results | **Missing** | A page always has 24 products. |  |
| 246 | Full width on mobile (checkbox) | Collection, Search results, Slideshow | Partly | For all screens at once, not only phones, and not for product lists. | Slideshow: full width (shop-sections.ts:263) |
| 247 | Horizontal gap (range: 0-50px) | Collection, Search results | **Missing** | The room between products in a list is fixed. |  |
| 248 | Vertical gap (range: 0-50px) | Collection, Product hotspots, Search results, Collection card, Blog card and 2 more | Partly | Not between rows of a list, nor in the lookbook card, collection tiles or menu. | Product card: room between its words, 0-32 px (shop-design.ts:45) |
| 249 | Left padding (range: 0-100px) | Collection, Search results | **Missing** | No side room for product lists. |  |
| 250 | Right padding (range: 0-100px) | Collection, Search results | **Missing** | No side room for product lists. |  |
| 251 | Top padding (range: 0-100px) | Collection, Search results | **Missing** | No room above the product list can be set. |  |
| 252 | Bottom padding (range: 0-100px) | Collection, Search results | **Missing** | No room below the product list can be set. |  |
| 253 | Motion direction (select: Forward, Reverse) | Marquee | **Missing** | The running line always moves the same way; only its speed can be set. |  |
| 254 | Media width (select: Narrow, Medium, Wide) | Media with text | Have |  | Picture with text: picture small, half or large (shop-sections.ts:186) |
| 255 | Media height (select: Auto, Small, Medium, Large, Full screen) | Media with text | Partly | No small, medium, large or full-screen height for the picture. | Picture with text: the picture's shape sets its height (shop-sections.ts:186) |
| 256 | Extend media to screen edge (checkbox) | Media with text, Product media | **Missing** | The picture cannot run to the screen's edge in picture with text or on the product page. |  |
| 257 | Hotspot color (color) | Product hotspots | **Missing** | The points on the lookbook picture are always white until opened. |  |
| 258 | Inner color (color) | Product hotspots | **Missing** | The number in a point has a fixed color. |  |
| 259 | Product title typography (select: Default, Paragraph, Heading 4, Heading 5, Heading 6) | Product hotspots | **Missing** | The product name in the lookbook card has a fixed size. |  |
| 260 | Product price typography (select: Default, Paragraph, Heading 4, Heading 5, Heading 6) | Product hotspots | **Missing** | The price in the lookbook card has a fixed size. |  |
| 261 | Sticky add to cart bar (checkbox) | Product information | **Missing** | The buy bar shows by itself on phones, never on computers, and cannot be turned off. |  |
| 262 | Collection (collection) | Featured collection, Collection image, Collection card | Have |  | Collection for the product section, the product list block and each collection tile (shop-sections.ts:178, shop-sections.ts:154, shop-sections.ts:212) |
| 263 | Product count (range: 1-16) | Featured collection | Have | A collection section shows at most 12. | Number of products: 2-12 in a collection section, 1-12 in a block, 2-24 in a product grid (shop-sections.ts:179, shop-sections.ts:154, shop-sections.ts:183) |
| 264 | Type (select: Related, Complementary) | Recommended products | **Missing** | The shop itself shows products bought together, or else related ones; only on or off. |  |
| 265 | Style (select: Grid, Carousel) | Recommended products | **Missing** | Recommended products have no choice between grid and slider. |  |
| 266 | Product count (range: 3-10) | Recommended products | **Missing** | The number of recommended products cannot be set. |  |
| 267 | Variants per page (range: 5-50) | Quick order list | **Missing** | There is no quick order list. |  |
| 268 | Image (checkbox) | Quick order list | **Missing** | There is no quick order list. |  |
| 269 | SKUs (checkbox) | Quick order list | **Missing** | There is no quick order list. |  |
| 270 | Layout (select: Full frame, With hints) | Slideshow | Partly | No setting of its own, and on computers slides are always whole, so no hint of the next one there. | Slideshow at full width shows whole slides on phones; at page width the next slide peeks in: src/lib/commerce/shop-sections.ts:263; src/components/shop-public/shop.module.css (.bleed .slide) |
| 271 | Gap (range: 0-30px) | Slideshow | **Missing** | The gap between slides is fixed. |  |
| 272 | Corner radius (range: 0-50px) | Slideshow, Cart products, Product media, Search input, Buy buttons and 2 more | Partly | Not for input fields, the quantity field or the small product photos. | Slideshow corners in named steps (shop-sections.ts:276) |
| 273 | Media height (select: Auto, Small, Medium, Large) | Slideshow | Have | No height that follows the picture. | Slideshow height: small, medium, large, full screen (shop-sections.ts:168) |
| 274 | Content position (select: On media, Below media) | Slideshow | **Missing** | The words of a slide are always on the picture. |  |
| 275 | Icons (select: Arrows, Chevrons, Large arrows, Large chevrons, None) | Slideshow, Collection info | Partly | Only one kind of arrow. | Slideshow arrows on or off (shop-sections.ts:168) |
| 276 | Pagination (select: None, Dots, Counter) | Slideshow | **Missing** | The slideshow has no dots or counter. |  |
| 277 | Auto-rotate slides (checkbox) | Slideshow | Have |  | Slideshow changes by itself, on or off (shop-sections.ts:168) |
| 278 | Speed (range: 3-7s) | Slideshow | Have |  | Seconds for each slide, 3-10 (shop-sections.ts:168) |
| 279 | Heading (text) | Accordion row, Disclosures, Menu, Special instructions | Partly | Footer menus have no heading, and there is no box for a buyer's note with a product. | Question of a fold block or of the questions section (shop-sections.ts:149, shop-sections.ts:189) |
| 280 | Open row by default (checkbox) | Accordion row | Have | Not in the ready questions section. | Fold block: closed or open at first (shop-sections.ts:149) |
| 281 | Icon (select: None, Apple, Arrow, Banana, Bottle, Box, Carrot, Chat bubble, Check box, Clipboard, Dairy, Dairy free, Dryer, Eye, Fire, Gluten free, Heart, Iron, Leaf, Leather, Lightning bolt, Lipstick, Lock, Map pin, Nut free, Pants, Paw print, Pepper, Perfume, Plane, Plant, Price tag, Question mark, Recycle, Return, Ruler, Serving dish, Shirt, Shoe, Silhouette, Social: Bluesky, Social: Facebook, Social: Instagram, Social: LinkedIn, Social: Pinterest, Social: Snapchat, Social: Spotify, Social: Threads, Social: TikTok, Social: Tumblr, Social: X (Twitter), Social: Vimeo, Social: YouTube, Social: WhatsApp, Snowflake, Star, Stopwatch, Truck, Washing) | Accordion row, Icon | Partly | Far fewer icons, and none beside a question. | Icon block with 8 icons (shop-sections.ts:91, shop-sections.ts:143) |
| 282 | Image icon (image_picker) | Accordion row, Icon | **Missing** | An icon cannot be a picture of the shop's own. |  |
| 283 | Width (range: 12-200px) | Accordion row, Icon | Partly | Not over 120 px, and there are no icons beside questions. | Icon block: size up to 120 px (shop-sections.ts:143) |
| 284 | Text (inline_richtext) | Announcement | Have | Plain words only, without bold or italic. | Top bar text, one line or up to four that change (shop-templates.ts:205, shop-sections.ts:334) |
| 285 | Size (select: Default, 10px, 12px, 14px, 16px, 18px, 20px, 24px, 32px, 40px, 48px, 56px, 72px, 88px, 120px, 152px, 184px) | Announcement, Description, Title, Heading, Collection title and 4 more | Partly | Not for the top bar, or for one title in a ready section. | Text blocks up to 160 px, also apart for phones (shop-sections.ts:116); five kinds of text for the whole shop (shop-design.ts:58-62) |
| 286 | Weight (select: Default, Thin, Light, Regular, Medium, Semibold, Bold, Black) | Announcement, Collection title, Text | Partly | No thin or semibold, and not for the top bar or one collection title. | Text blocks: light, normal, medium, bold, black (shop-sections.ts:116); product name on cards (shop-design.ts:48) |
| 287 | Letter spacing (select: Tight, Normal, Loose) | Announcement, Description, Title, Heading, Collection title and 5 more | Partly | Not for the top bar or one title by itself. | Text blocks: tight, normal, wide, wider (shop-sections.ts:117); the same for five kinds of text in the shop (shop-design.ts:58-62) |
| 288 | Alignment (text_alignment) | Blog post, Details, Title, Heading, Collection title and 7 more | Partly | Not for the cart title, page titles, or the product page's name, price and description. | Text blocks: left, center, right (shop-sections.ts:110); product cards too (shop-design.ts:43) |
| 289 | Preset (select: Default, Paragraph, Heading 1, Heading 2, Heading 3, Heading 4, Heading 5, Heading 6, Custom) | Description, Title, Heading, Collection title, Price and 3 more | Partly | No list of heading styles to pick from, and not for the price or cart title. | Heading block in four sizes, text block in three (shop-sections.ts:137, shop-sections.ts:138); headings of a section in three sizes (shop-sections.ts:272) |
| 290 | Line height (select: Tight, Normal, Loose) | Description, Title, Heading, Collection title, Text and 4 more | Partly | Not for one title in a ready section or the price by itself. | Text blocks: tight, normal, loose (shop-sections.ts:117); the same for five kinds of text in the shop (shop-design.ts:58-62) |
| 291 | Wrap (select: Pretty, Balance, None) | Description, Title, Heading, Collection title, Text and 1 more | **Missing** | No setting for how lines of text break. |  |
| 292 | Left (range: 0-100px) | Description, Featured image, Details, Title, Card and 32 more | Partly | No own value for the left side, and nothing for the cart, product page parts or menus. | Room inside a block, 0-80 px, same on all four sides: src/lib/commerce/shop-sections.ts:124 |
| 293 | Right (range: 0-100px) | Description, Featured image, Details, Title, Card and 32 more | Partly | No own value for the right side, and nothing for the cart, product page parts or menus. | Room inside a block, 0-80 px, same on all four sides: src/lib/commerce/shop-sections.ts:124 |
| 294 | Aspect ratio (select: Auto, Portrait, Square, Landscape) | Featured image, Card, Image, Product media, Product image and 2 more | Partly | Product photos are only square or portrait, and before/after and video have a fixed shape. | Shape of the picture block: src/lib/commerce/shop-sections.ts:139; gallery :197; product photos of the whole shop: src/lib/commerce/shop-templates.ts:99 |
| 295 | Desktop width (select: Fit, Fill, Custom) | Featured image, Comparison slider, Image, Product card | Partly | Before/after pictures have only three steps and no percent, and the single product card has no width of its own (only its column's). | Width of the picture block, 10-100% of its column: src/lib/commerce/shop-sections.ts:139; before/after section: width of what is inside, normal, medium or narrow: src/lib/commerce/shop-sections.ts:270 |
| 296 | Custom width (range: 0-100%) | Featured image, Group, Details, View all button, Header and 5 more | Partly | Buttons are only normal or full width; search box, product details, before/after and product card have none. | Width of heading, text, picture, video, list and quote blocks, 10-100%: src/lib/commerce/shop-sections.ts:127 |
| 297 | Mobile width (select: Fit, Fill, Custom) | Featured image, Group, Details, Header, Comparison slider and 2 more | **Missing** | No own width for phones; one width counts on all screens. |  |
| 298 | Height (select: Fit, Fill) | Featured image, Details, Comparison slider, Image | **Missing** | A picture or the product details cannot be set to fill the height. |  |
| 299 | Height (select: Small, Medium, Large) | Image | **Missing** | A picture has a shape and a width but no small, medium or large height, and there is no blog. |  |
| 300 | Border (select: None, Solid) | Image, Comparison slider | Partly | No border on the before/after pictures themselves, and there is no blog. | Border around the whole before/after section: src/lib/commerce/shop-sections.ts:284 |
| 301 | Border thickness (range: 0-10px) | Image, Blog card | **Missing** | There is no blog, so no blog picture or blog card border. |  |
| 302 | Border opacity (range: 0-100%) | Image | **Missing** | There is no blog, and our borders have no see-through setting. |  |
| 303 | Date (checkbox) | Details | **Missing** | There is no blog, so no post date. |  |
| 304 | Author (checkbox) | Details | **Missing** | There is no blog, so no post author. |  |
| 305 | Preset (select: Default, Paragraph, Heading 1, Heading 2, Heading 3, Heading 4, Heading 5, Heading 6) | Details, Title, Comparison slider, Popup link | Partly | No text style for the cart title alone, the before/after words or a popup link. | Size of all page titles, the cart title too: src/lib/commerce/shop-design.ts:59 |
| 306 | Show alignment (checkbox) | Details, Heading | Not for us | A hidden Shopify switch that owners never see. |  |
| 307 | Text (richtext) | Title, Heading, Collection title, Text | Partly | Headings are plain text only, and the product description comes from the catalogue as plain text. | Text block with bold, italic, links and lists: src/lib/commerce/shop-sections.ts:138; heading block: :137 |
| 308 | Width (select: Fit, Fill) | Title, Collection title, Price, Text, Product title and 2 more | Partly | No fit or fill choice, and nothing for product title, price, SKU or stars. | Width of heading and text blocks in percent: src/lib/commerce/shop-sections.ts:127 |
| 309 | Max width (select: Narrow, Normal, None) | Title, Collection title, Page, Text, Product title | Partly | Not for product title, product description or collection title. | Width of what is inside a section (normal, medium, narrow): src/lib/commerce/shop-sections.ts:270; block width in percent: :127 |
| 310 | Background (checkbox) | Title, Collection title, Comparison slider, Text, Product title | Partly | Not behind the product title, product description, collection title or before/after words. | Color behind a heading or text block: src/lib/commerce/shop-sections.ts:124 |
| 311 | Corner radius (range: 0-50) | Title, Collection title, Comparison slider, Text, Product title | Partly | No pixels, and not for product title, collection title or before/after words. | Corners of a heading or text block, fixed steps: src/lib/commerce/shop-sections.ts:113 |
| 312 | Card height (select: Fit, Fill) | Carousel content | **Missing** | Cards in a slider cannot be set to fit or fill the height. |  |
| 313 | Thickness (range: 0-4px) | Carousel content, Product image | Partly | No border on the product photo alone or on slider cards. | Border of the whole product card, 0-8 px: src/lib/commerce/shop-design.ts:46 |
| 314 | Top (range: 0-50px) | Carousel content, Collection image, Product image, Product card, Swatches | Partly | No own value for the top; collection pictures, slider cards and color circles have none. | Room around the words, 0-32 px, and around the photo, 0-24 px, of product cards: src/lib/commerce/shop-design.ts:45 |
| 315 | Bottom (range: 0-50px) | Carousel content, Collection image, Product image, Product card, Swatches | Partly | No own value for the bottom; collection pictures, slider cards and color circles have none. | Room around the words of product cards, 0-32 px: src/lib/commerce/shop-design.ts:45 |
| 316 | Left (range: 0-50px) | Carousel content, Collection image, Product image, Product card, Swatches | Partly | No own value for the left; collection pictures, slider cards and color circles have none. | Room around the words, 0-32 px, and around the photo, 0-24 px, of product cards: src/lib/commerce/shop-design.ts:45 |
| 317 | Right (range: 0-50px) | Carousel content, Collection image, Product image, Product card, Swatches | Partly | No own value for the right; collection pictures, slider cards and color circles have none. | Room around the words, 0-32 px, and around the photo, 0-24 px, of product cards: src/lib/commerce/shop-design.ts:45 |
| 318 | Gap (range: 8-36px) | Cart products | **Missing** | The space between cart products is fixed. |  |
| 319 | Aspect ratio (select: Auto, Portrait, Square) | Cart products | **Missing** | Cart products show no photo at all, so there is no photo shape. |  |
| 320 | Dividers (checkbox) | Cart products, Menu, Accordion, Disclosures | **Missing** | No switch for lines between cart products, questions or menu links. |  |
| 321 | Vendor (checkbox) | Cart products | **Missing** | The brand name cannot be shown in the cart. |  |
| 322 | Style (select: Default, Custom) | Cart products, Search input, Contact form, Email signup, Quantity | **Missing** | Input boxes (search, quantity, cart) have no design of their own. |  |
| 323 | Borders (color) | Cart products, View all button, Search input, Add to cart, Button and 6 more | Partly | No border color for input boxes, the quantity box or the option buttons. | Border color of the shop's two kinds of buttons: src/lib/commerce/shop-design.ts:33; of one button block: src/lib/commerce/shop-sections.ts:113 |
| 324 | Extend to screen edge (checkbox) | Summary | **Missing** | The cart summary cannot run to the edge of the screen. |  |
| 325 | Cart (inline_richtext) | Title | **Missing** | The word over the cart is fixed. |  |
| 326 | Cart count (checkbox) | Title | **Missing** | No switch for the number of items beside the cart title. |  |
| 327 | Placement (select: On image, Below image) | Collection card | Partly | Collection cards always have the name below the picture. | Category look: tiles have the name on the picture, circles have it below: src/lib/commerce/shop-sections.ts:173 |
| 328 | Aspect ratio (select: Auto, Portrait, Square, Custom) | Collection image | Have | Fixed shapes only, no own width and height. | Picture shape in the collection list section: src/lib/commerce/shop-sections.ts:212 |
| 329 | Width (range: 0-100%) | Collection image, Submit button, Contact form, Video | Partly | Not for collection pictures, and there is no contact form. | Width of the video block, 10-100%: src/lib/commerce/shop-sections.ts:142 |
| 330 | Height (range: 0-100%) | Collection image | **Missing** | A collection picture has no own height. |  |
| 331 | Placement (select: Above carousel, Next to carousel) | Collection info | Partly | The ready collection sections always have the title above the products. | Blank section with words in one column and a product slider in the next: src/lib/commerce/shop-sections.ts:154 |
| 332 | Navigation (select: Above carousel, Inside carousel) | Collection info | **Missing** | The place of the slider arrows is fixed. |  |
| 333 | Background (select: None, Circle, Square) | Collection info | **Missing** | The slider arrows always stand on a circle. |  |
| 334 | Show count (checkbox) | Collection | **Missing** | The number of products in a collection cannot be shown in a list of collections. |  |
| 335 | Borders (select: None, Solid) | Blog card | **Missing** | There is no blog, so no blog card. |  |
| 336 | Constrain to screen height (select: Off, Maintain aspect ratio, Crop to fit) | Product media | **Missing** | Product photos cannot be limited to the height of the screen. |  |
| 337 | Constrain to screen height (checkbox) | Product media | **Missing** | Product photos cannot be limited to the height of the screen. |  |
| 338 | Media fit (select: Cover, Contain) | Product media | **Missing** | Product photos always fill their frame and are cut; showing the whole photo is not a choice. |  |
| 339 | Enable zoom (checkbox) | Product media | Partly | Not in the featured product section. | Photo zoom module on the product page: src/lib/commerce/shop-sections.ts:354 |
| 340 | Video looping (checkbox) | Product media | **Missing** | Products have photos only, no videos. |  |
| 341 | Hide unselected variant media (checkbox) | Product media | **Missing** | The photo of the chosen option opens, but the other photos cannot be hidden. |  |
| 342 | Icons (select: Arrows, Chevrons, Large arrows, Large chevrons) | Product media | **Missing** | The product photos have no arrows on the page, so no arrow look. |  |
| 343 | Pagination (select: Dots, Counter, Thumbnails) | Product media | **Missing** | Always small photos under the large one; no dots or counter. |  |
| 344 | Mobile pagination (select: Dots, Counter, Hint, Thumbnails) | Product media | **Missing** | Always small photos on phones too; no dots, counter or hint. |  |
| 345 | Desktop position (select: Left, Bottom, Right) | Product media | **Missing** | The small photos are always below the large one. |  |
| 346 | Desktop width (range: 44-72px) | Product media | **Missing** | The size of the small photos is fixed. |  |
| 347 | Show sale price first (checkbox) | Price | **Missing** | The order of sale price and old price is fixed. |  |
| 348 | Text preset (select: Default, Paragraph, Heading 1, Heading 2, Heading 3, Heading 4, Heading 5, Heading 6) | Price, Email signup | Partly | Not for the featured product's price, and our sign-up has no input box. | Heading size of one section, the sign-up too: src/lib/commerce/shop-sections.ts:272 |
| 349 | Hide logo on home page (checkbox) | Logo | **Missing** | The logo cannot be hidden on the home page. |  |
| 350 | Menu (link_list) | Menu | Partly | No more menus to choose from, and no menu block to place in a section or the footer. | One top menu and one list of footer links: src/lib/commerce/shop-sections.ts:729 |
| 351 | Top level size (select: 10px, 12px, 14px, 16px, 18px) | Menu | **Missing** | The top menu letters have no size of their own; they only grow or shrink together with the normal text of the whole shop (src/lib/commerce/shop-design-css.ts, bodySize). |  |
| 352 | Submenu size (select: Small, Medium, Large) | Menu | **Missing** | The size of the letters in the opened menu cannot be set. |  |
| 353 | Media type (select: None, Collection images, Featured products, Featured collections) | Menu | **Missing** | The opened menu shows links only, no collection pictures or products. |  |
| 354 | Image ratio (select: Auto, Portrait, Square) | Menu | **Missing** | The menu has no product pictures. |  |
| 355 | Image ratio (select: Auto, Landscape, Square) | Menu | **Missing** | The menu has no collection pictures. |  |
| 356 | Image corner radius (range: 0-32px) | Menu | **Missing** | The menu has no pictures, so no corners for them. |  |
| 357 | Navigation bar (checkbox) | Menu | **Missing** | No bar with menu links on phones; our bottom tab bar is another thing with five fixed links. |  |
| 358 | Navigation bar background color (color) | Menu | **Missing** | There is no phone bar with menu links, so no background color. |  |
| 359 | Navigation bar text color (color) | Menu | **Missing** | There is no phone bar with menu links, so no text color. |  |
| 360 | Accordion (checkbox) | Menu | **Missing** | Links under a link always fold in the phone menu; there is no switch. |  |
| 361 | Expand first group (checkbox) | Menu | **Missing** | The first group of the phone menu cannot start open. |  |
| 362 | Read only (checkbox) | Heading | Not for us | A hidden Shopify switch that owners never see. |  |
| 363 | Horizontal position (range: 0-100) | Hotspot | Have |  | Lookbook point, place from the left, 2-98%: src/lib/commerce/shop-sections.ts:222 |
| 364 | Vertical position (range: 0-100) | Hotspot | Have |  | Lookbook point, place from the top, 2-98%: src/lib/commerce/shop-sections.ts:222 |
| 365 | Ratio (select: Portrait, Square, Landscape) | Image | Have |  | Shape of the picture block: src/lib/commerce/shop-sections.ts:139 |
| 366 | Text (text) | Text, Email signup, Popup link | Partly | There is no general popup link with its own words, only the size guide. | Text block: src/lib/commerce/shop-sections.ts:138; sign-up heading: :199; size guide link words: :339 |
| 367 | Media type (select: Image, Video) | Slide | **Missing** | Slides take pictures only, no video. |  |
| 368 | Loop (checkbox) | Media | **Missing** | A video cannot be set to repeat. |  |
| 369 | Autoplay (checkbox) | Media, Video | **Missing** | A video cannot be set to play by itself. |  |
| 370 | Image position (select: Cover, Contain) | Media | Partly | The whole picture cannot be shown inside a fixed shape with empty room around it. | Picture shape "auto" shows the whole picture, the other shapes cut it to fill: picture block (src/lib/commerce/shop-sections.ts:139) and picture with text (src/lib/commerce/shop-sections.ts:186) |
| 371 | Width (select: Fit, Fill, Custom) | Group, Details, Header | Partly | No groups of blocks with a free width, and no own width for the product details. | Thirteen column layouts of a blank section: src/lib/commerce/shop-sections.ts:100; four product page layouts: src/lib/commerce/shop-templates.ts:104 |
| 372 | Height (select: Fit, Fill, Custom) | Group, Header | **Missing** | There are no groups of blocks with their own height; only a whole section has one. |  |
| 373 | Sticky on desktop (checkbox) | Details | Have | It is one of four layouts, not a switch for each layout. | Product page layout "sticky": src/lib/commerce/shop-templates.ts:104 |
| 374 | Label (text) | View all button, Button, Submit button, Email signup | Partly | The "View all" words are fixed, and there is no contact form button. | Button block words: src/lib/commerce/shop-sections.ts:140; sign-up button words: :199 |
| 375 | Style (select: Primary, Secondary, Link, Custom) | View all button, Button, Email signup | Partly | The "View all" link and the sign-up button have one fixed kind. | Button block: filled, accent, outline or plain, with its own colors: src/lib/commerce/shop-sections.ts:140 |
| 376 | Link text color (color) | View all button, Button, Email signup | Partly | Not for the "View all" link or the sign-up. | Text color of a plain button block: src/lib/commerce/shop-sections.ts:124 |
| 377 | Desktop width (select: Fit, Custom) | View all button, Button, Submit button, Contact form | Partly | No width in percent; not for "View all", and there is no contact form. | Button block: normal or full width: src/lib/commerce/shop-sections.ts:140 |
| 378 | Mobile width (select: Fit, Custom) | View all button, Button, Submit button, Contact form | **Missing** | A button has no own width for phones. |  |
| 379 | Type (select: Grid, Carousel) | Product media | **Missing** | The product page always shows one large photo with small ones; a photo grid is not a choice. |  |
| 380 | Columns (select: 1, 2) | Product media | **Missing** | There is no product photo grid, so no columns. |  |
| 381 | Full width first image (checkbox) | Product media | **Missing** | There is no product photo grid, so no wide first photo. |  |
| 382 | Desktop pagination (select: Dots, Counter, Thumbnails) | Product media | **Missing** | Always small photos; no dots or counter. |  |
| 383 | Width (select: Fill, Custom) | Search input, Email signup | Partly | The search box has no width setting. | Width of what is inside the sign-up section, three steps: src/lib/commerce/shop-sections.ts:270 |
| 384 | Icon (select: Caret, Plus) | Accordion, Disclosures, Menu | **Missing** | The sign beside a question is always a plus. |  |
| 385 | Heading preset (select: Default, Paragraph, Heading 1, Heading 2, Heading 3, Heading 4, Heading 5, Heading 6) | Accordion, Disclosures, Menu | Partly | Only for the title over the questions, not for each question or for menu headings. | Heading size of the questions section: src/lib/commerce/shop-sections.ts:272 |
| 386 | Style (select: Primary, Secondary, Custom) | Add to cart, Submit button | Partly | "Add to cart" cannot get its own style apart from the others, and there is no contact form. | Design of all main buttons of the shop: src/lib/commerce/shop-design.ts:50 |
| 387 | Always stack buttons (checkbox) | Buy buttons | **Missing** | The place of "Add to cart" and "Buy now" is fixed. |  |
| 388 | Show pickup availability (checkbox) | Buy buttons | **Missing** | Store pickup is only at checkout; it cannot be shown on the product page. |  |
| 389 | Show physical stores (checkbox) | Buy buttons | **Missing** | A list of physical stores cannot be shown on the product page. |  |
| 390 | Gift card form (checkbox) | Buy buttons | **Missing** | There are no gift cards, so no form for who gets one. |  |
| 391 | Button style (select: Default, Custom) | Buy buttons | **Missing** | There are no gift cards, so no button style for them. |  |
| 392 | Selected button style (select: Default, Custom) | Buy buttons | **Missing** | There are no gift cards, so no style for the chosen button. |  |
| 393 | Input style (select: Input field, Custom) | Buy buttons | **Missing** | There are no gift cards, so no input style for them. |  |
| 394 | Image 1 (image_picker) | Comparison slider | Have | Only as a section, not as a block inside another one. | "Before" picture of the before/after section: src/lib/commerce/shop-sections.ts:218 |
| 395 | Image 2 (image_picker) | Comparison slider | Have | Only as a section, not as a block inside another one. | "After" picture of the before/after section: src/lib/commerce/shop-sections.ts:218 |
| 396 | Direction (select: Horizontal, Vertical) | Comparison slider, Filtering and sorting | Partly | Before/after slides only from side to side, not up and down. | Filters above or beside the products: src/lib/commerce/shop-sections.ts:685 |
| 397 | Text on images (checkbox) | Comparison slider | **Missing** | The words on the before/after pictures are always shown. |  |
| 398 | Image 1 (text) | Comparison slider | **Missing** | The word on the first picture is fixed. |  |
| 399 | Image 2 (text) | Comparison slider | **Missing** | The word on the second picture is fixed. |  |
| 400 | Position (select: Top, Bottom) | Comparison slider | **Missing** | The before/after words are always at the bottom. |  |
| 401 | Slider color (color) | Comparison slider | **Missing** | The before/after line is always white. |  |
| 402 | Slider inner color (color) | Comparison slider | **Missing** | The sign on the before/after handle is always black on white. |  |
| 403 | Open by default (checkbox) | Disclosures | Have | The ready questions section always starts closed. | Question block starts closed or open: src/lib/commerce/shop-sections.ts:149 |
| 404 | Title preset (select: Default, Paragraph, Heading 1, Heading 2, Heading 3, Heading 4, Heading 5, Heading 6) | Disclosures | **Missing** | The question words have no size or text style. |  |
| 405 | Custom width (range: 20-100%) | Email signup | Partly | Only three steps (normal, medium, narrow), no percent. | Width of what is inside the sign-up section: src/lib/commerce/shop-sections.ts:270 |
| 406 | Border (select: All, Underline, None) | Email signup | **Missing** | Our sign-up opens WhatsApp and has no email box, so no border for it. |  |
| 407 | Display (select: Text, Arrow) | Email signup | **Missing** | The sign-up button always shows words; an arrow alone is not a choice. |  |
| 408 | Integrated button (checkbox) | Email signup | **Missing** | Our sign-up has no email box the button could stand in. |  |
| 409 | Filters (checkbox) | Filtering and sorting | Partly | Collections and search results have no price or option filter at all. | Switches for the price filter and the option filter: src/lib/commerce/shop-sections.ts:674 |
| 410 | Text label case (select: Default, Uppercase) | Filtering and sorting | **Missing** | No capital letters setting for the filter words. |  |
| 411 | Text labels for swatches (checkbox) | Filtering and sorting | **Missing** | The option filter is a plain list without color circles. |  |
| 412 | Text labels for applied filters (checkbox) | Filtering and sorting | **Missing** | Chosen filters are not shown as labels, so there is no setting. |  |
| 413 | Sorting (checkbox) | Filtering and sorting | Have |  | Switch for sorting on the product lists: src/lib/commerce/shop-sections.ts:674 |
| 414 | Grid layout control (checkbox) | Filtering and sorting | **Missing** | Buyers get no button to change the size of the grid. |  |
| 415 | Show "Powered by Shopify" (checkbox) | Copyright | Not for us | Only about Shopify's own name. |  |
| 416 | Image (text) | Group | Not for us | A hidden Shopify field that owners never see. |  |
| 417 | Text (textarea) | Jumbo text | Have | At most 120 letters, and the words do not stretch to the full width by themselves. | Heading block with letters up to 160 px: src/lib/commerce/shop-sections.ts:137 |
| 418 | Animation (select: None, Blur, Reveal) | Jumbo text | Have | No blur; the words come in as one piece. | How a block comes into view (fade, up, zoom, left, right): src/lib/commerce/shop-sections.ts:125 |
| 419 | Repeat animation (checkbox) | Jumbo text | **Missing** | No setting to play the movement again. |  |
| 420 | Show as accordion on mobile (checkbox) | Menu | **Missing** | Footer links cannot fold on phones. |  |
| 421 | Link preset (select: Default, Paragraph, Heading 1, Heading 2, Heading 3, Heading 4, Heading 5, Heading 6) | Menu | **Missing** | Footer links have no size or text style of their own; they only change together with the normal text of the whole shop. |  |
| 422 | Page (page) | Page | **Missing** | The content of a page cannot be shown inside a section. |  |
| 423 | Behavior (select: Default, Drawer) | Popup link | **Missing** | There is no general popup link, and the size guide always opens as a window, not from the side. |  |
| 424 | Show Shop Pay payment options (checkbox) | Price | Not for us | Shop Pay belongs to Shopify. |  |
| 425 | Tax information (checkbox) | Price | **Missing** | No switch to show tax words under the price; they are only in the cart. |  |
| 426 | Description (text) | Special instructions | **Missing** | The extra fields at checkout have no description, and the product page has no such field. |  |
| 427 | Property name (text) | Special instructions | Partly | Once for the whole order at checkout, not for each product on its page. | Name of an extra field at checkout, in store settings: src/lib/commerce/checkout-extras.ts:18 |
| 428 | Input type (select: Text, Checkbox) | Special instructions | Partly | At checkout only, not on the product page. | Extra checkout field as text, choice or tick box: src/lib/commerce/checkout-extras-limits.ts:7 |
| 429 | Max characters (range: 25-250) | Special instructions | **Missing** | The longest answer is fixed at 200 letters. |  |
| 430 | Checkbox label (text) | Special instructions | Partly | At checkout only, not on the product page. | Name of a tick box at checkout, in store settings: src/lib/commerce/checkout-extras.ts:18 |
| 431 | Input required to add item to cart (checkbox) | Special instructions | Partly | It is needed to place the order, not to add a product to the cart. | Extra checkout field can be required: src/lib/commerce/checkout-extras.ts:18 |
| 432 | Placeholder text (text) | Special instructions | **Missing** | Extra fields have no example text inside the box. |  |
| 433 | Placeholder text (textarea) | Special instructions | **Missing** | Extra fields have no example text inside the box. |  |
| 434 | Low stock threshold (range: 0-100) | Product inventory | **Missing** | "Only N left" always starts at 5; the limit in the stock list does not change what buyers see. |  |
| 435 | Show low stock quantity (checkbox) | Product inventory | Partly | The switch hides the whole stock line, with "In stock" and the shipping date; the number left cannot be hidden alone, and it always shows at 5 or fewer. | Product page, parts beside the photos: the Stock part has a switch that leaves out the stock line, with "Only 3 left" in it: src/components/commerce/store-site/builder-main.tsx:93 (PartList); src/lib/commerce/shop-sections.ts:654 and 658; used in src/components/shop-public/product-buy.tsx |
| 436 | Product count (range: 2-10) | Recommended products | **Missing** | The number of suggested products on the product page is fixed. |  |
| 437 | Style (select: Outline, Shaded, Single) | Review stars | **Missing** | The stars have one fixed look. |  |
| 438 | Review count (checkbox) | Review stars | **Missing** | The number of reviews is always shown beside the stars. |  |
| 439 | Preset (select: Paragraph, Heading 1, Heading 2, Heading 3, Heading 4, Heading 5, Heading 6) | Review stars | **Missing** | The stars have no size or text style. |  |
| 440 | Facebook (url) | Social media links | Have |  | Facebook link in the footer settings: src/lib/commerce/shop-templates.ts:183 |
| 441 | Instagram (url) | Social media links | Have |  | Instagram link in the footer settings: src/lib/commerce/shop-templates.ts:182 |
| 442 | YouTube (url) | Social media links | Have |  | YouTube link in the footer settings: src/lib/commerce/shop-templates.ts:184 |
| 443 | TikTok (url) | Social media links | **Missing** | No TikTok link. |  |
| 444 | X (Twitter) (url) | Social media links | Have |  | X link in the footer settings: src/lib/commerce/shop-templates.ts:186 |
| 445 | Threads (url) | Social media links | **Missing** | No Threads link. |  |
| 446 | LinkedIn (url) | Social media links | Have |  | LinkedIn link in the footer settings: src/lib/commerce/shop-templates.ts:188 |
| 447 | Bluesky (url) | Social media links | **Missing** | No Bluesky link. |  |
| 448 | Snapchat (url) | Social media links | **Missing** | No Snapchat link. |  |
| 449 | Pinterest (url) | Social media links | Have |  | Pinterest link in the footer settings: src/lib/commerce/shop-templates.ts:187 |
| 450 | Tumblr (url) | Social media links | **Missing** | No Tumblr link. |  |
| 451 | Vimeo (url) | Social media links | **Missing** | No Vimeo link. |  |
| 452 | Custom link (url) | Social media links | **Missing** | No free link among the social profiles; only known sites are accepted. |  |
| 453 | Size (range: 0-100%) | Spacer | Partly | No percent, and no own size for phones. | Height of the space block, in pixels: src/lib/commerce/shop-sections.ts:145 |
| 454 | Size (range: 0-400px) | Spacer | Partly | Not up to 400 px, and no own size for phones (it gets smaller there by itself). | Height of the space block, up to 240 px: src/lib/commerce/shop-sections.ts:145 |
| 455 | Mobile alignment (select: Left, Center, Right) | Swatches | **Missing** | Color circles on cards have no own place for phones. |  |
| 456 | Hide padding (checkbox) | Swatches | Not for us | A hidden Shopify switch that owners never see. |  |
| 457 | Style (select: Dropdowns, Buttons) | Variant picker | **Missing** | Options are always buttons; a dropdown is not a choice. |  |
| 458 | Swatches (checkbox) | Variant picker | Have |  | Color circles module (circle, square or photo): src/lib/commerce/shop-sections.ts:356 |
| 459 | Variant style (select: Default, Custom) | Variant picker | **Missing** | The option buttons have no design of their own. |  |
| 460 | Selected variant style (select: Default, Custom) | Variant picker | **Missing** | The chosen option button has no design of its own. |  |
| 461 | Source (select: Uploaded, External URL) | Video | Partly | A video cannot be uploaded or picked in the builder. | Video block and section take a web link: src/lib/commerce/shop-sections.ts:142 |
| 462 | URL (video_url) | Video | Partly | Only a link to a video file plays in the shop; YouTube opens on YouTube, and Vimeo links do not work. | Video link in the video block (src/lib/commerce/shop-sections.ts:142) and the video section (src/lib/commerce/shop-sections.ts:190) |
| 463 | Loop video (checkbox) | Video | **Missing** | A video cannot be set to repeat. |  |
| 464 | Cover image (image_picker) | Video | **Missing** | No own cover picture for a video. |  |
| 465 | Alt text (text) | Video | **Missing** | A video has a visible caption but no hidden description. |  |
| 466 | Mobile width (range: 0-100%) | Video | **Missing** | A video has no own width for phones. |  |
| 467 | Top (range: 0-32px) | Video | Have | Smaller on phones by itself, and only for the block in a blank section. | Extra space above the video block, 0-200 px: src/lib/commerce/shop-sections.ts:124 |
| 468 | Bottom (range: 0-32px) | Video | Partly | No own value for the bottom. | Room inside the video block, same on all sides: src/lib/commerce/shop-sections.ts:124 |
| 469 | Left (range: 0-32px) | Video | Partly | No own value for the left. | Room inside the video block, same on all sides: src/lib/commerce/shop-sections.ts:124 |
| 470 | Right (range: 0-32px) | Video | Partly | No own value for the right. | Room inside the video block, same on all sides: src/lib/commerce/shop-sections.ts:124 |

## Sections

| Name | What it does | Ours | What is missing | Where |
|---|---|---|---|---|
| Custom section | Empty section filled with any blocks | Partly | No groups inside groups, no video behind, gap and height only in steps | Blank section: 13 column layouts, 16 kinds of blocks, up to 30 blocks |
| Rich text | Heading, text and button in a section | Have |  | Text section, or Blank section with heading, text and button |
| FAQ | Questions that open and close | Have | No choice of open/close icon or divider lines | FAQ section (20 questions), or Question blocks |
| Video | Video in its own section | Partly | No upload, autoplay, loop or own cover; YouTube opens on YouTube | Video section: link and caption |
| Pull quote | One large quote | Have |  | Quote section, or Review block |
| Contact form | Form that sends a message to the shop | **Missing** | No form with fields and own button words | No form. Contact section shows details, map link and WhatsApp |
| Email signup | Visitors leave an email for news | Partly | No email field | Sign up section: subscribes through WhatsApp |
| Icons with text | Row of icons with short texts | Have | Only 8 icons, no own icon | Trust badges section (4), or Icon blocks in columns |
| Split showcase | Two pictures with words side by side | Partly | No words on top of each picture in columns | Blank section with two columns, or Cards section |
| Image with text | Picture beside words | Have |  | Image with text section: side, share and picture shape |
| Multicolumn | Several columns with picture and text | Have |  | Columns section (8 cards, 1-6 per row), or Blank section |
| Image compare | Before and after picture with a slider | Partly | Only sideways; no own labels, shape, start place or slider colors | Before and after section: 2 pictures and caption |
| Large logo | Big logo in a section | Partly | Not linked to the shop logo; must be chosen again | Picture block with the logo file |
| Carousel | Cards with any content that slide sideways | Partly | Cards hold only picture, heading, text and button; no arrow styles | Columns section as a slider (8 cards) |
| Cart drawer | Cart that opens from the side | Partly | No own blocks, colors or order of parts | Side cart module: on/off and a note |
| Collection links: Spotlight | List of collection names; picture changes when pointing | **Missing** | Whole section is missing | No setting |
| Collection links: Text | Collection names as large text links | Partly | Categories only; no large text look and no product count | Categories section as chips |
| Collection list: Grid | Collections in a grid | Have | Max 8 collections | Collection list section: grid, per row, shape, own picture and name |
| Collection list: Carousel | Collections that slide sideways | Have | Max 8; no arrow styles | Collection list section as a slider |
| Collection list: Bento | Collections in boxes of mixed size | Partly | Max 3 boxes; not filled from collections | Collage section: one large and two small pictures with links |
| Collection list: Editorial | Collections in an uneven magazine layout | **Missing** | No uneven layout | No setting |
| Custom Liquid section | Own Shopify code in a section | Not for us | Only for Shopify code | No code in the shop |
| Divider | Line between sections | Have | No round line ends | Divider section (line or space); Line block sets thickness, width and color |
| Blog posts: Carousel | Blog posts that slide | **Missing** | Needs a blog first | No blog |
| Blog posts: Grid | Blog posts in a grid | **Missing** | Needs a blog first | No blog |
| Blog posts: Editorial | Blog posts in a magazine layout | **Missing** | Needs a blog first | No blog |
| Featured product | One full product to buy on any page | Partly | One photo; no options, quantity or own blocks | Featured product section: product, heading, text, side |
| Product highlight | One product with a large picture | Have | Always the first photo | Featured product section with picture side |
| Policies and links | Bottom line with copyright, policies and social links | Partly | No copyright line, no own settings | Footer always shows policy links; social links if filled in |
| Footer | Bottom of every page | Partly | No blocks, own colors, logo size, payment icons or sign-up | Footer: 3 looks, text, links, contact details, social |
| Announcement bar | Thin bar with messages at the top | Partly | Time fixed at 5 seconds; no own colors, letters or width | Announcement line, and Offer bar module (4 lines, pause) |
| Header | Top bar with logo, menu, search and cart | Partly | No logo right, hide while scrolling, search place, second logo, language or country | Header: looks, logo and menu place, height, colors, line, sticky, see-through |
| Hero | Large opening picture with words and buttons | Partly | No video, second picture, own blocks, overlay color, or link on all | Banner section: look, pictures, 2 buttons, height, align, overlay |
| Hero: Marquee | Large picture with running text on it | Partly | Running text cannot stand on the picture | Banner section and a separate Moving text section |
| Hero: Bottom aligned | Large picture with words at the bottom | Have |  | Banner section with text place at the bottom |
| Layered slideshow | Slides stacked like cards, opening one by one | **Missing** | Whole section is missing | No setting |
| Logo section | Shop logo alone, with size and space | Partly | Not linked to the shop logo | Picture block with the logo file and width |
| Marquee | Text that runs sideways | Partly | No icons, logos, direction or gap | Moving text section: 1-6 texts and speed |
| Media with text: Editorial | Large picture or video beside own blocks | Partly | No video, height choice or picture to the screen edge | Image with text section |
| Media with text: Jumbo text | Picture beside very large words | Partly | Words do not fit the width by themselves | Blank section with a large heading in pixels |
| Product hotspots | Picture with points that show products | Have | Max 5 points; no point colors or overlay | Shop the picture section: 5 products with place |
| Featured collection: Grid | Products of a collection in a grid | Have | Max 12 products (Product grid: 24, by category) | Featured collection section: 2-5 columns, sorting |
| Featured collection: Carousel | Products of a collection that slide | Have | Max 12; no arrow styles | Featured collection section as a slider |
| Featured collection: Editorial | Products in an uneven magazine layout | **Missing** | No uneven layout | No setting |
| Recommended products | Products that fit the one being viewed | Partly | No count, layout, heading or place; cannot be added as a section | Bought together module on the product page: on/off |
| Quick order list | Table to order many variants at once | **Missing** | Useful for wholesale only | No setting |
| Slideshow: Full frame | Large pictures that change | Partly | No video, dots, counter or words below the picture | Slideshow section: 6 slides, time, height, text place, arrows |
| Slideshow: Inset | Slides with the next ones visible at the sides | **Missing** | On phones the next slide peeks in by itself | No setting |
| 404 main part | Message when a page is not found | Partly | Main words, buttons and colors cannot be changed | Fixed words and buttons; sections can stand around it |
| Blog post main part | One article with its blocks | **Missing** | Needs a blog first | No blog |
| Blog main part | List of all articles | **Missing** | Needs a blog first | No blog |
| Cart main part | Products and total on the cart page | Partly | No own settings, colors or order of parts | Fixed cart; sections can stand around it |
| Collection list main part | List of all collections on one page | **Missing** | No page that lists all collections by itself | No such page; Collection list section on an own page instead |
| Collection main part | Products of a collection with filters | Partly | No gaps, page width choice or uneven layouts | List page: columns, phone columns, filters top or side, parts on/off |
| Page main part | Title and text of a normal page | Have |  | Own pages made fully from sections |
| Product information | Photos and all details of a product | Partly | No own blocks between parts, no widths or gaps | Product page: 14 parts in own order, photo side, 4 layouts |
| Password main part | Screen of a closed shop | Partly | No blocks, picture or own design | Coming soon with own message (500 letters), or password form |
| Password footer | Bottom line of the closed shop screen | **Missing** | No footer there | No setting |
| Search popover | Window with search suggestions | **Missing** | No blocks, starting products or design | Suggestions show by themselves |
| Search header | Title and search box on the search page | Partly | No align, width or letters | Fixed box; sections can stand above it |
| Search results | Found products in a grid | Partly | No own columns, gaps or filters for the search page | Uses the shop's columns and card design |
| Quick add window | Choose options without leaving the list | **Missing** | Products with options open the product page | Quick add only for products with one variant |

## Blocks

| Name | What it does | Ours | What is missing | Where |
|---|---|---|---|---|
| Accordion | Group of rows that open and close | Partly | No icon choice, dividers or letters for the group | FAQ section, or several Question blocks |
| Accordion row | One row that opens, with any blocks inside | Partly | Holds only text; no icon | Question block: question, answer, starts open or closed |
| Announcement | One message in the top bar | Partly | No letters or size | A line in the Offer bar module, with link |
| Blog post card | Article in a list | **Missing** | Needs a blog first | No blog |
| Blog post content | Text of the article | **Missing** | Needs a blog first | No blog |
| Blog post description | Short text of the article | **Missing** | Needs a blog first | No blog |
| Blog post featured image | Main picture of the article | **Missing** | Needs a blog first | No blog |
| Blog post details | Date and writer of the article | **Missing** | Needs a blog first | No blog |
| Blog post title | Title of the article | **Missing** | Needs a blog first | No blog |
| Featured blog card, image and title | Parts of an article card on other pages | **Missing** | Needs a blog first | No blog |
| Card | Box in a carousel with own blocks and background | Partly | No other blocks, no own background per card | Card in the Columns section: picture, heading, text, button |
| Carousel content | Number of cards, gap and arrows | Partly | No gap or arrow style | Columns section: slider and cards per row |
| Cart items | Products in the cart with their look | **Missing** | No picture size, letters or dividers | Always shown, no setting |
| Cart summary | Total and checkout box | **Missing** | No own colors, border or corners | Always shown, no setting |
| Cart title | Heading of the cart | **Missing** | No letters, size or item count | Fixed words |
| Collection card | One collection with picture and name | Partly | No single card block; no words on the picture choice, border or colors | Item in the Collection list section |
| Collection card image | Picture of a collection card | Partly | No overlay, border or corners of its own | Collection list: own picture and shape |
| Collection title | Name of a collection as text | Partly | No separate block that follows the collection's name | Own name per item in the Collection list |
| Collection image | Picture of the collection being viewed | **Missing** | Picture must be set by hand in a section | No setting |
| Collection info | Title and text box on a collection page | **Missing** | No place, width or own blocks | Title shown by itself |
| Collection link | One link in the Collection links section | **Missing** | Belongs to a section we do not have | No setting |
| Group | Box that holds other blocks, with own layout | **Missing** | No block inside a block; no own direction, gap or background | Only the columns of a Blank section |
| Divider block | Line between blocks | Have | No round ends or upright line | Line block: thickness 1-12, width, color |
| Product media | Photos and videos of the product | Partly | No grid, carousel, thumbnail place, video or corners | Large photo with thumbnails, photo side, zoom (Large photos module) |
| Featured product price | Price in the Product highlight | **Missing** | No letters or color there | Price always shown |
| Featured product media | Photos in the Featured product section | Partly | One photo; no slides or own shape | Shape comes from the shop's photo shape |
| Header logo | Logo in the top bar | Partly | No own space or second logo for the see-through header | Header: logo size, left or center |
| Header menu | Menu in the top bar | Partly | One level under; no pictures, products, letters or colors of its own | Header menu: 8 links with 8 under each, menu place |
| Heading | Title text | Have |  | Heading block: size for phone and computer, font, weight, color, spacing |
| Text | Normal text with bold, links and lists | Have |  | Text block with all letter settings |
| Hotspot | One product point on a picture | Have |  | Product in Shop the picture: left and top place |
| Image | Picture with size, shape, link and border | Partly | No separate width on phones | Picture block: shape, width, main point, link, corners, border |
| Slide | One slide with own blocks | Partly | No own blocks, video, place or overlay per slide | Slide: picture, phone picture, heading, text, button |
| Layered slide | One slide of the stacked slideshow | **Missing** | Belongs to a section we do not have | No setting |
| Marquee block | Running text inside a picture section | **Missing** | Not a block | Moving text is only its own section |
| Media | Picture or video beside words | Partly | No video there | Picture in Image with text |
| Product card | One product with picture, name and price | Have | One design for the whole shop, not per card | Product block; card design in the Theme panel |
| Product card media | Photo on the product card | Partly | No border or own shape per list | Card design: room around photo, corners; square or tall shape |
| Product card group | Box on the card that holds parts | **Missing** | No box, side-by-side parts or added text | Parts stand in one column, in own order |
| Product details | Column with name, price and buy part | Partly | No width, gap, color or own blocks | 14 parts in own order; layout can keep them in view |
| View all button | Button to the whole collection | **Missing** | No on/off, words or place | Link shown by itself, no setting |
| Product list header | Title row above a product list | Partly | No own blocks or layout | Heading of the section |
| Search input | Search box | **Missing** | Not a block; no width or look | Fixed on the search page |
| Social link | Link to one social account | Partly | No TikTok, Threads, Snapchat, Vimeo or own link | 7 networks in the Theme panel |
| Social media links | Row of social icons | Partly | Same accounts everywhere; fewer networks, no icon size | Social accounts block: icons or names, colors |
| Accelerated checkout | Fast pay buttons such as Shop Pay | Not for us | Only for Shopify payments | Buy now button module |
| Add to cart | Button that puts the product in the cart | Have | Words cannot be changed | Main button design in the Theme panel |
| Button | Button with link and look | Have | No choice to open in a new tab | Button block: 4 looks, 3 sizes, full width, icon, colors |
| Buy buttons | Quantity, add to cart and fast pay together | Partly | No side-by-side choice, gift card form or store pickup | Buy part with the Buy now module; pincode check |
| Comparison slider | Before and after picture as a block | Partly | Not a block; no upright slider, own labels or colors | Before and after section |
| Contact form | Fields for name, email and message | **Missing** | WhatsApp button only | No form |
| Submit button | Send button of the contact form | **Missing** | Needs the form first | No form |
| Custom Liquid block | Own Shopify code in a block | Not for us | Only for Shopify code | No code in the shop |
| Disclosures | Legal facts about the product | Partly | No look settings | Always shown on the product page; place can change |
| Email signup block | Email field inside a section | **Missing** | No block and no email field | Sign up is only a section, through WhatsApp |
| Featured collection block | Product list inside another section | Have |  | Product list block: collection or category, grid or slider, 12 products |
| Filtering and sorting | Filters above or beside the products | Partly | No grid size switch, color circles or several choices; no own colors | Filters top or side; sorting, price, options, count on/off |
| Follow on Shop | Follow button of the Shop app | Not for us | Only for Shopify's Shop app | Social accounts block |
| Copyright | Year and shop name at the bottom | **Missing** | No copyright line or own words | No setting |
| Policy links | Links to shipping, return and privacy pages | Partly | No on/off, names or letters | Always shown in the footer |
| Icon | Small symbol, with own file and link | Partly | Few icons; no own icon or link | Icon block: 8 icons, size, color, text |
| Jumbo text | Words as wide as the page | Partly | Does not fit the width by itself | Heading block with a large size in pixels |
| Logo block | Shop logo anywhere | Partly | Not linked to the shop logo | Picture block with the logo file |
| Menu | List of links with a title | Partly | Footer only; one list, no title, not a block | Footer links (12) |
| Page content | Text of the page being viewed | **Missing** | No separate page text to place | Own pages are made from sections |
| Page block | Text of another page shown here | **Missing** | Text must be copied | No setting |
| Payment icons | Symbols of accepted payments | **Missing** | Could be a picture in a section, not in the footer | No setting |
| Popup link | Link that opens a window with own blocks | Partly | Only on the product page; one window, no own blocks | Size guide module: button with text or picture |
| Price | Price with old price and tax line | Partly | No tax line, unit price choice or letters on the product page | Place on page and card; size and color on cards |
| Special instructions | Field where buyers write a wish | **Missing** | No text field for engraving or gift words | No setting |
| Product description | Text of the product | Partly | No letters, size or color of its own | Place and on/off on the product page |
| Product inventory | Line that says how many are left | Partly | Shows from 5 left, number is fixed; no exact-stock choice | Stock part: place and on/off |
| Recommended products block | Fitting products inside another section | Partly | Not a block; no count or layout | Bought together module |
| Product title | Name of the product | Partly | On the product page only the shop's shared heading letters | Place on page; size and weight on cards |
| Quantity | Box to choose how many | **Missing** | Cannot be moved or hidden | Always shown, no setting |
| Review stars | Stars and number of reviews | Partly | No star color or size; not near the price | On cards (place, on/off); Customer reviews module |
| SKU | Product code | **Missing** | Buyers do not see the code | No setting |
| Spacer | Empty space | Have | No separate phone height | Line block as space, up to 240 pixels |
| Swatches | Color circles on cards | Have |  | Color circles module and card part "colors": circle, square or photo |
| Variant picker | Buyer chooses size and color | Partly | No drop-down; no own colors, width or alignment | Buttons, with color circles or photos |
| Video block | Video between other blocks | Partly | No upload, autoplay, loop, cover or shape | Video block: link and caption |

## Pages

| Name | What it does | Ours | What is missing | Where |
|---|---|---|---|---|
| Home page | First page of the shop | Have |  | Home page with up to 25 sections |
| Product page | Page of one product | Partly | No own blocks between the parts | 14 parts in own order, 4 layouts, sections above and below |
| Collection page | Page with the products of a collection | Partly | Fewer layouts; no own blocks in the main part | Product lists page with columns and filters, sections around it |
| Collections list page | Page with all collections | **Missing** | Not filled by itself | Own page with a Collection list section (8) |
| Cart page | Page with the chosen products | Partly | The cart itself has no settings | Sections above and below |
| Search page | Page with search results | Partly | No settings for box and results | Sections above and below |
| Page not found (404) | Page for wrong addresses | Partly | Main words are fixed | Sections above and below |
| Normal page | Own page such as About us | Have | The ready About and FAQ pages hold only text | Own pages: up to 20, with address and Google words |
| Contact page | Page with a contact form | Partly | No form | Contact page with text and details, or own page |
| Blog page | Page with all articles | **Missing** | Whole blog is missing | No blog |
| Blog post page | Page of one article | **Missing** | Whole blog is missing | No blog |
| Password page | Page of a closed shop | Partly | No sections or pictures | Coming soon with message, or password |
| Gift card page | Page that shows a bought gift card | **Missing** | Needs gift cards first | No gift cards |
| Customer account pages | Sign-in, orders and addresses | Partly | Orders and addresses cannot be designed | Customer account: sections around the sign-in page |
| Checkout and thank-you page | Design of paying and after paying | **Missing** | No own logo place, sections or layout | Uses the shop's colors and letters by itself |
| Policy pages | Shipping, returns, privacy and terms | Partly | The ready text cannot be rewritten; no sections | Text made from the shop's facts, plus own note |
| Extra designs for products and collections | Different design for chosen products | Have |  | 10 page designs, each for 50 products, categories or collections |
| Extra designs for normal pages | Different design for chosen pages | Have |  | Each own page has its own sections; pages can be copied |
| Extra designs for blogs | Different design for chosen articles | **Missing** | Needs a blog first | No blog |
| Metaobject pages | Pages made from own data, such as designers | **Missing** | No own data types | No setting |
| Header and footer groups | Sections shown on every page | Partly | No added sections there | Fixed header, footer and offer bar on every page |

## Editor tools

| Name | What it does | Ours | What is missing | Where |
|---|---|---|---|---|
| List of sections and blocks | Tree of all parts of the page | Have |  | Sections tab; parts open and close |
| Add a section | Pick a section, with search and picture | Have |  | Section picker: search, Basic, 26 ready-made, Saved |
| Add a block | Pick a block, with search | Partly | No search | Block picker in groups |
| Nested blocks | Blocks inside blocks, up to 8 levels | **Missing** | No groups | One level: section, then blocks |
| Reorder by dragging | Drag sections and blocks to a new place | Have |  | In the list and on the page |
| Move a block to another section | Drag or move a block elsewhere | **Missing** | Must be made again there | Blocks stay in their own section |
| Duplicate a section | Make the same section again | Have |  | Section menu: Duplicate |
| Duplicate a block | Make the same block again | Have |  | Block menu: Duplicate |
| Rename a section | Give a section your own name | Have |  | Section menu: Rename (40 letters) |
| Rename a block | Give a block your own name | **Missing** | Name comes from its kind | No setting |
| Hide a section | Switch off without deleting | Have |  | Section menu: Hide; also only phone or only computer |
| Hide a block | Switch off a block without deleting | **Missing** | No full off | Only: show on phone or computer |
| Copy and paste a section | Take a section to another page | Have |  | Copy, paste on any page, or keep in Saved (12) |
| Copy and paste a block | Take a block to another section | **Missing** | The block itself cannot | Only the look can be copied |
| Delete a section or block | Remove a part | Have |  | Menu, toolbar and Delete key |
| Right-click menu | Actions at the mouse pointer | **Missing** | No menu on right click | Menus with three dots and toolbar instead |
| Preview inspector | Click a part on the page to edit it | Have |  | Click selects; names show when pointing |
| Inspector off, browse the shop | Use links and buttons inside the preview | **Missing** | No switch to browse | Links in the preview do nothing |
| Toolbar on the page | Move, copy, hide and delete on the page | Have |  | Toolbar with drag, up, down, duplicate, hide, remove |
| Add buttons on the page | Plus buttons between sections | Have |  | Plus above and below a section |
| Type on the page | Change words directly in the preview | Have |  | Typing with bold, italic, lists and links |
| Undo and redo | Go steps back and forward | Have |  | 60 steps, also after saving |
| Keyboard shortcuts | Keys for common actions | Have |  | Undo, copy, paste, duplicate, save, hide panels, delete |
| Device view | See the shop as phone or computer | Have |  | Computer, tablet, phone and zoom |
| Full-width view | Hide the panels to see the page | Have |  | Hide panels button |
| Two side panels | List and settings side by side | Have |  | Beside the shop on wide screens, stacked on small ones |
| Edit on a phone | Use the editor on a small screen | Have |  | Builder works on phones |
| Page menu | Choose which page to edit, with search | Partly | No search | Page menu with all pages |
| Create a template | New design based on another one | Have |  | Page designs (10) and copied own pages |
| Choose the previewed product | See the design with another product | **Missing** | No picker | Preview shows one example product |
| Create products and collections in the editor | Make or change them without leaving | **Missing** | No window inside the builder | Link to the catalogue in a new tab |
| Save | Keep changes without showing buyers | Have | No automatic saving | Save draft |
| Publish | Show the design to buyers | Have |  | Publish button |
| Versions | Go back to an older design | Have | Drafts are not in the list | Last 20 published versions with date and person |
| Scheduled changes (Rollouts) | Design goes live and ends at chosen times | Partly | Not for a whole design, colors or header | Each section can have from and until dates |
| A/B test (Rollouts) | Compare two designs with real visitors | **Missing** | Left out on purpose: too few visitors | No setting |
| Share a preview | Link to show an unpublished design | **Missing** | Only people with access see the draft | No setting |
| View the live shop | Open the shop as buyers see it | Have |  | Menu: View shop |
| Color picker | Choose any color, by field or code | Have | No color names or RGB | Color field, hex code, shop colors, back to automatic |
| See-through colors | Make a color partly transparent | **Missing** | No see-through setting in the picker | Only the dark layer on pictures has a strength |
| Color dropper | Take a color from the screen | **Missing** | Code must be typed | No setting |
| Recently used colors | Pick the last colors again | **Missing** | No list of recent colors | Only the 5 shop colors as dots |
| Color palette | Own colors that change everywhere at once | Partly | Cannot add more; a picked dot is a copy and does not follow | 5 shop colors |
| Color schemes | Ready color sets for sections (up to 21) | Partly | Cannot add or change a set | 5 sets made from the shop colors |
| Gradients | Background that blends colors | Partly | No round blend, more colors, position or see-through | Two colors with an angle, on sections |
| Dynamic sources | Fill a field from product or own data | **Missing** | Words must be typed by hand | No setting |
| Custom data (metafields, metaobjects) | Own fields for products and pages | **Missing** | No own data types to show | No setting |
| AI text | AI writes or improves words in a field | Partly | No AI button at each field | AI writes or changes the words of a section; Write my shop |
| AI blocks | AI makes a new block from a description | Partly | Only from our known sections, nothing new | AI builds a section from a description |
| AI assistant that edits the design | Ask in plain words to change anything | **Missing** | No chat that changes colors or layout | AI only writes sections and the first shop |
| AI picture tools | Make or edit pictures with AI | **Missing** | Pictures only from link or upload | No setting |
| Canvas overview | All pages side by side on one board | **Missing** | No board view | One page at a time |
| Market versions | Different content per country | **Missing** | No setting per country | One shop for all |
| Business buyer versions (B2B) | Different content for company buyers | **Missing** | No setting | One shop for all |
| Languages | Translate the shop's words | **Missing** | No second language for own texts | One set of words |
| Preview by country or language | See the shop as another visitor | **Missing** | Needs markets and languages | No setting |
| Change fixed words | Rewrite words such as Add to cart | **Missing** | All other fixed words stay | Only the Buy now button has own words |
| App blocks | Blocks from installed apps | Not for us | We have no app store | Own modules |
| App embeds | App parts that float over the shop | Not for us | We have no app store | 19 own modules: chat button, popup, age check and more |
| Theme library | Keep several designs side by side | **Missing** | A festival design cannot wait beside the daily one | One draft and one live design |
| Theme store | Choose a ready design | Partly | Fewer themes | 12 themes, filter by trade, large preview |
| Try a theme | See a design with own products first | Partly | Takes the place of the current draft | Large preview; use it in the draft, keep or replace home page |
| Duplicate a theme | Copy the whole design to work on | **Missing** | Needs several drafts | No setting |
| Rename a theme | Give a design your own name | **Missing** | Needs several drafts | No setting |
| Export a theme | Download the whole design | Partly | Not the whole design | A saved section can be shared as a code |
| Upload a theme | Bring in a design from a file | Partly | Not a whole design | A section code can be pasted in |
| Theme updates | Get a newer version of the theme | Not for us |  | New settings arrive by themselves |
| Edit code | Change theme files | Not for us | Only for Shopify code | No code in the shop |
| Custom CSS | Own style code for shop or section | **Missing** | Left out on purpose for safety | No setting |
| Google title and description | Words shown in search results | Partly | Not for collections and categories | For home and own pages in the builder; products in the catalogue |
| Theme setting: Logo | Logo, light logo and heights | Partly | No light logo; no own height on phones | One logo with a size |
| Theme setting: Favicon | Small picture in the browser tab | **Missing** | No own picture | The logo is used by itself |
| Theme setting: Fonts | Fonts for text, headings and accents | Partly | Few fonts; no subheading or accent font | 10 fonts, for headings and text |
| Theme setting: Text sizes | Size, height, spacing and case per heading level | Partly | Fewer levels; no own font for each level | 5 text levels in the Theme panel |
| Theme setting: Page width and background | How wide the shop is, and its color | Have | Steps, not pixels | Width style and background color |
| Theme setting: Animations | Page changes, card hover, add to cart movement | Partly | No page change or add to cart movement setting | Card hover (lift, zoom, second photo), sections move in |
| Theme setting: Badges | Sale and sold out labels on cards | Have | No font choice | Badge design: place, corners, colors, letter case |
| Theme setting: Buttons | Look of main and second buttons | Have |  | Main and second button design: colors, border, corners, letters |
| Theme setting: Pills | Corners of small round labels | **Missing** | Follow the shop's corners | No setting |
| Theme setting: Cart type | Cart as page or side panel | Have | Opening after adding cannot be switched off alone | Side cart module on or off; opens after adding |
| Theme setting: Cart note | Buyer writes a note to the seller | **Missing** | No field for the buyer | Side cart shows only the owner's note |
| Theme setting: Discount in cart | Field for a discount code | **Missing** | No on/off | Coupon field is always on the cart page |
| Theme setting: Shop Pay and fast pay in cart | Shopify pay options in the cart | Not for us | Only for Shopify payments | Own checkout |
| Theme setting: Empty cart link | Where the empty cart button leads | **Missing** | No own link | Fixed link |
| Theme setting: Cart pictures and letters | Border, corners and case in the cart | **Missing** | Follow the shop's corners | No setting |
| Theme setting: Drawers | Colors of side panels | **Missing** | Use the shop colors by themselves | No setting |
| Theme setting: Icons | Thin or thick icon lines | **Missing** | One thickness | No setting |
| Theme setting: Input fields | Look of boxes to type in | **Missing** | No colors, border or corners | No setting |
| Theme setting: Popups and windows | Colors, corners and shadow of windows | **Missing** | Use the shop colors by themselves | No setting |
| Theme setting: Currency code | Show INR or USD beside prices | **Missing** | Only the currency sign is shown | No setting |
| Theme setting: Quick add | Add button on product cards | Partly | No separate phone choice or own colors for it | Card design: button show or hide; quick add on lists |
| Theme setting: Second photo on cards | Other photo when pointing at a card | Have |  | Card hover: second photo |
| Theme setting: Photo slides on cards | Swipe through photos on the card | **Missing** | Only first and second photo | No setting |
| Theme setting: Search | Products in empty search; corners and case | **Missing** | No starting products or look | Only search bar or search icon can be chosen |
| Theme setting: Swatches | Size, corners and border of color circles | Partly | No size or border | Color circles module: circle, square or photo, own colors |
| Theme setting: Variant buttons | Colors and corners of size buttons | **Missing** | Use the shop colors and corners | No setting |
