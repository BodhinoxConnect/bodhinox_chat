# Online store guide for beginners

This guide explains the whole store in Bodhinox Chat, from zero. You do not need to know anything before you start.

**How to use it**

- New to the store? Do Part 2 from step 1 to step 10, in order. You will then have a working shop.
- Already have a shop? Go to the part you need.
- Words in **bold** are the names you see on the screen.

**Contents**

1. [What the store is](#part-1-what-the-store-is)
2. [Set up your shop, step by step](#part-2-set-up-your-shop-step-by-step)
3. [Products](#part-3-products)
4. [Stock](#part-4-stock)
5. [Design your shop](#part-5-design-your-shop)
6. [Orders](#part-6-orders)
7. [Payments and refunds](#part-7-payments-and-refunds)
8. [Discounts](#part-8-discounts)
9. [Blog, reviews and files](#part-9-blog-reviews-and-files)
10. [Customers and abandoned carts](#part-10-customers-and-abandoned-carts)
11. [Automatic messages](#part-11-automatic-messages)
12. [Sell inside WhatsApp chats](#part-12-sell-inside-whatsapp-chats)
13. [Reports](#part-13-reports)
14. [Every store setting](#part-14-every-store-setting)
15. [Who can do what](#part-15-who-can-do-what)
16. [Problems and fixes](#part-16-problems-and-fixes)
17. [Daily, weekly and monthly checklist](#part-17-daily-weekly-and-monthly-checklist)

---

## Part 1. What the store is

The store is your own shopping website. Customers open a link, look at your products, add them to a cart and place an order. It is connected to your WhatsApp, so order messages go to the customer's chat.

### How one sale works

1. You add a product with a price and photos.
2. You publish the shop and share its link.
3. A customer opens the link and adds the product to the cart.
4. The customer confirms their WhatsApp number with a code, or sends you the cart on WhatsApp.
5. The customer pays online, or chooses cash on delivery.
6. The order appears in **Orders**.
7. You pack it, send it and mark it as shipped.
8. The customer receives it. You mark it as delivered.

### Where everything is

Look at the menu on the left side. The store uses three items in the **Sell** group:

| Menu item | What you do there |
|---|---|
| **Orders** | See and send orders, returns, quotes, payments, customers, abandoned carts |
| **Products** | Add products, categories, collections and stock |
| **Online store** | Design the shop, discounts, blog, reviews, files |

Two more places:

| Place | What you do there |
|---|---|
| **Settings**, then the shop group: **Store**, **Selling**, **Customers**, **Other** | Currency, tax, delivery prices, payment choices, messages |
| **Analytics**, then **Store** | Sales, GST and stock reports |

If a page has a **More** tab, press it to see the other pages. If you see a button with three dots (...), press it to see more actions.

### Words to know

| Word | Simple meaning |
|---|---|
| Variant | One version of a product. A red shirt in size M is one variant. |
| SKU | Your own short code for one variant, like `SHIRT-RED-M`. Each must be different. |
| Category | A shelf in your shop, like Shirts. |
| Collection | A group of products you make for a reason, like Summer sale. |
| Live / Hidden | Live: customers can see it. Hidden: only your team can. |
| Archived | Put away. It is not deleted, and old orders keep it. |
| Draft | Work you saved but have not shown to customers. |
| Publish | Show it to customers. |
| Checkout | The page where the customer gives the address and pays. |
| COD | Cash on delivery. The customer pays when the parcel arrives. |
| Razorpay | The company that takes online payments (UPI, cards) for you. |
| GSTIN | Your GST number. |
| HSN code | The government's number for a type of product, used for GST. |
| 24-hour window | WhatsApp lets you send normal messages for 24 hours after the customer's last message. |
| Template | A message WhatsApp approved. You need one after the 24 hours are over. |
| AWB | The courier's tracking number. |

---

## Part 2. Set up your shop, step by step

Only an owner or admin can do this. Do the steps in order, because some steps need the one before.

The **Online store** page also has a **Store setup** list. It shows which steps are left.

### Step 1. Choose the currency and name

1. Open **Settings**, then **Store**.
2. In **General**, set **Store currency**. For India, use `INR`.
3. Type your **Storefront title**. This is your shop's name.
4. Press **Save**.

> **Be careful:** once a product has a price, the currency is locked. Check it now.

### Step 2. Set tax and your business details

1. On the same page, open **Taxes and invoices**.
2. Set **Default tax rate (%)**. It is used when a product has no rate of its own. If you charge no tax, type `0`.
3. Turn on **Prices include tax** if the price you show already has tax in it.
4. Fill in **Legal name**, **GSTIN**, **State code** and **Seller address**. These are printed on receipts.
5. Press **Save**.

> **Do not leave tax empty** unless every product has its own rate. With no rate, customers cannot check out. Ask your accountant which rate is right.

### Step 3. Set delivery prices

1. Open **Settings**, then **Selling**, then **Shipping and delivery**.
2. Press **Add shipping rate**.
3. Type a **Name**, for example `Standard delivery`.
4. Type the **Country code**. For India, use `IN`.
5. Leave **Postal code prefixes** empty to cover the whole country. To cover only some areas, type the first digits, for example `560` for Bengaluru.
6. Type the **Fee**. Use `0` for free delivery.
7. Press **Save**.

> **Important:** if no rate covers the customer's address, they cannot order.

You can also turn on:

- **Offer store pickup**: customers collect from your shop. Add the pickup address.
- **Offer local delivery**: you deliver nearby yourself. Type the postal codes and a fee.

### Step 4. Choose how customers pay

You need at least one of these two.

**Online payment (Razorpay)**

1. Make a Razorpay account on Razorpay's own website.
2. Open **Settings**, then **Payment providers**.
3. Copy the **Key id** and **Key secret** from your Razorpay account and type them here.
4. Choose a **Webhook secret** (any long password you make up).
5. Press **Connect Razorpay**.
6. Copy the **Webhook URL**. In Razorpay, open Settings, then Webhooks. Add this URL with the same webhook secret, and select the events named on the screen.

The webhook is how Razorpay tells Bodhinox that a customer paid. Without it, payments are not confirmed automatically.

> Never share your key secret with anyone, in chat or by email.

**Cash on delivery**

1. Open **Settings**, then **Selling**, then **Checkout and payments**.
2. Turn on **Offer cash on delivery (COD)**.
3. If you want an extra charge, type a **COD fee**.
4. You can turn on **Ask customers to confirm COD orders on WhatsApp**. This helps stop fake orders.
5. Press **Save**.

### Step 5. Turn on checkout

In the same place (**Checkout and payments**), turn on **Online checkout on** and press **Save**.

Also check **Return window (days)**. This is how many days a customer has to return something.

### Step 6. Add your first product

1. Open **Products** and press **Add product**.
2. Type the **Name** and **Description**.
3. Press **Add photos**. The first photo is the cover.
4. In **Price and stock**, type the price and how many you have.
5. Press **Save**.
6. Set it to **Live**.

Part 3 explains every field.

### Step 7. Choose your shop address

1. Open **Online store** and press **Add address**.
2. Type a short name: 3 to 40 small letters, numbers and dashes. Example: `asha-sarees`.
3. Save. Do not publish yet.

### Step 8. Choose how customers order

1. On **Online store**, find **Store details**.
2. Next to **Ordering**, press **Change**.
3. Pick your **WhatsApp number**.
4. Choose one way, or both:
   - **WhatsApp code**: the customer gets a code on WhatsApp and types it in the shop. You need an approved authentication template. Make it in **Campaigns**, then **Templates**, and wait for WhatsApp to approve it. Then pick it in **Code template**.
   - **WhatsApp chat**: the customer sends the cart to you on WhatsApp. Type the number in **Number shown to buyers**.
5. Press **Save**.

> With no number here, ordering is off. Customers can only look.

### Step 9. Choose a design

1. On **Online store**, look at **Themes**.
2. Open one to see it with your own products.
3. Press **Use theme**. It goes into your draft.
4. Press **Edit theme** to change pictures and words (Part 5).
5. In the editor, press **Publish**.

### Step 10. Open the shop

1. On **Online store**, next to **Address and link**, press **Change**.
2. Turn on **Publish the shop** and save.
3. Press **View store** to see it as a customer does.
4. Place one small test order yourself. Check that it arrives in **Orders**.
5. Copy the link, or press **Download QR code**, and share it.

> There are **two different publish actions**. **Publish the shop** opens the shop's door. **Publish** in the editor shows your newest design. You need both the first time.

---

## Part 3. Products

Open **Products**. At the top you can switch between **Products**, **Categories**, **Collections** and **Stock**.

### The product list

- **Search** by name or SKU.
- **Filters**: category, status, and stock.
- Change between picture view and table view with the two small buttons.
- Press a price or stock number to change it right there.
- Set each product **Live** or **Hidden**.
- The menu on a product has **Open on shop**, **Copy link**, **Send on WhatsApp** and **Archive**.

### Add or edit a product

**The main fields**

| Field | What to type |
|---|---|
| **Name** | What the product is called |
| **Category** | The shelf it belongs on |
| **Description** | What it is, what it is made of, who it is for. **Write description** can write a draft with AI. Read it before you use it. |
| **Add photos** | Up to 10. The first is the cover. Move them to change the order. |
| **Describe photos** | A few words for people who cannot see the picture |
| **Price** | What the customer pays |
| **Compare-at price** | The old, higher price. The shop shows it as a sale. |
| **Cost per unit** | What you paid. Only your team sees it. |
| **Stock** | How many you have |
| **SKU** | Your own code. **Automatic** makes one for you. |

**Sizes and colours**

1. Press **Add options like size or colour**.
2. Pick **Size** or **Colour**, or type your own **Option name**.
3. Type each value and press Enter: `S`, `M`, `L`.
4. A table appears with one row for each combination. Each row has its own price, stock and SKU.

**More settings**

Use only what you need.

| Setting | What it does |
|---|---|
| **Tax and HSN** | A tax rate and HSN code for this product |
| **Weight and payment** | Weight in grams for delivery. **Cash on delivery available** can be turned off for this product. |
| **Tags, brand and type** | Words that help you group products |
| **Detail rows** | Short facts, like Material: Cotton |
| **Disclosure** | Safety or legal notes shown with the product |
| **Follow-up after delivery** | A message sent some days after delivery, and a reorder reminder |
| **Schedule** | Show or hide the product at a set time |
| **Digital download** | For files, like an e-book. Nothing is shipped. |
| **Bundle** | Several products sold together at one price |
| **Pre-order** | Keep selling when stock is zero. You must give a ship date. |
| **Search engine listing** | The title and text Google shows |
| **Video** | A video link shown with the photos |
| **Related products** | Products shown under this one |
| **Stock history** | Every stock change and who made it |

For something you make after the order, turn on **Made to order (do not track stock)**.

### Change many products at once

1. Tick the products.
2. Choose **Live**, **Hidden**, **Archive**, **Set category** or **Edit prices and tags**.
3. For prices, press **Preview** first. Nothing changes until you press **Apply changes**.

> Raising by 10% two times is more than 20%. Check the preview each time.

**Send as new arrivals** sends the ticked products as a WhatsApp campaign. It needs an approved carousel template, and WhatsApp charges for campaign messages.

### Bring products from somewhere else

These are in the three-dots menu on **Products**.

- **Import CSV**: from a spreadsheet file. One row for each variant. The only column you must have is `sku`. You see what will change before it is saved. Limit: 5,000 rows and 5 MB.
- **Export CSV**: download your products as a file. This is also the easiest way to see the right columns.
- **Import from Shopify / WooCommerce**: products come in as drafts. Check them, then set them **Live**.
- **Meta catalogue**: compare with, or send products to, your WhatsApp (Meta) catalogue. Turn on **Sync products to the Meta catalogue** to keep it updated.

### Categories

Press **Add category**. A category can sit under another one, for example Clothes, then Shirts. Two levels is the most.

### Collections

Press **Add collection** and choose a type:

- **Hand-picked**: you choose each product.
- **By rules**: products join by themselves. Example: Tag is `gift`, or Price is less than 500.

Turn on **Show on the shop** so customers can see it.

---

## Part 4. Stock

Open **Products**, then **Stock**.

| Column | Meaning |
|---|---|
| **On hand** | How many you really have |
| **Reserved** | Held for orders that are not finished |
| **Available** | What you can still sell (on hand minus reserved) |

### Change the stock

1. Press **Adjust stock** on the product.
2. Choose the **Type of change**:
   - **Received stock**: new goods arrived.
   - **Write off (damaged, expired, lost)**: remove units. A reason is required.
   - **Correction after a count**: you counted and the number was wrong. Use a minus sign to remove, like `-2`.
3. Type the **Quantity** and press **Save change**.

You do not need to change stock for normal shop orders. That happens by itself.

### Locations

For stock in more than one place, press **Locations**. Press **Add location** for each place. **Move stock** moves units from one place to another. The total stays the same.

### Purchase orders

Use these when you buy goods from a supplier.

1. Press **Purchase orders**, then **Add purchase order**.
2. Type the **Supplier**, add the items, quantities and **Unit cost**.
3. Press **Save draft**, then **Mark as ordered** when you have ordered.
4. When goods arrive, press **Receive stock**. Your stock goes up by itself.

The unit cost is also used in the stock value report.

---

## Part 5. Design your shop

Open **Online store** and press **Edit theme**. This opens the store builder.

### How the builder works

- One side has the list of parts. The middle shows your shop. Press any part to change it.
- Your work is saved as a **draft**. Customers do not see it.
- Press **Publish** when you are happy. Only then do customers see it.
- **Undo** takes back your last change.

You cannot break your live shop while you edit. Try things.

### The main areas

| Area | What it is for |
|---|---|
| **Sections** | The blocks of a page, from top to bottom |
| **Theme** | Colors, fonts, buttons and product cards for the whole shop |
| **Modules** | Extra features you switch on or off |
| **Pages** | About, Contact, FAQ, policies, menus and your own pages |
| **History** | Older published versions |

### Make a good home page

1. In **Sections**, press **Add section**.
2. Pick one. Good ones to start with: **Banner**, **Categories**, **Best sellers**, **Image with text**, **FAQ**.
3. Press the section to change its words and pictures.
4. Drag it up or down to move it.
5. Use its menu to copy, hide or remove it.

**Ready-made** has finished sections, and also festival ones such as Diwali, Holi, Eid and Christmas.

### Let AI help

- **Write my shop**: tell it what you sell. It picks a theme and writes the home page. It **replaces** the sections in your home page draft.
- **Change with AI**: say what you want, for example "make the banner shorter". Read the changes, then press **Keep** or **Undo**.

These use AI messages from your plan. Always check the words before you publish.

### Pages and policies you should write

In **Pages**, fill in **About us**, **Contact us**, **Shipping policy**, **Returns and refunds**, **Privacy policy** and **Terms of service**. Customers trust a shop more when these are there, and payment companies often ask for them.

### Useful modules

| Module | What it does |
|---|---|
| **WhatsApp chat button** | A chat button on every page |
| **Offer bar** | Messages at the top of the shop |
| **Welcome popup** | Greets a new visitor, with a code if you like |
| **Delivery check** | The customer types a pincode to see if you deliver |
| **Back in stock alert** | The customer asks to be told when it is back |
| **Size guide** | Shows your sizes |
| **Customer reviews** | Shows the reviews you approved |
| **Bought together** | Suggests products that sell together |
| **Buy now button** | Goes straight to checkout |
| **Languages** | The language of buttons and messages |

### The three-dots menu in the builder

| Item | What it does |
|---|---|
| **View store** | Opens the live shop |
| **Share a preview** | A link so someone can see your draft. They cannot order. |
| **Saved drafts** | Keep other designs under a name |
| **Publish later** | A design goes live at a set time, for example for a sale, and your usual shop can come back after |
| **Version history** | Bring back an older version |
| **Export design** / **Import design** | Save the design as a file, or load one |
| **Throw away draft** | Removes your unpublished changes. This cannot be undone. |

Before you publish, look at the shop in **Phone** size. Most customers use a phone. The list **Before you publish** shows things to fix, such as links that lead nowhere.

### Store details on the Online store page

| Row | What it does |
|---|---|
| **Address and link** | Your shop's address, the QR code and the publish switch |
| **Ordering** | How customers order |
| **Who can see the shop** | **Open to everyone**, **Password protected** or **Coming soon** |
| **Redirects** | Sends an old page address to a new one |

You may also see **Your own web address**, to use a name like `shop.yourbrand.com`, and **Remove Bodhinox branding**. These depend on your plan and on what is switched on for you.

---

## Part 6. Orders

Open **Orders**. Switch between **All orders**, **Returns** and **Quotes**.

### What the statuses mean

| Status | Meaning | What you do |
|---|---|---|
| **New** | Just arrived | Check it, then confirm |
| **Awaiting payment** | The customer has not paid yet | Wait. Unpaid orders end by themselves. |
| **Confirmed** | Accepted. COD orders start here. | Pack it |
| **Paid** | The money is confirmed | Pack it and send it |
| **Partially shipped** | Some items were sent | Send the rest |
| **Dispatched** (or Shipped) | It is on the way | Wait for delivery |
| **Delivered** | The customer has it | Nothing |
| **Cancelled** | Stopped | Nothing |
| **Expired** | The customer did not pay in time. The stock is free again. | Nothing |
| **Payment review** | The payment needs a check | Look in **Payments**, then **Exceptions** |

> Send an online order only when it says **Paid**. Do not trust a screenshot of a payment.

### Send an order, start to finish

1. Open the order. Check the items, the address and any note.
2. Print the **Packing slip** and pack the parcel.
3. Send the parcel, in one of two ways:
   - **Yourself**: press **Mark as shipped** and type the tracking number.
   - **With a connected courier**: press **Add shipment**. Check the size and weight, then confirm. This **charges your courier wallet**.
4. The customer gets a WhatsApp message.
5. When it arrives, press **Mark as delivered**. A connected courier can do this by itself.

To connect a courier such as Shiprocket, open **Settings**, then **Integrations**, then **Meetings & shipping**.

### Cash on delivery orders

1. The order arrives as confirmed, with a **COD** label.
2. If you ask for confirmation, you see **COD: waiting**, **COD: confirmed** or **COD: declined**. A declined order is not cancelled by itself. You decide.
3. Send it as usual.
4. When you have the cash, open the order and press **Record cash received**.
5. If the parcel comes back, cancel the order. The stock returns.

**High risk** on an order is only a hint, for example when the customer refused COD orders before. Call the customer before you send it.

### Make an order yourself

- **Add order**: for a customer who orders by phone or chat. Choose the customer and items. You can send a payment link with it.
- **Add quote**: sends the customer a ready-filled cart. They check and pay by themselves. Choose how long the link works.
- **Counter sale** (three-dots menu): for selling in your real shop. Pick the products, take **Cash** or **UPI**, and press **Take payment**.

### Change an order

Open it and press **Edit order**. Change quantities, or add and remove items. You see the new total before you press **Confirm changes**. If the customer owes more, a payment link is made. You must send that link yourself.

### Cancel an order

- Not paid: use **Cancel order**.
- Paid: use **Cancel and refund**. The money goes back first.
- With a courier shipment: cancel the shipment first. If it was already picked up, use a return.

### Returns

1. Open the order, go to **Returns** and press **Open a return**. Type how many of each item come back.
2. If the customer asked for the return, check it first, then **Approve request** or **Reject**.
3. When the parcel arrives, press **Mark received**.
4. Look at each item. Choose **Restock** if you can sell it again, or **Discard** if you cannot. Press **Save inspection**.
5. Press **Refund**, or close the return without a refund.

### Other things on the order page

- **Tags** and **Internal note**: only your team sees them.
- **Documents**: the receipt, credit note and tax invoice.
- **Issue tax invoice**: for a business customer with a GSTIN. After it is issued, the buyer's details are locked.
- **History**: everything that happened, with who did it.
- **Customer notices**: which WhatsApp messages were sent, and why one was not.

### Work with many orders

Tick the orders, then use **Add shipments**, **Print labels** or the packing slips. **Export CSV** in the three-dots menu downloads the orders as a file.

Orders from Shopify or WooCommerce also appear here. Change, send and refund those in Shopify or WooCommerce.

---

## Part 7. Payments and refunds

Open **Orders**, then **Payments**.

| View | What it shows |
|---|---|
| **Payment links** | Links you sent, and if they were paid |
| **Received payments** | All money that came in |
| **Exceptions** | Payments that need your decision |
| **Reconciliation** | Money in and out for each day, to compare with Razorpay |

**Exceptions** and **Reconciliation** are in the three-dots menu, for admins.

### Ask for money with a link

Press **Add link**, type the **Amount** and a **Description**, and press **Add link** again. Copy it and send it to the customer.

### Write down cash or a bank transfer

Open the order and press **Record payment**. Choose **Cash**, **UPI**, **Bank transfer**, **Card** or **Cheque**. The amount must be exactly what is still due.

### Refund

1. In **Received payments**, press **Refund** next to the payment.
2. Type the amount and choose a reason.
3. If the goods never left, you can tick **Put the items back in stock**.
4. It says **Pending at Razorpay** until Razorpay finishes.

If it says **Needs check**, press **Check with Razorpay**. Do not refund again before you check. For cash orders, you give the money back yourself.

### Exceptions

Look here every day. Typical cases are **Paid twice**, **Paid for a cancelled order**, **Amount does not match** and **Paid after the hold ended, no stock**. Each one tells you what to do.

---

## Part 8. Discounts

Open **Online store**, then **Discounts**, and press **Add discount**.

| Type | How it works | Example |
|---|---|---|
| **Discount code** | The customer types a code | `WELCOME10` for 10% off |
| **Automatic discount** | Works without a code | Free shipping over ₹999 |
| **Price rule** | Money off a product, a category, or for a group | 15% off all sarees |
| **Free gift** | Adds a free item | Free pouch over ₹2,000 |

### Make a discount code

1. Press **Add discount** and choose **Discount code**.
2. Type the **Code**.
3. Choose percent off or amount off, and the **Value**.
4. Set limits: **Minimum order**, **Maximum discount**, **Total uses**, **Uses per customer**.
5. Set **Starts** and **Ends**.
6. Save.

> The code, type and value cannot change later. If you made a mistake, pause it and make a new one.

Statuses are **Active**, **Scheduled**, **Paused**, **Ended** and **Used up**. Use **Pause** to stop one and **Resume** to start it again. A discount that an order used can be paused but not deleted.

### Automatic discount kinds

- Amount off or percent off over a minimum
- **Free shipping over a minimum**
- **Buy X get Y free**
- **Discount for paying online**

Only the biggest order discount applies. The pay-online discount and free shipping add on top. A code applies after them.

### Prices for special customers

These are in **Settings**, then **Selling**, then **Discounts and pricing**:

- **Customer groups**: a list of customers, for example Shops that buy in bulk.
- **Wholesale price lists**: lower prices for one group.
- **Loyalty points**: customers earn points and use them on a later order.
- **Store credit and points**: see or change what one customer has.

---

## Part 9. Blog, reviews and files

All of these are under **Online store**.

### Blog

1. Press **Add article**.
2. Add a **Title**, **Picture** and **Text**. You can link products.
3. In **Visibility**, choose **Draft**, **Publish now** or **Schedule**.

### Reviews

Customers give reviews on WhatsApp after delivery. New ones say **Awaiting approval**.

- **Publish** shows it in your shop.
- **Hide** takes it away.
- **Reply** adds your answer. Everyone can read it.

To ask for reviews automatically, open **Settings**, then **Customers**, then **Notifications and messages**, and turn on **Ask for a review after delivery**.

### Files

Under **More**, then **Files**. These are your pictures, videos and documents. Press **Upload** to add one. Open a file to see where your shop uses it.

---

## Part 10. Customers and abandoned carts

Both are in **Orders**, under **More**.

- **Customers**: everyone who bought from you, with number of orders and money paid. Sort by **Latest order**, **Most spent** or **Most orders**.
- **Abandoned carts**: people who filled a cart but did not order. You see if a reminder was sent. Press **Open chat** to write to them. **Recovered** means they ordered later.

---

## Part 11. Automatic messages

The shop can send WhatsApp messages for you. You set them up once.

**In Settings, Customers, Notifications and messages**

- **Abandoned cart reminder**: one message to people who left a cart.
- **Ask for a review after delivery**
- **Order notice templates**: choose an approved template for each message: shipped, delivered, COD confirmation, review request and others.

> Choose the templates. Without one, a message is not sent when the customer's 24-hour window is closed.

**In Settings, Customers, Marketing**

| Card | What it does |
|---|---|
| **Abandoned cart series** | Up to 3 reminders for one cart |
| **Browse reminders** | For people who looked but added nothing |
| **Win-back messages** | For people who have not ordered for a while |
| **Pay now instead of cash on delivery** | A small discount if a COD customer pays online |
| **Payment reminders** | For unpaid payment links |
| **Unconfirmed cash on delivery orders** | One reminder, then a tag on the order |
| **Email campaigns** | Emails to customers who agreed |
| **Referral program** | A customer gets store credit when a friend orders |
| **Link page** | One page with all your links, for your Instagram profile |

Some of these may not show if they are switched off for your workspace. Customers who opted out do not get marketing messages. WhatsApp charges for template messages.

---

## Part 12. Sell inside WhatsApp chats

- **Send a private shop link**: open a chat in **Inbox**, open the menu beside the message box and choose the storefront link. Pick **The store** or **Their latest order**. The customer must have written in the last 24 hours.
- **Send products**: send one product, a list, the catalogue or a carousel. This needs a Meta catalogue linked to your number.
- **Link a Meta catalogue**: **Products**, then **More**, then **WhatsApp sync**, then **Connect catalogue**.
- **Reply when a cart arrives**: in **Orders**, open the order settings in the three-dots menu. Under **When a cart arrives**, choose a text, a template or nothing.

---

## Part 13. Reports

Open **Analytics**, then **Store**. Only admins see it. Choose a **Period** first.

| Report | What it tells you |
|---|---|
| **Live view** | About how many people are on your shop now |
| **Sales** | Sales by day, by product and by channel |
| **GST report** | Tax for each month and rate. **Download CSV** for your accountant. |
| **Stock value** | What your stock cost you |
| **Automations** | Which messages brought orders |

---

## Part 14. Every store setting

Open **Settings** and look for the shop group. Only admins can change these. Press **Save** in each part.

| Menu item | Part | What is there |
|---|---|---|
| **Store** | **General** | Shop name, currency |
| **Store** | **Taxes and invoices** | Tax rate, GSTIN, legal name, address, receipt number prefix |
| **Selling** | **Checkout and payments** | Checkout on or off, COD, return window, checkout link template |
| **Selling** | **Shipping and delivery** | Delivery prices, pickup, local delivery |
| **Selling** | **Discounts and pricing** | Codes, automatic discounts, wholesale prices, gifts, loyalty points |
| **Customers** | **Buyers and accounts** | Returns asked by customers, price-drop alerts, extra questions at checkout |
| **Customers** | **Notifications and messages** | Cart reminder, reviews, message templates |
| **Customers** | **Marketing** | Email, reminders, referrals, link page |
| **Other** | **Advanced** | **Stock hold (minutes)** and **Low-stock alert at** |

**Stock hold** is how long items are kept for a customer who is paying. It can be 15 to 60 minutes.

---

## Part 15. Who can do what

| Job | Agent | Admin or owner |
|---|---|---|
| See orders, products and stock | Yes | Yes |
| Add orders and quotes, move an order forward | Yes | Yes |
| Send shop links | Yes | Yes |
| Add or change products and prices | No | Yes |
| Adjust stock | No | Yes |
| Refund, record offline payments | No | Yes |
| Counter sale, courier shipments | No | Yes |
| Design and publish the shop | No | Yes |
| Change store settings and see shop reports | No | Yes |

This is the normal setup. An owner can take some of these rights away from a role, so your team may differ. The online store also needs a plan that includes it.

---

## Part 16. Problems and fixes

| Problem | Most likely reason | Fix |
|---|---|---|
| Customers cannot open the shop | It is not published, or it has a password | **Online store**: check **Address and link** and **Who can see the shop** |
| A product is missing in the shop | It is **Hidden**, has no price, or has a **Schedule** | Set it **Live** and add a price |
| My design change does not show | It is still a draft | Open **Edit theme** and press **Publish** |
| Customers can look but not order | No WhatsApp number in **Ordering**, or checkout is off | Part 2, steps 5 and 8 |
| Checkout refuses the address | No delivery rate covers it | Add a shipping rate (Part 2, step 3) |
| Checkout stops because of tax | No tax rate | Set the default tax rate |
| No online payment choice | Razorpay is not connected | Part 2, step 4 |
| No COD choice | COD is off, or one product in the cart does not allow it | Check the COD setting and the product's **Weight and payment** |
| The customer paid but the order is not paid | The webhook is missing, or the payment needs a check | Check **Payment providers**, then **Exceptions** |
| The customer got no message | The 24-hour window is closed and no template is chosen | Choose templates in **Order notice templates** |
| I cannot change the currency | A product already has a price | It is locked. Contact support. |
| A button is missing | Your role or plan does not include it | Ask your owner or admin |
| "Someone else changed this product" | Two people edited at once | It loads again. Make your change once more. |

---

## Part 17. Daily, weekly and monthly checklist

**Every day**

- [ ] Open **Orders**. Send everything that is **Paid** or confirmed COD.
- [ ] Open **Returns** and answer new requests.
- [ ] Open **Payments**, then **Exceptions**. It should be empty.
- [ ] Record the cash you received for COD orders.

**Every week**

- [ ] Check **Low stock** and order more.
- [ ] Approve new **Reviews**.
- [ ] Look at **Abandoned carts**.
- [ ] Check that discounts that ended are really off.

**Every month**

- [ ] Download the **GST report** for your accountant.
- [ ] Compare **Reconciliation** with Razorpay.
- [ ] Count your stock and correct it.
- [ ] Look at the best-selling products and put them on your home page.

**Before you share your shop for the first time**

- [ ] Currency, tax and delivery prices are set
- [ ] Razorpay or COD is on, and checkout is on
- [ ] Products are **Live**, with price, photos and stock
- [ ] A WhatsApp number is chosen in **Ordering**
- [ ] The policy pages are written
- [ ] The design is published and the shop is published
- [ ] You checked it on a phone
- [ ] Your own test order worked
