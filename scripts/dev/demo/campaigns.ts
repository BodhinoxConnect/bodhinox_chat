// Demo data, campaigns: WhatsApp templates (with their status history), contact lists, segments and
// campaigns in every state with per-recipient rows. Nothing here can send: no jobs or outbound
// intents are written, so the worker never sees the scheduled, paused or draft campaigns.
import type pg from 'pg';
import type { DemoCtx } from '../seed-demo';

const WABA = 'demo-waba-1'; // core.ts's number
const STORE = 'https://demostore.example';

type Button = Record<string, string>;
interface Template {
  key: string; name: string; category: 'Marketing' | 'Utility' | 'Authentication'; status: string; kind?: string;
  header?: string; body: string; footer?: string; buttons?: Button[]; samples?: string[];
  quality?: 'GREEN' | 'YELLOW' | 'RED'; rejection?: string; auth?: Record<string, unknown>; daysAgo: number;
}

const TEMPLATES: Template[] = [
  { key: 'diwali', name: 'diwali_festive_offer', category: 'Marketing', status: 'APPROVED', quality: 'GREEN', daysAgo: 40,
    header: 'Diwali Dhamaka Sale',
    body: 'Namaste {{1}}! Celebrate Diwali with flat 20% off on our festive collection of kurtas, sarees and gift hampers. Use code {{2}} at checkout. Offer ends this Sunday.',
    footer: 'Reply STOP to unsubscribe', samples: ['Asha', 'DIWALI20'],
    buttons: [{ type: 'URL', text: 'Shop now', url: `${STORE}/diwali` }, { type: 'QUICK_REPLY', text: 'Talk to us' }] },
  { key: 'order-confirmed', name: 'order_confirmation', category: 'Utility', status: 'APPROVED', quality: 'GREEN', daysAgo: 75,
    header: 'Order confirmed',
    body: 'Hi {{1}}, thank you for shopping with Demo Store. Your order {{2}} of {{3}} is confirmed and will be packed within 24 hours.',
    footer: 'Demo Store, Hyderabad', samples: ['Ravi', '#1042', 'Rs. 1,499'],
    buttons: [{ type: 'URL', text: 'View order', url: `${STORE}/orders/{{1}}`, example: `${STORE}/orders/1042` }] },
  { key: 'order-shipped', name: 'order_shipped', category: 'Utility', status: 'APPROVED', quality: 'GREEN', daysAgo: 75,
    body: 'Hi {{1}}, good news! Your order {{2}} has been shipped via {{3}} and should reach you in 3 to 4 working days.',
    samples: ['Priya', '#1042', 'Delhivery'],
    buttons: [{ type: 'URL', text: 'Track shipment', url: `${STORE}/track/{{1}}`, example: `${STORE}/track/1042` }, { type: 'PHONE_NUMBER', text: 'Call support', phone_number: '+914000000001' }] },
  { key: 'payment', name: 'payment_reminder', category: 'Utility', status: 'APPROVED', quality: 'YELLOW', daysAgo: 60,
    header: 'Payment reminder',
    body: 'Dear {{1}}, a gentle reminder that Rs. {{2}} is due against invoice {{3}}. Please pay by {{4}} to avoid a late fee. Ignore this message if already paid.',
    footer: 'Sunrise Traders accounts team', samples: ['Kumar', '12,450', 'INV-2291', '10 Dec'],
    buttons: [{ type: 'URL', text: 'Pay now', url: `${STORE}/pay` }, { type: 'QUICK_REPLY', text: 'Already paid' }] },
  { key: 'appointment', name: 'appointment_reminder', category: 'Utility', status: 'APPROVED', quality: 'GREEN', daysAgo: 50,
    body: 'Hi {{1}}, this is a reminder of your consultation on {{2}} at {{3}}. Please reply to confirm or pick another slot.',
    samples: ['Meera', 'Saturday, 7 Dec', '11:00 am'],
    buttons: [{ type: 'QUICK_REPLY', text: 'Confirm' }, { type: 'QUICK_REPLY', text: 'Reschedule' }] },
  { key: 'cart', name: 'abandoned_cart_nudge', category: 'Marketing', status: 'APPROVED', quality: 'GREEN', daysAgo: 30,
    body: 'Hi {{1}}, you left {{2}} in your cart. It is still available, and we will add free delivery if you order today.',
    footer: 'Reply STOP to unsubscribe', samples: ['Divya', 'Blue Cotton Kurta (M)'],
    buttons: [{ type: 'URL', text: 'Complete order', url: `${STORE}/cart` }] },
  { key: 'otp', name: 'login_otp', category: 'Authentication', status: 'APPROVED', kind: 'authentication', quality: 'GREEN', daysAgo: 90,
    body: '', auth: { otp_type: 'COPY_CODE', code_expiration_minutes: 10, add_security_recommendation: true, button_text: 'Copy code' } },
  { key: 'new-arrivals', name: 'new_arrivals_weekend', category: 'Marketing', status: 'PENDING', daysAgo: 1,
    header: 'New arrivals are here',
    body: 'Hi {{1}}, our winter collection just landed: woollen shawls, jackets and kids wear starting at Rs. {{2}}. Visit the store this weekend for early-bird prices.',
    footer: 'Reply STOP to unsubscribe', samples: ['Arjun', '499'],
    buttons: [{ type: 'URL', text: 'See collection', url: `${STORE}/new` }] },
  { key: 'cashback', name: 'cashback_winner', category: 'Marketing', status: 'REJECTED', daysAgo: 9,
    rejection: 'INVALID_FORMAT: the message promises a guaranteed prize, which is not allowed for Marketing templates.',
    body: 'Congratulations {{1}}! You have WON Rs. 5,000 cashback. Click now to claim before it expires!!!',
    samples: ['Rahul'], buttons: [{ type: 'URL', text: 'Claim now', url: `${STORE}/claim` }] },
  { key: 'wholesale', name: 'wholesale_price_list', category: 'Marketing', status: 'PAUSED', quality: 'RED', daysAgo: 120,
    body: 'Dear {{1}}, our wholesale price list for {{2}} is out. Minimum order 50 pieces, 12% off above 100. Reply for the full catalogue.',
    footer: 'Reply STOP to unsubscribe', samples: ['Suresh', 'December'],
    buttons: [{ type: 'QUICK_REPLY', text: 'Send catalogue' }] },
  { key: 'feedback', name: 'feedback_request', category: 'Utility', status: 'DRAFT', daysAgo: 0,
    body: 'Hi {{1}}, your order {{2}} was delivered. How was your experience with Demo Store? Your feedback helps us serve you better.',
    samples: ['Sneha', '#1042'],
    buttons: [{ type: 'QUICK_REPLY', text: 'Loved it' }, { type: 'QUICK_REPLY', text: 'Could be better' }] },
];

// One cycle of outcomes for a finished campaign: per 12, 5 read, 3 replied, 2 delivered, 1 sent, 1 failed.
const OUTCOMES = ['read', 'replied', 'read', 'delivered', 'sent', 'read', 'replied', 'read', 'delivered', 'read', 'replied', 'failed'];
const FAILURES = [
  '131026: Message undeliverable. The number may not be on WhatsApp.',
  '131049: Not delivered to maintain healthy ecosystem engagement.',
  '131047: More than 24 hours have passed since the customer last replied.',
];

export async function seed(db: pg.Client, ctx: DemoCtx): Promise<void> {
  const min = 60_000, day = 86_400_000;
  const ago = (ms: number) => new Date(ctx.now.getTime() - ms);
  const j = (value: unknown) => (value == null ? null : JSON.stringify(value));
  const hex = (key: string) => ctx.id(key).replace(/-/g, '');
  const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
  const tpl = (key: string) => ctx.id(`tpl-${key}`);
  const names = new Map<string, string>(
    (await db.query(`SELECT id::text, name FROM contacts WHERE account_id=$1`, [ctx.accountId])).rows.map((r: { id: string; name: string | null }) => [r.id, r.name ?? 'there']));
  const firstName = (i: number) => (names.get(ctx.contactId(i)) ?? 'there').split(' ')[0];

  // ---- Templates and their status history ----
  for (const t of TEMPLATES) {
    const created = ago(t.daysAgo * day + 90 * min);
    const submitted = t.status === 'DRAFT' ? null : ago(t.daysAgo * day + 60 * min);
    const inserted = await db.query(
      `INSERT INTO message_templates(id,account_id,user_id,name,category,language,template_kind,header_type,header_content,body_text,footer_text,buttons,sample_values,auth_options,
         status,meta_template_id,rejection_reason,quality_score,last_submitted_at,waba_id,created_at,updated_at)
       VALUES($1,$2,$3,$4,$5,'en_US',$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21) ON CONFLICT DO NOTHING`,
      [tpl(t.key), ctx.accountId, ctx.userId, t.name, t.category, t.kind ?? 'standard', t.header ? 'text' : null, t.header ?? null, t.body, t.footer ?? null,
        j(t.buttons), j(t.samples ? { body: t.samples } : null), j(t.auth), t.status,
        submitted ? String(parseInt(hex(`meta-${t.key}`).slice(0, 12), 16)) : null, t.rejection ?? null, t.quality ?? null, submitted, WABA, created, submitted ?? created]);
    if (!inserted.rowCount) continue; // a template of that name already exists under another id
    const history: [string, string, string | null, string | null, Date][] = [['DRAFT', 'draft', null, null, created]];
    if (submitted) history.push(['PENDING', 'submit', null, null, submitted]);
    if (['APPROVED', 'PAUSED'].includes(t.status)) history.push(['APPROVED', 'webhook', null, 'GREEN', ago(t.daysAgo * day)]);
    if (t.status === 'APPROVED' && t.quality === 'YELLOW') history.push(['APPROVED', 'webhook', 'Quality dropped to medium after recent customer feedback', 'YELLOW', ago(4 * day)]);
    if (t.status === 'PAUSED') history.push(['PAUSED', 'webhook', 'Paused for 3 hours because of low quality', 'RED', ago(2 * day)]);
    if (t.status === 'REJECTED') history.push(['REJECTED', 'webhook', t.rejection ?? null, null, ago(t.daysAgo * day)]);
    for (const [n, [status, source, reason, quality, at]] of history.entries())
      await db.query(`INSERT INTO template_status_events(id,account_id,template_id,status,reason,quality_score,source,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
        [ctx.id(`tpl-event-${t.key}-${n}`), ctx.accountId, tpl(t.key), status, reason, quality, source, at]);
  }

  // ---- Contact lists ----
  const all = range(1, ctx.contacts);
  const LISTS: [string, string, number[], number, boolean][] = [
    ['diwali', 'Diwali 2026 shoppers', range(1, 48), 20, false],
    ['wholesale', 'Wholesale buyers', all.filter((i) => i % 5 === 0), 45, false],
    ['walkins', 'Hyderabad store walk-ins', all.filter((i) => i % 7 === 0), 30, false],
    ['newsletter', 'Newsletter opt-ins', all.filter((i) => i % 2 === 1), 60, false],
    ['consult', 'Saturday consultation bookings', range(21, 34), 8, false],
    ['pongal-2025', 'Pongal 2025 offer (old)', range(40, 52), 320, true],
  ];
  for (const [key, name, members, daysAgo, archived] of LISTS) {
    const created = ago(daysAgo * day);
    const inserted = await db.query(`INSERT INTO contact_lists(id,account_id,user_id,name,created_at,updated_at,archived_at) VALUES($1,$2,$3,$4,$5,$5,$6) ON CONFLICT DO NOTHING`,
      [ctx.id(`list-${key}`), ctx.accountId, ctx.userId, name, created, archived ? ago(200 * day) : null]);
    if (!inserted.rowCount) continue;
    for (const i of members.filter((m) => m <= ctx.contacts))
      await db.query(`INSERT INTO contact_list_members(account_id,list_id,contact_id,added_at) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [ctx.accountId, ctx.id(`list-${key}`), ctx.contactId(i), created]);
  }

  // ---- Campaigns ----
  const byName = { '1': { type: 'field', value: 'name' } };
  interface Campaign {
    key: string; name: string; template: string; status: string; kind?: string; createdAgo: number; variables: Record<string, unknown>; audience: Record<string, unknown>;
    contacts: number[]; /** How many recipients (from the start) were already processed; the rest stay `rest`. */ processed: number; rest?: string;
    params: (i: number) => string[]; scheduledAt?: Date; pausedAt?: Date; startedAt?: Date; finishedAt?: Date; trackedUrl?: string; window?: [number, number];
  }
  const CAMPAIGNS: Campaign[] = [
    { key: 'diwali', name: 'Diwali Dhamaka Sale', template: 'diwali', status: 'sent', createdAgo: 12 * day, contacts: range(1, 48), processed: 48,
      variables: { ...byName, '2': { type: 'static', value: 'DIWALI20' } }, audience: { type: 'list', listId: ctx.id('list-diwali') },
      params: (i) => [firstName(i), 'DIWALI20'], startedAt: ago(12 * day - 5 * min), finishedAt: ago(12 * day - 9 * min), trackedUrl: `${STORE}/diwali` },
    { key: 'payment', name: 'November dues reminder', template: 'payment', status: 'sent', createdAgo: 6 * day, contacts: all.filter((i) => i % 5 === 0 || i % 6 === 4).slice(0, 18), processed: 18,
      variables: { ...byName, '2': { type: 'static', value: '12,450' }, '3': { type: 'static', value: 'INV-2291' }, '4': { type: 'static', value: '10 Dec' } },
      audience: { type: 'tags', tagIds: [ctx.id('tag-4')] }, params: (i) => [firstName(i), '12,450', `INV-${2200 + i}`, '10 Dec'],
      startedAt: ago(6 * day - 2 * min), finishedAt: ago(6 * day - 4 * min) },
    { key: 'api-orders', name: 'Order confirmations (API)', template: 'order-confirmed', status: 'sent', kind: 'api', createdAgo: 20 * day, contacts: range(3, 18), processed: 16,
      variables: {}, audience: {}, params: (i) => [firstName(i), `#${1040 + i}`, `Rs. ${(799 + i * 150).toLocaleString('en-IN')}`], startedAt: ago(20 * day), finishedAt: ago(1 * day) },
    { key: 'republic', name: 'Republic Day early access', template: 'cart', status: 'paused', createdAgo: 3 * 60 * min, contacts: range(11, 50), processed: 14, rest: 'pending',
      variables: { ...byName, '2': { type: 'static', value: 'your Republic Day picks' } }, audience: { type: 'all', skipRecentDays: 2 },
      params: (i) => [firstName(i), 'your Republic Day picks'], startedAt: ago(2 * 60 * min), pausedAt: ago(110 * min), window: [540, 1260] },
    { key: 'newyear', name: 'New Year stock clearance', template: 'diwali', status: 'scheduled', createdAgo: 1 * day, contacts: range(1, 30), processed: 0, rest: 'pending',
      variables: { ...byName, '2': { type: 'static', value: 'NEWYEAR25' } }, audience: { type: 'list', listId: ctx.id('list-newsletter') },
      params: (i) => [firstName(i), 'NEWYEAR25'], scheduledAt: new Date(ctx.now.getTime() + 60 * day), trackedUrl: `${STORE}/clearance` },
    { key: 'wedding', name: 'Wedding season collection', template: 'cart', status: 'draft', createdAgo: 4 * 60 * min, contacts: [], processed: 0,
      variables: { ...byName, '2': { type: 'static', value: 'the bridal lehenga set' } }, audience: { type: 'segment', segmentId: ctx.id('segment-vip') }, params: () => [] },
    { key: 'pongal', name: 'Pongal greetings', template: 'appointment', status: 'cancelled', createdAgo: 25 * day, contacts: range(40, 51), processed: 0, rest: 'cancelled',
      variables: { ...byName, '2': { type: 'static', value: 'Saturday, 14 Jan' }, '3': { type: 'static', value: '10:00 am' } }, audience: { type: 'tags', tagIds: [ctx.id('tag-3')] },
      params: (i) => [firstName(i), 'Saturday, 14 Jan', '10:00 am'] },
  ];

  for (const c of CAMPAIGNS) {
    const id = ctx.id(`broadcast-${c.key}`);
    const template = TEMPLATES.find((t) => t.key === c.template)!;
    const created = ago(c.createdAgo);
    const contacts = c.contacts.filter((i) => i <= ctx.contacts);
    // Counts start at 0: the recipient trigger adds each row's status as it is inserted.
    const inserted = await db.query(
      `INSERT INTO broadcasts(id,account_id,user_id,name,template_name,template_language,template_variables,audience_filter,scheduled_at,status,total_recipients,kind,tracked_url,
         whatsapp_config_id,paused_at,started_at,send_window_start,send_window_end,send_window_time_zone,skip_recent_days,created_at,updated_at)
       VALUES($1,$2,$3,$4,$5,'en_US',$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$20) ON CONFLICT DO NOTHING`,
      [id, ctx.accountId, ctx.userId, c.name, template.name, j(c.variables), j(c.audience), c.scheduledAt ?? null, c.status, contacts.length, c.kind ?? 'standard', c.trackedUrl ?? null,
        ctx.numberId, c.pausedAt ?? null, c.startedAt ?? null, c.window?.[0] ?? null, c.window?.[1] ?? null, c.window ? 'Asia/Kolkata' : null,
        typeof c.audience.skipRecentDays === 'number' ? c.audience.skipRecentDays : 0, created]);
    if (!inserted.rowCount) continue;
    // The send-times trigger stamps finished_at with now() on insert; put the real past time back.
    if (c.finishedAt) await db.query(`UPDATE broadcasts SET finished_at=$2 WHERE id=$1 AND account_id=$3`, [id, c.finishedAt, ctx.accountId]);
    if (c.status === 'draft')
      await db.query(`INSERT INTO broadcast_drafts(account_id,broadcast_id,state,updated_by) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
        [ctx.accountId, id, j({ templateId: tpl(c.template), headerMediaUrl: '', trackedUrl: '', sendExtras: {}, scheduledAt: '', whatsappConfigId: ctx.numberId, sendWindow: null, audience: c.audience }), ctx.userId]);

    const start = (c.startedAt ?? created).getTime();
    let clicks = 0;
    for (const [n, i] of contacts.entries()) {
      const status = n < c.processed ? OUTCOMES[n % OUTCOMES.length] : (c.rest ?? 'pending');
      const done = n < c.processed, failed = status === 'failed';
      const sent = done && !failed ? new Date(start + n * 2000) : null;
      const delivered = sent && status !== 'sent' ? new Date(sent.getTime() + 20_000 + n * 500) : null;
      const read = delivered && (status === 'read' || status === 'replied') ? new Date(Math.min(ctx.now.getTime() - min, delivered.getTime() + (6 + n * 5) * min)) : null;
      const replied = read && status === 'replied' ? new Date(Math.min(ctx.now.getTime() - 30_000, read.getTime() + (3 + n) * min)) : null;
      const clicked = c.trackedUrl && read && n % 3 !== 2 ? new Date(Math.min(ctx.now.getTime() - 20_000, read.getTime() + 2 * min)) : null;
      const rid = ctx.id(`recipient-${c.key}-${i}`);
      const row = await db.query(
        `INSERT INTO broadcast_recipients(id,account_id,broadcast_id,contact_id,status,sent_at,delivered_at,read_at,replied_at,error_message,whatsapp_message_id,template_params,click_token,clicked_at,created_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) ON CONFLICT DO NOTHING`,
        [rid, ctx.accountId, id, ctx.contactId(i), status, sent, delivered, read, replied, failed ? FAILURES[n % FAILURES.length] : null,
          sent ? `wamid.demo.campaign.${hex(`wamid-${c.key}-${i}`)}` : null, j(c.params(i)), c.trackedUrl ? hex(`click-${c.key}-${i}`) : null, clicked, created]);
      if (row.rowCount && clicked) {
        clicks++;
        await db.query(`INSERT INTO broadcast_clicks(id,account_id,broadcast_id,recipient_id,clicked_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [ctx.id(`click-row-${c.key}-${i}`), ctx.accountId, id, rid, clicked]);
      }
    }
    if (clicks) await db.query(`UPDATE broadcasts SET click_count=$2 WHERE id=$1 AND account_id=$3`, [id, clicks, ctx.accountId]);
  }

  // ---- Segments (saved filters; the counts are computed live) ----
  const SEGMENTS: [string, string, Record<string, unknown>, number][] = [
    ['vip', 'VIP customers', { conditions: [{ field: 'tags', op: 'has_any', tagIds: [ctx.id('tag-1')] }] }, 50],
    ['bulk', 'Wholesale and repeat buyers', { match: 'any', conditions: [{ field: 'tags', op: 'has_any', tagIds: [ctx.id('tag-3'), ctx.id('tag-4')] }, { field: 'company', op: 'contains', value: 'Traders' }] }, 35],
    ['email', 'Reachable by email', { match: 'all', conditions: [{ field: 'email', op: 'is_not_empty' }, { field: 'opted_out', op: 'is', value: false }] }, 28],
    ['new', 'New in the last two weeks', { conditions: [{ field: 'created_at', op: 'after', value: ago(14 * day).toISOString().slice(0, 10) }] }, 14],
    ['diwali-quiet', 'Diwali sale: read, no reply', { conditions: [{ field: 'campaign', broadcastId: ctx.id('broadcast-diwali'), op: 'read_not_replied' }] }, 10],
    ['diwali-clicked', 'Diwali sale: clicked the link', { conditions: [{ field: 'campaign', broadcastId: ctx.id('broadcast-diwali'), op: 'clicked' }] }, 10],
    ['list-not-vip', 'Newsletter readers who are not VIP', { match: 'all', conditions: [{ field: 'list', op: 'in_any', listIds: [ctx.id('list-newsletter')] }, { field: 'tags', op: 'has_none', tagIds: [ctx.id('tag-1')] }] }, 7],
  ];
  for (const [key, name, filter, daysAgo] of SEGMENTS)
    await db.query(`INSERT INTO segments(id,account_id,user_id,name,filter,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$6) ON CONFLICT DO NOTHING`,
      [ctx.id(`segment-${key}`), ctx.accountId, ctx.userId, name, j(filter), ago(daysAgo * day)]);
}
