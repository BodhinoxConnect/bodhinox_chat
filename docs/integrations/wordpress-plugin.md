# WordPress plugin: owner steps

The plugin (`integrations/wordpress/`) sends abandoned WooCommerce carts to Bodhinox Connect. It is off for everybody
until these steps are done.

1. **Make a WordPress test site** with WooCommerce 9.2 or newer, one product, and cash on delivery switched on.
2. **On a test environment of Bodhinox Connect**, set `WOOCOMMERCE_CART_ENABLED=true` (and `COMMERCE_FOLLOWUPS_ENABLED=true`
   for reminders 2 and 3) on the web **and** the worker service.
3. **Download the plugin** in Settings > Integrations > WooCommerce and install it on the test site.
4. **Go through the checklist** in `integrations/wordpress/README.md`, once with the classic checkout and once with the block
   checkout. Stop if a "must pass" item fails: without it a buyer could get a reminder for a cart that was paid.
5. **Get a template approved** by Meta (category Marketing) with the checkout link, one for each reminder.
6. **Only then** set the two variables on production.

**Cash on delivery confirmation** is a separate switch, `WOOCOMMERCE_COD_CONFIRM_ENABLED` (web and worker, with
`EXTERNAL_ORDERS_ENABLED`). Before it: one approved Utility template with exactly two quick-reply buttons (the first confirms, the
second cancels) set under Commerce > Settings, the plugin updated to 1.1.0 on each store, and the cash on delivery part of the checklist.

**Automatic cancel of unconfirmed orders** (plugin 1.4.0, v3.1-f): with `COD_FOLLOWUP_ENABLED` on and "Cancel the order
automatically" chosen under Commerce > Settings > Marketing, an order whose buyer answered neither the question nor the reminder is
cancelled in WooCommerce through the same signed address, with the answer `unanswered`. The plugin leaves the status alone when the
order was changed in WooCommerce since the buyer was asked, or when the buyer's own answer is already saved. An older plugin refuses the word:
the order is only tagged, and its history says that the plugin must be updated.

**Website chat widget** (plugin 1.2.0, v1.5-j): WooCommerce > Bodhinox Connect > Website chat takes a widget's install code
(Settings > Website chat > a widget > General > Install code) and prints the same script tag on every shop page while
**Show the chat widget** is ticked. It needs no app switch beyond `WEBCHAT_ENABLED` (the widget itself); the site's domain
must be on the widget's Allowed domains. Only the code's https origin and the widget's public key are stored (option
`bodhinox_connect_widget`); any other pasted text is refused. Before offering it, run the website chat item of the checklist
on the test site and rebuild the zip (`npm run build:wordpress-plugin`).
**Show pop-ups on this site** (plugin 1.3.0, v2.2-f, ticked by default) prints `data-bodhinox-popups="off"` on that tag when it
is unticked, so the widget's website pop-ups stay off this shop.

Optional: list the plugin on WordPress.org. That needs a WordPress.org account of the company and their review.

What a customer does: connect the store in Bodhinox Connect, install the zip, paste the delivery URL and the secret, press
**Test connection**, then switch on the **Checkout abandoned** message. A customer who added the two order webhooks by
hand before deletes them, because the plugin makes its own. If WooCommerce disabled the plugin's webhooks (it does after
repeated failed deliveries), saving the plugin's settings switches them on again.
