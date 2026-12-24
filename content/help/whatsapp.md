# WhatsApp and Instagram

## Connect the official WhatsApp Cloud API

Bodhinox Connect is a Meta WhatsApp Tech Provider. You connect your own WhatsApp number with your Facebook login, in a few minutes, without developer tools. Your business owns its WhatsApp account and pays Meta directly for messages.

**What you need before you start**

- A Facebook login with **full control** of your business portfolio (Meta Business Suite). If you do not have a business portfolio yet, the Facebook window creates one.
- A phone number that is **not active on WhatsApp**, and a phone that can receive an SMS or a call on it. Numbers still in use on the WhatsApp Business app (or the WhatsApp app) are not supported yet: use another number, or delete the WhatsApp account on that number first.
- A **display name** for your business (the name customers see). Meta reviews it.
- A **payment method** in WhatsApp Manager. You can add it after connecting, but you cannot send until it is there.

**Connect with Facebook (owners and admins)**

1. Open **Settings → WhatsApp** and press **Connect WhatsApp**.
2. Choose **A number not on WhatsApp yet**. If the number already has a two-step verification PIN, enter it; otherwise leave it empty.
3. Press **Continue with Facebook**. In the Facebook window, log in, choose or create your business portfolio and WhatsApp Business account, enter your display name and phone number, and confirm the code Meta sends by SMS or call. Allow pop-ups for this site if the window does not open.
4. When the window closes, Bodhinox finishes the connection. If we set a new two-step PIN, we show it **once**: save it somewhere safe. You need it to move the number later, and we do not keep it.
5. The number appears under **Connected numbers** with a **Finish setting up** checklist. Work through it:
   - **Add a payment method** in [WhatsApp Manager](https://business.facebook.com/wa/manage/home/) (Meta's guide: [add a payment method](https://www.facebook.com/business/help/488291839463771)). Until you do, the number shows *Add a payment method in WhatsApp Manager before you can send.*
   - **Display name approved**: Meta usually reviews it within a day or two.
   - **Verify your business** in Meta Business Settings → Security center. This raises your messaging limits.
   - **Get a template approved** in **Templates**. You need one to start conversations.
   - **Send a test message**: message the number from your own phone and reply from **Inbox**.
   The checklist reads each step's status from Meta every six hours; **Check again** refreshes it now. **Hide** removes it for that number. Each number also shows its payment method, business verification and account review status next to quality and limit.

**Common problems**

- **The Facebook window does not open, or closes at once:** allow pop-ups for this site and make sure facebook.com is not blocked, then try again.
- **"This number is in use on the WhatsApp Business app":** that number is still on WhatsApp. Use a different number for now.
- **"Meta did not accept the signup code":** the signup took too long. Press **Connect WhatsApp** and start again.
- **"The phone number you picked is not in the WhatsApp Business Account you picked":** start again and choose the number inside the same WhatsApp Business account.
- **"This WhatsApp number is already connected to another workspace":** disconnect it there first, or use another number.
- **Wrong or locked two-step PIN:** enter the number's current PIN in the box shown (no need to log in with Facebook again). After too many wrong PINs Meta locks attempts for a while; wait, then try again. If you have lost the PIN, reset it in WhatsApp Manager → Phone numbers → Two-step verification.
- **Connected but messages fail to send:** check the number for *Add a payment method in WhatsApp Manager before you can send.*, and that your display name is approved.
- **Connected but nothing arrives in Inbox:** message the number from your own phone. If nothing appears after a few minutes, contact support from **Help**.

Review Meta's current policies, customer opt-in, template approval, sender limits and pricing for your business before a real campaign. A free-form reply is normally tied to an open customer-service window; business-initiated or out-of-window sends need an approved template.

**Advanced: connect with an access token**

For businesses that already manage their own WhatsApp app in Meta for Developers. Once Connect with Facebook is available, workspace owners find this under **Connect WhatsApp → Advanced: connect with an access token**; numbers already connected this way keep working unchanged.

1. In [Meta for Developers](https://developers.facebook.com/documentation/business-messaging/whatsapp/get-started), create/select a business app with WhatsApp, a WhatsApp Business Account (WABA), and a sending phone number. Keep the **Phone number ID** and **WABA ID** distinct from the visible phone number.
2. Generate a permanent System User access token with the whatsapp_business_management and whatsapp_business_messaging permissions. Temporary dashboard tokens expire after 24 hours.
3. Open **Settings → WhatsApp → Connect WhatsApp → Advanced: connect with an access token**. Enter **Phone Number ID**, **WABA ID**, **Access Token**, and a strong **Webhook Verify Token** that you choose. Supply the six-digit two-step PIN only when registering a real number. Save, then use **Test API Connection** and, where shown, **Verify with Meta**.
4. In your Meta app's WhatsApp webhook settings, set the **Webhook URL** shown in Settings (`<your-app-origin>/api/whatsapp/webhook`) and the **exact same Verify Token**; subscribe to the `messages` field.
5. Message the number from a test phone, check it appears in **Inbox**, and reply.

**If the token check works but Inbox stays empty:** verify the exact verify token, the `messages` subscription, the WABA subscription and the sender IDs. A green token check alone does not prove inbound delivery. See WhatsApp connection troubleshooting for Meta's error codes.

## Instagram

- **Not enabled yet.** Until the platform's Instagram app is approved and an administrator turns Instagram on for the deployment, Settings → Instagram shows **Instagram: not enabled** with the reason, and the inbox has no Instagram filter or banner. Nothing contacts Instagram while it is off.
- **Before you connect.** Your Instagram must be a Business or Creator account: in the Instagram app, Settings → Account type and tools → Switch to professional account (free). Personal accounts cannot connect.
- **Which option should I use?** When Settings → Instagram → **Connect Instagram** asks how your Instagram is set up, choose **Linked to a Facebook Page** (recommended) if your Instagram has a Facebook Page: you log in with Facebook and pick your Page and your Instagram account. Choose **Instagram only** if it has no Page: you log in with your Instagram username and password. Not sure? In Instagram, open Edit profile; if you see Page with a name next to it, choose the Page option.
- **Allow access to messages.** In the Instagram app, Settings → Messages and story replies → Message controls → turn on **Allow access to messages**. Without it no DMs reach the inbox.
- **Connect (admins).** Settings → Instagram → **Connect Instagram**, log in and accept the permissions; you come back to Settings. Then send the account a DM from another account to test. If an Instagram-only account shows "If DMs don't arrive, reconnect with your Facebook Page" and no message arrives, use **Reconnect with Facebook Page**; the note goes away once a message arrives. Turn on **Also reply to comments** before connecting if you want comment rules (only shown for Instagram Login). The card shows whether direct messages and comment replies are available, when the last message arrived and when access renews. If it says **Access expired** or **Permission missing**, press **Reconnect**. **Disconnect** stops new messages but keeps the conversations; you can't reply until you connect again. Other members see the card read-only.
- **While the Meta app is in development mode.** Only Instagram accounts invited as Instagram Testers on the Meta app (and that accepted the invite on instagram.com: Settings → Website permissions → Apps and websites → Tester invites) can connect; others are sent back to the start of Meta's login with no clear error. This ends when the app passes App Review and is Live.
- **Inbox.** Instagram conversations carry an Instagram badge, and you can filter by channel. Within 24 hours of the customer's last message you can reply with text (up to 1000 bytes), images, audio, video or PDF. Templates, forms, catalogue messages, location requests, replies-to and reactions are not available on Instagram. If a message shows **Delivery uncertain**, check Instagram before you send it again. A banner in the inbox tells you when an Instagram account needs reconnecting.
- **Flows.** In the flow editor, **Runs on** chooses WhatsApp, Instagram or both. A flow for Instagram cannot contain steps Instagram does not support, and the editor marks them. Send shop and payment links as text; storefront and payment links work in an Instagram conversation while its reply window is open.
- **Routing rules.** Settings → Inbox → Routing rules can match the **Channel** (WhatsApp or Instagram).
- **Comment replies (admins).** A comment rule sends one private message to someone who comments on your posts, optionally only for chosen posts or keywords. Their reply continues in the inbox.
- **Linking a person's Instagram and WhatsApp (admins).** Bodhinox never joins them automatically, even when names match. Contacts → open a contact → **Channel identities** → **Link**, search for the other contact, add an optional note and confirm. The Instagram conversation moves to that contact and both histories are kept; **Unlink** undoes it. A linked person counts once in monthly active contacts.
- **Segments.** Add the condition **Instagram identity → has / has no Instagram identity**.
- **AI replies to DMs.** Settings → AI assistant → **Instagram auto-reply** (off until you turn it on) lets your AI agent answer typed Instagram DMs within 24 hours of the customer's last message. It waits a few seconds so several short messages get one answer, writes plain text (Instagram shows no bold or headings) and keeps answers short; a longer answer goes to your team instead. If the AI can't answer, the customer is told your team will reply and the chat moves to a person. AI → Activity shows what happened to each message.
- **AI on story replies.** When the AI answers on Instagram, it also answers a customer who replies to one of your stories with words. A quick emoji reaction to a story, a shared post or reel and a story mention are left for your team; AI → Activity lists them as not readable.
- **Replying from the Instagram app.** When someone on your team replies to a customer from the Instagram app (or Meta Business Suite), Bodhinox pauses automatic replies (AI, flows and automations) in that conversation for 1 hour, so the AI does not talk over them. The chat shows **Automation paused for this chat** with the time it turns back on; choose **Resume automation** in the chat menu to switch it back on sooner. Messages sent from Bodhinox itself never cause this pause.

Broadcasts, automations, away messages and chat order or appointment notices are not available on Instagram.

## Disconnecting a WhatsApp number, and what happens to your data

- **Disconnect (owners and admins).** Settings → WhatsApp → a number's **⋯** menu → **Disconnect**. Nothing can send from the number until you connect the same number again. Live flows that trigger only on it go back to draft; campaigns scheduled or sending from it are held, not cancelled. When it was the last number of its WhatsApp Business account in this workspace, Bodhinox also stops receiving Meta's events for that account.
- **Disconnect and release number.** The same menu has **Disconnect and release number**, which also deregisters the number from the WhatsApp API in Meta. The number then stops working on the WhatsApp API until it is registered again, and Meta limits how often a number can be registered, so use it only when you are moving the number elsewhere. Bodhinox never does this on its own.
- **Reconnect needed.** When Meta refuses a number's access token (for example after a password change or when the business removed our access), the number shows **Reconnect needed**. Nothing sends from it and its running campaigns are paused. Press **Reconnect with Facebook** and pick the same number: the token is replaced and the warning disappears. Then open each paused campaign and resume it. The number is not disconnected on its own.
- **When the business removes Bodhinox in Meta** (or Meta disables the account), the numbers of that WhatsApp Business account are disconnected automatically, the same way.
- **Your conversations stay.** Disconnecting, releasing or losing access to a number never deletes its conversations, contacts, campaigns or flows. They stay in the workspace, read-only for that number, until the workspace deletes them (contacts and their conversations can be deleted at any time) or the workspace itself is deleted. Connecting the same number again picks up where it left off.

## Using a WhatsApp Business app number (coming soon)

This is not switched on yet. When it is, **Connect WhatsApp → A WhatsApp Business app number** lets you keep using the WhatsApp Business app on your phone and also reply from Bodhinox Connect. Follow the steps in the Facebook window and on your phone. If you agree in the app, your contacts and up to 6 months of chats are imported; imported chats never start automations or AI replies. Open the WhatsApp Business app on your phone at least every 14 days, or Meta disconnects the number.
