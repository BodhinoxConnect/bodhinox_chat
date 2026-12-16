// Demo data, sales: a pipeline with deals and notes, appointments (services, locations, staff,
// hours, bookings with their history), 30 days of extra conversations and messages so the Home
// and Analytics charts have something to draw, and notifications.
//
// Everything the charts show is computed from conversations and messages (first reply, AI handled,
// messages per day), so this module adds its own contacts and conversations (ids 'sales-...') and
// never touches the rows core.ts made. Inserts only: no jobs are queued, so nothing is ever sent.
import type pg from 'pg';
import type { DemoCtx } from '../seed-demo';

const MIN = 60_000;
const DAY = 86_400_000;
const TZ = 'Asia/Kolkata';
const IST_MIN = 330;
/** A repeatable pseudo-random number in 0..n-1 for a row and a purpose. */
const pick = (k: number, salt: number, n: number) => (Math.imul(k + 17, 2654435761) + Math.imul(salt + 3, 40503) >>> 7) % n;

const STAGES: [string, string][] = [['New lead', '#3b82f6'], ['Qualified', '#eab308'], ['Proposal sent', '#f97316'], ['Negotiation', '#8b5cf6'], ['Won', '#22c55e']];
// [title, value in INR, stage index, status, lost reason]
const DEALS: [string, number, number, 'open' | 'won' | 'lost', string?][] = [
  ['Festive kurta bulk order', 185000, 0, 'open'], ['Boutique restock, Kochi', 64000, 0, 'open'], ['Wedding party outfits', 240000, 0, 'open'],
  ['Corporate gifting hampers', 92000, 0, 'open'], ['School uniform enquiry', 310000, 0, 'open'],
  ['Wholesale sarees, 80 pieces', 152000, 1, 'open'], ['Reseller onboarding, Pune', 45000, 1, 'open'], ['Diwali gift boxes', 78000, 1, 'open'],
  ['Hotel staff uniforms', 420000, 1, 'open'], ['Monthly subscription box', 18000, 1, 'open'],
  ['Bridal lehenga, custom', 135000, 2, 'open'], ['Franchise enquiry, Chennai', 450000, 2, 'open'], ['College fest merchandise', 56000, 2, 'open'],
  ['Export sample order', 98000, 3, 'open'], ['Retail chain trial order', 275000, 3, 'open'], ['Designer collaboration', 120000, 3, 'open'],
  ['Sunrise Traders annual contract', 380000, 4, 'won'], ['Engagement outfits, family of six', 86000, 4, 'won'], ['Office wear bundle', 32000, 4, 'won'],
  ['Pop-up store stock', 145000, 4, 'won'], ['Repeat order, blue kurta', 24000, 4, 'won'],
  ['Marketplace listing deal', 60000, 1, 'lost', 'Chose a cheaper supplier'], ['Event sponsorship outfits', 110000, 2, 'lost', 'Budget was cut'],
  ['Hostel bedding order', 72000, 3, 'lost', 'Delivery date could not be met'], ['Gym merchandise', 28000, 2, 'lost', 'No reply after the quote'],
];
const DEAL_NOTES = [
  'Called the buyer. They want samples before confirming quantities.', 'Sent the price list and the size chart on WhatsApp.',
  'Asked for 10% off above 50 pieces. Checking margins.', 'Decision maker is travelling, follow up on Monday.',
  'Shared the payment link for the advance.', 'They compared us with two other sellers. Quality is our edge.',
  'Delivery needed before the 20th. Confirmed with the warehouse.', 'Quote revised with free shipping.',
];

// [name, mode, minutes, price in paise or null, location index]
const SERVICES: [string, 'offline' | 'online', number, number | null, number][] = [
  ['Style consultation', 'offline', 30, 50000, 0], ['Bridal fitting', 'offline', 60, 150000, 0],
  ['Video consultation', 'online', 30, null, 1], ['Alteration pickup', 'offline', 15, null, 0],
];
const LOCATIONS: [string, string | null, 'physical' | 'online'][] = [
  ['Demo Store, Banjara Hills', 'Road No. 12, Banjara Hills, Hyderabad 500034', 'physical'], ['Online consultations', null, 'online'],
];
const STAFF = ['Ananya Rao', 'Farhan Sheikh', 'Meera Pillai'];
const SLOTS: [number, number][] = [[10, 0], [11, 0], [12, 0], [13, 30], [15, 0], [16, 0], [17, 0], [18, 0]];
// Local days from today for each booking: two weeks back to nine days ahead.
const BOOKING_DAYS = [-14, -13, -12, -12, -11, -10, -9, -9, -8, -7, -6, -6, -5, -4, -3, -3, -2, -2, -1, -1, 0, 0, 0, 1, 1, 2, 3, 3, 4, 5, 7, 9];

const FIRST = ['Aditi', 'Bharat', 'Chitra', 'Dev', 'Esha', 'Farid', 'Gauri', 'Harish', 'Isha', 'Jatin', 'Komal', 'Lokesh', 'Mala', 'Naveen', 'Ojas', 'Pallavi', 'Rohan', 'Sana', 'Tarun', 'Uma'];
const LAST = ['Agarwal', 'Bhat', 'Chopra', 'Desai', 'Fernandes', 'Goel', 'Hegde', 'Jain', 'Kulkarni', 'Mehta', 'Naidu', 'Saxena', 'Thomas', 'Verma'];
const CITY = ['Hyderabad', 'Bengaluru', 'Chennai', 'Mumbai', 'Pune', 'Delhi', 'Kochi', 'Jaipur'];
const ASK = ['Hi, do you have the green saree in stock?', 'What is the price of the cotton kurta set?', 'Can I change the delivery address for my order?',
  'Do you have cash on delivery?', 'Is the festive offer still on?', 'I need 20 pieces for a function next week. Possible?', 'When will my refund be processed?', 'Can I book a fitting for this weekend?'];
const AI_REPLY = ['Yes, it is in stock in all sizes. Would you like the link to order?', 'The set is Rs 1,499 and ships in two days.',
  'Sure. Please share the new address and I will update it.', 'Yes, cash on delivery is available for orders up to Rs 5,000.'];
const AI_CLOSE = ['Done. Is there anything else I can help with?', 'I have shared the link. Thank you for shopping with us!', 'All set. Have a great day!'];
const FOLLOW = ['Yes please', 'Ok, and how long does delivery take?', 'Great, please go ahead', 'Thanks, that helps'];
const AGENT_REPLY = ['Hello! Yes, let me check that for you right away.', 'Thanks for reaching out. I have the details here.', 'Sure, I can help with that.', 'Sorry for the wait. Looking into it now.'];
const AGENT_CLOSE = ['It is sorted. You will get a confirmation shortly.', 'Done. It reaches you in 3 to 4 days.', 'I have raised it with the team and will update you by evening.'];

export async function seed(db: pg.Client, ctx: DemoCtx): Promise<void> {
  const now = ctx.now.getTime();
  const ago = (minutes: number) => new Date(now - minutes * MIN);
  // Changes made here count as the owner's own, so assigning a chat to the owner raises no alert.
  await db.query("SELECT set_config('app.user_id',$1,true)", [ctx.userId]);
  const members = (await db.query(
    `SELECT m.user_id, p.id AS profile_id FROM account_memberships m JOIN profiles p ON p.user_id=m.user_id WHERE m.account_id=$1 ORDER BY (m.user_id=$2) DESC, m.created_at, m.user_id`,
    [ctx.accountId, ctx.userId])).rows as { user_id: string; profile_id: string }[];
  const member = (k: number) => members.length ? members[k % members.length] : { user_id: ctx.userId, profile_id: null };

  // ---- 1. Pipeline, stages, deals and deal notes --------------------------------------------
  const pipelineId = ctx.id('sales-pipeline');
  const stageId = (s: number) => ctx.id(`sales-stage-${s}`);
  const dealId = (i: number) => ctx.id(`sales-deal-${i}`);
  await db.query(`INSERT INTO pipelines(id,account_id,user_id,name,created_at) VALUES($1,$2,$3,'Sales pipeline',$4) ON CONFLICT DO NOTHING`,
    [pipelineId, ctx.accountId, ctx.userId, ago(45 * 1440)]);
  for (const [s, [name, color]] of STAGES.entries())
    await db.query(`INSERT INTO pipeline_stages(id,account_id,pipeline_id,name,position,color,created_at) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
      [stageId(s), ctx.accountId, pipelineId, name, s, color, ago(45 * 1440)]);
  for (const [n, [title, value, stage, status, lostReason]] of DEALS.entries()) {
    const i = n + 1;
    const created = (2 + pick(i, 1, 38)) * 1440 + pick(i, 2, 600);
    const updated = Math.min(created - 30, 20 + i * 173 + pick(i, 3, 90));
    const close = status === 'open' ? new Date(now + (i * 3 - 8) * DAY).toISOString().slice(0, 10) : null;
    const inserted = await db.query(
      `INSERT INTO deals(id,account_id,user_id,pipeline_id,stage_id,contact_id,conversation_id,title,value,currency,notes,expected_close_date,status,assigned_to,lost_reason,created_at,updated_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'INR',$10,$11,$12,$13,$14,$15,$16) ON CONFLICT DO NOTHING`,
      [dealId(i), ctx.accountId, ctx.userId, pipelineId, stageId(stage), ctx.contactId(i * 2), i * 2 <= ctx.conversations ? ctx.conversationId(i * 2) : null,
        title, value, i % 3 === 0 ? 'Came in through WhatsApp. Prefers a call after 6 pm.' : null, close, status,
        i % 4 === 0 ? null : member(i).profile_id, lostReason ?? null, ago(created), ago(updated)]);
    if (!inserted.rowCount) continue;
    for (let j = 0; j < (i % 3 === 1 ? 0 : 1 + (i % 3)); j++)
      await db.query(`INSERT INTO deal_notes(id,account_id,deal_id,body,created_by,created_at) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
        [ctx.id(`sales-deal-note-${i}-${j}`), ctx.accountId, dealId(i), DEAL_NOTES[(i + j * 3) % DEAL_NOTES.length], member(i + j).user_id,
          ago(created - (j + 1) * Math.floor((created - updated) / 4))]);
  }

  // ---- 2. Appointments: locations, services, staff, offerings, hours and bookings -----------
  const locationId = (l: number) => ctx.id(`sales-appt-location-${l}`);
  const serviceId = (s: number) => ctx.id(`sales-appt-service-${s}`);
  const staffId = (s: number) => ctx.id(`sales-appt-staff-${s}`);
  for (const [l, [name, address, kind]] of LOCATIONS.entries())
    await db.query(`INSERT INTO appointment_locations(id,account_id,name,address,timezone,kind) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
      [locationId(l), ctx.accountId, name, address, TZ, kind]);
  for (const [s, [name, mode, minutes, price]] of SERVICES.entries())
    await db.query(
      `INSERT INTO appointment_services(id,account_id,name,mode,duration_minutes,buffer_minutes,capacity,price_minor,currency,allowed_weekdays,meeting_url,rebook_after_days)
       VALUES($1,$2,$3,$4,$5,$6,1,$7,$8,'{1,2,3,4,5,6}',$9,$10) ON CONFLICT DO NOTHING`,
      [serviceId(s), ctx.accountId, name, mode, minutes, s === 1 ? 15 : 0, price, price === null ? null : 'INR',
        mode === 'online' ? 'https://meet.example.com/demo-store' : null, s === 0 ? 90 : null]);
  for (const [s, name] of STAFF.entries())
    await db.query(`INSERT INTO appointment_staff(id,account_id,display_name,user_id) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
      [staffId(s), ctx.accountId, name, s === 0 ? ctx.userId : null]);
  const open = [{ start: '10:00', end: '19:00' }];
  const hours = JSON.stringify({ mon: open, tue: open, wed: open, thu: open, fri: open, sat: open });
  for (const l of LOCATIONS.keys())
    for (const s of [null, ...STAFF.keys()])
      await db.query(`INSERT INTO appointment_hours(id,account_id,staff_id,location_id,hours) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
        [ctx.id(`sales-appt-hours-${l}-${s ?? 'all'}`), ctx.accountId, s === null ? null : staffId(s), locationId(l), hours]);
  for (const [s, service] of SERVICES.entries())
    for (const st of STAFF.keys())
      await db.query(`INSERT INTO appointment_offerings(id,account_id,service_id,staff_id,location_id) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
        [ctx.id(`sales-appt-offering-${s}-${st}`), ctx.accountId, serviceId(s), staffId(st), locationId(service[4])]);
  const pageId = ctx.id('sales-booking-page');
  const page = await db.query(`INSERT INTO booking_pages(id,account_id,slug,title,location_id,whatsapp_config_id) VALUES($1,$2,$3,'Book a visit to Demo Store',$4,$5) ON CONFLICT DO NOTHING`,
    [pageId, ctx.accountId, `demo-store-${ctx.accountId.slice(0, 8)}`, locationId(0), ctx.numberId]);
  if (page.rowCount)
    for (const s of [0, 1, 3])
      await db.query(`INSERT INTO booking_page_services(account_id,page_id,service_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING`, [ctx.accountId, pageId, serviceId(s)]);

  const today = Math.floor((now + IST_MIN * MIN) / DAY); // the local day number in IST
  const localDate = (day: number) => new Date(day * DAY).toISOString().slice(0, 10);
  await db.query(`INSERT INTO appointment_exceptions(id,account_id,staff_id,location_id,starts_on,ends_on,reason) VALUES($1,$2,NULL,$3,$4,$4,'Stock-taking day') ON CONFLICT DO NOTHING`,
    [ctx.id('sales-appt-exception-1'), ctx.accountId, locationId(0), localDate(today + 12)]);
  for (const [i, offset] of BOOKING_DAYS.entries()) {
    let day = today + offset;
    if (new Date(day * DAY).getUTCDay() === 0) day += offset < 0 ? -1 : 1; // closed on Sundays
    const s = i % SERVICES.length, [name, mode, minutes, price, loc] = SERVICES[s];
    const [hh, mm] = SLOTS[i % SLOTS.length];
    const start = day * DAY + (hh * 60 + mm - IST_MIN) * MIN, end = start + minutes * MIN;
    const past = end < now && day < today;
    const status = i === 9 ? 'expired' : i % 6 === 4 ? 'cancelled' : !past ? 'confirmed' : i === 19 ? 'confirmed' : i % 7 === 3 ? 'no_show' : 'completed';
    const source = status === 'expired' ? 'public' : (['staff', 'public', 'flow'] as const)[i % 3];
    const booked = Math.min(start, now) - ((1 + (i % 4)) * 1440 + i * 13) * MIN;
    const byCustomer = i % 2 === 0;
    const final = status === 'completed' ? end + 10 * MIN : status === 'no_show' ? end + 30 * MIN
      : status === 'cancelled' ? Math.min(start, now) - 180 * MIN : status === 'expired' ? booked + 20 * MIN : null;
    const rated = status === 'completed' && i % 2 === 0;
    const id = ctx.id(`sales-appt-${i}`);
    const inserted = await db.query(
      `INSERT INTO appointments(id,account_id,contact_id,service_id,staff_id,location_id,start_at,end_at,timezone,status,version,source,booking_page_id,confirmed_at,
         price_minor,currency,meeting_url,service_name,cancel_reason,outcome_note,feedback_score,created_by,created_at,updated_at,payment_status,deal_id,conversation_id)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27) ON CONFLICT DO NOTHING`,
      [id, ctx.accountId, ctx.contactId(1 + ((i * 7) % ctx.contacts)), serviceId(s), staffId(i % STAFF.length), locationId(loc), new Date(start), new Date(end), TZ, status,
        (final === null ? 1 : 2) + (rated ? 1 : 0), source, source === 'public' ? pageId : null, status === 'expired' ? null : new Date(booked),
        price, price === null ? null : 'INR', mode === 'online' ? 'https://meet.example.com/demo-store' : null, name,
        status === 'cancelled' ? (byCustomer ? 'customer' : 'staff') : status === 'expired' ? 'expired' : null,
        status === 'completed' && i % 3 === 0 ? 'Measurements taken. Customer picked the maroon fabric.' : null, rated ? 4 + (i % 4 === 0 ? 1 : 0) : null,
        source === 'staff' ? ctx.userId : null, new Date(booked), new Date(final ?? booked), status === 'completed' && price !== null ? 'paid' : 'none',
        [2, 13, 25].includes(i) ? dealId(i === 2 ? 11 : i === 13 ? 18 : 3) : null, null]);
    if (!inserted.rowCount) continue;
    const event = (version: number, kind: string, actor: 'staff' | 'customer' | 'system', at: number) => db.query(
      `INSERT INTO appointment_events(id,account_id,appointment_id,version,kind,new_start_at,actor,actor_user_id,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`,
      [ctx.id(`sales-appt-event-${i}-${version}`), ctx.accountId, id, version, kind, version === 1 ? new Date(start) : null, actor, actor === 'staff' ? ctx.userId : null, new Date(at)]);
    await event(1, status === 'expired' ? 'held' : 'confirmed', source === 'staff' ? 'staff' : source === 'public' ? 'customer' : 'system', booked);
    if (final !== null) await event(2, status, status === 'expired' ? 'system' : status === 'cancelled' && byCustomer ? 'customer' : 'staff', final);
    if (rated) await event(3, 'feedback', 'customer', Math.max(end + 11 * MIN, Math.min(end + 26 * 60 * MIN, now - 5 * MIN)));
  }

  // ---- 3. Thirty days of conversations and messages for Home and Analytics ------------------
  // Five kinds, so every figure has data: closed by the AI alone, closed by a person, open with a
  // person, AI handed to a person, and a slow first reply. The last eight are still waiting.
  const CONVS = 98;
  for (let k = 1; k <= CONVS; k++) {
    const live = k > 90;
    const kind = k % 5;
    const startAgo = live ? 8 + (k - 91) * 11 : pick(k, 1, 30) * 1440 + 420 + pick(k, 2, 600);
    const agent = member(k).user_id;
    const wait = 2 + pick(k, 3, 40);
    // [minutes after the start, sender, text, status]
    const thread: [number, 'customer' | 'agent' | 'ai', string, string?][] = live
      ? [[0, 'customer', ASK[k % ASK.length]], ...(k > 96 ? [[4, 'agent', AGENT_REPLY[k % AGENT_REPLY.length], 'failed']] as [number, 'agent', string, string][] : [])]
      : kind === 0 ? [[0, 'customer', ASK[k % ASK.length]], [1, 'ai', AI_REPLY[k % AI_REPLY.length]], [4, 'customer', FOLLOW[k % FOLLOW.length]], [5, 'ai', AI_CLOSE[k % AI_CLOSE.length]]]
      : kind === 1 || kind === 2 ? [[0, 'customer', ASK[k % ASK.length]], [wait, 'agent', AGENT_REPLY[k % AGENT_REPLY.length]], [wait + 6, 'customer', FOLLOW[k % FOLLOW.length]], [wait + 9, 'agent', AGENT_CLOSE[k % AGENT_CLOSE.length]]]
      : kind === 3 ? [[0, 'customer', ASK[k % ASK.length]], [1, 'ai', AI_REPLY[k % AI_REPLY.length]], [3, 'customer', 'I would like to talk to a person please'], [8 + pick(k, 4, 90), 'agent', AGENT_CLOSE[k % AGENT_CLOSE.length]]]
      : [[0, 'customer', ASK[k % ASK.length]], [2, 'customer', 'Hello? Anyone there?'], [60 + pick(k, 5, 240), 'agent', AGENT_REPLY[3]]];
    const lastAt = thread[thread.length - 1][0];
    const resolved = !live && (kind === 0 || kind === 1 || (kind === 3 && k % 2 === 0));
    const resolvedAfter = kind === 0 ? lastAt + 15 : lastAt + 20 + pick(k, 6, 220);
    const assigned = !live && (kind === 1 || kind === 2 || kind === 3) ? agent : null;
    const firstHuman = thread.find((m) => m[1] === 'agent' && m[3] !== 'failed');
    const contactId = ctx.id(`sales-contact-${k}`), conversationId = ctx.id(`sales-conv-${k}`);
    const name = `${FIRST[k % FIRST.length]} ${LAST[(k * 5) % LAST.length]}`;
    await db.query(
      `INSERT INTO contacts(id,account_id,user_id,phone,name,city,created_at,opted_in_at,opt_in_source) VALUES($1,$2,$3,$4,$5,$6,$7,$7,'keyword') ON CONFLICT DO NOTHING`,
      [contactId, ctx.accountId, ctx.userId, `+91 97${String(10000000 + k * 7919).slice(0, 8)}`, name, CITY[k % CITY.length], ago(startAgo + 1)]);
    const sent = thread.filter((m) => m[3] !== 'failed');
    const lastSent = sent[sent.length - 1];
    const inserted = await db.query(
      `INSERT INTO conversations(id,account_id,user_id,contact_id,whatsapp_config_id,status,lifecycle_state,last_message_text,last_message_at,unread_count,assigned_agent_id,
         created_at,first_responded_at,ai_handoff_at,ai_reply_count)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) ON CONFLICT DO NOTHING`,
      [conversationId, ctx.accountId, ctx.userId, contactId, ctx.numberId, resolved ? 'closed' : 'open', resolved ? 'resolved' : 'requesting', lastSent[2], ago(startAgo - lastSent[0]),
        lastSent[1] === 'customer' ? thread.filter((m) => m[1] === 'customer').length : 0, assigned, ago(startAgo),
        firstHuman ? ago(startAgo - firstHuman[0]) : null, kind === 3 && !live ? ago(startAgo - 3.5) : null, thread.filter((m) => m[1] === 'ai').length]);
    if (!inserted.rowCount) continue;
    for (const [j, [after, sender, text, status]] of thread.entries())
      await db.query(
        `INSERT INTO messages(id,account_id,conversation_id,sender_type,sender_id,content_type,content_text,status,message_id,created_at,ai_generated,error_code,error_title)
         VALUES($1,$2,$3,$4,$5,'text',$6,$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING`,
        [ctx.id(`sales-msg-${k}-${j}`), ctx.accountId, conversationId, sender === 'ai' ? 'bot' : sender, sender === 'agent' ? agent : null, text,
          status ?? (sender === 'customer' ? 'delivered' : 'read'), status === 'failed' ? null : `wamid.sales.${k}.${j}`, ago(startAgo - after), sender === 'ai',
          status === 'failed' ? 131026 : null, status === 'failed' ? 'Message undeliverable' : null]);
    // A closed chat is stamped as resolved now when it is inserted; move that to when it happened.
    if (resolved)
      await db.query(`UPDATE conversations SET resolved_at=$1 WHERE account_id=$2 AND id=$3`, [ago(startAgo - resolvedAfter), ctx.accountId, conversationId]);
  }

  // ---- 4. Notifications -----------------------------------------------------------------------
  // [type, title, body, link or the number of one of the conversations above, minutes ago, read]
  const NOTES: [string, string, string, string | number | null, number, boolean][] = [
    ['assigned_message', 'New message in your chat', 'A customer asked about booking a fitting this weekend.', 92, 12, false],
    ['sla_breach', 'A chat is waiting past the reply target', 'A customer has been waiting for over an hour.', 97, 35, false],
    ['appointment_booked', 'New booking', 'Style consultation tomorrow at 11:00 am with Ananya Rao.', '/appointments', 58, false],
    ['payment_received', 'Payment received', 'Rs 1,500 received for Bridal fitting.', '/appointments', 140, false],
    ['mention', 'You were mentioned', 'Please take over this bulk order chat.', 8, 260, false],
    ['appointment_cancelled', 'Booking cancelled', 'The customer cancelled Video consultation on Friday.', '/appointments', 420, true],
    ['campaign_finished', 'Campaign finished', 'Festive offer was delivered to 482 of 500 contacts.', '/broadcasts', 900, true],
    ['appointment_no_show', 'Customer did not show up', 'Mark the outcome or offer a new time for Bridal fitting.', '/appointments', 1500, false],
    ['low_stock', 'Low stock', 'Blue cotton kurta (M) has 3 left.', null, 1900, true],
    ['template_rejected', 'Template rejected', 'festive_offer_v2 was rejected by WhatsApp. Edit it and submit again.', '/templates', 2700, true],
    ['appointment_rescheduled', 'Booking moved', 'Alteration pickup moved to Saturday, 4:00 pm.', '/appointments', 3300, true],
    ['automation_notice', 'Automation needs attention', 'Welcome message failed 3 times today.', '/automations', 4400, true],
    ['whatsapp_number_health', 'WhatsApp number quality changed', 'Demo Store is now rated Green.', '/settings', 5800, true],
    ['conversation_assigned', 'New conversation assigned', 'A teammate assigned you a conversation with Dev Bhat.', 3, 7300, true],
    ['billing', 'Invoice ready', 'Your invoice for last month is ready to download.', '/settings', 9000, true],
    ['payment_received', 'Payment received', 'Rs 24,000 received for Repeat order, blue kurta.', '/pipelines', 10500, true],
  ];
  for (const [n, [type, title, body, target, minutes, read]] of NOTES.entries()) {
    const k = typeof target === 'number' ? target : 0;
    await db.query(
      `INSERT INTO notifications(id,account_id,user_id,type,conversation_id,contact_id,title,body,link,read_at,created_at,whatsapp_config_id)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING`,
      [ctx.id(`sales-notification-${n}`), ctx.accountId, ctx.userId, type, k ? ctx.id(`sales-conv-${k}`) : null, k ? ctx.id(`sales-contact-${k}`) : null,
        title, body, k ? `/inbox?c=${ctx.id(`sales-conv-${k}`)}` : target, read ? ago(minutes / 2) : null, ago(minutes), type === 'whatsapp_number_health' ? ctx.numberId : null]);
  }
}
