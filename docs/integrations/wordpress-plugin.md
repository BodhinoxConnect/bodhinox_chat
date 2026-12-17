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

Optional: list the plugin on WordPress.org. That needs a WordPress.org account of the company and their review.

What a customer does: connect the store in Bodhinox Connect, install the zip, paste the delivery URL and the secret, press
**Test connection**, then switch on the **Checkout abandoned** message. A customer who added the two order webhooks by
hand before deletes them, because the plugin makes its own. If WooCommerce disabled the plugin's webhooks (it does after
repeated failed deliveries), saving the plugin's settings switches them on again.
