// Demo data, core: a connected WhatsApp number, tags, contacts, conversations and messages.
import type pg from 'pg';
import type { DemoCtx } from '../seed-demo';

const FIRST = ['Asha', 'Ravi', 'Kumar', 'Priya', 'Arjun', 'Meera', 'Vikram', 'Divya', 'Rahul', 'Sneha', 'Kiran', 'Anita', 'Suresh', 'Lakshmi', 'Manoj', 'Pooja', 'Deepak', 'Kavya', 'Nikhil', 'Rekha'];
const LAST = ['Sharma', 'Iyer', 'Reddy', 'Nair', 'Gupta', 'Patel', 'Rao', 'Menon', 'Singh', 'Das', 'Joshi', 'Pillai', 'Kapoor', 'Bose'];
const CITY = ['Hyderabad', 'Bengaluru', 'Chennai', 'Mumbai', 'Pune', 'Delhi', 'Kochi'];
const TAGS: [string, string][] = [['VIP', '#f59e0b'], ['New lead', '#3b82f6'], ['Repeat buyer', '#10b981'], ['Wholesale', '#8b5cf6'], ['Support', '#ef4444'], ['Festive offer', '#ec4899']];
const THREADS: [string, string][][] = [
  [['customer', 'Hi, is the blue kurta available in size M?'], ['agent', 'Yes, it is in stock. Shall I share the payment link?'], ['customer', 'Yes please'], ['agent', 'Here you go. It ships tomorrow.'], ['customer', 'Paid. Thank you!']],
  [['customer', 'Where is my order #1042?'], ['agent', 'It left our warehouse this morning and reaches you by Friday.'], ['customer', 'Great, thanks']],
  [['customer', 'Do you deliver to Kochi?'], ['agent', 'We do. Delivery takes 3 to 4 days.'], ['customer', 'What are the charges?']],
  [['customer', 'I want to book a consultation for Saturday'], ['agent', 'Sure. 11 am or 4 pm?'], ['customer', '11 am works']],
  [['customer', 'Can I return the shoes? They are a size too small.'], ['agent', 'Of course. I have raised a pickup for tomorrow.']],
  [['customer', 'Any offers for bulk orders?'], ['agent', 'Yes, 12% off above 50 pieces. How many do you need?'], ['customer', 'Around 80'], ['agent', 'I will send a quote in a few minutes.']],
];

export async function seed(db: pg.Client, ctx: DemoCtx): Promise<void> {
  // The demo is an Indian shop: show money in rupees.
  await db.query(`UPDATE accounts SET default_currency='INR' WHERE id=$1 AND default_currency IS DISTINCT FROM 'INR'`, [ctx.accountId]);
  const at = (minutesAgo: number) => new Date(ctx.now.getTime() - minutesAgo * 60_000);
  await db.query(
    `INSERT INTO whatsapp_config(id,account_id,user_id,phone_number_id,waba_id,access_token,status,is_default,display_name,connected_at,registered_at,subscribed_apps_at,quality_rating,messaging_limit_tier,name_status)
     VALUES($1,$2,$3,'910000000001','demo-waba-1',$4,'connected',true,'Demo Store',now(),now(),now(),'GREEN','TIER_1K','APPROVED') ON CONFLICT DO NOTHING`,
    [ctx.numberId, ctx.accountId, ctx.userId, ctx.encrypt('demo-not-a-real-token')]);
  for (const [i, [name, color]] of TAGS.entries())
    await db.query(`INSERT INTO tags(id,account_id,user_id,name,color) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [ctx.id(`tag-${i + 1}`), ctx.accountId, ctx.userId, name, color]);
  for (let i = 1; i <= ctx.contacts; i++) {
    const name = `${FIRST[i % FIRST.length]} ${LAST[(i * 7) % LAST.length]}`;
    await db.query(
      `INSERT INTO contacts(id,account_id,user_id,phone,name,email,city,company,created_at,opted_in_at,opt_in_source)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$9,'import') ON CONFLICT DO NOTHING`,
      [ctx.contactId(i), ctx.accountId, ctx.userId, `+91 98${String(10000000 + i * 7919).slice(0, 8)}`, name,
        i % 2 ? `${name.toLowerCase().replace(' ', '.')}@example.com` : null, CITY[i % CITY.length], i % 5 === 0 ? 'Sunrise Traders' : null, at(i * 600)]);
    await db.query(`INSERT INTO contact_tags(account_id,contact_id,tag_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING`, [ctx.accountId, ctx.contactId(i), ctx.id(`tag-${1 + (i % TAGS.length)}`)]);
  }
  for (let c = 1; c <= ctx.conversations; c++) {
    const thread = THREADS[c % THREADS.length];
    const last = c * 23;
    const inserted = await db.query(
      `INSERT INTO conversations(id,account_id,user_id,contact_id,whatsapp_config_id,status,last_message_text,last_message_at,unread_count,assigned_agent_id,created_at,lifecycle_state)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING`,
      [ctx.conversationId(c), ctx.accountId, ctx.userId, ctx.contactId(c), ctx.numberId, c % 5 === 0 ? 'closed' : 'open', thread[thread.length - 1][1], at(last),
        thread[thread.length - 1][0] === 'customer' ? 1 + (c % 3) : 0, c % 3 === 0 ? ctx.userId : null, at(last + 600), c % 5 === 0 ? 'resolved' : 'requesting']);
    if (!inserted.rowCount) continue;
    for (const [j, [sender, text]] of thread.entries())
      await db.query(
        `INSERT INTO messages(id,account_id,conversation_id,sender_type,sender_id,content_type,content_text,status,message_id,created_at)
         VALUES($1,$2,$3,$4,$5,'text',$6,$7,$8,$9) ON CONFLICT DO NOTHING`,
        [ctx.id(`msg-${c}-${j}`), ctx.accountId, ctx.conversationId(c), sender, sender === 'agent' ? ctx.userId : null, text, sender === 'agent' ? 'read' : 'delivered',
          `wamid.demo.${c}.${j}`, at(last + (thread.length - j) * 4)]);
  }
}
