// Demo data, workspace: Settings and the contact/inbox extras. Team members, an invite, teams,
// quick replies, custom fields, notes, labels, saved views, media library, conversion events,
// inbox settings and routing, API keys, webhooks, audit log, integrations, notification
// preferences, consent keywords, a second WhatsApp number, and the plan, usage and invoices.
// Other modules that need a Zoom connection should reuse ctx.id('zoom').
import crypto from 'node:crypto';
import type pg from 'pg';
import type { DemoCtx } from '../seed-demo';

const MEMBERS: [string, 'admin' | 'agent' | 'viewer'][] = [
  ['Neha Verma', 'admin'], ['Rohit Menon', 'admin'], ['Sana Khan', 'agent'], ['Aditya Rao', 'agent'], ['Farah Ali', 'viewer'],
];
const QUICK_REPLIES: [string, string][] = [
  ['Greeting', 'Hi! Thanks for reaching out to Demo Store. How can we help you today?'],
  ['Store hours', 'We are open Monday to Saturday, 9:30 am to 6:30 pm IST.'],
  ['Delivery time', 'Orders ship within 24 hours and reach most cities in 3 to 4 working days.'],
  ['Payment link', 'I have sent you a secure payment link. It is valid for 24 hours.'],
  ['Order status', 'Could you share your order number? I will check the status right away.'],
  ['Return policy', 'You can return any unused item within 7 days of delivery for a full refund.'],
  ['Bulk pricing', 'We offer 12% off on orders above 50 pieces. How many do you need?'],
  ['Out of stock', 'Sorry, that item is out of stock right now. Shall I notify you when it is back?'],
  ['Thank you', 'Thank you for shopping with us! Do let us know if you need anything else.'],
  ['Away', 'We are away right now and will reply first thing tomorrow morning.'],
];
const FIELDS: [string, 'text' | 'number' | 'date' | 'choice', string[] | null][] = [
  ['Customer tier', 'choice', ['Gold', 'Silver', 'Bronze']],
  ['Preferred language', 'choice', ['English', 'Hindi', 'Telugu', 'Tamil']],
  ['Lifetime orders', 'number', null],
  ['Birthday', 'date', null],
  ['Delivery notes', 'text', null],
];
const NOTES = [
  'Customer prefers a call back after 6 pm.',
  'Offered 10% goodwill discount on the next order.',
  'Asked for a GST invoice, shared it over email.',
  'Second follow-up done. Waiting for the customer to confirm the address.',
  'Wholesale lead: wants a quote for 80 pieces by Friday.',
  'Refund approved by Neha, pickup booked for tomorrow.',
];
const LABELS: [string, string][] = [['Urgent', 'red'], ['Follow up', 'amber'], ['Quote sent', 'blue'], ['Waiting on customer', 'violet']];
const MEDIA: [string, string, number][] = [
  ['festive-banner.jpg', 'image/jpeg', 248_113], ['kurta-blue-m.jpg', 'image/jpeg', 181_402], ['size-chart.png', 'image/png', 96_230],
  ['store-front.jpg', 'image/jpeg', 312_876], ['product-catalogue.pdf', 'application/pdf', 1_482_337], ['return-policy.pdf', 'application/pdf', 204_551],
  ['how-to-measure.mp4', 'video/mp4', 4_820_114], ['welcome-note.mp3', 'audio/mpeg', 612_400],
];
const CONVERSIONS = ['Purchase', 'Lead captured', 'Appointment booked', 'Quote requested'];
const WEBHOOK_ERRORS = ['timeout', 'http_status', 'network'];
const NOTIFY_EVENTS = ['assigned_message', 'mention', 'sla_breach', 'campaign_finished', 'template_rejected', 'number_quality', 'appointment_booked',
  'appointment_cancelled', 'appointment_rescheduled', 'automation_notice', 'webhook_disabled', 'appointment_no_show'];

export async function seed(db: pg.Client, ctx: DemoCtx): Promise<void> {
  const A = ctx.accountId;
  const at = (minutesAgo: number) => new Date(ctx.now.getTime() - minutesAgo * 60_000);
  const day = 1440;
  const sha = (key: string) => crypto.createHash('sha256').update(`${A}:${key}`).digest('hex');
  const short = A.replace(/-/g, '').slice(0, 8);
  const digits = (key: string, n: number) => String(parseInt(sha(key).slice(0, 12), 16)).padStart(n, '0').slice(0, n);
  const period = (monthsAgo: number) => {
    const ist = new Date(ctx.now.getTime() + 330 * 60_000);
    return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth() - monthsAgo, 1)).toISOString().slice(0, 7);
  };

  // Plan: Enterprise (every feature, no limits), pinned to its current version.
  await db.query(
    `INSERT INTO account_subscriptions(account_id,plan_id,status,plan_version_id)
     SELECT $1,p.id,'active',(SELECT v.id FROM plan_versions v WHERE v.plan_id=p.id AND v.version=p.current_version) FROM plans p WHERE p.id='enterprise'
     ON CONFLICT (account_id) DO UPDATE SET plan_id=EXCLUDED.plan_id, status='active', plan_version_id=EXCLUDED.plan_version_id, scheduled_plan=NULL
       WHERE account_subscriptions.plan_id<>'enterprise' OR account_subscriptions.status<>'active'`, [A]);

  // Team members, their profiles and presence, a pending and an accepted invite, teams.
  const member = (i: number) => ctx.id(`member-${i}`);
  for (const [i, [name, role]] of MEMBERS.entries()) {
    const n = i + 1;
    const email = `${name.toLowerCase().replace(' ', '.')}.${short}@example.test`;
    await db.query(`INSERT INTO auth_users(id,email,full_name,password_hash,email_verified_at,created_at) VALUES($1,$2,$3,'demo-not-a-hash',$4,$4) ON CONFLICT DO NOTHING`,
      [member(n), email, name, at((40 - n * 5) * day)]);
    await db.query(`INSERT INTO account_memberships(id,account_id,user_id,role,created_at,max_open_conversations) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
      [ctx.id(`membership-${n}`), A, member(n), role, at((40 - n * 5) * day), role === 'agent' ? 25 : null]);
    await db.query(`INSERT INTO profiles(id,user_id,email,full_name,account_id,account_role,created_at) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
      [ctx.id(`profile-${n}`), member(n), email, name, A, role, at((40 - n * 5) * day)]);
    if (n <= 4)
      await db.query(`INSERT INTO member_presence(account_id,user_id,status,last_seen_at) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [A, member(n), n % 2 ? 'online' : 'away', at(n * 3)]);
  }
  await db.query(`INSERT INTO account_invitations(id,account_id,token_hash,role,created_by_user_id,label,created_at,expires_at) VALUES($1,$2,$3,'agent',$4,'Weekend support hire',$5,$6) ON CONFLICT DO NOTHING`,
    [ctx.id('invite-1'), A, sha('invite-1'), ctx.userId, at(2 * day), at(-12 * day)]);
  await db.query(`INSERT INTO account_invitations(id,account_id,token_hash,role,created_by_user_id,label,created_at,expires_at,accepted_at,accepted_by_user_id) VALUES($1,$2,$3,'agent',$4,'Sana (support)',$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
    [ctx.id('invite-2'), A, sha('invite-2'), ctx.userId, at(27 * day), at(20 * day), at(26 * day), member(3)]);
  for (const [i, [name, users]] of ([['Sales', [1, 4]], ['Support', [2, 3, 4]]] as [string, number[]][]).entries()) {
    await db.query(`INSERT INTO teams(id,account_id,name,created_at) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [ctx.id(`team-${i + 1}`), A, name, at(20 * day)]);
    for (const u of users)
      await db.query(`INSERT INTO team_members(account_id,team_id,user_id) SELECT $1,t.id,$3 FROM teams t WHERE t.account_id=$1 AND t.id=$2 ON CONFLICT DO NOTHING`, [A, ctx.id(`team-${i + 1}`), member(u)]);
  }
  await db.query(`INSERT INTO role_permission_restrictions(account_id,role,permission,created_by) VALUES($1,'agent','campaigns.send',$2) ON CONFLICT DO NOTHING`, [A, ctx.userId]);

  // A second WhatsApp number, so the send-from picker and per-number filters appear.
  await db.query(
    `INSERT INTO whatsapp_config(id,account_id,user_id,phone_number_id,waba_id,access_token,status,is_default,display_name,connected_at,registered_at,subscribed_apps_at,quality_rating,messaging_limit_tier,name_status,health_checked_at)
     VALUES($1,$2,$3,$4,'demo-waba-1',$5,'connected',false,'Demo Store Support',$6,$6,$6,'YELLOW','TIER_250','APPROVED',$7) ON CONFLICT DO NOTHING`,
    [ctx.id('number-2'), A, ctx.userId, `92${digits('number-2', 10)}`, ctx.encrypt('demo-not-a-real-token'), at(9 * day), at(90)]);
  const secondNumber = (await db.query(`SELECT 1 FROM whatsapp_config WHERE account_id=$1 AND id=$2`, [A, ctx.id('number-2')])).rowCount ? ctx.id('number-2') : null;

  // Quick replies (three starred by the owner).
  for (const [i, [title, text]] of QUICK_REPLIES.entries()) {
    await db.query(`INSERT INTO quick_replies(id,account_id,user_id,title,kind,content_text,created_at) VALUES($1,$2,$3,$4,'text',$5,$6) ON CONFLICT DO NOTHING`,
      [ctx.id(`quick-reply-${i + 1}`), A, ctx.userId, title, text, at((30 - i) * day)]);
    if (i < 3)
      await db.query(`INSERT INTO quick_reply_favourites(account_id,user_id,quick_reply_id) SELECT $1,$2,q.id FROM quick_replies q WHERE q.account_id=$1 AND q.id=$3 ON CONFLICT DO NOTHING`,
        [A, ctx.userId, ctx.id(`quick-reply-${i + 1}`)]);
  }

  // Custom contact fields, with values on the first 36 contacts.
  for (const [i, [name, type, options]] of FIELDS.entries())
    await db.query(`INSERT INTO custom_fields(id,account_id,user_id,field_name,field_type,field_options,created_at) VALUES($1,$2,$3,$4,$5,$6::jsonb,$7) ON CONFLICT DO NOTHING`,
      [ctx.id(`field-${i + 1}`), A, ctx.userId, name, type, options ? JSON.stringify(options) : null, at(25 * day)]);
  for (let c = 1; c <= Math.min(36, ctx.contacts); c++) {
    const values: (string | null)[] = [
      FIELDS[0][2]![c % 3], FIELDS[1][2]![c % 4], String(1 + ((c * 7) % 23)),
      c % 2 ? `19${80 + (c % 20)}-${String(1 + (c % 12)).padStart(2, '0')}-${String(1 + (c % 27)).padStart(2, '0')}` : null,
      c % 4 === 0 ? 'Leave with security if nobody is home' : null,
    ];
    for (const [f, value] of values.entries())
      if (value !== null)
        await db.query(
          `INSERT INTO contact_custom_values(id,account_id,contact_id,custom_field_id,value)
           SELECT $1,$2,c.id,f.id,$5 FROM contacts c, custom_fields f WHERE c.account_id=$2 AND c.id=$3 AND f.account_id=$2 AND f.id=$4 ON CONFLICT DO NOTHING`,
          [ctx.id(`field-value-${c}-${f + 1}`), A, ctx.contactId(c), ctx.id(`field-${f + 1}`), value]);
  }

  // Internal notes, labels, starred conversations and saved views in the inbox; notes on contacts.
  const hasConversation = async (c: number) => !!(await db.query(`SELECT 1 FROM conversations WHERE account_id=$1 AND id=$2`, [A, ctx.conversationId(c)])).rowCount;
  for (const [i, [name, color]] of LABELS.entries())
    await db.query(`INSERT INTO conversation_labels(id,account_id,name,color) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [ctx.id(`label-${i + 1}`), A, name, color]);
  for (let c = 1; c <= Math.min(12, ctx.conversations); c++) {
    if (!(await hasConversation(c))) continue;
    for (let k = 0; k < 1 + (c % 2); k++)
      await db.query(`INSERT INTO conversation_notes(id,account_id,conversation_id,author_id,body,created_at) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
        [ctx.id(`conv-note-${c}-${k}`), A, ctx.conversationId(c), k ? member(1 + (c % 4)) : ctx.userId, NOTES[(c + k) % NOTES.length], at(c * 23 - 5 + k * 3)]);
    await db.query(
      `INSERT INTO conversation_label_links(account_id,conversation_id,label_id) SELECT $1,$2,l.id FROM conversation_labels l WHERE l.account_id=$1 AND l.id=$3 ON CONFLICT DO NOTHING`,
      [A, ctx.conversationId(c), ctx.id(`label-${1 + (c % LABELS.length)}`)]);
    if (c % 4 === 1)
      await db.query(`INSERT INTO conversation_favourites(account_id,user_id,conversation_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING`, [A, ctx.userId, ctx.conversationId(c)]);
  }
  for (let c = 1; c <= Math.min(10, ctx.contacts); c++)
    await db.query(
      `INSERT INTO contact_notes(id,account_id,contact_id,user_id,note_text,created_at) SELECT $1,$2,c.id,$4,$5,$6 FROM contacts c WHERE c.account_id=$2 AND c.id=$3 ON CONFLICT DO NOTHING`,
      [ctx.id(`contact-note-${c}`), A, ctx.contactId(c), c % 3 ? ctx.userId : member(3), NOTES[c % NOTES.length], at(c * 700)]);
  const tagId = async (i: number) => ((await db.query(`SELECT id FROM tags WHERE account_id=$1 AND id=$2`, [A, ctx.id(`tag-${i}`)])).rows[0] as { id: string } | undefined)?.id;
  const vip = await tagId(1);
  const view = { filter: 'all', session: 'all', tagIds: [] as string[], company: null as string | null, numberId: null as string | null, search: '', channel: null as string | null };
  const views: [string, typeof view][] = [
    ['Unread', { ...view, filter: 'unread' }],
    ['VIP customers', { ...view, tagIds: vip ? [vip] : [] }],
    ['Sunrise Traders', { ...view, company: 'Sunrise Traders' }],
    ['Support line', { ...view, numberId: secondNumber, channel: secondNumber ? 'whatsapp' : null }],
  ];
  for (const [i, [name, filters]] of views.entries())
    await db.query(`INSERT INTO saved_filters(id,account_id,user_id,name,filters,position) VALUES($1,$2,$3,$4,$5::jsonb,$6) ON CONFLICT DO NOTHING`,
      [ctx.id(`saved-filter-${i + 1}`), A, ctx.userId, name, JSON.stringify(filters), i]);

  // Media library rows. The files themselves are not in object storage, so previews stay empty.
  for (const [i, [name, type, size]] of MEDIA.entries())
    await db.query(
      `INSERT INTO media_objects(id,account_id,uploaded_by,object_key,bucket,content_type,byte_size,original_name,created_at,in_library) VALUES($1,$2,$3,$4,'chat-media',$5,$6,$7,$8,true) ON CONFLICT DO NOTHING`,
      [ctx.id(`media-${i + 1}`), A, i % 3 ? ctx.userId : member(3), `account-${A}/library/demo-${i + 1}-${name}`, type, size, name, at((i + 1) * 2 * day)]);

  // Conversion events and a month of logged conversions.
  for (const [i, name] of CONVERSIONS.entries())
    await db.query(`INSERT INTO conversion_event_types(id,account_id,name,created_at) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [ctx.id(`conversion-type-${i + 1}`), A, name, at(30 * day)]);
  for (let i = 1; i <= 48; i++)
    await db.query(
      `INSERT INTO conversion_event_log(id,account_id,event_type_id,contact_id,channel,occurred_at)
       SELECT $1,$2,t.id,(SELECT c.id FROM contacts c WHERE c.account_id=$2 AND c.id=$4),$5,$6 FROM conversion_event_types t WHERE t.account_id=$2 AND t.id=$3 ON CONFLICT DO NOTHING`,
      [ctx.id(`conversion-${i}`), A, ctx.id(`conversion-type-${1 + (i % CONVERSIONS.length)}`), ctx.contactId(1 + (i % ctx.contacts)), i % 6 === 0 ? 'instagram' : 'whatsapp', at(i * 890)]);

  // Inbox settings: business hours, away message, SLA, auto-resolve, and three routing rules.
  const hours = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri'].map((d) => [d, [{ start: '09:30', end: '13:00' }, { start: '14:00', end: '18:30' }]]));
  await db.query(
    `INSERT INTO workspace_inbox_settings(account_id,timezone,working_hours,away_message_enabled,away_message,auto_resolve_after_hours,sla_first_response_minutes,agent_reply_pause_minutes,auto_assign_mode,agent_visibility)
     VALUES($1,'Asia/Kolkata',$2::jsonb,true,$3,72,15,30,'rules','all') ON CONFLICT DO NOTHING`,
    [A, JSON.stringify({ ...hours, sat: [{ start: '10:00', end: '14:00' }] }), 'Thanks for your message. We are away right now and will reply when we are back at 9:30 am IST.']);
  const hasTeam = !!(await db.query(`SELECT 1 FROM teams WHERE account_id=$1 AND id=$2`, [A, ctx.id('team-2')])).rowCount;
  const rules: [string, object, object, number | null, boolean][] = [
    ['VIP customers to Neha', vip ? { tags_any: [vip] } : {}, { mode: 'member', user_id: member(1) }, 30, true],
    ['Returns and refunds to Support', { keywords_any: ['refund', 'return', 'exchange'] }, hasTeam ? { mode: 'team', team_id: ctx.id('team-2') } : { mode: 'round_robin', user_ids: [member(3), member(4)] }, 20, true],
    ['Support line, round robin', secondNumber ? { whatsapp_config_id: secondNumber } : { channel: 'whatsapp' }, { mode: 'round_robin', user_ids: [member(3), member(4)] }, null, true],
    ['After hours to the owner', { within_working_hours: false }, { mode: 'member', user_id: ctx.userId }, null, false],
  ];
  for (const [i, [name, conditions, assign, reassign, enabled]] of rules.entries())
    await db.query(`INSERT INTO routing_rules(id,account_id,name,position,enabled,conditions,assign_to,reassign_after_minutes) VALUES($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8) ON CONFLICT DO NOTHING`,
      [ctx.id(`routing-rule-${i + 1}`), A, name, i, enabled, JSON.stringify(conditions), JSON.stringify(assign), reassign]);

  // API keys (hashes of nothing usable) and webhook endpoints with a delivery log. The hosts end
  // in .test, which never resolves, so a running worker cannot post workspace data anywhere.
  const keys: [string, string[], number | null, number | null, number | null][] = [
    ['Website chat widget', ['messages:send', 'messages:read', 'contacts:read'], 42, null, null],
    ['Zapier', ['contacts:read', 'contacts:write', 'conversations:read'], 600, 60 * day, null],
    ['Old ERP sync', ['contacts:read', 'broadcasts:send'], 21 * day, null, 14 * day],
  ];
  for (const [i, [name, scopes, usedAgo, expiresIn, revokedAgo]] of keys.entries())
    await db.query(`INSERT INTO api_keys(id,account_id,created_by,name,key_prefix,key_hash,scopes,last_used_at,expires_at,revoked_at,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING`,
      [ctx.id(`api-key-${i + 1}`), A, ctx.userId, name, `wacrm_live_${sha(`api-key-prefix-${i}`).slice(0, 8)}`, sha(`api-key-${i}`), scopes,
        usedAgo === null ? null : at(usedAgo), expiresIn === null ? null : at(-expiresIn), revokedAgo === null ? null : at(revokedAgo), at((28 - i * 3) * day)]);
  const hooks: [string, string[], string[], boolean][] = [
    ['https://erp.demo-store.example.test/hooks/bodhinox', ['message.received', 'conversation.created', 'order.created', 'order.paid'], ['whatsapp'], true],
    ['https://crm.demo-store.example.test/webhooks/chat', ['message.received', 'message.status_updated', 'deal.stage_changed', 'appointment.booked'], ['whatsapp', 'instagram'], true],
    ['https://old-reports.demo-store.example.test/ingest', ['broadcast.completed', 'template.status_updated'], ['whatsapp'], false],
  ];
  for (const [i, [url, events, channels, active]] of hooks.entries()) {
    const hook = ctx.id(`webhook-${i + 1}`);
    await db.query(
      `INSERT INTO webhook_endpoints(id,account_id,created_by,url,secret,events,channels,is_active,last_delivery_at,failure_count,failing_since,disabled_at,disabled_reason,created_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT DO NOTHING`,
      [hook, A, ctx.userId, url, ctx.encrypt(`demo-webhook-secret-${i + 1}`), events, channels, active, at(active ? 35 + i * 50 : 6 * day), active ? 0 : 12,
        active ? null : at(7 * day), active ? null : at(6 * day), active ? null : 'sustained_failure', at((24 - i * 4) * day)]);
    if (!(await db.query(`SELECT 1 FROM webhook_endpoints WHERE account_id=$1 AND id=$2`, [A, hook])).rowCount) continue;
    for (let d = 0; d < 12; d++) {
      const failed = active ? d === 4 || (i === 1 && d === 9) : true;
      const error = failed ? WEBHOOK_ERRORS[(d + i) % WEBHOOK_ERRORS.length] : null;
      await db.query(`INSERT INTO webhook_deliveries(id,account_id,endpoint_id,event,delivery_id,attempt,outcome,http_status,error,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING`,
        [ctx.id(`webhook-delivery-${i + 1}-${d}`), A, hook, events[d % events.length], `dlv_${sha(`delivery-${i}-${d}`).slice(0, 20)}`, failed ? 1 + (d % 3) : 1,
          failed ? 'failed' : 'delivered', failed ? (error === 'http_status' ? 503 : null) : 200, error, at((active ? 35 + i * 50 : 6 * day) + d * (active ? 190 : 45))]);
    }
  }

  // Audit log: 20 entries over the last 30 days. Metadata is identifiers and counts only.
  const audit: [string, number, string | null, Record<string, string | number | boolean>][] = [
    ['workspace.created', 0, A, {}],
    ['settings.workspace', 0, A, { timezone: 'Asia/Kolkata' }],
    ['channels.updated', 0, null, { channel: 'whatsapp', enabled: true }],
    ['team.created', 0, ctx.id('team-1'), { members: 2 }],
    ['team.created', 0, ctx.id('team-2'), { members: 3 }],
    ['invitation.redeemed', 3, ctx.id('invite-2'), { role: 'agent' }],
    ['permissions.updated', 1, null, { role: 'agent', restricted: 1 }],
    ['templates.submit', 2, 'order_update', { category: 'UTILITY' }],
    ['template.status_updated', 0, 'order_update', { status: 'APPROVED' }],
    ['integrations.google_sheets_connect', 1, ctx.id('sheets'), {}],
    ['integrations.zoom_connect', 0, ctx.id('zoom'), {}],
    ['integrations.zoom_settings', 2, ctx.id('zoom'), { register_attendees: true }],
    ['webhook.delivery', 0, ctx.id('webhook-3'), { outcome: 'failed', attempts: 12 }],
    ['whatsapp.health_sync', 0, ctx.id('number-2'), { quality: 'YELLOW' }],
    ['auth.google_linked', 2, member(2), {}],
    ['auth.tenant_switch', 1, A, {}],
    ['settings.billing', 0, A, { country: 'IN' }],
    ['billing.event', 0, null, { plan: 'enterprise', type: 'plan_assigned' }],
    ['workspace.export_requested', 1, null, {}],
    ['audit_log.exported', 0, null, { rows: 19 }],
  ];
  for (const [i, [action, who, resource, metadata]] of audit.entries())
    await db.query(`INSERT INTO audit_logs(id,account_id,user_id,action,resource_id,metadata,created_at) VALUES($1,$2,$3,$4,$5,$6::jsonb,$7) ON CONFLICT DO NOTHING`,
      [ctx.id(`audit-${i + 1}`), A, who ? member(who) : ctx.userId, action, resource, JSON.stringify(metadata), at(Math.round((30 - i * 1.55) * day) + i * 37)]);

  // Integrations that render from stored status only (no provider call on load).
  await db.query(`INSERT INTO google_sheets_connections(id,account_id,google_email,refresh_token_encrypted,status,connected_by,created_at) VALUES($1,$2,$3,$4,'active',$5,$6) ON CONFLICT DO NOTHING`,
    [ctx.id('sheets'), A, `demo.store.${short}@example.test`, ctx.encrypt('demo-not-a-real-token'), ctx.userId, at(14 * day)]);
  await db.query(
    `INSERT INTO meeting_connections(id,account_id,provider,status,zoom_account_id,authorized_zoom_user_id,access_token_enc,refresh_token_enc,token_expires_at,scopes,register_attendees,connected_by,connected_at)
     VALUES($1,$2,'zoom','active',$3,$4,$5,$5,$6,$7,true,$8,$9) ON CONFLICT DO NOTHING`,
    [ctx.id('zoom'), A, `demo_${short}`, `demo_user_${short}`, ctx.encrypt('demo-not-a-real-token'), at(-50), ['meeting:write:meeting', 'meeting:read:meeting', 'user:read:user'], ctx.userId, at(10 * day)]);
  const attributes: [string, string, boolean][] = [['store_name', 'Demo Store', false], ['support_email', 'care@demo-store.example.test', false], ['return_window_days', '7', false], ['erp_api_token', 'demo-not-a-real-token', true]];
  for (const [i, [key, value, secret]] of attributes.entries())
    await db.query(`INSERT INTO workspace_attributes(id,account_id,key,value,value_encrypted,is_secret) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
      [ctx.id(`attribute-${i + 1}`), A, key, secret ? null : value, secret ? ctx.encrypt(value) : null, secret]);

  // The owner's notification preferences and quiet hours; workspace consent keywords.
  for (const [i, event] of NOTIFY_EVENTS.entries())
    await db.query(`INSERT INTO notification_preferences(account_id,user_id,event,in_app,email,push) VALUES($1,$2,$3,true,$4,$5) ON CONFLICT DO NOTHING`, [A, ctx.userId, event, i % 3 === 0, i % 2 === 0]);
  await db.query(`INSERT INTO member_preferences(account_id,user_id,quiet_enabled,quiet_start,quiet_end,quiet_time_zone,quiet_allow_mentions) VALUES($1,$2,true,1320,420,'Asia/Kolkata',true) ON CONFLICT DO NOTHING`, [A, ctx.userId]);
  await db.query(
    `INSERT INTO instagram_consent_settings(account_id,opt_out_keywords,opt_in_keywords,opt_out_reply,opt_in_reply,updated_by) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
    [A, ['no more', 'band karo', 'remove me'], ['join', 'updates', 'shuru karo'], 'You will not receive more messages from us. Reply JOIN any time to subscribe again.',
      'Welcome back! You will now receive our updates.', ctx.userId]);

  // Plan & usage: metered counters for this month and the two before, a billing profile and invoices.
  for (const [m, [replies, tokens]] of ([[342, 486_200], [1_184, 1_702_450], [967, 1_390_800]] as [number, number][]).entries()) {
    await db.query(`INSERT INTO usage_counters(account_id,metric,period,value) VALUES($1,'ai_messages',$2,$3) ON CONFLICT DO NOTHING`, [A, period(m), replies]);
    await db.query(`INSERT INTO usage_counters(account_id,metric,period,value) VALUES($1,'ai_tokens',$2,$3) ON CONFLICT DO NOTHING`, [A, period(m), tokens]);
  }
  const billTo = { legal_name: 'Demo Store Private Limited', address_line1: '14 Banjara Hills Road', address_line2: 'Second floor', city: 'Hyderabad', state_code: '36', postal_code: '500034', country: 'IN',
    email: `accounts.${short}@example.test` };
  await db.query(
    `INSERT INTO billing_profiles(account_id,legal_name,address_line1,address_line2,city,state_code,postal_code,country,email) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`,
    [A, billTo.legal_name, billTo.address_line1, billTo.address_line2, billTo.city, billTo.state_code, billTo.postal_code, billTo.country, billTo.email]);
  const fiscal = (d: Date) => { const y = d.getUTCMonth() >= 3 ? d.getUTCFullYear() : d.getUTCFullYear() - 1; return `${y}-${String((y + 1) % 100).padStart(2, '0')}`; };
  for (let m = 1; m <= 3; m++) {
    const issued = at(m * 30 * day);
    const subtotal = 499_900, cgst = 44_991, sgst = 44_991;
    await db.query(
      `INSERT INTO invoices(id,account_id,number,period_start,period_end,currency,subtotal_minor,cgst_minor,sgst_minor,igst_minor,total_minor,place_of_supply_state_code,billing_address_snapshot,line_items,status,issued_at,paid_at)
       VALUES($1,$2,$3,$4,$5,'INR',$6,$7,$8,0,$9,'36',$10::jsonb,$11::jsonb,'paid',$4,$4) ON CONFLICT DO NOTHING`,
      [ctx.id(`invoice-${m}`), A, `DEMO/${fiscal(issued)}/${digits('invoice', 8)}${m}`, issued, at((m - 1) * 30 * day), subtotal, cgst, sgst, subtotal + cgst + sgst,
        JSON.stringify(billTo), JSON.stringify([{ description: 'Enterprise plan (monthly)', sac: '998314', quantity: 1, amount_minor: subtotal }])]);
  }
}
