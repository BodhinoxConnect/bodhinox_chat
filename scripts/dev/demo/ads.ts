// Demo data, ads: a connected Meta login (dummy token), two linked ad accounts, the cached campaign
// tree with 90 days of insights, reach, platform split, changes, ads created here, audiences, lead
// forms and leads, conversions sent to Meta, rules, saved setups and click-to-WhatsApp referrals.
//
// Stored rows only. No job is queued and nothing is left in a 'queued' state, so no worker has
// anything to send to Meta; the token is a dummy that Meta would refuse anyway.
// The Ads page also needs these on the server (dummy values): META_ADS_ENABLED=true,
// META_ADS_MANAGE_ENABLED=true, META_APP_ID, META_ADS_LOGIN_CONFIG_ID and an app secret.
import crypto from 'node:crypto';
import type pg from 'pg';
import type { DemoCtx } from '../seed-demo';

const DAY_MS = 86_400_000;
const SCOPES = ['ads_read', 'ads_management', 'business_management', 'leads_retrieval', 'pages_manage_metadata',
  'pages_read_engagement', 'pages_manage_ads', 'pages_show_list', 'whatsapp_business_manage_events'];

type Kind = 'whatsapp' | 'lead' | 'website' | 'instagram' | 'sales';
interface AdDef { key: string; name: string; title: string; body: string; cta: string; status?: string; feedback?: string; weight: number }
interface AdsetDef { key: string; name: string; budget: number; ads: AdDef[] }
interface CampaignDef {
  key: string; account: 0 | 1; name: string; objective: string; kind: Kind; status: 'ACTIVE' | 'PAUSED';
  /** Days ago the campaign started and (paused ones) stopped delivering. */
  from: number; until: number; adsets: AdsetDef[];
}

const KIND: Record<Kind, { destination: string; goal: string; cpm: number; ctr: number; platforms: [string, number][] }> = {
  whatsapp: { destination: 'WHATSAPP', goal: 'CONVERSATIONS', cpm: 118, ctr: 0.021, platforms: [['facebook', 0.46], ['instagram', 0.42], ['audience_network', 0.12]] },
  lead: { destination: 'ON_AD', goal: 'LEAD_GENERATION', cpm: 164, ctr: 0.016, platforms: [['facebook', 0.7], ['instagram', 0.3]] },
  website: { destination: 'WEBSITE', goal: 'LINK_CLICKS', cpm: 92, ctr: 0.027, platforms: [['facebook', 0.4], ['instagram', 0.35], ['audience_network', 0.15], ['messenger', 0.1]] },
  instagram: { destination: 'INSTAGRAM_DIRECT', goal: 'CONVERSATIONS', cpm: 131, ctr: 0.019, platforms: [['instagram', 0.92], ['threads', 0.08]] },
  sales: { destination: 'WEBSITE', goal: 'OFFSITE_CONVERSIONS', cpm: 210, ctr: 0.014, platforms: [['facebook', 0.55], ['instagram', 0.45]] },
};

const CAMPAIGNS: CampaignDef[] = [
  { key: 'c1', account: 0, name: 'Festive sale · Click to WhatsApp', objective: 'OUTCOME_ENGAGEMENT', kind: 'whatsapp', status: 'ACTIVE', from: 89, until: 0, adsets: [
    { key: 's1', name: 'Metros · 25-44', budget: 150000, ads: [
      { key: 'a1', name: 'Kurta carousel · Chat to order', title: 'Festive kurtas from ₹899', body: 'New festive collection is here. Message us on WhatsApp to order in two minutes.', cta: 'WHATSAPP_MESSAGE', weight: 1.3 },
      { key: 'a2', name: 'Free delivery video', title: 'Free delivery this week', body: 'Order on WhatsApp and get free delivery across India till Sunday.', cta: 'WHATSAPP_MESSAGE', weight: 0.9 }] },
    { key: 's2', name: 'Tier-2 cities · 18-34', budget: 90000, ads: [
      { key: 'a3', name: 'COD available · Hindi', title: 'Cash on delivery available', body: 'Pay when it arrives. Chat with us to pick your size.', cta: 'WHATSAPP_MESSAGE', weight: 1 },
      { key: 'a4', name: 'Customer review reel', title: 'Loved by 20,000 customers', body: 'See why customers keep coming back. Ask us anything on WhatsApp.', cta: 'WHATSAPP_MESSAGE', weight: 0.6 }] }] },
  { key: 'c2', account: 0, name: 'Bulk orders · Lead form', objective: 'OUTCOME_LEADS', kind: 'lead', status: 'ACTIVE', from: 60, until: 0, adsets: [
    { key: 's3', name: 'Retailers and boutiques · India', budget: 120000, ads: [
      { key: 'a5', name: 'Wholesale price list', title: 'Get the wholesale price list', body: 'Stock our best sellers. 12% off above 50 pieces. Fill the form and we call you back.', cta: 'SIGN_UP', weight: 1.1 },
      { key: 'a6', name: 'Become a reseller', title: 'Become a reseller', body: 'Start with a small order and grow with us.', cta: 'GET_QUOTE', weight: 0.7 }] }] },
  { key: 'c3', account: 0, name: 'New arrivals · Website traffic', objective: 'OUTCOME_TRAFFIC', kind: 'website', status: 'PAUSED', from: 75, until: 21, adsets: [
    { key: 's4', name: 'Lookalike 1% · Repeat buyers', budget: 80000, ads: [
      { key: 'a7', name: 'New arrivals banner', title: 'New arrivals just dropped', body: 'Fresh styles every Friday. Shop the latest collection.', cta: 'SHOP_NOW', weight: 1 },
      { key: 'a8', name: 'Shoes collection', title: 'Comfort that lasts all day', body: 'Explore the new shoe range with easy returns.', cta: 'LEARN_MORE', weight: 0.8 }] }] },
  { key: 'c4', account: 0, name: 'Kurta collection · Instagram DM', objective: 'OUTCOME_ENGAGEMENT', kind: 'instagram', status: 'ACTIVE', from: 30, until: 0, adsets: [
    { key: 's5', name: 'Women 21-40 · Fashion interest', budget: 70000, ads: [
      { key: 'a9', name: 'Reel · Styling tips', title: 'DM us for the size guide', body: 'Three ways to style one kurta. Send us a message for sizes and colours.', cta: 'INSTAGRAM_MESSAGE', weight: 1.2 },
      { key: 'a10', name: 'Story · Limited stock', title: 'Only a few left', body: 'Guaranteed lowest price ever, 100% results!', cta: 'INSTAGRAM_MESSAGE', status: 'DISAPPROVED', weight: 0,
        feedback: 'This ad makes claims that cannot be verified. Edit the text and submit it again.' }] }] },
  { key: 'c5', account: 1, name: 'Wholesale catalogue · Sales', objective: 'OUTCOME_SALES', kind: 'sales', status: 'ACTIVE', from: 45, until: 0, adsets: [
    { key: 's6', name: 'Business owners · South India', budget: 200000, ads: [
      { key: 'a11', name: 'Catalogue · Best sellers', title: 'Best sellers at wholesale rates', body: 'Order from our catalogue and pay online. Ships in 48 hours.', cta: 'SHOP_NOW', weight: 1 },
      { key: 'a12', name: 'Catalogue · New season', title: 'New season stock is live', body: 'Be the first to stock the new season. In review at Meta.', cta: 'SHOP_NOW', status: 'PENDING_REVIEW', weight: 0 }] }] },
];

const FORMS = [
  { key: 'f1', name: 'Wholesale price list request', questions: [['full_name', 'Full name', 'FULL_NAME'], ['phone_number', 'Phone number', 'PHONE'], ['email', 'Email', 'EMAIL'], ['city', 'City', 'CITY']] },
  { key: 'f2', name: 'Reseller enquiry', questions: [['full_name', 'Full name', 'FULL_NAME'], ['phone_number', 'Phone number', 'PHONE'], ['company_name', 'Shop name', 'COMPANY_NAME'], ['monthly_order_size', 'How many pieces a month?', 'CUSTOM']] },
];

export async function seed(db: pg.Client, ctx: DemoCtx): Promise<void> {
  /** A stable 15-digit Meta-style id for a key (unique to this workspace). */
  const metaId = (key: string) => String(100_000_000_000_000 + (parseInt(ctx.id(`ads-${key}`).replace(/-/g, '').slice(0, 12), 16) % 900_000_000_000_000));
  /** A stable number in [0, 1) for a key. */
  const noise = (key: string) => parseInt(crypto.createHash('md5').update(key).digest('hex').slice(0, 8), 16) / 0x1_0000_0000;
  const at = (minutesAgo: number) => new Date(ctx.now.getTime() - minutesAgo * 60_000);
  const isoDay = (daysAgo: number) => new Date(Date.UTC(ctx.now.getUTCFullYear(), ctx.now.getUTCMonth(), ctx.now.getUTCDate()) - daysAgo * DAY_MS).toISOString().slice(0, 10);
  const image = (key: string) => `https://picsum.photos/seed/bodhinox-${key}/600/600`;
  const insert = (table: string, columns: string, types: string, rows: unknown[]) => rows.length
    ? db.query(`INSERT INTO ${table}(${columns}) SELECT ${columns} FROM jsonb_to_recordset($1::jsonb) AS t(${types}) ON CONFLICT DO NOTHING`, [JSON.stringify(rows)])
    : Promise.resolve();
  const a = ctx.accountId;

  // --- The connection (one live row per workspace) and its linked ad accounts -----------------------
  const accounts = [{ id: metaId('account-1'), name: 'Demo Store · Main ads' }, { id: metaId('account-2'), name: 'Demo Store · Wholesale' }];
  const pageId = metaId('page');
  const businessId = metaId('business');
  const token = ctx.encrypt('demo-not-a-real-token');
  await db.query(
    `INSERT INTO meta_ad_connections(id,account_id,connected_by,status,business_id,ad_account_id,ad_account_name,ad_account_currency,page_id,page_name,
       user_token_enc,page_token_enc,token_expires_at,scopes,page_subscribed_at,capi_enabled,capi_dataset_id,capi_whatsapp_config_id,capi_waba_id,
       capi_auto_purchase,capi_auto_lead,capi_deal_events,insights_synced_at,leads_synced_at,objects_synced_at,connected_at,max_daily_budget_minor)
     VALUES($1,$2,$3,'active',$4,$5,$6,'INR',$7,'Demo Store',$8,$8,$9,$10::text[],$11,true,$12,$13,$14,false,false,false,$15,$16,$15,$11,500000)
     ON CONFLICT DO NOTHING`,
    [ctx.id('ads-connection'), a, ctx.userId, businessId, accounts[0].id, accounts[0].name, pageId, token, at(-55 * 1440), SCOPES, at(45 * 1440),
      metaId('dataset'), ctx.numberId, metaId('waba'), at(20), at(6)]);
  const live = await db.query(`SELECT id::text AS id, status FROM meta_ad_connections WHERE account_id=$1 AND status<>'disconnected' LIMIT 1`, [a]);
  if (!live.rows[0]) throw new Error('no live Meta ads connection could be seeded');
  // A connection made by hand in the app is kept as it is; the demo rows hang off it.
  const conn = (live.rows[0] as { id: string }).id;
  for (const [i, acc] of accounts.entries())
    await db.query(
      `INSERT INTO meta_ad_accounts(account_id,connection_id,ad_account_id,name,currency,business_id,is_primary,added_by,added_at,insights_synced_at)
       VALUES($1,$2,$3,$4,'INR',$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`,
      [a, conn, acc.id, acc.name, businessId, i === 0, ctx.userId, at((45 - i * 20) * 1440), at(20)]);

  // --- The campaign tree and its daily insights (ads summed up into ad sets and campaigns) ----------
  type Totals = { spend: number; impressions: number; clicks: number; link_clicks: number; conversations_started: number; leads: number; purchases: number };
  const zero = (): Totals => ({ spend: 0, impressions: 0, clicks: 0, link_clicks: 0, conversations_started: 0, leads: 0, purchases: 0 });
  const add = (into: Totals, t: Totals) => { for (const k of Object.keys(into) as (keyof Totals)[]) into[k] += t[k]; };
  const objects: unknown[] = [];
  const insights: unknown[] = [];
  const platforms: unknown[] = [];
  const reach: unknown[] = [];
  const windowTotals = new Map<string, { level: string; account: string; byPreset: Record<string, number> }>();
  const PRESETS: [string, number][] = [['last_7d', 7], ['last_30d', 30], ['last_90d', 90]];
  const note = (level: string, id: string, account: string, daysAgo: number, impressions: number) => {
    const row = windowTotals.get(`${level}:${id}`) ?? { level, account, byPreset: { last_7d: 0, last_30d: 0, last_90d: 0 } };
    for (const [preset, days] of PRESETS) if (daysAgo >= 1 && daysAgo <= days) row.byPreset[preset] += impressions;
    windowTotals.set(`${level}:${id}`, row);
  };
  const adIds: Record<string, string> = {};
  const adNames: Record<string, string> = {};
  const campaignOf: Record<string, CampaignDef> = {};
  const round2 = (v: number) => Math.round(v * 100) / 100;

  for (const c of CAMPAIGNS) {
    const account = accounts[c.account].id;
    const cid = metaId(c.key);
    const kind = KIND[c.kind];
    const base = { account_id: a, connection_id: conn, ad_account_id: account };
    objects.push({ ...base, level: 'campaign', object_id: cid, campaign_id: cid, adset_id: null, name: c.name, status: c.status, effective_status: c.status,
      objective: c.objective, start_time: at(c.from * 1440), synced_at: at(20) });
    const campaignDays = new Map<number, Totals>();
    for (const s of c.adsets) {
      const sid = metaId(s.key);
      objects.push({ ...base, level: 'adset', object_id: sid, campaign_id: cid, adset_id: sid, name: s.name, status: 'ACTIVE',
        effective_status: c.status === 'PAUSED' ? 'CAMPAIGN_PAUSED' : 'ACTIVE', objective: c.objective, daily_budget_minor: s.budget,
        start_time: at(c.from * 1440), end_time: s.key === 's5' ? at(-21 * 1440) : null, destination_type: kind.destination,
        optimization_goal: kind.goal, synced_at: at(20) });
      const adsetDays = new Map<number, Totals>();
      for (const ad of s.ads) {
        const id = metaId(ad.key);
        adIds[ad.key] = id;
        adNames[ad.key] = ad.name;
        campaignOf[ad.key] = c;
        const status = ad.status ?? (c.status === 'PAUSED' ? 'CAMPAIGN_PAUSED' : 'ACTIVE');
        objects.push({ ...base, level: 'ad', object_id: id, campaign_id: cid, adset_id: sid, name: ad.name, status: 'ACTIVE', effective_status: status,
          objective: c.objective, thumbnail_url: image(ad.key), image_url: image(ad.key), creative_title: ad.title, creative_body: ad.body,
          cta_type: ad.cta, review_feedback: ad.feedback ?? null, synced_at: at(20) });
        if (!ad.weight) continue;
        for (let d = c.from; d >= c.until; d--) {
          const day = isoDay(d);
          const weekend = [0, 6].includes(new Date(`${day}T00:00:00Z`).getUTCDay()) ? 1.25 : 1;
          const ramp = Math.min(1, (c.from - d + 4) / 12);
          const impressions = Math.round((s.budget / 100 / kind.cpm) * 1000 * (ad.weight / s.ads.reduce((n, x) => n + x.weight, 0)) * weekend * ramp * (0.75 + 0.5 * noise(`${id}:${day}:i`)));
          const clicks = Math.round(impressions * kind.ctr * (0.7 + 0.6 * noise(`${id}:${day}:c`)));
          const linkClicks = Math.round(clicks * 0.72);
          const t: Totals = {
            spend: round2((impressions / 1000) * kind.cpm * (0.9 + 0.2 * noise(`${id}:${day}:s`))), impressions, clicks, link_clicks: linkClicks,
            conversations_started: c.kind === 'whatsapp' || c.kind === 'instagram' ? Math.round(linkClicks * (0.22 + 0.12 * noise(`${id}:${day}:m`))) : 0,
            leads: c.kind === 'lead' ? Math.round(linkClicks * (0.1 + 0.08 * noise(`${id}:${day}:l`))) : 0,
            purchases: c.kind === 'sales' ? Math.round(linkClicks * (0.03 + 0.04 * noise(`${id}:${day}:p`))) : 0,
          };
          insights.push({ ...base, level: 'ad', object_id: id, campaign_id: cid, adset_id: sid, name: ad.name, status, objective: c.objective, day, currency: 'INR', ...t, synced_at: at(20) });
          note('ad', id, account, d, impressions);
          for (const days of [adsetDays, campaignDays]) { const sum = days.get(d) ?? zero(); add(sum, t); days.set(d, sum); }
        }
      }
      for (const [d, t] of adsetDays) {
        insights.push({ ...base, level: 'adset', object_id: sid, campaign_id: cid, adset_id: sid, name: s.name, status: c.status, objective: c.objective,
          day: isoDay(d), currency: 'INR', ...t, spend: round2(t.spend), synced_at: at(20) });
        note('adset', sid, account, d, t.impressions);
      }
    }
    for (const [d, t] of campaignDays) {
      insights.push({ ...base, level: 'campaign', object_id: cid, campaign_id: cid, adset_id: null, name: c.name, status: c.status, objective: c.objective,
        day: isoDay(d), currency: 'INR', ...t, spend: round2(t.spend), synced_at: at(20) });
      note('campaign', cid, account, d, t.impressions);
      note('account', account, account, d, t.impressions);
      // The platform split of the campaign's day; the first platform takes the rounding remainder.
      const left = { ...t };
      for (const [i, [platform, share]] of [...kind.platforms].reverse().entries()) {
        const last = i === kind.platforms.length - 1;
        const part = { spend: 0, impressions: 0, clicks: 0, link_clicks: 0, conversations_started: 0, leads: 0 };
        for (const k of Object.keys(part) as (keyof typeof part)[]) {
          part[k] = last ? Math.max(0, k === 'spend' ? round2(left[k]) : left[k]) : (k === 'spend' ? round2(t[k] * share) : Math.floor(t[k] * share));
          left[k] -= part[k];
        }
        platforms.push({ ...base, campaign_id: cid, day: isoDay(d), platform, ...part, synced_at: at(20) });
      }
    }
  }
  for (const [key, row] of windowTotals) {
    const id = key.slice(key.indexOf(':') + 1);
    for (const [preset] of PRESETS) {
      if (!row.byPreset[preset]) continue;
      const frequency = round2(1.6 + 1.9 * noise(`${key}:${preset}`) + (preset === 'last_90d' ? 1.1 : preset === 'last_30d' ? 0.5 : 0));
      reach.push({ account_id: a, connection_id: conn, ad_account_id: row.account, level: row.level, object_id: id, preset,
        reach: Math.round(row.byPreset[preset] / frequency), frequency, synced_at: at(20) });
    }
  }
  await insert('meta_ad_objects',
    'account_id,connection_id,level,object_id,campaign_id,adset_id,name,status,effective_status,objective,daily_budget_minor,start_time,end_time,synced_at,ad_account_id,destination_type,optimization_goal,thumbnail_url,image_url,creative_title,creative_body,cta_type,review_feedback',
    'account_id uuid,connection_id uuid,level text,object_id text,campaign_id text,adset_id text,name text,status text,effective_status text,objective text,daily_budget_minor bigint,start_time timestamptz,end_time timestamptz,synced_at timestamptz,ad_account_id text,destination_type text,optimization_goal text,thumbnail_url text,image_url text,creative_title text,creative_body text,cta_type text,review_feedback text',
    objects);
  await insert('meta_ad_insights',
    'account_id,connection_id,level,object_id,campaign_id,adset_id,name,status,objective,day,spend,currency,impressions,clicks,link_clicks,conversations_started,leads,purchases,synced_at,ad_account_id',
    'account_id uuid,connection_id uuid,level text,object_id text,campaign_id text,adset_id text,name text,status text,objective text,day date,spend numeric,currency text,impressions bigint,clicks bigint,link_clicks bigint,conversations_started bigint,leads bigint,purchases bigint,synced_at timestamptz,ad_account_id text',
    insights);
  await insert('meta_ad_insight_platforms',
    'account_id,connection_id,ad_account_id,campaign_id,day,platform,spend,impressions,clicks,link_clicks,conversations_started,leads,synced_at',
    'account_id uuid,connection_id uuid,ad_account_id text,campaign_id text,day date,platform text,spend numeric,impressions bigint,clicks bigint,link_clicks bigint,conversations_started bigint,leads bigint,synced_at timestamptz',
    platforms);
  await insert('meta_ad_reach', 'account_id,connection_id,ad_account_id,level,object_id,preset,reach,frequency,synced_at',
    'account_id uuid,connection_id uuid,ad_account_id text,level text,object_id text,preset text,reach bigint,frequency numeric,synced_at timestamptz', reach);

  // --- Changes asked for from the Manage view (none left queued) -------------------------------------
  const changes: [string, string, string, string, string, string | null, string, string, string | null, number][] = [
    ['1', 'campaign', metaId('c3'), 'New arrivals · Website traffic', 'status', 'ACTIVE', 'PAUSED', 'applied', null, 21 * 1440],
    ['2', 'adset', metaId('s1'), 'Metros · 25-44', 'daily_budget', '120000', '150000', 'applied', null, 9 * 1440],
    ['3', 'adset', metaId('s5'), 'Women 21-40 · Fashion interest', 'end_time', null, at(-21 * 1440).toISOString(), 'applied', null, 5 * 1440],
    ['4', 'ad', metaId('a4'), 'Customer review reel', 'name', 'Review reel v1', 'Customer review reel', 'applied', null, 3 * 1440],
    ['5', 'adset', metaId('s3'), 'Retailers and boutiques · India', 'daily_budget', '120000', '180000', 'failed', '100', 2 * 1440],
    ['6', 'adset', metaId('s2'), 'Tier-2 cities · 18-34', 'daily_budget', '90000', '110000', 'unknown', null, 190],
    ['7', 'ad', metaId('a8'), 'Shoes collection', 'status', 'ACTIVE', 'PAUSED', 'dismissed', null, 30 * 1440],
  ];
  for (const [key, level, objectId, name, field, from, to, status, error, ago] of changes)
    await db.query(
      `INSERT INTO meta_ad_changes(id,account_id,connection_id,level,object_id,object_name,field,from_value,to_value,status,last_error_code,requested_by,applied_at,resolved_by,resolved_at,created_at,updated_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$16) ON CONFLICT DO NOTHING`,
      [ctx.id(`ads-change-${key}`), a, conn, level, objectId, name, field, from, to, status, error, ctx.userId, status === 'applied' ? at(ago - 1) : null,
        status === 'dismissed' ? ctx.userId : null, status === 'dismissed' ? at(ago - 60) : null, at(ago)]);

  // --- Ads created here ------------------------------------------------------------------------------
  const hash = (key: string) => crypto.createHash('md5').update(`demo-image-${key}`).digest('hex');
  interface Draft { key: string; kind: string; name: string; status: string; step: string; ago: number; ad?: string; error?: string; variantOf?: string; publish?: boolean }
  const drafts: Draft[] = [
    { key: '1', kind: 'whatsapp', name: 'Kurta carousel · Chat to order', status: 'created', step: 'done', ago: 40 * 1440, ad: 'a1', publish: true },
    { key: '2', kind: 'lead_form', name: 'Wholesale price list', status: 'created', step: 'done', ago: 32 * 1440, ad: 'a5', publish: true },
    { key: '3', kind: 'whatsapp', name: 'Kurta carousel · Variant B', status: 'created', step: 'done', ago: 12 * 1440, ad: 'a2', variantOf: '1' },
    { key: '4', kind: 'instagram_direct', name: 'Reel · Styling tips', status: 'created', step: 'done', ago: 8 * 1440, ad: 'a9', publish: true },
    { key: '5', kind: 'website', name: 'Monsoon clearance', status: 'failed', step: 'creative', ago: 4 * 1440, error: '100:1487390' },
    { key: '6', kind: 'whatsapp', name: 'Weekend flash sale', status: 'unknown', step: 'adset', ago: 26 * 60 },
    { key: '7', kind: 'messenger', name: 'Messenger test ad', status: 'discarded', step: 'campaign', ago: 20 * 1440, error: 'attempts_exhausted' },
  ];
  for (const d of drafts) {
    const done = d.status === 'created';
    const parent = d.ad ? campaignOf[d.ad] : null;
    const adset = parent?.adsets.find((s) => s.ads.some((x) => x.key === d.ad));
    await db.query(
      `INSERT INTO meta_ad_drafts(id,account_id,connection_id,ad_account_id,page_id,kind,name,daily_budget_minor,currency,start_time,countries,age_min,age_max,genders,
         primary_text,headline,description,link_url,lead_form_id,cta_type,image_hash,image_url,whatsapp_number,welcome_message,publish,status,step,
         campaign_id,adset_id,creative_id,ad_id,last_error_code,requested_by,resolved_by,created_at,updated_at,completed_at,placements,interests,variant_of)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,'INR',$9,'{IN}',$10,$11,$12::int[],$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36::text[],$37::jsonb,$38)
       ON CONFLICT DO NOTHING`,
      [ctx.id(`ads-draft-${d.key}`), a, conn, accounts[0].id, pageId, d.kind, d.name, d.kind === 'lead_form' ? 120000 : 90000, at(d.ago - 30),
        d.kind === 'lead_form' ? 25 : 18, d.kind === 'lead_form' ? 55 : 44, d.kind === 'instagram_direct' ? [2] : [],
        d.kind === 'lead_form' ? 'Stock our best sellers. 12% off above 50 pieces.' : 'New festive collection is here. Message us to order in two minutes.',
        d.kind === 'lead_form' ? 'Get the wholesale price list' : 'Festive kurtas from ₹899', 'Free delivery across India',
        d.kind === 'website' ? 'https://demo-store.example/sale' : null, d.kind === 'lead_form' ? metaId('f1') : null,
        d.kind === 'lead_form' ? 'SIGN_UP' : d.kind === 'website' ? 'SHOP_NOW' : d.kind === 'instagram_direct' ? 'INSTAGRAM_MESSAGE' : d.kind === 'messenger' ? 'MESSAGE_PAGE' : 'WHATSAPP_MESSAGE',
        hash(d.key), image(d.ad ?? `draft-${d.key}`), d.kind === 'whatsapp' ? '+919000000001' : null,
        d.kind === 'whatsapp' ? 'Hi! I saw your ad and want to know more.' : null, d.publish === true, d.status, d.step,
        parent ? metaId(parent.key) : d.status === 'unknown' ? metaId(`draft-campaign-${d.key}`) : null, adset ? metaId(adset.key) : null,
        done ? metaId(`creative-${d.key}`) : null, d.ad ? adIds[d.ad] : null, d.error ?? null, ctx.userId, d.status === 'discarded' ? ctx.userId : null,
        at(d.ago), at(d.ago - 3), done ? at(d.ago - 3) : null, d.kind === 'instagram_direct' ? ['instagram'] : [],
        JSON.stringify(d.kind === 'instagram_direct' ? [{ type: 'interest', id: '6003107902433', name: 'Fashion' }] : []),
        d.variantOf ? ctx.id(`ads-draft-${d.variantOf}`) : null]);
  }

  // --- Saved Create ad setups ------------------------------------------------------------------------
  const setups: [string, string, Record<string, unknown>][] = [
    ['1', 'Festive WhatsApp ad', { kind: 'whatsapp', budget: '900', bidCap: '', countries: ['IN'], ageMin: 21, ageMax: 44, gender: 'all',
      primaryText: 'New festive collection is here. Message us on WhatsApp to order in two minutes.', headline: 'Festive kurtas from ₹899',
      description: 'Free delivery across India', linkUrl: '', cta: '', welcome: 'Hi! I saw your ad and want to know more.', placements: ['facebook', 'instagram'],
      interests: [{ type: 'interest', id: '6003107902433', name: 'Fashion' }], places: [{ type: 'city', id: '1018552', name: 'Hyderabad' }], languages: [] }],
    ['2', 'Wholesale lead form', { kind: 'lead_form', budget: '1200', bidCap: '', countries: ['IN'], ageMin: 25, ageMax: 55, gender: 'all',
      primaryText: 'Stock our best sellers. 12% off above 50 pieces. Fill the form and we call you back.', headline: 'Get the wholesale price list',
      description: '', linkUrl: '', cta: 'SIGN_UP', welcome: '', placements: [], interests: [], places: [], languages: [] }],
  ];
  for (const [key, name, settings] of setups)
    await db.query(`INSERT INTO meta_ad_templates(id,account_id,name,settings,created_by,created_at) VALUES($1,$2,$3,$4::jsonb,$5,$6) ON CONFLICT DO NOTHING`,
      [ctx.id(`ads-template-${key}`), a, name, JSON.stringify(settings), ctx.userId, at(Number(key) * 9 * 1440)]);

  // --- Lead forms and leads --------------------------------------------------------------------------
  for (const f of FORMS)
    await db.query(`INSERT INTO meta_lead_forms(id,account_id,connection_id,form_id,name,status,questions,synced_at) VALUES($1,$2,$3,$4,$5,'ACTIVE',$6::jsonb,$7) ON CONFLICT DO NOTHING`,
      [ctx.id(`ads-form-${f.key}`), a, conn, metaId(f.key), f.name, JSON.stringify(f.questions.map(([key, label, type]) => ({ key, label, type }))), at(6)]);
  const people = new Map((await db.query(`SELECT id::text AS id, name, phone, email, city, company FROM contacts WHERE account_id=$1 AND id = ANY($2::uuid[])`,
    [a, Array.from({ length: ctx.contacts }, (_, i) => ctx.contactId(i + 1))])).rows.map((r: { id: string }) => [r.id, r as { id: string; name: string | null; phone: string; email: string | null; city: string | null; company: string | null }]));
  const LEADS = 26;
  for (let i = 1; i <= LEADS; i++) {
    const form = FORMS[i % 3 === 0 ? 1 : 0];
    const adKey = form.key === 'f1' ? 'a5' : 'a6';
    const person = people.get(ctx.contactId(20 + i));
    const status = i === 2 ? 'pending' : i === 9 ? 'failed' : 'fetched';
    const name = person?.name ?? `Lead ${i}`;
    const answers = status !== 'fetched' ? [] : form.key === 'f1'
      ? [{ name: 'full_name', values: [name] }, { name: 'phone_number', values: [person?.phone ?? `+91 90000 ${10000 + i}`] },
        { name: 'email', values: [person?.email ?? `${name.toLowerCase().replace(/\s+/g, '.')}@example.com`] }, { name: 'city', values: [person?.city ?? 'Hyderabad'] }]
      : [{ name: 'full_name', values: [name] }, { name: 'phone_number', values: [person?.phone ?? `+91 90000 ${10000 + i}`] },
        { name: 'company_name', values: [person?.company ?? `${name.split(' ')[0]} Fashions`] }, { name: 'monthly_order_size', values: [['Under 50', '50 to 200', 'Above 200'][i % 3]] }];
    const ago = Math.round(i * i * 62 + 35);
    await db.query(
      `INSERT INTO meta_leads(id,account_id,connection_id,leadgen_id,form_id,ad_id,adset_id,campaign_id,page_id,ad_name,campaign_name,status,field_data,contact_id,lead_created_at,received_at,fetched_at,fetch_error_code)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15,$16,$17,$18) ON CONFLICT DO NOTHING`,
      [ctx.id(`ads-lead-${i}`), a, conn, metaId(`lead-${i}`), metaId(form.key), adIds[adKey], metaId('s3'), metaId('c2'), pageId, adNames[adKey], 'Bulk orders · Lead form',
        status, JSON.stringify(answers), status === 'fetched' && person && i % 5 !== 0 ? person.id : null, at(ago + 1), at(ago), status === 'fetched' ? at(ago) : null,
        status === 'failed' ? '190' : null]);
  }

  // --- Conversations started from ads (click-to-WhatsApp referrals) -----------------------------------
  const waAds = ['a1', 'a2', 'a3', 'a4'];
  const conversations = new Map((await db.query(
    `SELECT c.id::text AS id, c.contact_id::text AS contact_id, c.created_at, (SELECT m.id::text FROM messages m WHERE m.account_id=c.account_id AND m.conversation_id=c.id
       AND m.sender_type='customer' ORDER BY m.created_at LIMIT 1) AS message_id
     FROM conversations c WHERE c.account_id=$1 AND c.id = ANY($2::uuid[])`,
    [a, Array.from({ length: ctx.conversations }, (_, i) => ctx.conversationId(i + 1))])).rows
    .map((r: { id: string }) => [r.id, r as { id: string; contact_id: string; created_at: Date; message_id: string | null }]));
  const referrals: { key: string; contactId: string; ad: string; createdAt: Date }[] = [];
  const referral = async (key: string, contactId: string, conversation: { id: string; message_id: string | null } | null, type: 'ad' | 'post', adKey: string, createdAt: Date) => {
    const ad = CAMPAIGNS.flatMap((c) => c.adsets.flatMap((s) => s.ads)).find((x) => x.key === adKey)!;
    await db.query(
      `INSERT INTO ad_referrals(id,account_id,contact_id,conversation_id,message_id,wa_message_id,whatsapp_config_id,source_id,source_type,source_url,headline,body,media_type,ctwa_clid,created_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) ON CONFLICT DO NOTHING`,
      [ctx.id(`ads-referral-${key}`), a, contactId, conversation?.id ?? null, conversation?.message_id ?? null, `wamid.demo.referral.${key}`, ctx.numberId,
        type === 'ad' ? adIds[adKey] : metaId(`post-${key}`), type, `https://fb.me/demo${key}`, ad.title, ad.body, adKey === 'a2' || adKey === 'a4' ? 'video' : 'image',
        type === 'ad' ? `demo-click-${key}` : null, createdAt]);
    if (type === 'ad') referrals.push({ key, contactId, ad: adKey, createdAt });
  };
  // The first conversations of the inbox started from an ad (the inbox shows "Started from ad").
  for (let c = 1; c <= 14; c++) {
    const conversation = conversations.get(ctx.conversationId(c));
    if (!conversation) continue;
    await referral(`conv-${c}`, conversation.contact_id, conversation, c === 7 || c === 13 ? 'post' : 'ad', waAds[c % waAds.length],
      // Two days earlier, so the click falls inside the page's default range (which ends yesterday).
      new Date(new Date(conversation.created_at).getTime() - 2 * DAY_MS));
  }
  // Older ad clicks from other contacts, spread over the last two months, for the trend and the comparison.
  for (let i = 1; i <= 34; i++) {
    const contactId = ctx.contactId(14 + ((i * 7) % (ctx.contacts - 14)) + 1);
    if (!people.has(contactId)) continue;
    await referral(`old-${i}`, contactId, null, 'ad', waAds[(i * 3) % waAds.length], at(Math.round((1.5 + i * 1.7) * 1440 + noise(`ref-${i}`) * 600)));
  }

  // --- Conversions sent to Meta (none left queued) -----------------------------------------------------
  const events: [string, string, string, number | null, string | null, string | null, string | null][] = [
    // event, source, status, value, skip reason, error code, resolution
    ['Purchase', 'payment_link', 'sent', 1899, null, null, null], ['Purchase', 'order', 'sent', 2499, null, null, null],
    ['LeadSubmitted', 'form', 'sent', null, null, null, null], ['Purchase', 'order', 'sent', 899, null, null, null],
    ['QualifiedLead', 'deal', 'sent', null, null, null, null], ['InitiateCheckout', 'flow', 'sent', 3200, null, null, null],
    ['Purchase', 'payment_link', 'unknown', 4150, null, null, null], ['LeadSubmitted', 'flow', 'unknown', null, null, null, null],
    ['Purchase', 'order', 'unknown', 1299, null, null, 'confirmed_sent'], ['AddToCart', 'flow', 'failed', 799, null, '190', null],
    ['Purchase', 'order', 'failed', 5600, null, '100:2804003', null], ['ViewContent', 'flow', 'skipped', null, 'missing_scope', null, null],
    ['OrderCreated', 'order', 'skipped', 1750, 'wrong_waba', null, null], ['Purchase', 'deal', 'sent', 18500, null, null, null],
    ['LeadSubmitted', 'form', 'sent', null, null, null, null], ['Purchase', 'payment_link', 'sent', 2999, null, null, null],
  ];
  for (const [i, [name, source, status, value, skip, error, resolution]] of events.entries()) {
    const from = referrals.length ? referrals[(i * 5) % referrals.length] : null;
    const ago = Math.round(90 + i * 31 * 60 + noise(`capi-${i}`) * 300);
    await db.query(
      `INSERT INTO capi_events(id,account_id,connection_id,event_name,event_id,source,source_id,contact_id,ad_referral_id,value,currency,event_time,status,skip_reason,last_error_code,sent_at,resolution,resolved_by,resolved_at,created_at,channel)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,'whatsapp') ON CONFLICT DO NOTHING`,
      [ctx.id(`ads-capi-${i + 1}`), a, conn, name, `demo-capi-${i + 1}`, source, ctx.id(`ads-capi-source-${i + 1}`), from?.contactId ?? ctx.contactId(1 + i), from ? ctx.id(`ads-referral-${from.key}`) : null,
        value, value === null ? null : 'INR', at(ago + 2), status, skip, error, status === 'sent' ? at(ago) : null, resolution, resolution ? ctx.userId : null,
        resolution ? at(ago - 120) : null, at(ago + 1)]);
  }

  // --- Audiences (auto-sync off: nothing uploads on a schedule) ------------------------------------------
  await db.query(`INSERT INTO segments(id,account_id,user_id,name,filter) VALUES($1,$2,$3,'Leads from Meta forms',$4::jsonb) ON CONFLICT DO NOTHING`,
    [ctx.id('ads-segment'), a, ctx.userId, JSON.stringify({ conditions: [{ field: 'lead_form', op: 'submitted_any', formIds: [] }] })]);
  const segment = (await db.query(`SELECT 1 FROM segments WHERE account_id=$1 AND id=$2`, [a, ctx.id('ads-segment')])).rowCount ? ctx.id('ads-segment') : null;
  interface Audience { key: string; account: 0 | 1; kind: string; name: string; status: string; origin?: string; rule?: string; days?: number; uploaded?: number; lower?: number; upper?: number; error?: string; ago: number }
  const audiences: Audience[] = [
    { key: '1', account: 0, kind: 'customer_list', name: 'Repeat buyers', status: 'ready', uploaded: 1840, lower: 1200, upper: 1500, ago: 38 * 1440 },
    { key: '2', account: 0, kind: 'lookalike', name: 'Lookalike 1% · Repeat buyers · IN', status: 'ready', origin: '1', lower: 2_100_000, upper: 2_500_000, ago: 37 * 1440 },
    { key: '3', account: 0, kind: 'engagement', name: 'Page engagers · 90 days', status: 'ready', rule: `page:${pageId}`, days: 90, lower: 18_000, upper: 21_000, ago: 25 * 1440 },
    { key: '4', account: 0, kind: 'website', name: 'Website visitors · 30 days', status: 'ready', rule: `pixel:${metaId('pixel')}`, days: 30, lower: 6_400, upper: 7_600, ago: 18 * 1440 },
    { key: '5', account: 1, kind: 'customer_list', name: 'Wholesale buyers', status: 'failed', error: '2650', ago: 6 * 1440 },
    { key: '6', account: 0, kind: 'engagement', name: 'Instagram engagers · 60 days', status: 'unknown', rule: `instagram:${metaId('instagram')}`, days: 60, ago: 200 },
  ];
  for (const x of audiences)
    await db.query(
      `INSERT INTO meta_audiences(id,account_id,connection_id,ad_account_id,kind,name,segment_id,origin_id,lookalike_country,lookalike_percent,meta_audience_id,status,auto_sync,
         uploaded_count,matched_lower,matched_upper,last_synced_at,last_error_code,created_by,created_at,updated_at,rule_source,retention_days)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,false,$13,$14,$15,$16,$17,$18,$19,$19,$20,$21) ON CONFLICT DO NOTHING`,
      [ctx.id(`ads-audience-${x.key}`), a, conn, accounts[x.account].id, x.kind, x.name, x.kind === 'customer_list' ? segment : null,
        x.origin ? ctx.id(`ads-audience-${x.origin}`) : null, x.origin ? 'IN' : null, x.origin ? 1 : null, x.status === 'ready' ? metaId(`audience-${x.key}`) : null,
        x.status, x.uploaded ?? null, x.lower ?? null, x.upper ?? null, x.status === 'ready' ? at(300) : null, x.error ?? null, ctx.userId, at(x.ago), x.rule ?? null, x.days ?? null]);

  // --- Rules (the pausing rule is off, so nothing here can ask for a change at Meta) -------------------
  const rules: [string, string, string, string, string, number, number, number, string, boolean][] = [
    ['1', 'Tell me when a chat costs over ₹120', 'ad', 'cost_per_result', 'gt', 120, 3, 500, 'notify', true],
    ['2', 'Tell me when CTR drops below 0.8%', 'campaign', 'ctr', 'lt', 0.8, 7, 1000, 'notify', true],
    ['3', 'Pause ad sets spending over ₹3,000 a day', 'adset', 'spend', 'gt', 3000, 1, 0, 'pause', false],
  ];
  for (const [key, name, level, metric, operator, threshold, window, minSpend, action, enabled] of rules)
    await db.query(
      `INSERT INTO meta_ad_rules(id,account_id,name,level,metric,operator,threshold,window_days,min_spend,action,enabled,last_run_at,created_by,created_at,updated_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$14) ON CONFLICT DO NOTHING`,
      [ctx.id(`ads-rule-${key}`), a, name, level, metric, operator, threshold, window, minSpend, action, enabled, enabled ? at(35) : at(11 * 1440), ctx.userId, at(28 * 1440)]);
  const actions: [string, string, string, string, string, string, number, number][] = [
    ['1', '1', adIds.a4, 'Customer review reel', 'notify', 'notified', 148.2, 0], ['2', '1', adIds.a3, 'COD available · Hindi', 'notify', 'notified', 131.6, 2],
    ['3', '2', metaId('c3'), 'New arrivals · Website traffic', 'notify', 'notified', 0.71, 23], ['4', '3', metaId('s6'), 'Business owners · South India', 'pause', 'skipped', 3410, 12],
    ['5', '3', metaId('s1'), 'Metros · 25-44', 'pause', 'queued', 3120.5, 14], ['6', '1', adIds.a4, 'Customer review reel', 'notify', 'notified', 126.9, 5],
  ];
  for (const [key, rule, objectId, name, action, outcome, value, daysAgo] of actions)
    await db.query(
      `INSERT INTO meta_ad_rule_actions(id,account_id,rule_id,object_id,object_name,action,outcome,value,day,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING`,
      [ctx.id(`ads-rule-action-${key}`), a, ctx.id(`ads-rule-${rule}`), objectId, name, action, outcome, value, isoDay(daysAgo), at(daysAgo * 1440 + 35)]);
}
