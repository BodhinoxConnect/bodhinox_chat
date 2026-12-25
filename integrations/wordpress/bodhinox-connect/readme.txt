=== Bodhinox Connect for WooCommerce ===
Contributors: bodhinox
Tags: whatsapp, woocommerce, abandoned cart, order notifications
Requires at least: 6.4
Tested up to: 6.8
Requires PHP: 7.4
WC requires at least: 9.2
Stable tag: 1.4.0
License: GPLv2 or later
License URI: https://www.gnu.org/licenses/gpl-2.0.html

WhatsApp order updates and abandoned cart reminders for WooCommerce, through your Bodhinox Connect workspace.

== Description ==

* Sets up the WooCommerce order webhooks for you.
* Adds a WhatsApp box to the classic and the block checkout. This plugin never ticks it. WooCommerce's block checkout can show a returning customer's own earlier choice; a cart reminder still needs a tick in the current visit.
* Tells Bodhinox Connect when a shopper who ticked the box leaves a cart behind, with a link that restores it.
* Writes a buyer's WhatsApp answer to a cash on delivery order (confirmed or cancelled) to the order, as a note and, if you choose so in Bodhinox Connect, a status. An order nobody confirmed in time can be cancelled the same way (since 1.4.0).
* Shows your Bodhinox Connect website chat widget on every shop page, from the install code you paste (since 1.2.0).

You need WooCommerce 9.2 or newer, and a Bodhinox Connect workspace with a WhatsApp number and approved message templates.

= What is sent, and when =

This plugin sends data to Bodhinox Connect, at the address you paste in its settings.

* Orders: WooCommerce's own order webhooks (order created, order updated).
* Carts: only after the shopper ticked the WhatsApp box in this visit, and while it stays ticked: phone, country, name, currency, total, number of items, the first product's name and the recovery link. No email address, no postal address, no list of products. When such a cart is emptied, ordered or the box is unticked: the cart's token only, so its reminders stop.

Website chat: while "Show the chat widget" is ticked, each shop page loads the widget's script from the Bodhinox Connect address in the install code; visitors who open the chat talk to your workspace there. The plugin stores only that address and the widget's public key.

Bodhinox Connect also calls your shop, at `/?rest_route=/bodhinox/v1/cod-answer`, with an order number and the answer. Only messages signed with your secret are accepted.

== Installation ==

1. Upload the plugin under Plugins > Add New > Upload Plugin and activate it.
2. In Bodhinox Connect, open Settings > Integrations > WooCommerce and connect your store.
3. In WordPress, open WooCommerce > Bodhinox Connect, paste the delivery URL and the secret, and save.
4. Press Test connection.

If you added the two order webhooks by hand before, delete them under WooCommerce > Settings > Advanced > Webhooks.

WooCommerce disables an order webhook after repeated failed deliveries. Saving the settings of this plugin switches it on again.

== Changelog ==

= 1.4.0 =
* Cash on delivery: when you choose automatic cancelling in Bodhinox Connect, an order the buyer did not confirm on WhatsApp in time is cancelled, unless it was changed meanwhile.

= 1.3.0 =
* Website chat: untick "Show pop-ups on this site" to keep the pop-ups you made in Bodhinox Connect off this shop.

= 1.2.0 =
* Website chat: paste the widget's install code under WooCommerce > Bodhinox Connect and tick "Show the chat widget" to show it on every shop page.

= 1.1.0 =
* Saves the buyer's WhatsApp answer on cash on delivery orders.

= 1.0.0 =
* First version.
