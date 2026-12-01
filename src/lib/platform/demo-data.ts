// The demo workspace's sample data (platform console → Demo). Pure: the same
// workspace id always gives the same row ids and content (only times follow
// `now`), so seeding twice inserts nothing new and a reset rewrites exactly the
// rows a seed made. Everything is fictional: invented people with +1 555-01xx
// numbers (the range reserved for fiction, never assigned to a subscriber) and
// example.com addresses (reserved), invented products and orders.
// Appointments are not seeded: the worker role cannot create booking locations
// or services (app-role tables), and the seed adds no grants for that.

import { createHash } from 'node:crypto';

/** A stable UUID for one sample row of one workspace (name-based, version 5 layout). */
export function demoId(accountId: string, key: string): string {
  const h = createHash('sha256').update(`bodhinox-demo:${accountId}:${key}`).digest('hex');
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Fictional numbers only: +1 202 555 0100-0199 is reserved for fiction. */
export const demoPhone = (n: number): string => `+1202555${String(100 + n).padStart(4, '0')}`;

type Row = Record<string, unknown>;
/** Insert order. Every table is tenant-scoped, has an `id` primary key and is writable by the worker role. */
export const DEMO_TABLES = [
  'tags', 'contacts', 'contact_tags', 'conversations', 'messages', 'message_templates', 'broadcasts', 'broadcast_recipients',
  'pipelines', 'pipeline_stages', 'deals', 'shop_products', 'shop_variants', 'orders', 'order_items',
] as const;
export type DemoTable = (typeof DEMO_TABLES)[number];

const PEOPLE: [string, string][] = [
  ['Aarav Mehta', 'Pune'], ['Priya Nair', 'Kochi'], ['Rohan Iyer', 'Chennai'], ['Ananya Rao', 'Bengaluru'],
  ['Vikram Singh', 'Jaipur'], ['Kavya Reddy', 'Hyderabad'], ['Arjun Kapoor', 'Delhi'], ['Meera Joshi', 'Mumbai'],
  ['Ishaan Gupta', 'Lucknow'], ['Diya Menon', 'Thrissur'], ['Kabir Malhotra', 'Chandigarh'], ['Sanya Verma', 'Indore'],
];

/** [contact index, [sender, text, minutes before now][]]: short chats, newest last. */
const CHATS: [number, ['customer' | 'agent' | 'bot', string, number][]][] = [
  [0, [['customer', 'Hi, is the masala chai blend in stock?', 1500], ['agent', 'Yes, we have it. Shall I send the order link?', 1490],
    ['customer', 'Please do, 2 packs.', 1480]]],
  [1, [['customer', 'What time does the studio open on Saturday?', 600], ['bot', 'We are open from 10 am to 7 pm on Saturdays.', 599]]],
  [2, [['customer', 'My order has not arrived yet.', 300], ['agent', 'Sorry about that! It was dispatched yesterday and should reach you today.', 290],
    ['customer', 'Thank you!', 280]]],
  [3, [['agent', 'Hi Ananya, your consultation is confirmed for Thursday at 11 am.', 2900], ['customer', 'Great, see you then.', 2880]]],
  [4, [['customer', 'Do you ship to Jaipur?', 120], ['agent', 'We do, delivery takes 3 to 5 days.', 110], ['customer', 'Perfect, ordering now.', 100],
    ['agent', 'Lovely, thank you Vikram!', 95]]],
  [5, [['customer', 'Can I get the saree in blue?', 30]]],
];

/**
 * Every sample row, per table, in insert order. `ownerUserId` is the workspace owner (the user_id
 * columns); `now` places the conversations, orders and appointments around the time of seeding.
 */
export function demoRows(accountId: string, ownerUserId: string, now: Date): Record<DemoTable, Row[]> {
  const id = (key: string) => demoId(accountId, key);
  const at = (minutesAgo: number) => new Date(now.getTime() - minutesAgo * 60_000).toISOString();
  const base = { account_id: accountId };
  const owned = { ...base, user_id: ownerUserId };

  const tags = [['vip', 'VIP', '#f59e0b'], ['lead', 'New lead', '#3b82f6'], ['repeat', 'Repeat buyer', '#10b981']]
    .map(([key, name, color]) => ({ ...owned, id: id(`tag:${key}`), name, color }));
  const contacts = PEOPLE.map(([name, city], i) => ({
    ...owned, id: id(`contact:${i}`), name, phone: demoPhone(i + 1), city,
    email: `${name.toLowerCase().replace(/[^a-z]+/g, '.')}@example.com`, created_at: at(60 * 24 * (30 - i)),
  }));
  const tagOf: [number, string][] = [[0, 'vip'], [0, 'repeat'], [2, 'repeat'], [4, 'lead'], [5, 'lead'], [7, 'vip'], [9, 'lead'], [11, 'repeat']];
  const contactTags = tagOf.map(([c, t]) => ({ ...base, id: id(`contact_tag:${c}:${t}`), contact_id: contacts[c].id, tag_id: id(`tag:${t}`) }));

  const conversations: Row[] = [];
  const messages: Row[] = [];
  for (const [c, chat] of CHATS) {
    const conversation = id(`conversation:${c}`);
    const last = chat[chat.length - 1];
    conversations.push({ ...owned, id: conversation, contact_id: contacts[c].id, channel: 'whatsapp', status: last[0] === 'customer' ? 'open' : 'pending',
      last_message_text: last[1], last_message_at: at(last[2]), created_at: at(chat[0][2]), unread_count: last[0] === 'customer' ? 1 : 0 });
    chat.forEach(([sender, text, minutesAgo], i) => messages.push({
      ...base, id: id(`message:${c}:${i}`), conversation_id: conversation, sender_type: sender, content_type: 'text', content_text: text,
      sender_id: sender === 'agent' ? ownerUserId : null, ai_generated: sender === 'bot', status: sender === 'customer' ? 'delivered' : 'read',
      created_at: at(minutesAgo),
    }));
  }

  const templates = [
    ['order_update', 'Utility', 'Hi {{1}}, your order {{2}} is on its way. Track it here: {{3}}'],
    ['festive_offer', 'Marketing', 'Hi {{1}}, our festive collection is here! Enjoy 15% off this week with code FEST15.'],
    ['appointment_reminder', 'Utility', 'Hi {{1}}, a reminder of your appointment on {{2}} at {{3}}. Reply 1 to confirm.'],
  ].map(([name, category, body_text]) => ({ ...owned, id: id(`template:${name}`), name, category, language: 'en_US', body_text, status: 'APPROVED' }));

  const campaign = id('campaign:festive');
  const outcomes = ['read', 'read', 'replied', 'read', 'delivered', 'read', 'replied', 'read', 'delivered', 'failed'];
  const broadcasts = [{
    ...owned, id: campaign, name: 'Festive offer (sample)', template_name: 'festive_offer', template_language: 'en_US', status: 'sent',
    total_recipients: 10, sent_count: 9, delivered_count: 9, read_count: 7, replied_count: 2, failed_count: 1,
    created_at: at(60 * 24 * 5), started_at: at(60 * 24 * 5), finished_at: at(60 * 24 * 5 - 4),
  }];
  const recipients = outcomes.map((status, i) => ({
    ...base, id: id(`recipient:${i}`), broadcast_id: campaign, contact_id: contacts[i].id, status,
    sent_at: status === 'failed' ? null : at(60 * 24 * 5 - 1), delivered_at: status === 'failed' ? null : at(60 * 24 * 5 - 2),
    read_at: status === 'read' || status === 'replied' ? at(60 * 24 * 4) : null, replied_at: status === 'replied' ? at(60 * 24 * 4 - 30) : null,
    error_message: status === 'failed' ? 'Sample failure: number not on WhatsApp' : null,
  }));

  const pipeline = id('pipeline:sales');
  const stages = ['New', 'Qualified', 'Proposal', 'Won'].map((name, position) =>
    ({ ...base, id: id(`stage:${position}`), pipeline_id: pipeline, name, position, color: ['#94a3b8', '#3b82f6', '#f59e0b', '#10b981'][position] }));
  const deals = ([[0, 'Bulk chai order for office', 1, 1250000, 'open'], [4, 'Wedding saree set', 2, 4500000, 'open'],
    [6, 'Corporate Diwali gifting', 0, 9000000, 'open'], [7, 'Monthly honey subscription', 3, 540000, 'won'],
    [9, 'Studio consultation package', 1, 300000, 'open']] as [number, string, number, number, string][])
    .map(([c, title, stage, paise, status], i) => ({
      ...owned, id: id(`deal:${i}`), pipeline_id: pipeline, stage_id: stages[stage].id, contact_id: contacts[c].id, title,
      value: (paise / 100).toFixed(2), currency: 'INR', status, closed_at: status === 'won' ? at(60 * 24 * 2) : null,
    }));

  const catalogue: [string, string, number][] = [['Masala Chai Blend 250 g', 'CHAI-250', 34900], ['Handloom Cotton Saree', 'SAREE-BLU', 189900],
    ['Brass Diya Set of 4', 'DIYA-4', 79900], ['Organic Honey 500 g', 'HONEY-500', 44900]];
  const products = catalogue.map(([name], i) => ({ ...base, id: id(`product:${i}`), name, status: 'published', created_by: ownerUserId,
    content_reviewed_by: ownerUserId, content_reviewed_at: at(60 * 24 * 20), description: 'Sample product in the Bodhinox Connect demo workspace.' }));
  const variants = catalogue.map(([, sku, price], i) => ({ ...base, id: id(`variant:${i}`), product_id: products[i].id, sku, price_minor: price,
    track_inventory: false }));

  const orderLines: [number, number, number, string, number][] = [[0, 0, 2, 'paid', 600], [4, 1, 1, 'fulfilled', 60 * 24 * 3], [2, 3, 1, 'new', 45]];
  const orders = orderLines.map(([c, p, qty, status, minutesAgo], i) => {
    const total = catalogue[p][2] * qty;
    return { ...base, id: id(`order:${i}`), source: 'manual', contact_id: contacts[c].id, currency: 'INR', subtotal_minor: total, total_minor: total,
      status, created_at: at(minutesAgo), paid_at: status === 'new' ? null : at(minutesAgo - 5), amount_paid_minor: status === 'new' ? 0 : total,
      delivered_at: status === 'fulfilled' ? at(60 * 24) : null };
  });
  const orderItems = orderLines.map(([, p, qty], i) => ({ ...base, id: id(`order_item:${i}`), order_id: orders[i].id, variant_id: variants[p].id,
    sku: catalogue[p][1], name: catalogue[p][0], quantity: qty, unit_price_minor: catalogue[p][2], currency: 'INR', line_total_minor: catalogue[p][2] * qty }));

  return {
    tags, contacts, contact_tags: contactTags, conversations, messages, message_templates: templates, broadcasts, broadcast_recipients: recipients,
    pipelines: [{ ...owned, id: pipeline, name: 'Sales' }], pipeline_stages: stages, deals, shop_products: products, shop_variants: variants,
    orders, order_items: orderItems,
  };
}
