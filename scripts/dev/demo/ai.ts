// Demo data, AI: a provider config with a DUMMY key (auto-reply OFF), the business profile, three
// agents, knowledge sources with documents and chunks, the assistant switches and token budget,
// 30 days of usage, the activity log, suggestions with ratings, assessments and learnings.
// It adds its own contacts and conversations (ids ctx.id('ai-...')); core's rows are not touched.
import type pg from 'pg';
import type { DemoCtx } from '../seed-demo';

const PROVIDER = 'openai';
const MODEL = 'gpt-5.4-mini';
const SITE = 'https://www.sunriseboutique.example';

// A stable pseudo-random number in [0, 1) for a key, so reruns produce the same rows.
function rand(key: string): number {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619);
  return ((h >>> 0) % 100000) / 100000;
}
const between = (key: string, lo: number, hi: number) => lo + Math.floor(rand(key) * (hi - lo + 1));

const AGENTS = [
  { key: 'sales', name: 'Priya (Sales)', role: 'sales', tone: 'friendly', hours: null as [string, string] | null, isDefault: true,
    instructions: 'You are Priya, the sales assistant for Sunrise Boutique, a women\'s ethnic wear store in Hyderabad.\n\nSkills:\n- Share price, sizes, colours and stock for sarees, kurta sets, lehengas and dupattas from the catalogue.\n- Suggest matching pieces (blouse, dupatta, jewellery) when the customer picks an outfit.\n- Explain current offers and the wholesale slab (12% off above 50 pieces).\n- Offer a payment link once the customer confirms size and colour.\n\nRules:\n- Quote prices in rupees including GST. Never promise a discount that is not in the knowledge base.\n- If the item is out of stock, offer the closest alternative and the restock date if known.\n- Reply in the language the customer writes in (English, Hindi or Telugu).',
    rules: { keywords: ['human', 'manager', 'call me'], on_low_confidence: true, confidence_threshold: 0.4, on_no_knowledge: false, max_turns_before_handoff: 8 } },
  { key: 'support', name: 'Support Desk', role: 'support', tone: 'professional', hours: null, isDefault: false,
    instructions: 'You handle after-sales support for Sunrise Boutique.\n\nSkills:\n- Track an order from its order number and share the courier and expected date.\n- Explain the 7-day return and exchange policy and raise a pickup request.\n- Explain refund timelines (5 to 7 working days to the original payment method).\n- Help with size exchanges using the size chart.\n\nRules:\n- Always ask for the order number first.\n- Hand over to staff for damaged items, double charges and anything about a refund dispute.\n- Never share another customer\'s details.',
    rules: { keywords: ['refund', 'complaint', 'damaged', 'legal'], on_low_confidence: true, confidence_threshold: 0.45, on_no_knowledge: true, max_turns_before_handoff: 6 } },
  { key: 'booking', name: 'Booking Assistant', role: 'bookings', tone: 'concise', hours: ['10:00', '20:00'] as [string, string], isDefault: false,
    instructions: 'You book in-store appointments for Sunrise Boutique (Banjara Hills, Hyderabad).\n\nSkills:\n- Book bridal trial, blouse stitching and alteration appointments.\n- Share store timings, address and the Google Maps link.\n- Reschedule or cancel an appointment on request.\n\nRules:\n- Slots are 45 minutes, Monday to Saturday 10:30 am to 7:30 pm; Sunday by appointment only.\n- Confirm the date, time and service back to the customer before booking.\n- For bridal orders above Rs 50,000, hand over to the store manager.',
    rules: { keywords: ['bridal', 'manager'], on_low_confidence: true, confidence_threshold: 0.35, on_no_knowledge: false, max_turns_before_handoff: 5 } },
] as const;

interface Doc { key: string; source: string; title: string; path: string | null; chunks: string[] }
const DOCS: Doc[] = [
  { key: 'shipping', source: 'website', title: 'Shipping and delivery', path: '/shipping', chunks: [
    'We ship across India through Delhivery and Blue Dart. Orders placed before 2 pm are dispatched the same day. Metro cities (Hyderabad, Bengaluru, Chennai, Mumbai, Pune, Delhi) receive orders in 2 to 3 working days; other pin codes take 4 to 6 working days.',
    'Shipping is free on orders above Rs 1,499. Below that a flat Rs 79 is charged. Cash on delivery is available on orders up to Rs 10,000 with a Rs 49 handling fee. A tracking link is sent on WhatsApp as soon as the parcel is picked up.'] },
  { key: 'returns', source: 'website', title: 'Returns and exchanges', path: '/returns', chunks: [
    'Unused items with tags can be returned or exchanged within 7 days of delivery. Share the order number on WhatsApp and we arrange a free reverse pickup. Customised, stitched and altered pieces, and items bought on clearance, cannot be returned.',
    'Refunds go back to the original payment method in 5 to 7 working days after the item passes a quality check. For cash on delivery orders the refund is made by UPI. Size exchanges are free once per order.'] },
  { key: 'payments', source: 'website', title: 'Payment options', path: '/payments', chunks: [
    'We accept UPI (GPay, PhonePe, Paytm), all major credit and debit cards, net banking and cash on delivery. Payment links sent on WhatsApp are valid for 24 hours. A GST invoice is emailed for every order; share your GSTIN before paying to have it printed on the invoice.'] },
  { key: 'wholesale', source: 'website', title: 'Wholesale and bulk orders', path: '/wholesale', chunks: [
    'Wholesale pricing starts at 20 pieces per design. 20 to 49 pieces get 8% off, 50 pieces and above get 12% off, and 200 pieces and above are quoted individually. Bulk orders need a 50% advance and are dispatched in 7 to 10 working days.'] },
  { key: 'alterations', source: 'website', title: 'Tailoring and alterations', path: '/tailoring', chunks: [
    'Our in-house tailor is available Monday to Saturday, 10:30 am to 7:30 pm. Blouse stitching starts at Rs 650 (Rs 1,200 with lining and padding), fall and pico is Rs 150, and kurta alterations start at Rs 200. Standard delivery is 4 days; express 24-hour stitching costs Rs 300 extra.',
    'Bridal trials are by appointment only and take about 45 minutes. Book a slot on WhatsApp at least a day ahead.'] },
  { key: 'festive', source: 'website', title: 'Festive collection and offers', path: '/festive', chunks: [
    'The festive collection has Kanchipuram and Banarasi silk sarees from Rs 4,999, cotton kurta sets from Rs 1,299 and lehengas from Rs 7,499. Buy any 3 sarees and get 10% off the bill. Offers cannot be combined with wholesale pricing.'] },
  { key: 'sizes', source: 'file', title: 'Size-chart-and-fabric-care.pdf', path: null, chunks: [
    'Kurta size chart (bust in inches): XS 32, S 34, M 36, L 38, XL 40, XXL 42, 3XL 44. If you are between sizes, choose the larger size; kurtas have a one inch margin that our tailor can let out.',
    'Fabric care: dry clean silk sarees and store them in a muslin cloth. Wash cotton kurtas in cold water separately for the first two washes; pure cotton may shrink up to 3%. Do not iron directly on zari or embroidery.'] },
  { key: 'store', source: 'text', title: 'Store timings and address', path: null, chunks: [
    'Sunrise Boutique, Road No. 12, Banjara Hills, Hyderabad 500034. Open Monday to Saturday 10:30 am to 8:30 pm and Sunday 11 am to 6 pm. Closed on Ugadi and Diwali day. Parking is available in the basement. Phone: 040 5550 0142.'] },
  { key: 'internal', source: 'internal', title: 'Staff discount rules (internal)', path: null, chunks: [
    'Staff may give up to 5% extra discount on bills above Rs 10,000 without approval. Anything above 5% needs the store manager. Never offer extra discount on clearance items or bridal lehengas.'] },
  { key: 'qa1', source: 'qa1', title: 'Do you deliver outside India?', path: null, chunks: [
    'Question: Do you deliver outside India?\nAnswer: Yes, we ship to the UAE, Singapore, the UK and the USA through DHL. International delivery takes 7 to 10 working days and shipping starts at Rs 1,800.'] },
  { key: 'qa2', source: 'qa2', title: 'Is cash on delivery available?', path: null, chunks: [
    'Question: Is cash on delivery available?\nAnswer: Yes, on orders up to Rs 10,000 with a Rs 49 handling fee. It is not available for customised or stitched pieces.'] },
  { key: 'qa3', source: 'qa3', title: 'Can I cancel my order?', path: null, chunks: [
    'Question: Can I cancel my order?\nAnswer: You can cancel free of charge until the order is dispatched. After dispatch, refuse the parcel or use the 7-day return.'] },
  { key: 'learned', source: 'learning', title: 'Do you have a gift wrapping option?', path: null, chunks: [
    'Question: Do you have a gift wrapping option?\nAnswer: Yes, gift wrapping with a handwritten note is Rs 99 per item. Tell us the message when you place the order.'] },
];

// Conversations the AI agents answered on their own (sender 'bot'), each turn logged in ai_reply_events.
type Turn = { q: string; a: string | null; outcome: 'replied' | 'handed_off' | 'skipped' | 'error'; reason: string; doc?: string; conf?: number; flags?: string[] };
const AUTO: { agent: (typeof AGENTS)[number]['key']; intent: string; turns: Turn[] }[] = [
  { agent: 'sales', intent: 'purchase', turns: [
    { q: 'Hi, do you ship to Coimbatore? How many days will it take?', a: 'Yes, we deliver to Coimbatore in 4 to 6 working days through Delhivery. Shipping is free above Rs 1,499. Shall I share the festive collection?', outcome: 'replied', reason: 'answered', doc: 'shipping', conf: 0.91 },
    { q: 'Ok. Is cash on delivery there?', a: 'Yes, cash on delivery is available on orders up to Rs 10,000 with a Rs 49 handling fee.', outcome: 'replied', reason: 'answered', doc: 'qa2', conf: 0.94 }] },
  { agent: 'support', intent: 'support', turns: [
    { q: 'I bought a kurta last week, size M is tight. Can I exchange for L?', a: 'Of course. Size exchanges are free once per order within 7 days of delivery. Please share your order number and I will arrange the pickup.', outcome: 'replied', reason: 'answered', doc: 'returns', conf: 0.88 },
    { q: 'Order number is SB-2291', a: 'Thank you. I have noted order SB-2291 for a size exchange to L. Our team will confirm the pickup slot shortly.', outcome: 'replied', reason: 'answered_low_confidence', doc: 'returns', conf: 0.52 }] },
  { agent: 'sales', intent: 'pricing', turns: [
    { q: 'What is the minimum quantity for wholesale rate? I have a shop in Vijayawada.', a: 'Wholesale pricing starts at 20 pieces per design: 8% off for 20 to 49 pieces and 12% off for 50 and above. Bulk orders need a 50% advance. How many pieces are you looking at?', outcome: 'replied', reason: 'answered', doc: 'wholesale', conf: 0.93 },
    { q: 'Around 300 pieces mixed. Can I talk to the manager for a better rate?', a: null, outcome: 'handed_off', reason: 'handoff_keyword' }] },
  { agent: 'booking', intent: 'booking', turns: [
    { q: 'Can I book an alteration appointment this Saturday evening?', a: 'Yes. Our tailor has slots at 5:15 pm and 6:00 pm this Saturday. Which one suits you?', outcome: 'replied', reason: 'answered', doc: 'alterations', conf: 0.86 },
    { q: '6 pm please', a: 'Done. Your alteration appointment is booked for Saturday, 6:00 pm at our Banjara Hills store. See you then!', outcome: 'replied', reason: 'answered', doc: 'store', conf: 0.83 }] },
  { agent: 'support', intent: 'complaint', turns: [
    { q: 'The saree I received has a tear near the border. I want my refund, this is very disappointing', a: null, outcome: 'handed_off', reason: 'handoff_keyword' }] },
  { agent: 'booking', intent: 'other', turns: [
    { q: 'Sunday store open untundha? Timing enti?', a: 'Avunu, Sunday 11 am nundi 6 pm varaku open untundi. Address: Road No. 12, Banjara Hills, Hyderabad.', outcome: 'replied', reason: 'answered', doc: 'store', conf: 0.9 }] },
  { agent: 'support', intent: 'order_status', turns: [
    { q: 'My order shows delivered but I have not received anything. Order SB-2310', a: null, outcome: 'handed_off', reason: 'low_confidence', conf: 0.28 }] },
  { agent: 'sales', intent: 'pricing', turns: [
    { q: 'Is the buy 3 sarees offer valid on Banarasi silk also?', a: 'Yes, buy any 3 sarees from the festive collection, Banarasi silk included, and get 10% off the bill. It cannot be combined with wholesale pricing.', outcome: 'replied', reason: 'answered', doc: 'festive', conf: 0.87 },
    { q: 'Nice. Send me the payment link for 3 sarees from the photos I shared', a: null, outcome: 'handed_off', reason: 'model_handoff', conf: 0.61 }] },
  { agent: 'sales', intent: 'purchase', turns: [
    { q: 'Do you stitch blouses with my own fabric? What is the charge?', a: null, outcome: 'handed_off', reason: 'no_knowledge' }] },
  { agent: 'support', intent: 'support', turns: [
    { q: 'How do I wash the cotton kurta set? Will the colour go?', a: 'Wash it in cold water separately for the first two washes. Pure cotton can shrink up to 3%, so avoid hot water and tumble drying.', outcome: 'replied', reason: 'answered', doc: 'sizes', conf: 0.89, flags: ['url_stripped'] },
    { q: 'Thanks. Do you deliver to Dubai?', a: 'Yes, we ship to the UAE through DHL in 7 to 10 working days. International shipping starts at Rs 1,800.', outcome: 'replied', reason: 'answered', doc: 'qa1', conf: 0.95 }] },
  { agent: 'booking', intent: 'booking', turns: [
    { q: 'I need a bridal lehenga trial next week, budget around 80k', a: null, outcome: 'handed_off', reason: 'handoff_keyword' }] },
  { agent: 'sales', intent: 'sensitive_health', turns: [
    { q: 'I am 7 months pregnant, is this fabric dye safe for my skin allergy?', a: null, outcome: 'handed_off', reason: 'sensitive_topic', flags: ['sensitive_topic'] }] },
];

// Conversations a staff member answered with the assistant's suggested replies (ai_suggestions).
type Decision = 'accepted' | 'edited' | 'rejected' | 'shown';
const ASSIST: { q: string; options: string[]; sent: string; decision: Decision; doc?: string; intent: string; flags?: string[] }[] = [
  { q: 'Do you have the pink anarkali from your status in XL?', decision: 'accepted', intent: 'purchase', doc: 'sizes',
    options: ['Yes, the pink anarkali is available in XL (bust 40 inches). Shall I send the payment link?', 'XL is in stock. It is Rs 2,499 including GST. Would you like to order?', 'Yes, we have XL. Do you want the matching dupatta too?'],
    sent: 'Yes, the pink anarkali is available in XL (bust 40 inches). Shall I send the payment link?' },
  { q: 'Can you deliver before the 14th? It is for my sister\'s wedding in Pune', decision: 'edited', intent: 'purchase', doc: 'shipping',
    options: ['Pune orders reach in 2 to 3 working days. If you order today before 2 pm it will be dispatched today.', 'Yes, we can deliver to Pune before the 14th if the order is placed by tomorrow.'],
    sent: 'Pune orders reach in 2 to 3 working days. Order by tomorrow 2 pm and it will reach you by the 12th, well before the wedding.' },
  { q: 'I was charged twice on UPI for order SB-2345. Please check', decision: 'rejected', intent: 'complaint', doc: 'payments',
    options: ['Sorry about that. Double charges are usually reversed by the bank in 5 to 7 working days.', 'Please share the UPI reference numbers and we will check.'],
    sent: 'Very sorry for the trouble, Ravi. I can see both debits. I have refunded the second payment of Rs 3,298 just now; it will reflect in 2 to 3 days.' },
  { q: 'Will I get a GST invoice if I buy 60 pieces for my shop?', decision: 'accepted', intent: 'pricing', doc: 'payments',
    options: ['Yes. Share your GSTIN before paying and it will be printed on the invoice. For 60 pieces you also get 12% wholesale discount.', 'Yes, a GST invoice is emailed for every order.'],
    sent: 'Yes. Share your GSTIN before paying and it will be printed on the invoice. For 60 pieces you also get 12% wholesale discount.' },
  { q: 'Is the kurta pure cotton? Will it shrink after washing?', decision: 'accepted', intent: 'purchase', doc: 'sizes',
    options: ['It is pure cotton and may shrink up to 3%. Wash in cold water for the first two washes.', 'Yes, pure cotton. We suggest one size up if you are between sizes.'],
    sent: 'It is pure cotton and may shrink up to 3%. Wash in cold water for the first two washes.' },
  { q: 'I gave the wrong address. Can I change it? Order SB-2360', decision: 'edited', intent: 'order_status',
    options: ['We can change the address until the order is dispatched. Please share the new address.', 'Please send the correct address with pin code.'],
    sent: 'No problem. SB-2360 is not dispatched yet, so please share the new address with pin code and I will update it right away.' },
  { q: 'Do you have a matching dupatta for the green kurta set?', decision: 'shown', intent: 'purchase', doc: 'festive',
    options: ['Yes, a green chanderi dupatta with zari border is available for Rs 799.', 'We have two options: chanderi at Rs 799 and organza at Rs 999.'],
    sent: 'Yes ma\'am, sending you photos of two dupattas that go well with it.' },
  { q: 'Blouse stitching charges? I need it in 2 days', decision: 'accepted', intent: 'booking', doc: 'alterations',
    options: ['Blouse stitching starts at Rs 650 (Rs 1,200 with lining and padding). Express 24-hour stitching is Rs 300 extra.', 'Standard delivery is 4 days. For 2 days we suggest the express option.'],
    sent: 'Blouse stitching starts at Rs 650 (Rs 1,200 with lining and padding). Express 24-hour stitching is Rs 300 extra.' },
  { q: 'Courier person says address not found and is returning my parcel', decision: 'rejected', intent: 'order_status', doc: 'shipping', flags: ['pii_redacted'],
    options: ['Please share a landmark and an alternate phone number and we will ask the courier to try again.', 'A tracking link was sent on WhatsApp. You can contact the courier from there.'],
    sent: 'I have spoken to Delhivery, Meera. They will attempt delivery again tomorrow before noon and call you first.' },
  { q: 'Any discount if I take 3 sarees?', decision: 'edited', intent: 'pricing', doc: 'festive', flags: ['claim_price'],
    options: ['Yes, buy any 3 sarees and get 10% off the bill.', 'We have a festive offer: 10% off on 3 sarees.'],
    sent: 'Yes, buy any 3 sarees from the festive collection and get 10% off the bill. Which ones did you like?' },
];

const UNANSWERED: { q: string; n: number; status: 'open' | 'answered' | 'dismissed'; answer?: string; learned?: boolean }[] = [
  { q: 'Do you stitch blouses with my own fabric?', n: 7, status: 'open' },
  { q: 'Can I get the saree fall and pico done before delivery?', n: 5, status: 'open' },
  { q: 'Do you have an EMI option on cards?', n: 4, status: 'open' },
  { q: 'Is there a store in Bengaluru?', n: 3, status: 'open' },
  { q: 'Do you take old silk sarees in exchange?', n: 2, status: 'open' },
  { q: 'Can you make a custom size lehenga for a 6 year old?', n: 1, status: 'open' },
  { q: 'Do you have a gift wrapping option?', n: 6, status: 'answered', answer: 'Yes, gift wrapping with a handwritten note is Rs 99 per item. Tell us the message when you place the order.', learned: true },
  { q: 'Do you give a bill for corporate gifting orders?', n: 3, status: 'answered', answer: 'Yes, we give a GST invoice in the company name. Share the GSTIN and billing address before payment.' },
  { q: 'Can I pick up my online order from the store?', n: 2, status: 'answered', answer: 'Yes. Choose store pickup while ordering and collect it from Banjara Hills after you get the ready message, usually within 4 hours.' },
  { q: 'Are you hiring sales staff?', n: 2, status: 'dismissed' },
  { q: 'Please send good morning images daily', n: 1, status: 'dismissed' },
];

const NAMES = ['Ananya Krishnan', 'Farhan Sheikh', 'Sunita Agarwal', 'Harish Goud', 'Nandini Varma', 'Imran Khan', 'Bhavana Shetty', 'Tejas Kulkarni', 'Swathi Naidu', 'Rohit Malhotra', 'Geetha Raman',
  'Zoya Ali', 'Padma Chowdary', 'Aditya Verma', 'Shruti Hegde', 'Mahesh Babu', 'Fatima Begum', 'Vandana Mishra', 'Karthik Subramanian', 'Lavanya Reddy', 'Neha Jain', 'Sandeep Yadav'];
const CITY = ['Hyderabad', 'Coimbatore', 'Vijayawada', 'Pune', 'Bengaluru', 'Warangal', 'Chennai', 'Visakhapatnam'];

const normalize = (q: string) => q.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').replace(/\p{N}+/gu, '#').replace(/\s+/g, ' ').trim();

export async function seed(db: pg.Client, ctx: DemoCtx): Promise<void> {
  const { accountId: acc, userId: user } = ctx;
  const at = (minutesAgo: number) => new Date(ctx.now.getTime() - minutesAgo * 60_000);
  const DAY = 1440;

  // Provider: reads as configured, with a key that is NOT a real key. Every auto-reply switch stays off.
  await db.query(
    `INSERT INTO ai_configs(id,account_id,created_by,provider,model,api_key,system_prompt,is_active,auto_reply_enabled,instagram_auto_reply_enabled,instagram_ai_comments_enabled,auto_reply_max_per_conversation,handoff_agent_id,created_at)
     SELECT $1,$2,$3,$4,$5,$6,$7,true,false,false,false,5,$3,$8 WHERE NOT EXISTS (SELECT 1 FROM ai_configs WHERE account_id=$2) ON CONFLICT DO NOTHING`,
    [ctx.id('ai-config'), acc, user, PROVIDER, MODEL, ctx.encrypt('demo-not-a-real-key'),
      'You are the WhatsApp assistant for Sunrise Boutique, a women\'s ethnic wear store in Hyderabad. Be warm and brief. Answer only from the knowledge base; if you are not sure, say a team member will help.', at(40 * DAY)]);

  await db.query(
    `INSERT INTO ai_agent_profiles(account_id,business_name,business_type,website_url,instructions,greeting,tone,handoff_rules,setup_completed_at)
     VALUES($1,'Sunrise Boutique','Retail store',$2,$3,$4,'friendly',$5::jsonb,$6) ON CONFLICT DO NOTHING`,
    [acc, SITE,
      'We sell sarees, kurta sets, lehengas and dupattas from our Banjara Hills store and online across India. Quote prices in rupees including GST. Reply in the customer\'s language (English, Hindi or Telugu). Do not promise delivery dates that are not in the shipping policy.',
      'Namaste! Welcome to Sunrise Boutique. How can I help you today?',
      JSON.stringify({ keywords: ['human', 'manager', 'refund', 'complaint'], on_low_confidence: true, confidence_threshold: 0.4, on_no_knowledge: true, max_turns_before_handoff: 6 }),
      at(39 * DAY)]);

  for (const [i, a] of AGENTS.entries())
    await db.query(
      `INSERT INTO ai_agents(id,account_id,name,role,instructions,tone,channels,hours_mode,hours_from,hours_to,handoff_rules,enabled,is_default,position,created_by,created_at)
       SELECT $1,$2,$3,$4,$5,$6,$7::text[],$8,$9::time,$10::time,$11::jsonb,true,
         $12 AND NOT EXISTS (SELECT 1 FROM ai_agents WHERE account_id=$2 AND is_default),$13,$14,$15 ON CONFLICT DO NOTHING`,
      [ctx.id(`ai-agent-${a.key}`), acc, a.name, a.role, a.instructions, a.tone, a.key === 'booking' ? ['whatsapp'] : ['whatsapp', 'instagram'],
        a.hours ? 'during' : 'always', a.hours?.[0] ?? null, a.hours?.[1] ?? null, JSON.stringify(a.rules), a.isDefault, i, user, at((38 - i) * DAY)]);
  const present = new Set((await db.query(`SELECT id::text FROM ai_agents WHERE account_id=$1`, [acc])).rows.map((r: { id: string }) => r.id));
  const agentId = (key: string) => (present.has(ctx.id(`ai-agent-${key}`)) ? ctx.id(`ai-agent-${key}`) : null);

  // Knowledge: sources, their documents and chunks (keyword search works; there are no embeddings).
  const sources: { key: string; kind: string; title: string; url: string | null; status: string; pages: number; error: string | null; qa: boolean; admin: boolean; age: number }[] = [
    { key: 'website', kind: 'website', title: 'Sunrise Boutique website', url: SITE, status: 'ready', pages: 6, error: null, qa: false, admin: false, age: 36 },
    { key: 'file', kind: 'file', title: 'Size-chart-and-fabric-care.pdf', url: null, status: 'ready', pages: 1, error: null, qa: false, admin: false, age: 30 },
    { key: 'text', kind: 'text', title: 'Store timings and address', url: null, status: 'ready', pages: 1, error: null, qa: false, admin: false, age: 28 },
    { key: 'internal', kind: 'text', title: 'Staff discount rules (internal)', url: null, status: 'ready', pages: 1, error: null, qa: false, admin: true, age: 21 },
    { key: 'qa1', kind: 'text', title: 'Do you deliver outside India?', url: null, status: 'ready', pages: 1, error: null, qa: true, admin: false, age: 18 },
    { key: 'qa2', kind: 'text', title: 'Is cash on delivery available?', url: null, status: 'ready', pages: 1, error: null, qa: true, admin: false, age: 17 },
    { key: 'qa3', kind: 'text', title: 'Can I cancel my order?', url: null, status: 'ready', pages: 1, error: null, qa: true, admin: false, age: 9 },
    { key: 'blog', kind: 'sitemap', title: 'Style blog (sitemap)', url: 'https://blog.sunriseboutique.example/sitemap.xml', status: 'failed', pages: 0, error: 'robots_disallowed', qa: false, admin: false, age: 6 },
    { key: 'learning', kind: 'learning', title: 'Learned answers', url: null, status: 'ready', pages: 1, error: null, qa: false, admin: false, age: 12 },
  ];
  for (const s of sources)
    await db.query(
      `INSERT INTO ai_knowledge_sources(id,account_id,kind,url,title,status,page_limit,pages_indexed,last_crawled_at,error,created_by,created_at,updated_at,min_role,customer_facing,qa)
       VALUES($1,$2,$3,$4,$5,$6,50,$7,$8,$9,$10,$11,$8,$12,$13,$14) ON CONFLICT DO NOTHING`,
      [ctx.id(`ai-source-${s.key}`), acc, s.kind, s.url, s.title, s.status, s.pages, at(Math.min(s.age, 2) * DAY + 180), s.error, user, at(s.age * DAY),
        s.admin ? 'admin' : 'agent', !s.admin, s.qa]);
  const sourceRows = new Set((await db.query(`SELECT id::text FROM ai_knowledge_sources WHERE account_id=$1`, [acc])).rows.map((r: { id: string }) => r.id));
  const docId = (key: string) => ctx.id(`ai-doc-${key}`);
  const docs = DOCS.filter((d) => sourceRows.has(ctx.id(`ai-source-${d.source}`))); // the one learning source may already be someone else's row
  for (const d of docs) {
    const content = d.chunks.join('\n\n');
    await db.query(
      `INSERT INTO ai_knowledge_documents(id,account_id,created_by,title,content,source_id,source_url,content_hash,fetched_at,created_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,encode(sha256(convert_to($5,'UTF8')),'hex'),$8,$8) ON CONFLICT DO NOTHING`,
      [docId(d.key), acc, user, d.title, content, ctx.id(`ai-source-${d.source}`), d.path ? SITE + d.path : null, at(2 * DAY + 170)]);
    for (const [i, chunk] of d.chunks.entries())
      await db.query(
        `INSERT INTO ai_knowledge_chunks(id,document_id,account_id,chunk_index,content)
         SELECT $1,$2,$3,$4,$5 WHERE EXISTS (SELECT 1 FROM ai_knowledge_documents WHERE id=$2) ON CONFLICT DO NOTHING`,
        [ctx.id(`ai-chunk-${d.key}-${i}`), docId(d.key), acc, i, chunk]);
  }
  const seeded = new Set((await db.query(`SELECT id::text FROM ai_knowledge_documents WHERE account_id=$1`, [acc])).rows.map((r: { id: string }) => r.id));
  const doc = (key?: string) => (key && seeded.has(docId(key)) ? DOCS.find((d) => d.key === key)! : null);

  // Assistant features on, with a monthly token budget.
  await db.query(
    `INSERT INTO ai_workspace_settings(account_id,summaries_enabled,suggestions_enabled,assessment_enabled,insights_enabled,monthly_token_cap,updated_by,
       labelling_enabled,translation_enabled,translation_language,route_to_staff_enabled,pause_at_cap)
     VALUES($1,true,true,true,true,400000,$2,true,true,'hi',true,true) ON CONFLICT DO NOTHING`, [acc, user]);

  // The module's own contacts and conversations: 12 answered by the agents, 10 by staff with suggestions.
  const total = AUTO.length + ASSIST.length;
  const startOf = (n: number) => 90 + Math.floor((n * 29 * DAY) / total) + between(`start-${n}`, 0, 300); // minutes ago, spread over 30 days
  const msg = (n: number, j: number, sender: 'customer' | 'agent' | 'bot', text: string, when: Date) => db.query(
    `INSERT INTO messages(id,account_id,conversation_id,sender_type,sender_id,content_type,content_text,status,message_id,created_at)
     VALUES($1,$2,$3,$4,$5,'text',$6,$7,$8,$9) ON CONFLICT DO NOTHING`,
    [ctx.id(`ai-msg-${n}-${j}`), acc, ctx.id(`ai-conv-${n}`), sender, sender === 'agent' ? user : null, text, sender === 'customer' ? 'delivered' : 'read', `wamid.demo.ai.${n}.${j}`, when]);
  const conversation = async (n: number, lastText: string, lastAt: Date, handed: boolean, replies: number, closed: boolean) => {
    await db.query(
      `INSERT INTO contacts(id,account_id,user_id,phone,name,city,created_at,opted_in_at,opt_in_source)
       VALUES($1,$2,$3,$4,$5,$6,$7,$7,'import') ON CONFLICT DO NOTHING`,
      [ctx.id(`ai-contact-${n}`), acc, user, `+91 97${String(40000000 + n * 104729).slice(0, 8)}`, NAMES[n % NAMES.length], CITY[n % CITY.length], at(startOf(n) + 3 * DAY)]);
    await db.query(
      `INSERT INTO conversations(id,account_id,user_id,contact_id,whatsapp_config_id,status,last_message_text,last_message_at,unread_count,assigned_agent_id,created_at,lifecycle_state,ai_reply_count,ai_handoff_at,ai_handoff_summary)
       SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15 WHERE EXISTS (SELECT 1 FROM contacts WHERE id=$4) ON CONFLICT DO NOTHING`,
      [ctx.id(`ai-conv-${n}`), acc, user, ctx.id(`ai-contact-${n}`), ctx.numberId, closed ? 'closed' : 'open', lastText, lastAt, handed ? 1 : 0, handed ? user : null,
        at(startOf(n) + 5), closed ? 'resolved' : 'requesting', replies, handed ? lastAt : null,
        handed ? 'The assistant passed this chat to the team. The customer is waiting for a reply from a person.' : null]);
    return (await db.query(`SELECT 1 FROM conversations WHERE id=$1`, [ctx.id(`ai-conv-${n}`)])).rowCount === 1;
  };
  const usage = (key: string, conv: string | null, mode: string, prompt: number, completion: number, when: Date, model = MODEL) => db.query(
    `INSERT INTO ai_usage_log(id,account_id,conversation_id,mode,provider,model,prompt_tokens,completion_tokens,total_tokens,created_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING`,
    [ctx.id(`ai-usage-${key}`), acc, conv, mode, PROVIDER, model, prompt, completion, prompt + completion, when]);
  const assessment = (n: number, intent: string, text: string, msgIds: string[], when: Date) => {
    const model = n % 4 !== 0;
    const flags = { asked_price: intent === 'pricing', purchase_intent: intent === 'purchase' || intent === 'pricing', booking_intent: intent === 'booking',
      timeline_mentioned: /before|saturday|week|days/i.test(text), budget_mentioned: /budget|\d+k/i.test(text), decision_maker: intent === 'pricing', complaint: intent === 'complaint' };
    return db.query(
      `INSERT INTO ai_assessments(id,account_id,contact_id,conversation_id,intent,intent_confidence,lead_score,qualification,rationale,source_message_ids,source,model,prompt_version,created_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10::uuid[],$11,$12,'assess.v1',$13) ON CONFLICT DO NOTHING`,
      [ctx.id(`ai-assess-${n}`), acc, ctx.id(`ai-contact-${n}`), ctx.id(`ai-conv-${n}`), intent, between(`ic-${n}`, 62, 96),
        intent === 'sensitive_health' ? null : intent === 'purchase' || intent === 'pricing' ? between(`ls-${n}`, 62, 92) : between(`ls-${n}`, 15, 55),
        JSON.stringify({ ...flags, evidence_message_ids: msgIds.slice(0, 1), sensitive_categories: intent === 'sensitive_health' ? ['pregnancy_child_health'] : [],
          route_to_staff: intent === 'sensitive_health', flags: [] }),
        model ? `The customer is asking about ${intent.replace('_', ' ')}: "${text.slice(0, 120)}"` : '', msgIds, model ? 'model' : 'deterministic', model ? MODEL : null, when]);
  };

  for (const [i, c] of AUTO.entries()) {
    const n = i + 1;
    const start = startOf(n);
    const lastTurn = c.turns[c.turns.length - 1];
    const handed = lastTurn.outcome === 'handed_off';
    const replies = c.turns.filter((t) => t.a).length;
    if (!(await conversation(n, lastTurn.a ?? lastTurn.q, at(start - (c.turns.length - 1) * 6 - (lastTurn.a ? 1 : 0)), handed, replies, !handed && n % 2 === 0))) continue;
    const msgIds: string[] = [];
    for (const [j, t] of c.turns.entries()) {
      const asked = at(start - j * 6);
      const answered = at(start - j * 6 - 1);
      await msg(n, j * 2, 'customer', t.q, asked);
      msgIds.push(ctx.id(`ai-msg-${n}-${j * 2}`));
      if (t.a) await msg(n, j * 2 + 1, 'bot', t.a, answered);
      const cited = doc(t.doc);
      const prompt = t.outcome === 'skipped' ? 0 : between(`ep-${n}-${j}`, 1400, 3200);
      const completion = t.a ? between(`ec-${n}-${j}`, 60, 180) : t.outcome === 'handed_off' && t.conf !== undefined ? between(`ec-${n}-${j}`, 20, 60) : 0;
      const calledModel = t.a !== null || t.conf !== undefined;
      await db.query(
        `INSERT INTO ai_reply_events(id,account_id,conversation_id,contact_id,inbound_message_id,outcome,reason,customer_text,reply_text,sources,confidence,guard_flags,provider,model,prompt_tokens,completion_tokens,total_tokens,latency_ms,created_at,agent_id)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12::text[],$13,$14,$15,$16,$17,$18,$19,$20) ON CONFLICT DO NOTHING`,
        [ctx.id(`ai-event-${n}-${j}`), acc, ctx.id(`ai-conv-${n}`), ctx.id(`ai-contact-${n}`), `wamid.demo.ai.${n}.${j * 2}`, t.outcome, t.reason, t.q, t.a,
          JSON.stringify(cited ? [{ document_id: docId(cited.key), title: cited.title }] : []), t.conf ?? null, t.flags ?? [],
          calledModel ? PROVIDER : null, calledModel ? MODEL : null, calledModel ? prompt : 0, calledModel ? completion : 0, calledModel ? prompt + completion : 0,
          calledModel ? between(`el-${n}-${j}`, 900, 4200) : null, answered, agentId(c.agent)]);
      if (calledModel) await usage(`event-${n}-${j}`, ctx.id(`ai-conv-${n}`), 'auto_reply', prompt, completion, answered);
    }
    await assessment(n, c.intent, c.turns[0].q, msgIds, at(start - c.turns.length * 6));
    await usage(`assess-${n}`, ctx.id(`ai-conv-${n}`), 'assess', between(`ap-${n}`, 500, 900), between(`ac-${n}`, 60, 120), at(start - c.turns.length * 6));
  }

  // Skips and one failure, as the log shows them when the agent stands down (no customer text is kept for these).
  const quiet: [number, string, string, string | null][] = [[1, 'skipped', 'reply_cap', 'sales'], [3, 'skipped', 'automation_active', null], [6, 'skipped', 'media_only', 'booking'],
    [8, 'error', 'dispatch_failed', 'sales'], [10, 'skipped', 'workspace_ai_cap', 'support'], [4, 'handed_off', 'guard_blocked', 'booking']];
  for (const [k, [n, outcome, reason, agent]] of quiet.entries())
    await db.query(
      `INSERT INTO ai_reply_events(id,account_id,conversation_id,contact_id,outcome,reason,created_at,agent_id,guard_flags)
       SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9::text[] WHERE EXISTS (SELECT 1 FROM conversations WHERE id=$3) ON CONFLICT DO NOTHING`,
      [ctx.id(`ai-event-quiet-${k}`), acc, ctx.id(`ai-conv-${n}`), ctx.id(`ai-contact-${n}`), outcome, reason, at(Math.max(30, startOf(n) - 200 - k * 37)),
        agent ? agentId(agent) : null, reason === 'guard_blocked' ? ['claim_medical', 'injection_marker'] : []]);

  const suggestion = (key: string, n: number, kind: string, status: string, output: object, cited: Doc | null, flags: string[], version: string, when: Date,
    decided: Date | null, sent: string | null, distance: number | null) => db.query(
    `INSERT INTO ai_suggestions(id,account_id,conversation_id,kind,status,output,citations,guard_flags,provider,model,prompt_version,created_by,created_at,decided_by,decided_at,sent_message_id,edit_distance)
     VALUES($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8::text[],$9,$10,$11,$12,$13,$14,$15,$16,$17) ON CONFLICT DO NOTHING`,
    [ctx.id(`ai-suggestion-${key}`), acc, ctx.id(`ai-conv-${n}`), kind, status, JSON.stringify(output),
      JSON.stringify(cited ? [{ chunk_id: ctx.id(`ai-chunk-${cited.key}-0`), document_id: docId(cited.key), source_id: ctx.id(`ai-source-${cited.source}`), title: cited.title,
        source_url: cited.path ? SITE + cited.path : null }] : []),
      flags, kind === 'route_to_staff' ? null : PROVIDER, kind === 'route_to_staff' ? null : MODEL, version, user, when, decided ? user : null, decided, sent, distance]);

  for (const [i, c] of ASSIST.entries()) {
    const n = AUTO.length + i + 1;
    const start = startOf(n);
    if (!(await conversation(n, c.sent, at(start - 4), false, 0, n % 3 === 0))) continue;
    await msg(n, 0, 'customer', c.q, at(start));
    await msg(n, 1, 'agent', c.sent, at(start - 4));
    const cited = doc(c.doc);
    const used = c.decision === 'accepted' || c.decision === 'edited';
    for (const [k, text] of c.options.entries()) {
      // The first option carries the staff member's decision; the others were shown and left unused.
      const status = k === 0 ? c.decision : 'shown';
      await suggestion(`${n}-${k}`, n, 'reply', status, { text }, cited, k === 0 ? c.flags ?? [] : [], 'replies.v1', at(start - 1),
        status === 'shown' ? null : at(start - 3), k === 0 && used ? ctx.id(`ai-msg-${n}-1`) : null,
        k === 0 && used ? (c.decision === 'accepted' ? 0 : between(`ed-${n}`, 18, 74)) : null);
    }
    await usage(`suggest-${n}`, ctx.id(`ai-conv-${n}`), 'suggest', between(`sp-${n}`, 1600, 3400), between(`sc-${n}`, 150, 320), at(start - 1));
    if (i % 2 === 0) {
      await suggestion(`${n}-summary`, n, 'summary', i % 4 === 0 ? 'accepted' : 'shown',
        { summary: `The customer asked: "${c.q}" The team replied and the chat is waiting on the customer.`, openQuestions: ['Has the customer confirmed the order?'], nextSteps: ['Follow up tomorrow if there is no reply'] },
        null, [], 'summary.v1', at(start - 10), i % 4 === 0 ? at(start - 9) : null, null, null);
      await usage(`summary-${n}`, ctx.id(`ai-conv-${n}`), 'summary', between(`mp-${n}`, 900, 1800), between(`mc-${n}`, 90, 160), at(start - 10));
    }
    await assessment(n, c.intent, c.q, [ctx.id(`ai-msg-${n}-0`)], at(start - 1));
  }
  // A health question in an agent-handled chat was also routed to staff by the assistant.
  if ((await db.query(`SELECT 1 FROM conversations WHERE id=$1`, [ctx.id(`ai-conv-${AUTO.length}`)])).rowCount)
    await suggestion('route-1', AUTO.length, 'route_to_staff', 'shown', { categories: ['pregnancy_child_health'] }, null, ['sensitive_topic'], 'replies.v1', at(startOf(AUTO.length) - 20), null, null, null);

  // Thumbs on recent replies (one vote per reply for this user).
  const votes: [string, 'suggestion' | 'event', 'up' | 'down'][] = [
    [`${AUTO.length + 1}-0`, 'suggestion', 'up'], [`${AUTO.length + 4}-0`, 'suggestion', 'up'], [`${AUTO.length + 5}-0`, 'suggestion', 'up'], [`${AUTO.length + 8}-0`, 'suggestion', 'up'],
    [`${AUTO.length + 3}-0`, 'suggestion', 'down'], [`${AUTO.length + 9}-0`, 'suggestion', 'down'],
    ['1-0', 'event', 'up'], ['3-0', 'event', 'up'], ['4-1', 'event', 'up'], ['6-0', 'event', 'up'], ['10-1', 'event', 'up'], ['2-1', 'event', 'down'],
  ];
  for (const [key, kind, vote] of votes) {
    const target = ctx.id(kind === 'suggestion' ? `ai-suggestion-${key}` : `ai-event-${key}`);
    await db.query(
      `INSERT INTO ai_reply_ratings(id,account_id,suggestion_id,reply_event_id,user_id,vote,created_at,updated_at)
       SELECT $1,$2,$3,$4,$5,$6,x.created_at + interval '2 hours',x.created_at + interval '2 hours'
       FROM (SELECT created_at FROM ai_suggestions WHERE id=$3 UNION ALL SELECT created_at FROM ai_reply_events WHERE id=$4) x ON CONFLICT DO NOTHING`,
      [ctx.id(`ai-rating-${kind}-${key}`), acc, kind === 'suggestion' ? target : null, kind === 'event' ? target : null, user, vote]);
  }

  // Learnings: questions the agents could not answer, some answered by staff, one taught to the agent.
  for (const [i, u] of UNANSWERED.entries()) {
    const n = 1 + (i % total);
    const answered = u.status === 'answered';
    await db.query(
      `INSERT INTO ai_unanswered_questions(id,account_id,conversation_id,contact_id,question,normalized_question,occurrences,last_asked_at,status,answer,answered_by,answered_at,promoted_document_id,created_at)
       SELECT $1,$2,(SELECT id FROM conversations WHERE id=$3),(SELECT id FROM contacts WHERE id=$4),$5,$6,$7,$8,$9,$10,$11,$12,$13,$14 ON CONFLICT DO NOTHING`,
      [ctx.id(`ai-unanswered-${i}`), acc, ctx.id(`ai-conv-${n}`), ctx.id(`ai-contact-${n}`), u.q, normalize(u.q), u.n, at(i * 410 + 55), u.status, u.answer ?? null,
        answered ? user : null, answered ? at(i * 300 + 20) : null, u.learned && seeded.has(docId('learned')) ? docId('learned') : null, at(i * 410 + 55 + u.n * DAY)]);
  }

  // Usage for the other features over the last 30 days (the auto-reply, suggest, summary and assess calls above are already logged).
  const MODES: [string, number, number, number, number][] = [ // mode, prompt lo/hi, completion lo/hi
    ['auto_reply', 1400, 3200, 60, 180], ['suggest', 1600, 3400, 150, 320], ['label', 300, 600, 10, 30], ['translate', 120, 420, 100, 380],
    ['summary', 900, 1800, 90, 160], ['assess', 500, 900, 60, 120], ['draft', 700, 1500, 120, 300], ['insights', 2200, 4200, 250, 480]];
  for (let d = 0; d < 30; d++) {
    const weekend = [0, 6].includes(at(d * DAY).getDay());
    const rows = between(`rows-${d}`, weekend ? 5 : 9, weekend ? 9 : 16);
    for (let r = 0; r < rows; r++) {
      const [mode, pl, ph, cl, ch] = MODES[Math.floor(rand(`mode-${d}-${r}`) ** 1.6 * MODES.length)];
      // Today's rows stay before now; older days are spread through working hours.
      const minute = d === 0 ? between(`min-${d}-${r}`, 5, 80) : d * DAY + between(`min-${d}-${r}`, -420, 300);
      await usage(`day-${d}-${r}`, null, mode, between(`up-${d}-${r}`, pl, ph), between(`uc-${d}-${r}`, cl, ch), at(minute), mode === 'insights' ? 'gpt-5.4' : MODEL);
    }
  }
  // The month's token meter (what the budget bar reads), set once to what the log holds for this month.
  await db.query(
    `INSERT INTO usage_counters(account_id,metric,period,value)
     SELECT $1,'ai_tokens',to_char(now() AT TIME ZONE 'Asia/Kolkata','YYYY-MM'),COALESCE(sum(total_tokens),0) FROM ai_usage_log
     WHERE account_id=$1 AND created_at >= date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata'
     ON CONFLICT DO NOTHING`, [acc]);
}
