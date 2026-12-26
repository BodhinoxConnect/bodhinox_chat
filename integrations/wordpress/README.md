# WordPress plugin

`bodhinox-connect/` is the one WordPress plugin of this project (PHP 7.4+, WordPress 6.4+, WooCommerce 9.2+). It creates
the order webhooks, adds the WhatsApp box to the checkout, and sends signed cart snapshots for abandoned cart reminders.
Since 1.2.0 it can also show the website chat widget: WooCommerce > Bodhinox Connect > Website chat takes the install code
from Settings > Website chat, keeps only its https origin and public key (option `bodhinox_connect_widget`, not a secret),
and prints the same `<script async … data-bodhinox-widget>` tag in `wp_footer` (front end only) while "Show the chat
widget" is ticked. A pasted text that is not exactly that tag is refused. Disconnecting the store keeps the widget;
deleting the plugin removes the option.
Since 1.3.0 "Show pop-ups on this site" (option key `popups`, on when missing) can be unticked: the same tag then carries
`data-bodhinox-popups="off"` and the loader adds no website pop-ups (v2.2-f).

- **Build:** `npm run build:wordpress-plugin` writes `public/downloads/bodhinox-connect.zip`, the file the WooCommerce
  settings card offers. The zip is committed: run it after every change here (a unit test fails when it is out of date).
- **Check:** `php -l` on every file runs in `.github/workflows/integrations.yml` on a pull request that changes this folder.
- **Secret:** the store's webhook secret lives in that store's own WordPress database (option `bodhinox_connect`, not
  autoloaded, never shown again). No secret or address of ours is in this folder.

## How a cart travels

1. The checkout opens: the cart gets a random token in the WooCommerce session.
2. The shopper ticks the box on this page and fills in the phone (a box that WooCommerce opened ticked from an earlier order
   does not count): the shop's server posts a snapshot to
   `/api/integrations/woocommerce/cart/<store id>`, signed as `base64(HMAC-SHA256("bodhinox-cart-v1\n" + body, secret))` in
   `X-Bodhinox-Signature`. A changed cart posts again; a corrected phone number starts a new cart.
3. The box is unticked or the cart is emptied: it posts `emptied`, which stops the reminder and ends the marketing consent
   of this cart (Bodhinox cannot tell the two apart, so both count as a no). Action Scheduler sends it
   again and checks the answer (five tries), and Bodhinox remembers the stop, so a snapshot that arrives later starts nothing.
4. An order is placed: it posts `ordered`, with the same five tries, which stops the cart's reminders and leaves its consent. The order carries
   `bodhinox_cart_token` and `bodhinox_whatsapp_optin`, and WooCommerce's order webhook brings both to us, which stops them
   too. WooCommerce disables a webhook after repeated failed deliveries; saving the plugin's settings switches it on again.
5. The link in a reminder (`/?bodhinox_cart=<token>`) puts the products back, with the same token. It fills in no phone, name or address.

## How a cash on delivery answer travels

Bodhinox posts the buyer's answer to `<store address>/?rest_route=/bodhinox/v1/cod-answer`, signed as
`base64(HMAC-SHA256("bodhinox-cod-v1\n" + body, secret))` in `X-Bodhinox-Signature` and refused when it is over an hour old. The
plugin adds an order note and, for a cancel, sets the status chosen in Bodhinox. Bodhinox tries for about 7.5 hours, so the
message carries `answered_at`: the status changes only on a pending, on-hold or processing order that was not modified after
the answer. For `unanswered` (the automatic cancel) `answered_at` is when the buyer was asked. Otherwise only the note is added, the reply says `status_kept` and the order's history in Bodhinox tells staff to
check the order. Without `answered_at` no status is changed. The order's meta `_bodhinox_cod_answer` (with
`_bodhinox_cod_status_kept`) keeps the result, so the same answer twice changes nothing and gets the same reply. After the last
try the order's history in Bodhinox says why it failed and staff update the shop by hand.

## Limits

Five carts per shopper session and 60 snapshots an hour per address (filter `bodhinox_connect_snapshots_per_hour`,
for a shop behind a proxy that hides the shoppers' addresses). Bodhinox keeps one series per customer: a newer cart replaces
the older one, and from the fourth cart in 24 hours no reminder is sent. Without a country from the checkout page only a
number in international form is used; the shop's country is never assumed unless it sells to one country.

WooCommerce before 9.2 gets an admin notice and no WhatsApp box: there the block checkout sends its draft as an order, and
its country cannot be read.

## Test checklist (a WordPress test site)

The plugin has not run on a real shop yet. Do this before `WOOCOMMERCE_CART_ENABLED` is turned on for customers, once
with the **classic** checkout (`[woocommerce_checkout]`) and once with the **block** checkout. "Must pass" items decide.

- [ ] Install the zip, paste the delivery URL and secret, save: two active webhooks appear under WooCommerce > Settings >
      Advanced > Webhooks. **Test connection** says connected; with a wrong secret it says so.
- [ ] **Must pass:** the WhatsApp box is on the checkout and not ticked for a new customer. (Block checkout: a signed-in customer who
      ticked it on an earlier order may find it ticked. Without touching it, no `wc-ajax=bodhinox_cart` request goes out.)
- [ ] **Must pass:** tick it, enter a phone, wait two seconds: a `wc-ajax=bodhinox_cart` request goes out and one
      `checkout_abandoned` event is scheduled in Bodhinox. (Block checkout: the script looks for a box whose id ends in
      `bodhinox-whatsapp-optin`; not yet confirmed on a live site.)
- [ ] **Must pass:** place the order: the body of the `order.created` webhook (WooCommerce > Status > Logs) has both
      `bodhinox_cart_token` and `bodhinox_whatsapp_optin` in `meta_data`, and the event ends as "completed the order".
      Also with cash on delivery, and after a payment that failed first. (Block checkout: this also proves the hook
      `woocommerce_store_api_checkout_order_processed` and the reading of the box; not yet confirmed on a live site.)
- [ ] **Must pass:** without the tick nothing is sent. Tick, then untick: the event ends as "emptied the cart".
- [ ] **Must pass:** disable both order webhooks, tick, place an order: the event still ends as "completed the order". Save the
      plugin's settings: both webhooks are active again.
- [ ] Untick and leave the page at once: the event still ends.
- [ ] Empty the cart, and in another try remove the last product: the event ends as "emptied the cart".
- [ ] Correct the phone number after ticking: only the new number gets a reminder.
- [ ] **Must pass (classic checkout):** change the country after ticking, with a number in national form: only the new number gets a reminder.
- [ ] Untick while Bodhinox cannot be reached: WooCommerce > Status > Scheduled Actions shows `bodhinox_connect_stop` trying again.
- [ ] Open the checkout in two browsers with the same phone: only the newer cart gets a reminder. An order from either stops it.
- [ ] The link in the reminder opens the checkout with the same products, in another browser too. An order from there stops reminders 2 and 3.
- [ ] The shop address saved in Bodhinox has the same host as the site (with or without `www`), or snapshots are refused
      with `recovery_url_invalid`.
- [ ] A cart reminder still arrives after updating the plugin from 1.0.0 to 1.1.0 (the signing code moved).

Cash on delivery, before `WOOCOMMERCE_COD_CONFIRM_ENABLED` is turned on for customers (its template approved, the store's switch on):

- [ ] **Must pass:** a cash on delivery order from the classic **and** the block checkout reaches "processing", and one question
      arrives on WhatsApp. (A shop that puts these orders on hold is never asked.)
- [ ] **Must pass:** Confirm adds one order note and changes no status.
- [ ] **Must pass:** Cancel with each choice (note only, on hold, cancelled): one note, and that status.
- [ ] **Must pass:** with the plugin off, Cancel on WhatsApp; change the order in the shop (status or address), switch the plugin
      on and wait for the next try: one note, the order keeps its status, and its history in Bodhinox says so.
- [ ] The same answer sent twice (run the job again): no second note and no second status change.
- [ ] A wrong secret in the plugin: the order is untouched, and after the last try the history in Bodhinox says the store refused it.
- [ ] Cancel on an order already completed in the shop (before Bodhinox hears of it): a note only, the status stays.
- [ ] **Must pass (1.4.0, before `COD_FOLLOWUP_ENABLED`):** automatic cancel on, answer nothing: after the reminder and the second gap
      the order is cancelled with one note. Change another order in the shop after its question
      (status or address): a note only, the status stays. Move one from on hold to processing: no reminder and no cancel.
- [ ] A shop with a security plugin (Wordfence or similar): the answer is still saved. If it is blocked, allow the route above.

Last:

- [ ] Website chat: paste a widget's install code, tick "Show the chat widget", save: the tag shows once in a shop page's
  source (not in wp-admin) and the chat opens (the site's domain is on the widget's Allowed domains). Paste other text:
  the "Paste the website chat install code" error, nothing saved. Empty the code and save: the tag is gone.
- [ ] Delete the plugin: the webhooks and the `bodhinox_connect*` options are gone.

## WordPress.org (optional, owner)

Submitting it to the plugin directory needs a WordPress.org account of the company, `readme.txt` with screenshots, and
their review. Until then customers install the zip by hand and get updates the same way.
