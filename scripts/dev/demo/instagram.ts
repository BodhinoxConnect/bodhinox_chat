// Demo data, Instagram: two connected accounts (dummy tokens), Instagram contacts and DM threads
// (story replies, mentions, comment-started threads, ref links), flows, automations, a sequence,
// comment events with their funnel, AI comment drafts, paid links and conversions for Insights.
//
// The Instagram section shows only while the dev server runs with INSTAGRAM_ENABLED=true,
// INSTAGRAM_APP_ID, INSTAGRAM_APP_SECRET and INSTAGRAM_WEBHOOK_VERIFY_TOKEN set (dummy values).
// Nothing here queues a job. Do NOT run the worker with those flags against this database: the
// token sweep would ask Meta about the dummy tokens and mark both accounts as needing a reconnect
// (running this module again puts them back to active).
import type pg from 'pg';
import type { DemoCtx } from '../seed-demo';
import { getFlowTemplate } from '../../../src/lib/flows/templates';

type Json = Record<string, unknown>;
type Node = { node_key: string; node_type: string; config: Json };

const SCOPES = ['instagram_business_basic', 'instagram_business_manage_messages', 'instagram_business_manage_comments'];
const FALLBACK = { on_unknown_reply: 'reprompt', max_reprompts: 2, on_timeout_hours: 24, on_exhaust: 'handoff' };
const MEDIA = ['17900000000000101', '17900000000000102', '17900000000000103', '17900000000000104'];
const PEOPLE: [string, string][] = [
  ['Aanya Verma', 'aanya.styles'], ['Rohan Mehta', 'rohan.clicks'], ['Ishita Rao', 'ishita_rao'], ['Kabir Khan', 'kabir.k'],
  ['Tara Nair', 'tara.nair'], ['Dev Malhotra', 'dev.malhotra'], ['Sana Sheikh', 'sana.sheikh'], ['Arnav Joshi', 'arnav_j'],
  ['Meher Gill', 'meher.gill'], ['Zoya Ali', 'zoya.ali'], ['Vihaan Shah', 'vihaan.shah'], ['Naina Kapoor', 'naina.k'],
  ['Reyansh Iyer', 'reyansh.iyer'], ['Kiara Bose', 'kiara.bose'], ['Aditya Menon', 'adi.menon'], ['Myra Pillai', 'myra.pillai'],
  ['Yash Reddy', 'yash.reddy'], ['Anika Das', 'anika.das'],
];
const CONVERSATIONS = 16;
const pic = (seed: string) => `https://picsum.photos/seed/${seed}/480/640`;

/** One message of a demo thread: who, content type, text, the Instagram extras, media url, tapped reply id. */
type Msg = [sender: 'customer' | 'agent' | 'bot', type: string, text: string | null, ig?: Json | null, media?: string | null, reply?: string | null];
const THREADS: Msg[][] = [
  // A reply to a story.
  [['customer', 'story_reply', 'Love this! Is it available in black?', { story: true, url: pic('story1'), story_id: '18000000000000001' }],
    ['agent', 'text', 'Yes, black is in stock in S, M and L. Shall I hold one for you?'], ['customer', 'text', 'M please!']],
  // A mention in the customer's story, thanked by a flow.
  [['customer', 'share', null, { story_mention: true, url: pic('mention1') }],
    ['bot', 'text', 'Thanks so much for the mention! 🙌 It means a lot.'], ['customer', 'text', '😍 loved the kurta']],
  // A comment on a post: private reply, the opening tap, then the link.
  [['bot', 'text', "Thanks for your comment! Tap below and I'll send you the link.", { private_reply: true }],
    ['customer', 'interactive', 'Send me the link', { postback: { title: 'Send me the link' } }, null, 'optin'],
    ['bot', 'text', "Here's the link you asked for: https://example.com/festive-collection"], ['customer', 'text', 'Got it, thank you']],
  // A keyword in a DM, then a human takes over.
  [['customer', 'text', 'PRICE'], ['bot', 'text', 'Our kurtas start at ₹899 and sarees at ₹1,499. Want the full catalogue?'],
    ['customer', 'text', 'Do you ship to Pune?'], ['agent', 'text', 'We do, it takes 2 to 3 days. Cash on delivery is available too.']],
  // A conversation starter.
  [['customer', 'interactive', 'What are your store timings?', { postback: { title: 'What are your store timings?' } }, null, 'ib:timings'],
    ['bot', 'text', 'We are open 10 am to 9 pm, all days. Online orders ship within 24 hours.']],
  // A photo.
  [['customer', 'image', 'Do you have this one?', null, pic('dm-photo1')], ['agent', 'text', 'Yes! That is the Jaipur block print, ₹1,299.'],
    ['customer', 'text', 'Perfect, how do I order?']],
  // An emoji reaction to a story, answered with a coupon.
  [['customer', 'story_reply', '🔥', { story: true, reaction: true, url: pic('story2'), story_id: '18000000000000002' }],
    ['bot', 'text', 'Glad you liked it! Here is 10% off for you: STORY10']],
  // A chat opened from a ref link.
  [['customer', 'text', 'Hi! I came from your summer sale link', { referral: { ref: 'summer-sale', source: 'SHORTLINK', type: 'OPEN_THREAD' } }],
    ['bot', 'text', 'Welcome! The summer sale is live: flat 20% off till Sunday.'], ['customer', 'text', 'Can I combine it with the first-order coupon?']],
  // Something Instagram does not pass on.
  [['customer', 'unsupported', null, { type: 'unsupported' }], ['agent', 'text', 'Sorry, we could not open that here. Could you send it as a photo?']],
  // A shared reel.
  [['customer', 'share', 'Is this still in stock?', { url: 'https://www.instagram.com/reel/DEMOreel001/' }],
    ['agent', 'text', 'It is. Only a few pieces left in M and L.'], ['customer', 'text', 'Great, ordering now']],
  // A story reply that collects an email.
  [['customer', 'story_reply', 'Send me the style guide', { story: true, url: pic('story3'), story_id: '18000000000000003' }],
    ['bot', 'text', "Happy to! What's the best email to send it to?"], ['customer', 'text', 'tara.nair@example.com'],
    ['bot', 'text', 'Thanks! The guide is on its way.']],
  // A follow gate on a giveaway comment.
  [['bot', 'text', 'You are almost in! Follow us and tap the button to confirm.', { private_reply: true }],
    ['customer', 'interactive', 'I followed', { postback: { title: 'I followed' } }, null, 'followed'],
    ['bot', 'text', 'You are in the draw. Winners are announced on Friday. Good luck!']],
];

const say = (text: string): Node[] => [
  { node_key: 'start', node_type: 'start', config: { next_node_key: 'reply' } },
  { node_key: 'reply', node_type: 'send_message', config: { text, next_node_key: 'end' } },
  { node_key: 'end', node_type: 'end', config: {} },
];

/** Template placeholders (empty link urls) filled so every card has a working demo link. */
function fillLinks(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(fillLinks);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value as Json).map(([k, v]) => [k, k === 'url' && v === '' ? 'https://example.com/demo-store' : fillLinks(v)]));
}

interface FlowDef { key: string; status: 'draft' | 'active' | 'paused'; slug?: string; name?: string; description?: string; trigger_type?: string; trigger_config?: Json; nodes?: Node[]; runs?: number }
const FLOWS: FlowDef[] = [
  { key: 'link', slug: 'ig_link_drop', status: 'active', runs: 148 },
  { key: 'follow', slug: 'ig_follow_gate', status: 'active', runs: 96 },
  { key: 'reel', slug: 'ig_reel_product', status: 'active', runs: 73 },
  { key: 'giveaway', slug: 'ig_giveaway', status: 'paused', runs: 212 },
  { key: 'story-leads', slug: 'ig_story_leads', status: 'active', runs: 41 },
  { key: 'story-coupon', slug: 'ig_story_coupon', status: 'draft' },
  { key: 'mention', slug: 'ig_story_mention_thanks', status: 'active', runs: 27 },
  { key: 'live', slug: 'ig_live_offer', status: 'draft' },
  { key: 'default', status: 'active', name: 'Default reply', description: 'Answers a DM that starts nothing else.', trigger_type: 'default_reply',
    trigger_config: { frequency: 'once_per_24h' }, nodes: say('Thanks for writing in! Someone from the team will reply shortly. Meanwhile, type PRICE for our price list.'), runs: 64 },
  { key: 'keyword', status: 'active', name: 'Price enquiry', description: 'Replies to PRICE or COST in a DM.', trigger_type: 'keyword',
    trigger_config: { keywords: ['price', 'cost'], match_type: 'contains' }, nodes: say('Our kurtas start at ₹899 and sarees at ₹1,499. Want the full catalogue?'), runs: 58 },
  { key: 'ref', status: 'active', name: 'Summer sale link', description: 'Greets people who open a chat from the sale links.', trigger_type: 'ig_ref',
    trigger_config: { refs: ['summer-sale', 'bio-link', 'store-qr'] }, nodes: say('Welcome! The summer sale is live: flat 20% off till Sunday.'), runs: 35 },
  { key: 'starter-timings', status: 'active', name: 'Starter: store timings', trigger_type: 'manual', trigger_config: {},
    nodes: say('We are open 10 am to 9 pm, all days. Online orders ship within 24 hours.'), runs: 19 },
  { key: 'starter-shipping', status: 'active', name: 'Starter: shipping', trigger_type: 'manual', trigger_config: {},
    nodes: say('We ship across India in 2 to 4 days. Shipping is free above ₹999.'), runs: 12 },
  { key: 'starter-agent', status: 'active', name: 'Starter: talk to us', trigger_type: 'manual', trigger_config: {},
    nodes: say('Sure! A team member will join this chat in a few minutes.'), runs: 8 },
];
const COMMENT_FLOWS = ['link', 'follow', 'reel'];
const DM_FLOWS = ['story-leads', 'mention', 'default', 'keyword', 'ref', 'starter-timings'];

export async function seed(db: pg.Client, ctx: DemoCtx): Promise<void> {
  const at = (minutesAgo: number) => new Date(ctx.now.getTime() - minutesAgo * 60_000);
  const plus = (date: Date, minutes: number) => new Date(date.getTime() + minutes * 60_000);
  /** Deterministic digits for a key (Instagram ids are numeric strings), unique per workspace. */
  const digits = (key: string, prefix = '17') => prefix + BigInt(`0x${ctx.id(key).replace(/-/g, '').slice(0, 13)}`).toString().padStart(16, '0');
  const hex = (key: string) => ctx.id(key).replace(/-/g, '');
  /** A stable pseudo-random pick: true for about `percent` of the keys. */
  const chance = (key: string, percent: number) => parseInt(hex(key).slice(0, 6), 16) % 100 < percent;
  const flowId = (key: string) => ctx.id(`ig-flow-${key}`);
  const accounts = [ctx.id('ig-account-1'), ctx.id('ig-account-2')];
  const accountOfConversation = (c: number) => accounts[c % 3 === 0 ? 1 : 0];
  const conversationsOf = (account: string) => Array.from({ length: CONVERSATIONS }, (_, i) => i + 1).filter((c) => accountOfConversation(c) === account);

  // The channel is turned on (a connect path writes this row too).
  await db.query(`INSERT INTO workspace_channels(account_id,channel,enabled,enabled_at,updated_by_user_id) VALUES($1,'instagram',true,now(),$2) ON CONFLICT DO NOTHING`,
    [ctx.accountId, ctx.userId]);

  // ---- accounts. Re-running puts an account a health check marked invalid back to active.
  const iceBreakers = [{ question: 'What are your store timings?', flow_id: flowId('starter-timings') },
    { question: 'Do you ship to my city?', flow_id: flowId('starter-shipping') }, { question: 'Can I talk to someone?', flow_id: flowId('starter-agent') }];
  const menu = [{ type: 'postback', title: 'Store timings', flow_id: flowId('starter-timings') }, { type: 'postback', title: 'Shipping', flow_id: flowId('starter-shipping') },
    { type: 'web_url', title: 'Shop the collection', url: 'https://example.com/demo-store' }];
  for (const [i, [username, name]] of ([['demostore.in', 'Demo Store'], ['demostore.outlet', 'Demo Store Outlet']] as const).entries())
    await db.query(
      `INSERT INTO instagram_accounts(id,account_id,ig_user_id,username,name,access_token_enc,token_expires_at,token_refreshed_at,scopes,status,webhook_subscribed_at,
         last_webhook_at,connected_by_user_id,connected_at,profile_synced_at,ice_breakers,persistent_menu,persistent_menu_synced_at,connection_kind)
       VALUES($1,$2,$3,$4,$5,$6,now()+interval '55 days',now(),$7,'active',$8,$9,$10,$8,$9,$11,$12,$13,'instagram_login')
       ON CONFLICT (id) DO UPDATE SET status='active', access_token_enc=EXCLUDED.access_token_enc, token_expires_at=EXCLUDED.token_expires_at,
         token_refreshed_at=EXCLUDED.token_refreshed_at, last_error_code=NULL, disconnected_at=NULL`,
      [accounts[i], ctx.accountId, digits(`ig-user-${i + 1}`, '1784'), username, name, ctx.encrypt('demo-not-a-real-instagram-token'), SCOPES, at(60 * 24 * (40 - i * 12)),
        at(12 + i * 45), ctx.userId, i === 0 ? JSON.stringify(iceBreakers) : null, i === 0 ? JSON.stringify(menu) : null, i === 0 ? at(60 * 24 * 3) : null]);

  // ---- flows: Instagram templates plus a few simple ones; live ones get their published version.
  await db.query(`INSERT INTO flow_folders(id,account_id,channel,name,created_by) VALUES($1,$2,'instagram','Comment campaigns',$3) ON CONFLICT DO NOTHING`,
    [ctx.id('ig-folder-1'), ctx.accountId, ctx.userId]);
  const folder = (await db.query(`SELECT 1 FROM flow_folders WHERE account_id=$1 AND id=$2`, [ctx.accountId, ctx.id('ig-folder-1')])).rowCount ? ctx.id('ig-folder-1') : null;
  for (const [i, def] of FLOWS.entries()) {
    const template = def.slug ? getFlowTemplate(def.slug) : null;
    if (def.slug && !template) throw new Error(`flow template ${def.slug} is missing`);
    const nodes = fillLinks(template ? template.nodes : def.nodes) as Node[];
    const triggerType = template ? template.trigger_type : def.trigger_type!;
    const triggerConfig = JSON.stringify(template ? template.trigger_config : def.trigger_config);
    const entry = template ? template.entry_node_id : 'start';
    const created = at(60 * 24 * (34 - i * 2));
    const inserted = await db.query(
      `INSERT INTO flows(id,account_id,user_id,name,description,status,trigger_type,trigger_config,entry_node_id,channel_scope,execution_count,last_executed_at,created_at,folder_id)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,'instagram',$10,$11,$12,$13) ON CONFLICT DO NOTHING`,
      [flowId(def.key), ctx.accountId, ctx.userId, template ? template.name : def.name, (template ? template.description : def.description) ?? null, def.status, triggerType,
        triggerConfig, entry, def.runs ?? 0, def.runs ? at(40 + i * 95) : null, created, COMMENT_FLOWS.includes(def.key) || def.key === 'giveaway' ? folder : null]);
    if (!inserted.rowCount) continue;
    for (const node of nodes)
      await db.query(`INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES($1,$2,$3,$4,$5::jsonb) ON CONFLICT DO NOTHING`,
        [ctx.accountId, flowId(def.key), node.node_key, node.node_type, JSON.stringify(node.config)]);
    if (def.status === 'draft') continue;
    await db.query(
      `INSERT INTO flow_versions(id,account_id,flow_id,version,trigger_type,trigger_config,extra_triggers,entry_node_id,fallback_policy,channel_scope,nodes,published_by,published_at)
       VALUES($1,$2,$3,1,$4,$5::jsonb,'[]'::jsonb,$6,$7::jsonb,'instagram',$8::jsonb,$9,$10) ON CONFLICT DO NOTHING`,
      [ctx.id(`ig-flow-version-${def.key}`), ctx.accountId, flowId(def.key), triggerType, triggerConfig, entry, JSON.stringify(FALLBACK),
        JSON.stringify(nodes.map((n) => ({ ...n, position_x: 0, position_y: 0 }))), ctx.userId, plus(created, 30)]);
    await db.query(`UPDATE flows SET published_version_id=$3 WHERE account_id=$1 AND id=$2 AND published_version_id IS NULL`,
      [ctx.accountId, flowId(def.key), ctx.id(`ig-flow-version-${def.key}`)]);
  }
  const version = (key: string) => (FLOWS.find((f) => f.key === key)!.status === 'draft' ? null : ctx.id(`ig-flow-version-${key}`));

  // ---- contacts and their Instagram identities (a new Instagram person is always a phone-less contact).
  const contact = (n: number) => ctx.id(`ig-contact-${n}`);
  const igsid = (n: number) => digits(`ig-sender-${n}`, '10');
  for (const [i, [name, username]] of PEOPLE.entries()) {
    const n = i + 1;
    const account = n <= CONVERSATIONS ? accountOfConversation(n) : accounts[0];
    const seen = at(60 * 24 * ((n * 5) % 29) + n * 37 + 2400);
    await db.query(`INSERT INTO contacts(id,account_id,user_id,phone,name,city,created_at,instagram_opted_out_at) VALUES($1,$2,$3,'',$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
      [contact(n), ctx.accountId, ctx.userId, name, ['Mumbai', 'Delhi', 'Bengaluru', 'Pune', 'Jaipur'][n % 5], seen, n === 14 ? at(60 * 30) : null]);
    await db.query(
      `INSERT INTO contact_channel_identities(id,account_id,contact_id,channel,instagram_account_id,external_id,username,display_name,created_at,follows_business,business_follows,
         is_verified,ig_follower_count,profile_checked_at,last_ref,last_ref_at)
       VALUES($1,$2,$3,'instagram',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) ON CONFLICT DO NOTHING`,
      [ctx.id(`ig-identity-${n}`), ctx.accountId, contact(n), account, igsid(n), username, name, seen, n % 4 !== 0, n % 6 === 0, n === 5, 180 + ((n * 7919) % 48000), at(90 + n),
        n % 8 === 0 ? 'summer-sale' : n % 9 === 0 ? 'bio-link' : null, n % 8 === 0 || n % 9 === 0 ? at(n * 200) : null]);
  }

  // ---- DM conversations. The first ten are inside the 24-hour reply window, the rest are older.
  const lastAt = (c: number) => (c <= 10 ? c * 41 : (c - 9) * 1500);
  for (let c = 1; c <= CONVERSATIONS; c++) {
    const thread = THREADS[(c - 1) % THREADS.length];
    const tail = thread[thread.length - 1];
    const last = lastAt(c);
    const closed = c % 7 === 0;
    const inserted = await db.query(
      `INSERT INTO conversations(id,account_id,user_id,contact_id,channel,instagram_account_id,status,last_message_text,last_message_at,unread_count,assigned_agent_id,created_at,lifecycle_state)
       VALUES($1,$2,$3,$4,'instagram',$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING`,
      [ctx.id(`ig-conv-${c}`), ctx.accountId, ctx.userId, contact(c), accountOfConversation(c), closed ? 'closed' : 'open', tail[2] ?? `[${tail[1]}]`, at(last),
        tail[0] === 'customer' && !closed ? 1 + (c % 2) : 0, c % 4 === 0 ? ctx.userId : null, at(last + 900), closed ? 'resolved' : 'requesting']);
    if (!inserted.rowCount) continue;
    for (const [j, [sender, type, text, ig, media, reply]] of thread.entries())
      await db.query(
        `INSERT INTO messages(id,account_id,conversation_id,sender_type,sender_id,content_type,content_text,media_url,status,message_id,created_at,interactive_reply_id,interactive_payload)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb) ON CONFLICT DO NOTHING`,
        [ctx.id(`ig-msg-${c}-${j}`), ctx.accountId, ctx.id(`ig-conv-${c}`), sender, sender === 'agent' ? ctx.userId : null, type, text, media ?? null,
          sender === 'customer' ? 'delivered' : j % 2 ? 'read' : 'delivered', `mid.demo.${c}.${j}`, at(last + (thread.length - 1 - j) * 3), reply ?? null,
          JSON.stringify({ ig: ig ?? null })]);
  }

  // ---- flow runs. All of them have ended, so nothing waits on a timer.
  const run = async (id: string, flowKey: string, c: number, started: Date, vars: Json = {}) => {
    const done = await db.query(
      `INSERT INTO flow_runs(id,account_id,flow_id,user_id,contact_id,conversation_id,status,current_node_key,vars,started_at,last_advanced_at,ended_at,end_reason,flow_version_id)
       VALUES($1,$2,$3,$4,$5,$6,'completed','end',$7::jsonb,$8,$9,$9,'completed',$10) ON CONFLICT DO NOTHING`,
      [id, ctx.accountId, flowId(flowKey), ctx.userId, contact(c), ctx.id(`ig-conv-${c}`), JSON.stringify(vars), started, plus(started, 4), version(flowKey)]);
    if (!done.rowCount) return;
    for (const [j, type] of ['started', 'message_sent', 'completed'].entries())
      await db.query(`INSERT INTO flow_run_events(id,account_id,flow_run_id,event_type,node_key,payload,created_at) VALUES($1,$2,$3,$4,$5,'{}'::jsonb,$6) ON CONFLICT DO NOTHING`,
        [ctx.id(`${id}-event-${j}`), ctx.accountId, id, type, j === 2 ? 'end' : 'start', plus(started, j * 2)]);
  };
  for (let k = 0; k < 18; k++) await run(ctx.id(`ig-run-dm-${k}`), DM_FLOWS[k % DM_FLOWS.length], 1 + (k % CONVERSATIONS), at(55 + k * 530));

  // ---- comments. No comment text is stored anywhere; a comment is its ids and what happened next.
  for (const [i, [keywords, text, media]] of ([[['price', 'cost'], 'Thanks for asking! We have sent the price list to your DMs.', null],
    [['size', 'sizes'], 'Sizes S to XXL are available. Check your DMs for the size chart.', MEDIA[1]]] as [string[], string, string | null][]).entries())
    await db.query(
      `INSERT INTO instagram_comment_rules(id,account_id,instagram_account_id,media_id,keywords,reply_text,active,created_by_user_id,created_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`,
      [ctx.id(`ig-rule-${i + 1}`), ctx.accountId, accounts[1], media, keywords, text, i === 0, ctx.userId, at(60 * 24 * 20)]);

  const unanswered: string[] = [];
  for (let k = 0; k < 64; k++) {
    const account = accounts[k % 4 === 3 ? 1 : 0];
    const received = at(30 + k * 660);
    const kind = k % 8 <= 4 ? 'flow' : k % 8 === 5 ? (account === accounts[1] ? 'rule' : 'none') : k % 8 === 6 ? 'none' : 'no_rule';
    const flowKey = COMMENT_FLOWS[k % COMMENT_FLOWS.length];
    const own = conversationsOf(account);
    const c = own[k % own.length];
    const eventId = ctx.id(`ig-comment-${k}`);
    const status = kind === 'flow' ? (k % 10 === 9 ? 'rejected' : k % 10 === 8 ? 'expired' : 'sent') : kind === 'rule' ? 'sent' : kind;
    const sent = status === 'sent';
    const opted = sent && kind === 'flow' && chance(`opt-${k}`, 62);
    const clicked = opted && flowKey !== 'follow' && chance(`click-${k}`, 60);
    const lead = opted && chance(`lead-${k}`, 38);
    const followed = opted && flowKey === 'follow' && chance(`follow-${k}`, 65);
    if (kind === 'flow') await run(ctx.id(`ig-run-comment-${k}`), flowKey, c, received, lead ? { email: 'lead@example.com' } : {});
    const inserted = await db.query(
      `INSERT INTO instagram_comment_events(id,account_id,instagram_account_id,comment_id,media_id,from_igsid,rule_id,received_at,private_reply_status,private_reply_at,created_at,
         flow_run_id,public_reply_id,opted_in_at,link_clicked_at,lead_captured_at,followed_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$8,$11,$12,$13,$14,$15,$16) ON CONFLICT DO NOTHING`,
      [eventId, ctx.accountId, account, digits(`ig-comment-id-${k}`, '18'), k % 13 === 12 ? null : MEDIA[(k * 3 + (k % 5)) % MEDIA.length],
        kind === 'flow' ? igsid(c) : digits(`ig-commenter-${k}`, '10'), kind === 'rule' ? ctx.id('ig-rule-1') : null, received, status, sent ? plus(received, 1) : null,
        kind === 'flow' ? ctx.id(`ig-run-comment-${k}`) : null, sent ? digits(`ig-public-reply-${k}`, '18') : null, opted ? plus(received, 6) : null,
        clicked ? plus(received, 9) : null, lead ? plus(received, 12) : null, followed ? plus(received, 15) : null]);
    if (kind === 'none') unanswered.push(eventId);
    if (!inserted.rowCount || kind !== 'flow' || !opted) continue;
    if (flowKey !== 'follow')
      await db.query(
        `INSERT INTO flow_tracked_links(id,account_id,token,flow_id,flow_run_id,node_key,slot,contact_id,conversation_id,url,created_at,first_clicked_at,click_count)
         VALUES($1,$2,$3,$4,$5,$6,'button:0',$7,$8,'https://example.com/demo-store',$9,$10,$11) ON CONFLICT DO NOTHING`,
        [ctx.id(`ig-link-${k}`), ctx.accountId, hex(`ig-link-token-${k}`), flowId(flowKey), ctx.id(`ig-run-comment-${k}`), flowKey === 'reel' ? 'product' : 'link', contact(c),
          ctx.id(`ig-conv-${c}`), plus(received, 7), clicked ? plus(received, 9) : null, clicked ? 1 + (k % 3) : 0]);
    // Insights › Revenue: a paid payment link that a flow run created in an Instagram conversation.
    if (clicked && chance(`paid-${k}`, 55))
      await db.query(
        `INSERT INTO payment_links(id,account_id,provider,provider_link_id,reference_id,short_url,amount_minor,currency,description,contact_id,conversation_id,flow_run_id,node_key,
           status,paid_at,last_event_at,created_by,created_at)
         VALUES($1,$2,'razorpay',$3,$4,$5,$6,'INR','Instagram order',$7,$8,$9,'pay','paid',$10,$10,$11,$12) ON CONFLICT DO NOTHING`,
        [ctx.id(`ig-pay-${k}`), ctx.accountId, `plink_demo_${hex(`ig-pay-${k}`).slice(0, 14)}`, `igdemo_${hex(`ig-pay-ref-${k}`).slice(0, 24)}`, `https://example.com/pay/${k}`,
          (899 + (k % 6) * 400) * 100, contact(c), ctx.id(`ig-conv-${c}`), ctx.id(`ig-run-comment-${k}`), plus(received, 45), ctx.userId, plus(received, 10)]);
  }

  // ---- AI comment drafts. A row starts pending (the table's guard); decided ones are then moved on
  // the same way the app does it. None is left 'approved', the one state a worker would post from.
  const drafts: [string, string, string, string][] = [
    ['pending', 'positive', 'praise', 'Thank you so much! We are glad you love it. 💛'],
    ['pending', 'neutral', 'question', 'Yes, it comes in S to XXL. The size chart is in our highlights.'],
    ['pending', 'negative', 'complaint', 'We are sorry about the delay. Please DM us your order number and we will sort it out today.'],
    ['rejected', 'neutral', 'spam', 'Thanks for your comment!'],
    ['sent', 'positive', 'purchase_intent', 'It is ₹1,299 and in stock. We have sent you the link in a DM.'],
    ['sent', 'positive', 'praise', 'That means a lot, thank you! 🙏'],
  ];
  for (const [i, [status, sentiment, intent, reply]] of drafts.entries()) {
    const eventId = unanswered[i];
    if (!eventId) break;
    const id = ctx.id(`ig-ai-comment-${i}`);
    const inserted = await db.query(
      `INSERT INTO instagram_ai_comment_queue(id,account_id,instagram_account_id,comment_event_id,comment_id,media_id,sentiment,intent,reply_text,status,created_at)
       SELECT $1,e.account_id,e.instagram_account_id,e.id,e.comment_id,e.media_id,$4,$5,$6,'pending',e.received_at + interval '2 minutes'
       FROM instagram_comment_events e WHERE e.account_id=$2 AND e.id=$3 ON CONFLICT DO NOTHING`,
      [id, ctx.accountId, eventId, sentiment, intent, reply]);
    if (!inserted.rowCount || status === 'pending') continue;
    const decide = (to: string, replyId: string | null) => db.query(
      `UPDATE instagram_ai_comment_queue SET status=$3, decided_by=$4, decided_at=created_at + interval '20 minutes', public_reply_id=COALESCE($5, public_reply_id)
       WHERE account_id=$1 AND id=$2`, [ctx.accountId, id, to, ctx.userId, replyId]);
    if (status === 'rejected') await decide('rejected', null);
    else { await decide('approved', null); await decide('sent', digits(`ig-ai-reply-${i}`, '18')); }
  }

  // ---- conversions (Insights › Conversions), logged by flow runs.
  const TYPES = ['Instagram lead', 'Instagram purchase', 'Catalogue opened'];
  for (const [i, name] of TYPES.entries())
    await db.query(`INSERT INTO conversion_event_types(id,account_id,name,created_at) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [ctx.id(`ig-conversion-type-${i}`), ctx.accountId, name, at(60 * 24 * 30)]);
  const types = (await db.query(`SELECT id::text AS id FROM conversion_event_types WHERE account_id=$1 AND id = ANY($2::uuid[])`,
    [ctx.accountId, TYPES.map((_, i) => ctx.id(`ig-conversion-type-${i}`))])).rows.map((r: { id: string }) => r.id);
  for (let k = 0; k < 64 && types.length; k++) {
    if (k % 8 > 4 || !chance(`conversion-${k}`, 55)) continue;
    const account = accounts[k % 4 === 3 ? 1 : 0];
    const own = conversationsOf(account);
    await db.query(
      `INSERT INTO conversion_event_log(id,account_id,event_type_id,contact_id,flow_id,flow_run_id,node_key,channel,occurred_at)
       SELECT $1,$2,$3,$4,$5,r.id,'convert','instagram',$7 FROM flow_runs r WHERE r.account_id=$2 AND r.id=$6 ON CONFLICT DO NOTHING`,
      [ctx.id(`ig-conversion-${k}`), ctx.accountId, types[k % types.length], contact(own[k % own.length]), flowId(COMMENT_FLOWS[k % COMMENT_FLOWS.length]),
        ctx.id(`ig-run-comment-${k}`), at(18 + k * 660)]);
  }

  // ---- automations in the Instagram section, with a few past runs each.
  const AUTOMATIONS: [string, string, string, Json, boolean, [string, Json][]][] = [
    ['Welcome first-time DMs', 'Greets someone the first time they write on Instagram.', 'first_inbound_message', {}, true,
      [['send_message', { text: 'Hi! Thanks for reaching out to Demo Store. How can we help today?' }], ['add_tag', { tag_id: ctx.id('tag-2') }]]],
    ['Price keyword reply', 'Answers PRICE, COST or RATE in a DM.', 'keyword_match', { keywords: ['price', 'cost', 'rate'], match_type: 'contains' }, true,
      [['send_message', { text: 'Our kurtas start at ₹899 and sarees at ₹1,499. Reply CATALOGUE for the full list.' }]]],
    ['Route wholesale enquiries', 'Tags bulk buyers and assigns the chat.', 'keyword_match', { keywords: ['wholesale', 'bulk'], match_type: 'word' }, true,
      [['add_tag', { tag_id: ctx.id('tag-4') }], ['assign_conversation', { mode: 'specific', agent_id: ctx.userId }],
        ['send_message', { text: 'Thanks! Our wholesale team will share the price slab with you shortly.' }]]],
    ['Thank every new message', 'Paused while the default reply flow covers this.', 'new_message_received', {}, false,
      [['send_message', { text: 'Thanks for your message! We will get back to you soon.' }]]],
  ];
  for (const [i, [name, description, trigger, config, active, steps]] of AUTOMATIONS.entries()) {
    const id = ctx.id(`ig-automation-${i + 1}`);
    const runs = active ? 9 - i * 2 : 0;
    await db.query(
      `INSERT INTO automations(id,account_id,user_id,name,description,trigger_type,trigger_config,is_active,execution_count,last_executed_at,created_at,channel)
       VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,'instagram') ON CONFLICT DO NOTHING`,
      [id, ctx.accountId, ctx.userId, name, description, trigger, JSON.stringify(config), active, runs * 14, runs ? at(70 + i * 190) : null, at(60 * 24 * (28 - i * 3))]);
    for (const [p, [type, stepConfig]] of steps.entries())
      await db.query(`INSERT INTO automation_steps(id,account_id,automation_id,step_type,step_config,position) VALUES($1,$2,$3,$4,$5::jsonb,$6) ON CONFLICT DO NOTHING`,
        [ctx.id(`ig-automation-${i + 1}-step-${p}`), ctx.accountId, id, type, JSON.stringify(stepConfig), p]);
    for (let r = 0; r < runs; r++) {
      const failed = r === 3;
      await db.query(
        `INSERT INTO automation_logs(id,account_id,automation_id,user_id,contact_id,trigger_event,steps_executed,status,error_message,created_at)
         VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10) ON CONFLICT DO NOTHING`,
        [ctx.id(`ig-automation-${i + 1}-log-${r}`), ctx.accountId, id, ctx.userId, contact(1 + ((i * 5 + r * 3) % CONVERSATIONS)), trigger,
          JSON.stringify(steps.map(([type], p) => ({ step_id: ctx.id(`ig-automation-${i + 1}-step-${p}`), step_type: type,
            status: failed && p === steps.length - 1 ? 'failed' : 'success', ...(failed && p === steps.length - 1 ? { detail: 'The 24-hour reply window had closed.' } : {}) }))),
          failed ? (steps.length > 1 ? 'partial' : 'failed') : 'success', failed ? 'The 24-hour reply window had closed.' : null, at(70 + i * 190 + r * 410)]);
    }
  }

  // ---- a sequence. Every subscription has ended, so no send is ever due.
  const sequence = ctx.id('ig-sequence-1');
  await db.query(`INSERT INTO sequences(id,account_id,channel,name,status,created_by,created_at,exit_on_reply) VALUES($1,$2,'instagram','Instagram welcome series','active',$3,$4,true) ON CONFLICT DO NOTHING`,
    [sequence, ctx.accountId, ctx.userId, at(60 * 24 * 21)]);
  for (const [p, [amount, unit, key]] of ([[10, 'minutes', 'starter-shipping'], [1, 'days', 'keyword'], [3, 'days', 'ref']] as const).entries())
    await db.query(`INSERT INTO sequence_messages(id,account_id,sequence_id,position,delay_amount,delay_unit,flow_id) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (id) DO NOTHING`,
      [ctx.id(`ig-sequence-1-message-${p}`), ctx.accountId, sequence, p, amount, unit, flowId(key)]);
  for (let s = 1; s <= 8; s++) {
    const replied = s % 4 === 0;
    await db.query(
      `INSERT INTO sequence_subscriptions(id,account_id,sequence_id,contact_id,subscribed_at,next_position,next_due_at,status,ended_at,exit_reason)
       VALUES($1,$2,$3,$4,$5,$6,NULL,$7,$8,$9) ON CONFLICT DO NOTHING`,
      [ctx.id(`ig-sequence-1-subscription-${s}`), ctx.accountId, sequence, contact(s), at(60 * 24 * (6 + s)), replied ? 1 : 3, replied ? 'unsubscribed' : 'completed',
        at(60 * 24 * (2 + s)), replied ? 'replied' : null]);
  }

  // ---- custom opt-out / opt-in words and saved messages for the inbox composer.
  await db.query(
    `INSERT INTO instagram_consent_settings(account_id,opt_out_keywords,opt_in_keywords,opt_out_reply,opt_in_reply,updated_by)
     VALUES($1,$2,$3,'You will not get automated messages from us any more. Reply START DM to turn them back on.','Welcome back! You will hear from us again.',$4) ON CONFLICT DO NOTHING`,
    [ctx.accountId, ['stop dm', 'no more messages'], ['start dm'], ctx.userId]);
  const link = (title: string, url: string) => ({ type: 'web_url', title, url });
  const SAVED: [string, string, Json][] = [
    ['Festive collection', 'cards', { cards: [
      { title: 'Festive kurtas', subtitle: 'From ₹899', imageUrl: pic('card-kurta'), buttons: [link('Shop kurtas', 'https://example.com/kurtas')] },
      { title: 'Silk sarees', subtitle: 'From ₹1,499', imageUrl: pic('card-saree'), buttons: [link('Shop sarees', 'https://example.com/sarees')] }] }],
    ['Order help', 'button', { text: 'Need help with an order? Pick an option below.', buttons: [link('Track my order', 'https://example.com/track'), link('Return policy', 'https://example.com/returns')] }],
  ];
  for (const [i, [name, kind, payload]] of SAVED.entries())
    await db.query(`INSERT INTO instagram_message_templates(id,account_id,name,kind,payload,created_by) VALUES($1,$2,$3,$4,$5::jsonb,$6) ON CONFLICT DO NOTHING`,
      [ctx.id(`ig-saved-message-${i + 1}`), ctx.accountId, name, kind, JSON.stringify(payload), ctx.userId]);
}
