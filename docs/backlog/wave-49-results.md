# Wave 49 results

Three batches: v3.1-f, v3.2-c and v3.2-d. All are off by default. Five additive migrations, `20270323100000` to `20270323200100`.

## What each batch gives

- **v3.1-f, unanswered cash-on-delivery questions.** One reminder, then the tag `cod_unconfirmed`. If an admin also chose it, the order is cancelled automatically: own-shop orders here, WooCommerce orders through the plugin. Shopify orders are only tagged. An order is not cancelled when it is paid, is being paid online, was shipped with a Bodhinox courier, or when the customer or the team wrote or staff changed the order (here or in WooCommerce) since the question. Staff keep a single order with the tag `cod_confirmed`.
- **v3.2-c, API key expiry, renewal and short tokens.** New keys can get an end date, and owners and admins are told 7 days before. Renew gives a new secret; the old one works for 24 more hours, or until the key's previous end date if that is sooner. `POST /api/v1/token` swaps a key for a 15-minute token with the same or fewer permissions. Revoking the key ends both secrets and its tokens at once.
- **v3.2-d, richer webhooks.** Webhooks for new chats and messages, and conversations in the public API, say which ad, product or tracked link the chat came from (WhatsApp only). New webhook `instagram.comment_received`, never for the business's own comments.

## Switches

Each must be exactly `true`; unset means off. All three: worker first, then web.

| Switch | What it does |
| --- | --- |
| `COD_FOLLOWUP_ENABLED` | the reminder, tags and automatic cancel; each workspace then turns it on under Commerce > Store settings > Marketing, and chooses the automatic cancel separately |
| `API_KEY_EXPIRY_ENABLED` | expiry dates, Renew, the 7-day alert and the token route |
| `WEBHOOK_SOURCE_ENABLED` | the `source` field and the Instagram comment webhook |

## Live at merge, without a switch

- **Migrations:** the empty table `cod_followup_settings`; the kind check on `order_messages` replaced by a wider one and validated; three empty columns and three worker-only functions for `api_keys`; one index on `api_keys` built CONCURRENTLY.
- **WordPress plugin 1.4.0** is the file customers download. It knows the "not confirmed in time" answer, which nothing sends while the switch is off.
- **Rewritten code that runs today, meant to behave the same:** sending the COD question (`cart-followup-jobs.ts`), saving a COD answer to WooCommerce (`cod-writeback.ts`) and checking API keys on every `/api/v1` call (`api-context.ts`, `api-keys/store.ts`).
- The Instagram health check also stores the account's current username.
- Contact erasure makes one more read, and also deletes queued or finished Instagram comment webhooks of that person. There are none until the switch has been on.
- `GET /api/account/webhooks` also returns `source_events_enabled: false`. Commerce > Store settings > Marketing makes one extra request, which answers 404.

## What the owner must do or decide

1. **COD follow-up:** have the COD confirmation UTILITY template approved and chosen in each workspace first.
2. **Automatic cancel with WooCommerce:** the plugin's PHP for this has not been run anywhere. Install plugin **1.4.0** on a WordPress test site and pass the check in `integrations/wordpress/README.md`, then update each shop. Tell shops to change the order status in WooCommerce when they ship: an order still in Processing there can be cancelled.
3. **API keys:** after turning it on, do the check in `docs/deployment/railway.md` in an internal workspace: create, renew, get a token, revoke. The new screen parts have not been opened in a real browser.
4. **Webhooks:** before turning it on, tell customers whose software refuses unknown fields that two existing webhooks gain a `source` key.

## Known limits

- **v3.1-f:** an order already delivered, paid or cancelled while the question was open also gets the tag `cod_unconfirmed`; its history says why it was not cancelled. Saving tags from an order page loaded before the job ran can remove the automatic tag. A Yes tapped while the WooCommerce cancel is still being tried stops further tries, but is recorded only as a late answer for staff. A WooCommerce order that anything changed after the question, also another plugin, keeps its status and is only tagged.
- **v3.2-c:** a token made with a secret that a second renewal replaces works until its own end, 15 minutes at most. The audit entry `api_key.renewed` always says 24 hours, even when the old secret ends sooner. The ended secret's hash stays in the row until the next renewal. `/api/v1` sends no CORS headers, so a web page on another site cannot use tokens.
- **v3.2-d:** an Instagram account connected through Facebook or Unified Login sends no comment webhooks until its username is stored. On these accounts a comment that Meta sends without a username is not sent either. After the business renames its Instagram account, its own replies can still be sent until the daily health check stores the new name. `product_id` needs `PRODUCT_INQUIRY_ENABLED` and `chat_link_id` needs `CHAT_SOURCE_TRACKING_ENABLED`. The raw Instagram receipt keeps the comment text for up to 7 days, and contact erasure does not remove it (already so before).
- **Existing gap, needs its own small fix:** on a Unified Login account with no stored username, automatic comment hiding could hide the business's own replies (`ownCommentsKnown()` covers only `facebook_page`).

## Review fixes

- A reminder sent again from Needs review after the last step ran no longer announces a cancel.
- A question an admin marks as sent in Needs review now gets its reminder and last step.
- An order the shop released from On hold in WooCommerce after the question gets no reminder and no cancel, and the plugin keeps the status of any order changed there since the question.
- The Instagram comment webhook skips a comment without a username on Facebook and Unified Login accounts. **Live at merge:** the daily Instagram health check and "Check now" also store the account's current username.
- Contact erasure also removes a comment webhook that is being sent.

## Combining the batches

- **Fixed while combining:** the automatic COD cancel did not know wave 35.1's rule about a payment still being booked. An ordinary payment link that is paid at the provider and not recorded here yet now counts as paid, so the order is only tagged.
- **Plugin version:** wave 45 (pop-ups) and v3.1-f both called their plugin 1.3.0. The COD release is now 1.4.0 everywhere: plugin, download, texts in five languages, docs.
- Other conflicts were lists both sides added to; both were kept. No SQL function is redefined, the one replaced check contains every earlier value, and no migration was renamed.
