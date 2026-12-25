// Demo data, newer features (waves 16 to 28): an A/B test on the Diwali campaign, tasks on leads,
// web forms with answers, website chat (a widget, visitors and two chats), WhatsApp calls, voice notes
// with transcripts, and a custom shop domain waiting for its DNS records. Builds on core (contacts,
// conversations, the number) and campaigns (broadcast-diwali); run those first.
import crypto from 'node:crypto';
import type pg from 'pg';
import type { DemoCtx } from '../seed-demo';
import type { FormDefinition } from '../../../src/lib/whatsapp/forms/types';

const hex = (key: string, length: number) => crypto.createHash('sha256').update(key).digest('hex').slice(0, length);

export async function seed(db: pg.Client, ctx: DemoCtx): Promise<void> {
  const A = ctx.accountId;
  const ago = (minutes: number) => new Date(ctx.now.getTime() - minutes * 60_000);

  // A/B test: two versions of the Diwali campaign, its recipients split between them.
  const broadcast = ctx.id('broadcast-diwali');
  const versions: [number, string][] = [[0, 'diwali_festive_offer'], [1, 'abandoned_cart_nudge']];
  for (const [position, template] of versions) {
    await db.query(
      `INSERT INTO broadcast_variants(id,account_id,broadcast_id,position,template_name,template_language,click_tracked,created_at)
       SELECT $1,$2,$3,$4,$5,'en_US',true,now() WHERE EXISTS (SELECT 1 FROM broadcasts WHERE id=$3) ON CONFLICT DO NOTHING`,
      [ctx.id(`variant-diwali-${position}`), A, broadcast, position, template]);
  }
  await db.query(
    `UPDATE broadcast_recipients r SET variant_id = CASE WHEN n.k % 2 = 0 THEN $2::uuid ELSE $3::uuid END
     FROM (SELECT id, row_number() OVER (ORDER BY created_at, id) AS k FROM broadcast_recipients WHERE broadcast_id=$1) n
     WHERE r.id=n.id AND r.variant_id IS NULL AND EXISTS (SELECT 1 FROM broadcast_variants WHERE id=$2)`,
    [broadcast, ctx.id('variant-diwali-0'), ctx.id('variant-diwali-1')]);

  // Tasks on leads: open, due today, overdue and done.
  const tasks: [string, number, number | null, string, string | null][] = [
    ['Call back about the bulk quote', 2, 60, 'open', 'Wants 80 pieces, send the price list first.'],
    ['Send the GST invoice', 5, -180, 'open', null],
    ['Confirm delivery address', 8, 24 * 60, 'open', null],
    ['Follow up on the payment link', 11, -30, 'open', 'Link sent yesterday, not paid yet.'],
    ['Share the new catalogue', 14, 3 * 24 * 60, 'open', null],
    ['Book the trial session', 17, null, 'done', null],
  ];
  for (const [i, [title, contact, dueIn, status, note]] of tasks.entries()) {
    await db.query(
      `INSERT INTO tasks(id,account_id,contact_id,kind,title,due_at,assigned_to,status,created_by,note,created_at,updated_at)
       VALUES($1,$2,$3,'manual',$4,$5,$6,$7,$6,$8,$9,$9) ON CONFLICT DO NOTHING`,
      [ctx.id(`task-${i}`), A, ctx.contactId(contact), title, dueIn === null ? null : new Date(ctx.now.getTime() + dueIn * 60_000),
        ctx.userId, status, note, ago(60 * (i + 2))]);
  }

  // Web forms: a live one with answers and a draft.
  const quote: FormDefinition = {
    version: 1, success_message: 'Thank you! We will send your quote on WhatsApp within 2 working hours.',
    screens: [
      { id: 'DETAILS', title: 'Your details', button_label: 'Next', fields: [
        { id: 'name', type: 'short_text', label: 'Your name', required: true },
        { id: 'phone', type: 'phone', label: 'WhatsApp number', required: true },
      ] },
      { id: 'ORDER', title: 'What do you need?', button_label: 'Send', fields: [
        { id: 'product', type: 'dropdown', label: 'Product', required: true,
          options: [{ id: 'sarees', title: 'Sarees' }, { id: 'kurtas', title: 'Kurtas' }, { id: 'home', title: 'Home decor' }] },
        { id: 'quantity', type: 'number', label: 'Quantity', required: true, min: 1, max: 80 },
      ] },
    ],
  };
  const feedback: FormDefinition = {
    version: 1, success_message: 'Thanks for your feedback!',
    screens: [{ id: 'FEEDBACK', title: 'How did we do?', button_label: 'Send', fields: [
      { id: 'rating', type: 'radio', label: 'Your rating', required: true,
        options: [{ id: 'great', title: 'Great' }, { id: 'ok', title: 'Okay' }, { id: 'poor', title: 'Poor' }] },
      { id: 'comment', type: 'long_text', label: 'Anything else?' },
    ] }],
  };
  const forms: [string, string, FormDefinition, 'live' | 'draft'][] = [
    ['quote', 'Bulk order quote', quote, 'live'], ['feedback', 'Delivery feedback', feedback, 'draft'],
  ];
  for (const [key, name, definition, status] of forms) {
    await db.query(
      `INSERT INTO web_forms(id,account_id,public_key,name,definition,status,reminder_enabled,reminder_after_minutes,reminder_text,created_by,created_at,updated_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,60,$8,$9,$10,$10) ON CONFLICT DO NOTHING`,
      [ctx.id(`webform-${key}`), A, hex(`${A}:webform-${key}`, 12).replace(/[^a-z0-9]/g, 'a'), name, JSON.stringify(definition), status,
        key === 'quote', key === 'quote' ? 'You started a quote request with us. Tap to finish it.' : null, ctx.userId, ago(9 * 24 * 60)]);
  }
  const answers: [number, string, string, number, boolean][] = [
    [3, 'sarees', 'Ananya', 40, true], [6, 'kurtas', 'Rahul', 75, true], [9, 'home', 'Divya', 15, true], [12, 'sarees', 'Karthik', 60, false],
  ];
  for (const [i, [contact, product, name, quantity, finished]] of answers.entries()) {
    await db.query(
      `INSERT INTO web_form_drafts(id,account_id,form_id,contact_id,answers,step,status,finished_at,expires_at,created_at,updated_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10) ON CONFLICT DO NOTHING`,
      [ctx.id(`webform-answer-${i}`), A, ctx.id('webform-quote'), ctx.contactId(contact),
        JSON.stringify(finished ? { name, phone: '919800000000', product, quantity } : { name, phone: '919800000000' }),
        finished ? 1 : 1, finished ? 'finished' : 'open', finished ? ago(300 * (i + 1)) : null,
        new Date(ctx.now.getTime() + 7 * 24 * 3600_000), ago(300 * (i + 1) + 20)]);
  }

  // Website chat: a widget on the shop's site, two visitors who started chats.
  const widget = ctx.id('webchat-widget');
  await db.query(
    `INSERT INTO web_widgets(id,account_id,name,public_key,enabled,allowed_domains,created_by_user_id,created_at,updated_at)
     VALUES($1,$2,'Main website','wk_' || $3,true,ARRAY['saanjh-demo.in','www.saanjh-demo.in'],$4,$5,$5) ON CONFLICT DO NOTHING`,
    [widget, A, hex(`${A}:widget`, 24), ctx.userId, ago(20 * 24 * 60)]);
  const chats: [number, string, string, string, string, [string, string][]][] = [
    [21, 'https://saanjh-demo.in/collections/handloom-sarees', 'google', 'mobile', 'IN', [
      ['customer', 'Hi, is the blue ikat saree available in cotton?'],
      ['agent', 'Yes! The cotton one is ₹2,850. Shall I share pictures on WhatsApp?'],
      ['customer', 'Yes please, my number is 98765 43210']]],
    [22, 'https://saanjh-demo.in/p/brass-diya-set', 'instagram', 'desktop', 'IN', [
      ['customer', 'Do you ship to Singapore?'],
      ['customer', 'Need 20 diya sets for a gift order']]],
  ];
  for (const [i, [contact, page, source, device, country, thread]] of chats.entries()) {
    const visitor = ctx.id(`webchat-visitor-${i}`);
    const conversation = ctx.id(`webchat-conv-${i}`);
    const started = ago(90 * (i + 1));
    await db.query(
      `INSERT INTO web_visitors(id,account_id,web_widget_id,token_hash,contact_id,first_seen_at,last_seen_at,created_at)
       VALUES($1,$2,$3,$4,$5,$6,$6,$6) ON CONFLICT DO NOTHING`,
      [visitor, A, widget, hex(`${A}:visitor-${i}`, 64), ctx.contactId(contact), started]);
    const made = await db.query(
      `INSERT INTO conversations(id,account_id,user_id,contact_id,channel,web_widget_id,status,last_message_text,last_message_at,unread_count,created_at,lifecycle_state)
       VALUES($1,$2,$3,$4,'webchat',$5,'open',$6,$7,$8,$9,'requesting') ON CONFLICT DO NOTHING`,
      [conversation, A, ctx.userId, ctx.contactId(contact), widget, thread[thread.length - 1][1], ago(90 * (i + 1) - thread.length * 2),
        thread[thread.length - 1][0] === 'customer' ? 1 : 0, started]);
    if (made.rowCount) {
      for (const [j, [sender, text]] of thread.entries()) {
        await db.query(
          `INSERT INTO messages(id,account_id,conversation_id,sender_type,sender_id,content_type,content_text,status,created_at)
           VALUES($1,$2,$3,$4,$5,'text',$6,$7,$8) ON CONFLICT DO NOTHING`,
          [ctx.id(`webchat-msg-${i}-${j}`), A, conversation, sender, sender === 'agent' ? ctx.userId : null, text,
            sender === 'agent' ? 'read' : 'delivered', ago(90 * (i + 1) - (j + 1) * 2)]);
      }
    }
    await db.query(
      `INSERT INTO web_chat_sessions(id,account_id,web_widget_id,web_visitor_id,contact_id,conversation_id,page_url,referrer_host,utm_source,device,browser,country,
         became_lead,lead_at,started_at,last_seen_at,created_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'Chrome',$11,$12,$13,$14,$14,$14) ON CONFLICT DO NOTHING`,
      [ctx.id(`webchat-session-${i}`), A, widget, visitor, ctx.contactId(contact), made.rowCount ? conversation : null, page,
        source === 'google' ? 'www.google.com' : 'l.instagram.com', source, device, country, i === 0, i === 0 ? ago(85) : null, started]);
  }

  // WhatsApp calls: answered, missed, rejected and one going out.
  const calls: [number, 'inbound' | 'outbound', string, number, number | null][] = [
    [2, 'inbound', 'completed', 35, 184], [4, 'inbound', 'missed', 140, null], [7, 'inbound', 'completed', 300, 412],
    [10, 'outbound', 'completed', 26 * 60, 96], [13, 'inbound', 'rejected', 30 * 60, null], [16, 'outbound', 'failed', 2 * 24 * 60, null],
  ];
  for (const [i, [c, direction, status, minutesAgo, duration]] of calls.entries()) {
    const started = ago(minutesAgo);
    const ended = new Date(started.getTime() + ((duration ?? 30) * 1000));
    await db.query(
      `INSERT INTO whatsapp_calls(id,account_id,whatsapp_config_id,meta_call_id,direction,status,contact_id,conversation_id,answered_by,started_at,accepted_at,
         ended_at,duration_seconds,meta_status,ended_by,last_event_at,created_at,updated_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'webhook',$12,$10,$12) ON CONFLICT DO NOTHING`,
      [ctx.id(`call-${i}`), A, ctx.numberId, `wacid.demo.${i}`, direction, status, ctx.contactId(c), ctx.conversationId(c),
        status === 'completed' ? ctx.userId : null, started, status === 'completed' ? new Date(started.getTime() + 6000) : null,
        ended, duration, status === 'completed' ? 'COMPLETED' : 'FAILED']);
  }

  // Voice notes with transcripts, in three of the WhatsApp chats.
  const notes: [number, number, string | null, string, string][] = [
    [1, 18, 'Hi, I ordered the kurta set last week and it still has not arrived. Can you check the status please?', 'ready', 'en'],
    [5, 9, 'Mujhe yeh saree blue colour mein chahiye, kya available hai?', 'ready', 'hi'],
    [8, 4, null, 'pending', 'en'],
  ];
  for (const [i, [c, seconds, text, status, language]] of notes.entries()) {
    const message = ctx.id(`voice-${i}`);
    const at = ago(45 * (i + 1));
    const made = await db.query(
      `INSERT INTO messages(id,account_id,conversation_id,sender_type,content_type,media_type,status,message_id,created_at)
       SELECT $1,$2,$3,'customer','audio','audio/ogg','delivered',$4,$5 WHERE EXISTS (SELECT 1 FROM conversations WHERE id=$3) ON CONFLICT DO NOTHING`,
      [message, A, ctx.conversationId(c), `wamid.demo.voice.${i}`, at]);
    if (!made.rowCount) continue;
    await db.query(
      `INSERT INTO message_transcripts(account_id,message_id,status,text,language,provider,duration_seconds,requested_by,created_at,updated_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$9) ON CONFLICT DO NOTHING`,
      [A, message, status, text, status === 'ready' ? language : null, status === 'ready' ? 'demo' : null, seconds, ctx.userId, at]);
  }

  // Custom shop domain: added, waiting for its DNS records.
  await db.query(
    `INSERT INTO shop_domains(id,account_id,hostname,token,status,check_error,last_checked_at,cname_target,created_by,created_at,updated_at)
     SELECT $1,$2,'shop.saanjh-demo.in',$3,'pending','not_found',$4,'shops.bodhinox.test',$5,$6,$4
     WHERE NOT EXISTS (SELECT 1 FROM shop_domains WHERE account_id=$2) ON CONFLICT DO NOTHING`,
    [ctx.id('shop-domain'), A, hex(`${A}:shop-domain`, 32), ago(25), ctx.userId, ago(2 * 24 * 60)]);
}
