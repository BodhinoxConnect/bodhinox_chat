// Demo data, automation: canvas flows (versions, runs, events, tracked links), rules
// (automations with steps and logs), WhatsApp sequences (steps, subscribers, sends) and WhatsApp
// forms (with responses). Builds on core's number, tags (tag-1..6), contacts and conversations.
//
// Nothing here can send on its own: live flows and rules start on a keyword or a first message
// (inbound webhook only), event-started ones are paused, off or drafts, and sequence subscribers
// fall due days from now.
import crypto from 'node:crypto';
import type pg from 'pg';
import type { DemoCtx } from '../seed-demo';
import { compileFlowJson } from '../../../src/lib/whatsapp/forms/flow-json';
import type { FormDefinition } from '../../../src/lib/whatsapp/forms/types';

type Json = Record<string, unknown>;
interface NodeSeed { key: string; type: string; config: Json }
/** A run's shape: the nodes it passed, how it ended, and what it captured. */
interface PathSeed {
  nodes: string[];
  status: 'completed' | 'handed_off' | 'active' | 'timed_out' | 'failed' | 'cancelled';
  reason?: string;
  vars?: Json;
  /** node_key of a step whose link the run was sent (a tracked link row). */
  link?: { node: string; url: string };
}
interface FlowSeed {
  key: string;
  name: string;
  description: string;
  status: 'active' | 'paused' | 'draft';
  trigger_type: string;
  trigger_config: Json;
  folder?: string;
  /** Tied to the demo number; otherwise it listens on every number. */
  onNumber?: boolean;
  createdDaysAgo: number;
  nodes: NodeSeed[];
  runs: number;
  paths: PathSeed[];
}

const STORE = 'https://demostore.example';
const msg = (key: string, text: string, next: string): NodeSeed => ({ key, type: 'send_message', config: { text, next_node_key: next } });
const START = (next: string): NodeSeed => ({ key: 'start', type: 'start', config: { next_node_key: next } });
const END: NodeSeed = { key: 'end', type: 'end', config: {} };
const handoff = (key: string, note: string): NodeSeed => ({ key, type: 'handoff', config: { note } });

function flows(ctx: DemoCtx): FlowSeed[] {
  const tag = (n: number) => ctx.id(`tag-${n}`);
  return [
    {
      key: 'welcome', name: 'Welcome menu', status: 'active', folder: 'support', onNumber: true, createdDaysAgo: 45,
      description: 'Greets a customer who says hi and routes them to shopping, order tracking or the team.',
      trigger_type: 'keyword', trigger_config: { keywords: ['hi', 'hello', 'namaste', 'hey'], match_type: 'word' },
      nodes: [
        START('menu'),
        { key: 'menu', type: 'send_buttons', config: {
          text: 'Namaste {{contact.name}}! Welcome to Demo Store. How can we help you today?', footer_text: 'Reply any time, we are here 9 am to 8 pm',
          buttons: [
            { reply_id: 'shop', title: 'Shop new arrivals', next_node_key: 'shop_link' },
            { reply_id: 'track', title: 'Track my order', next_node_key: 'ask_order' },
            { reply_id: 'agent', title: 'Talk to us', next_node_key: 'to_team' },
          ] } },
        msg('shop_link', `Our festive collection is live: kurtas, sarees and juttis from Rs 499.\n${STORE}/new-arrivals\nFree delivery above Rs 999.`, 'tag_lead'),
        { key: 'tag_lead', type: 'set_tag', config: { mode: 'add', tag_id: tag(2), next_node_key: 'end' } },
        { key: 'ask_order', type: 'collect_input', config: { prompt_text: 'Please share your order number (for example 1042).', var_key: 'order_no', validation: 'number', max_attempts: 2, error_text: 'That does not look like an order number. Please send only the digits.', next_node_key: 'order_reply' } },
        msg('order_reply', 'Thanks! Order #{{vars.order_no}} is packed and leaves our warehouse today. You will get the tracking link by SMS.', 'end'),
        handoff('to_team', 'Customer asked to talk to the team from the welcome menu.'),
        END,
      ],
      runs: 48,
      paths: [
        { nodes: ['start', 'menu', 'shop_link', 'tag_lead', 'end'], status: 'completed', link: { node: 'shop_link', url: `${STORE}/new-arrivals` } },
        { nodes: ['start', 'menu', 'ask_order', 'order_reply', 'end'], status: 'completed', vars: { order_no: 1042 } },
        { nodes: ['start', 'menu', 'shop_link', 'tag_lead', 'end'], status: 'completed', link: { node: 'shop_link', url: `${STORE}/new-arrivals` } },
        { nodes: ['start', 'menu', 'to_team'], status: 'handed_off', reason: 'handoff' },
        { nodes: ['start', 'menu'], status: 'timed_out', reason: 'timeout' },
        { nodes: ['start', 'menu', 'ask_order'], status: 'active' },
      ],
    },
    {
      key: 'order-status', name: 'Order status', status: 'active', folder: 'support', onNumber: true, createdDaysAgo: 38,
      description: 'Answers "where is my order" with the order number and offers a human when needed.',
      trigger_type: 'keyword', trigger_config: { keywords: ['order', 'track', 'tracking', 'delivery status'], match_type: 'contains' },
      nodes: [
        START('ask_order'),
        { key: 'ask_order', type: 'collect_input', config: { prompt_text: 'Sure, let me check. What is your order number?', var_key: 'order_no', validation: 'number', max_attempts: 2, next_node_key: 'has_order' } },
        { key: 'has_order', type: 'condition', config: { subject: 'var', subject_key: 'order_no', operator: 'present', true_next: 'status', false_next: 'to_team' } },
        msg('status', 'Order #{{vars.order_no}} is out for delivery with Delhivery and should reach you by tomorrow evening.', 'helpful'),
        { key: 'helpful', type: 'send_buttons', config: { text: 'Did that answer your question?', buttons: [
          { reply_id: 'yes', title: 'Yes, thank you', next_node_key: 'bye' },
          { reply_id: 'no', title: 'I need help', next_node_key: 'to_team' },
        ] } },
        msg('bye', 'Happy to help! Thank you for shopping with Demo Store.', 'end'),
        handoff('to_team', 'Order status: the customer needs help with their order.'),
        END,
      ],
      runs: 36,
      paths: [
        { nodes: ['start', 'ask_order', 'has_order', 'status', 'helpful', 'bye', 'end'], status: 'completed', vars: { order_no: 1057 } },
        { nodes: ['start', 'ask_order', 'has_order', 'status', 'helpful', 'to_team'], status: 'handed_off', reason: 'handoff', vars: { order_no: 1031 } },
        { nodes: ['start', 'ask_order', 'has_order', 'status', 'helpful', 'bye', 'end'], status: 'completed', vars: { order_no: 1066 } },
        { nodes: ['start', 'ask_order', 'has_order', 'status', 'helpful'], status: 'active', vars: { order_no: 1071 } },
        { nodes: ['start', 'ask_order', 'has_order', 'status'], status: 'failed', reason: 'send_failed', vars: { order_no: 1049 } },
      ],
    },
    {
      key: 'festive', name: 'Diwali festive offer', status: 'active', folder: 'sales', createdDaysAgo: 21,
      description: 'Shares the festive collection and a coupon with anyone who asks about the sale.',
      trigger_type: 'keyword', trigger_config: { keywords: ['diwali', 'offer', 'sale', 'discount'], match_type: 'contains' },
      nodes: [
        START('offer'),
        { key: 'offer', type: 'send_buttons', config: {
          header_text: 'Diwali Dhamaka', text: 'Flat 15% off on all ethnic wear till Sunday, plus a free gift box on orders above Rs 2,499.',
          buttons: [
            { reply_id: 'view', title: 'View collection', next_node_key: 'collection' },
            { reply_id: 'coupon', title: 'Get my coupon', next_node_key: 'coupon' },
          ] } },
        msg('collection', `Here is the festive collection, handpicked for you:\n${STORE}/diwali`, 'tag_offer'),
        msg('coupon', `Use code DIWALI15 at checkout for 15% off. Valid till Sunday midnight.\n${STORE}/diwali?coupon=DIWALI15`, 'tag_offer'),
        { key: 'tag_offer', type: 'set_tag', config: { mode: 'add', tag_id: tag(6), next_node_key: 'end' } },
        END,
      ],
      runs: 30,
      paths: [
        { nodes: ['start', 'offer', 'coupon', 'tag_offer', 'end'], status: 'completed', link: { node: 'coupon', url: `${STORE}/diwali?coupon=DIWALI15` } },
        { nodes: ['start', 'offer', 'collection', 'tag_offer', 'end'], status: 'completed', link: { node: 'collection', url: `${STORE}/diwali` } },
        { nodes: ['start', 'offer'], status: 'timed_out', reason: 'timeout' },
        { nodes: ['start', 'offer', 'coupon', 'tag_offer', 'end'], status: 'completed', link: { node: 'coupon', url: `${STORE}/diwali?coupon=DIWALI15` } },
      ],
    },
    {
      key: 'bulk', name: 'Bulk order enquiry', status: 'active', folder: 'sales', createdDaysAgo: 14,
      description: 'Sends the bulk order form to wholesale buyers and hands the lead to sales.',
      trigger_type: 'keyword', trigger_config: { keywords: ['bulk', 'wholesale', 'reseller'], match_type: 'contains' },
      nodes: [
        START('intro'),
        msg('intro', 'We offer wholesale pricing from 50 pieces, with 12% off and free shipping across India.', 'form'),
        { key: 'form', type: 'send_form', config: { form_id: ctx.id('form-bulk'), cta: 'Share requirement', body: 'Tell us what you need and we will send a quote within 2 working hours.', var_key: 'enquiry', next_node_key: 'tag_wholesale' } },
        { key: 'tag_wholesale', type: 'set_tag', config: { mode: 'add', tag_id: tag(4), next_node_key: 'assign' } },
        { key: 'assign', type: 'assign_agent', config: { mode: 'round_robin', next_node_key: 'thanks' } },
        msg('thanks', 'Thank you! Our wholesale team will call you shortly with a quote.', 'end'),
        END,
      ],
      runs: 9,
      paths: [
        { nodes: ['start', 'intro', 'form', 'tag_wholesale', 'assign', 'thanks', 'end'], status: 'completed', vars: { enquiry_quantity: 80, enquiry_category: 'kurtas' } },
        { nodes: ['start', 'intro', 'form'], status: 'active' },
        { nodes: ['start', 'intro', 'form', 'tag_wholesale', 'assign', 'thanks', 'end'], status: 'completed', vars: { enquiry_quantity: 150, enquiry_category: 'sarees' } },
      ],
    },
    {
      key: 'cart', name: 'Abandoned cart reminder', status: 'paused', folder: 'sales', createdDaysAgo: 30,
      description: 'An hour after a cart is left behind, nudges the customer to complete the order.',
      trigger_type: 'cart_abandoned', trigger_config: {},
      nodes: [
        START('wait_hour'),
        { key: 'wait_hour', type: 'smart_delay', config: { mode: 'duration', amount: 1, unit: 'hours', next_node_key: 'remind' } },
        { key: 'remind', type: 'send_buttons', config: { text: 'Hi {{contact.name}}, you left something in your cart! Your items are reserved for the next 24 hours.', buttons: [
          { reply_id: 'buy', title: 'Complete my order', next_node_key: 'checkout' },
          { reply_id: 'help', title: 'I have a question', next_node_key: 'to_team' },
        ] } },
        msg('checkout', `Here is your cart, ready to check out. Use code COMEBACK5 for an extra 5% off.\n${STORE}/cart`, 'end'),
        handoff('to_team', 'Abandoned cart: the customer has a question before buying.'),
        END,
      ],
      runs: 14,
      paths: [
        { nodes: ['start', 'wait_hour', 'remind', 'checkout', 'end'], status: 'completed', link: { node: 'checkout', url: `${STORE}/cart` } },
        { nodes: ['start', 'wait_hour', 'remind'], status: 'timed_out', reason: 'timeout' },
        { nodes: ['start', 'wait_hour', 'remind', 'to_team'], status: 'handed_off', reason: 'handoff' },
        { nodes: ['start', 'wait_hour'], status: 'cancelled', reason: 'cancelled_by_user' },
      ],
    },
    {
      key: 'appointment', name: 'Appointment reminder', status: 'draft', createdDaysAgo: 3,
      description: 'Confirms a booking and reminds the customer a day before their visit.',
      trigger_type: 'appointment_booked', trigger_config: {},
      nodes: [
        START('confirm'),
        msg('confirm', 'Your appointment at Demo Store, Banjara Hills is confirmed for {{vars.appointment_local_time}}. See you soon!', 'wait_day'),
        { key: 'wait_day', type: 'smart_delay', config: { mode: 'duration', amount: 1, unit: 'days', next_node_key: 'remind' } },
        { key: 'remind', type: 'send_buttons', config: { text: 'A gentle reminder: your appointment is coming up at {{vars.appointment_local_time}}. Will you be able to make it?', buttons: [
          { reply_id: 'yes', title: 'Yes, I will be there', next_node_key: 'see_you' },
          { reply_id: 'change', title: 'Reschedule', next_node_key: 'to_team' },
        ] } },
        msg('see_you', 'Wonderful, see you then! Please carry a valid ID.', 'end'),
        handoff('to_team', 'Appointment reminder: the customer wants to reschedule.'),
        END,
      ],
      runs: 0, paths: [],
    },
  ];
}

interface RuleSeed {
  key: string; name: string; description: string; trigger_type: string; trigger_config: Json; active: boolean; logs: number; createdDaysAgo: number;
  steps: { type: string; config: Json; parent?: number; branch?: 'yes' | 'no' }[];
}

function rules(ctx: DemoCtx): RuleSeed[] {
  const tag = (n: number) => ctx.id(`tag-${n}`);
  return [
    { key: 'welcome', name: 'Welcome new customers', description: 'Greets a customer on their first message and tags them as a new lead.', createdDaysAgo: 60,
      trigger_type: 'first_inbound_message', trigger_config: {}, active: true, logs: 24,
      steps: [
        { type: 'send_message', config: { text: 'Namaste! Thank you for messaging Demo Store. We usually reply within 10 minutes between 9 am and 8 pm.' } },
        { type: 'add_tag', config: { tag_id: tag(2) } },
      ] },
    { key: 'price-list', name: 'Price list request', description: 'Sends the price list and assigns the chat to a sales agent.', createdDaysAgo: 40,
      trigger_type: 'keyword_match', trigger_config: { keywords: ['price', 'price list', 'rate card', 'catalogue'], match_type: 'contains' }, active: true, logs: 18,
      steps: [
        { type: 'send_message', config: { text: `Here is our latest price list: ${STORE}/price-list. Wholesale rates start at 50 pieces.` } },
        { type: 'add_tag', config: { tag_id: tag(4) } },
        { type: 'assign_conversation', config: { mode: 'round_robin' } },
      ] },
    { key: 'cod', name: 'COD order confirmation', description: 'Confirms cash-on-delivery orders and follows up if the customer goes quiet.', createdDaysAgo: 33,
      trigger_type: 'keyword_match', trigger_config: { keywords: ['cod', 'cash on delivery'], match_type: 'word' }, active: true, logs: 15,
      steps: [
        { type: 'send_message', config: { text: 'Yes, we offer cash on delivery across India for orders up to Rs 5,000. Reply CONFIRM to place your order.' } },
        { type: 'wait', config: { amount: 30, unit: 'minutes' } },
        { type: 'send_message', config: { text: 'Still thinking it over? Your items are in stock and ship within 24 hours.' } },
      ] },
    { key: 'returns', name: 'Return or refund request', description: 'Shares the return policy, tags the chat for support and assigns it.', createdDaysAgo: 28,
      trigger_type: 'keyword_match', trigger_config: { keywords: ['return', 'refund', 'exchange'], match_type: 'word' }, active: true, logs: 11,
      steps: [
        { type: 'send_message', config: { text: 'Sorry for the trouble! Returns and exchanges are free within 7 days of delivery. An agent will arrange your pickup.' } },
        { type: 'add_tag', config: { tag_id: tag(5) } },
        { type: 'assign_conversation', config: { mode: 'specific', agent_id: ctx.userId } },
      ] },
    { key: 'after-hours', name: 'After-hours auto reply', description: 'Lets customers know the shop is closed between 8 pm and 9 am.', createdDaysAgo: 52,
      trigger_type: 'new_message_received', trigger_config: {}, active: false, logs: 9,
      steps: [
        { type: 'condition', config: { subject: 'time_of_day', operand: '20:00-09:00', timezone: 'Asia/Kolkata' } },
        { type: 'send_message', config: { text: 'Thanks for your message. Our shop is closed right now; we will reply first thing after 9 am.' }, parent: 0, branch: 'yes' },
      ] },
    { key: 'vip', name: 'VIP tagged: alert the team', description: 'Notifies the admins and sends a thank-you when a customer becomes a VIP.', createdDaysAgo: 5,
      trigger_type: 'tag_added', trigger_config: { tag_id: tag(1) }, active: false, logs: 0,
      steps: [
        { type: 'notify_team', config: { audience: 'admins', text: '{{contact.name}} was tagged VIP. Give them priority service.' } },
        { type: 'send_message', config: { text: 'You are now a Demo Store VIP! Enjoy early access to every sale and free express delivery.' } },
      ] },
  ];
}

interface SequenceSeed {
  key: string; name: string; status: 'active' | 'paused'; exit_on_reply: boolean; exit_on_purchase: boolean; exitTag?: number; createdDaysAgo: number;
  steps: { amount: number; unit: 'minutes' | 'hours' | 'days'; text: string }[];
  subscribers: number;
  /** First contact number; ranges do not overlap so one contact is in one sequence. */
  from: number;
}

const SEQUENCES: SequenceSeed[] = [
  { key: 'welcome-series', name: 'New customer welcome series', status: 'active', exit_on_reply: false, exit_on_purchase: false, createdDaysAgo: 35, subscribers: 18, from: 1,
    steps: [
      { amount: 5, unit: 'minutes', text: 'Welcome to the Demo Store family, {{contact.name}}! Here is 10% off your first order: WELCOME10.' },
      { amount: 1, unit: 'days', text: `Our bestsellers this week: handblock kurtas, Banarasi dupattas and Kolhapuri chappals. Take a look: ${STORE}/bestsellers` },
      { amount: 3, unit: 'days', text: 'Did you know? We deliver in 3 to 4 days anywhere in India, and returns are free for 7 days.' },
      { amount: 7, unit: 'days', text: 'Your WELCOME10 code expires tomorrow. Shall we help you pick something?' },
    ] },
  { key: 'cart-recovery', name: 'Abandoned cart recovery', status: 'active', exit_on_reply: true, exit_on_purchase: true, createdDaysAgo: 20, subscribers: 12, from: 19,
    steps: [
      { amount: 1, unit: 'hours', text: 'You left something behind! Your cart is saved and ready when you are.' },
      { amount: 1, unit: 'days', text: 'Good news: the items in your cart are still in stock. Order today and we ship tomorrow morning.' },
      { amount: 3, unit: 'days', text: 'Last reminder: take 5% off your cart with code COMEBACK5, valid for 24 hours.' },
    ] },
  { key: 'post-purchase', name: 'Post-purchase care and review', status: 'paused', exit_on_reply: false, exit_on_purchase: false, exitTag: 5, createdDaysAgo: 12, subscribers: 8, from: 31,
    steps: [
      { amount: 2, unit: 'days', text: 'Your order is on its way! Wash care tip: hand wash handblock prints in cold water to keep the colours bright.' },
      { amount: 7, unit: 'days', text: 'How was your order? Reply with a rating from 1 to 5; it takes ten seconds and helps us a lot.' },
      { amount: 21, unit: 'days', text: 'New arrivals have landed. As a returning customer you get early access for 48 hours.' },
    ] },
];

interface FormSeed { key: string; name: string; category: string; published: boolean; metaFlowId?: string; createdDaysAgo: number; definition: FormDefinition; answers: (i: number) => Json; responses: number }

const NAMES = ['Asha Traders', 'Sri Lakshmi Boutique', 'Kapoor Garments', 'Menon Textiles', 'Royal Ethnic House', 'Sunrise Traders', 'Pooja Fashions'];
const PEOPLE = ['Asha Sharma', 'Ravi Iyer', 'Priya Nair', 'Arjun Gupta', 'Meera Patel', 'Vikram Rao', 'Divya Menon', 'Rahul Singh', 'Sneha Das'];

const FORMS: FormSeed[] = [
  { key: 'bulk', name: 'Bulk order enquiry', category: 'LEAD_GENERATION', published: true, metaFlowId: '1203948576610001', createdDaysAgo: 16, responses: 14,
    definition: { version: 1, success_message: 'Thank you! Our wholesale team will send your quote within 2 working hours.', screens: [
      { id: 'ENQUIRY', title: 'Bulk order enquiry', button_label: 'Request quote', fields: [
        { id: 'intro', type: 'heading', label: 'Tell us what you need' },
        { id: 'full_name', type: 'short_text', label: 'Your name', required: true, save_to: { kind: 'contact_field', field: 'name' } },
        { id: 'business', type: 'short_text', label: 'Business name', required: true, save_to: { kind: 'contact_field', field: 'company' } },
        { id: 'category', type: 'dropdown', label: 'Product category', required: true, options: [
          { id: 'kurtas', title: 'Kurtas and kurta sets' }, { id: 'sarees', title: 'Sarees' }, { id: 'footwear', title: 'Juttis and chappals' }, { id: 'gifting', title: 'Festive gift boxes' }] },
        { id: 'quantity', type: 'number', label: 'Quantity (pieces)', required: true, helper: 'Minimum 50 pieces' },
        { id: 'timeline', type: 'radio', label: 'When do you need it?', required: true, options: [
          { id: 'week', title: 'Within a week' }, { id: 'month', title: 'This month' }, { id: 'exploring', title: 'Just exploring' }] },
        { id: 'updates', type: 'opt_in', label: 'Send me wholesale offers on WhatsApp' },
      ] }] },
    answers: (i) => ({ full_name: PEOPLE[i % PEOPLE.length], business: NAMES[i % NAMES.length], category: ['kurtas', 'sarees', 'footwear', 'gifting'][i % 4],
      quantity: [60, 80, 120, 150, 250, 500][i % 6], timeline: ['week', 'month', 'month', 'exploring'][i % 4], updates: i % 3 !== 0 }) },
  { key: 'consult', name: 'Book a styling consultation', category: 'APPOINTMENT_BOOKING', published: true, metaFlowId: '1203948576610002', createdDaysAgo: 10, responses: 9,
    definition: { version: 1, success_message: 'Your consultation request is in. We will confirm the slot on WhatsApp.', screens: [
      { id: 'DETAILS', title: 'Your details', button_label: 'Next', fields: [
        { id: 'customer_name', type: 'short_text', label: 'Full name', required: true },
        { id: 'email', type: 'email', label: 'Email', save_to: { kind: 'contact_field', field: 'email' } },
        { id: 'occasion', type: 'dropdown', label: 'Occasion', required: true, options: [
          { id: 'wedding', title: 'Wedding' }, { id: 'festival', title: 'Festival' }, { id: 'office', title: 'Office wear' }, { id: 'other', title: 'Something else' }] },
      ] },
      { id: 'SLOT', title: 'Pick a slot', button_label: 'Book consultation', fields: [
        { id: 'visit_date', type: 'date', label: 'Preferred date', required: true },
        { id: 'time_slot', type: 'radio', label: 'Preferred time', required: true, options: [
          { id: 'morning', title: '11 am to 1 pm' }, { id: 'afternoon', title: '2 pm to 4 pm' }, { id: 'evening', title: '5 pm to 7 pm' }] },
        { id: 'notes', type: 'long_text', label: 'Anything to add?', max: 300 },
      ] }] },
    answers: (i) => ({ customer_name: PEOPLE[(i + 3) % PEOPLE.length], email: `${PEOPLE[(i + 3) % PEOPLE.length].toLowerCase().replace(' ', '.')}@example.com`,
      occasion: ['wedding', 'festival', 'office', 'wedding', 'other'][i % 5], visit_date: `2026-12-${String(8 + (i % 14)).padStart(2, '0')}`,
      time_slot: ['morning', 'afternoon', 'evening'][i % 3], ...(i % 2 ? { notes: ['Looking for a bridal lehenga under Rs 40,000', 'Need outfits for a family of four', 'Prefer pastel shades', 'Will come with my mother'][i % 4] } : {}) }) },
  { key: 'feedback', name: 'Delivery feedback', category: 'SURVEY', published: false, createdDaysAgo: 2, responses: 0,
    definition: { version: 1, success_message: 'Thank you for your feedback!', screens: [
      { id: 'FEEDBACK', title: 'How did we do?', button_label: 'Send feedback', fields: [
        { id: 'rating', type: 'radio', label: 'Rate your delivery', required: true, options: [
          { id: 'great', title: 'Great' }, { id: 'good', title: 'Good' }, { id: 'okay', title: 'Okay' }, { id: 'poor', title: 'Poor' }] },
        { id: 'liked', type: 'checkboxes', label: 'What did you like?', options: [
          { id: 'speed', title: 'Fast delivery' }, { id: 'packing', title: 'Neat packing' }, { id: 'quality', title: 'Product quality' }, { id: 'support', title: 'Helpful support' }] },
        { id: 'comments', type: 'long_text', label: 'Comments', max: 400 },
      ] }] },
    answers: () => ({}) },
];

/** The events a run leaves behind, in order, following the engine's event types. */
function runEvents(flow: FlowSeed, path: PathSeed): { type: string; node: string | null; payload: Json }[] {
  const byKey = new Map(flow.nodes.map((n) => [n.key, n]));
  const out: { type: string; node: string | null; payload: Json }[] = [{ type: 'started', node: null, payload: { trigger: flow.trigger_type } }];
  path.nodes.forEach((key, i) => {
    const node = byKey.get(key)!;
    const next = path.nodes[i + 1];
    const last = i === path.nodes.length - 1;
    out.push({ type: 'node_entered', node: key, payload: {} });
    if (node.type === 'send_message' || node.type === 'send_buttons' || node.type === 'collect_input') {
      if (last && path.status === 'failed') { out.push({ type: 'error', node: key, payload: { reason: path.reason ?? 'send_failed', detail: 'Message failed to send: the customer is outside the 24-hour window (131047).' } }); return; }
      out.push({ type: 'message_sent', node: key, payload: {} });
    }
    if (node.type === 'send_form') out.push({ type: 'form_sent', node: key, payload: {} });
    if (node.type === 'smart_delay') out.push({ type: 'delay_scheduled', node: key, payload: next ? { advancing_to: next } : {} });
    if (node.type === 'assign_agent') out.push({ type: 'agent_assigned', node: key, payload: { advancing_to: next } });
    if (node.type === 'handoff') out.push({ type: 'handoff', node: key, payload: { note: node.config.note } });
    if (!next) {
      if (path.status === 'timed_out') out.push({ type: 'timeout', node: key, payload: { reason: 'timeout' } });
      if (node.type === 'end') out.push({ type: 'completed', node: key, payload: {} });
      return;
    }
    if (node.type === 'send_buttons') {
      const button = (node.config.buttons as { reply_id: string; next_node_key: string }[]).find((b) => b.next_node_key === next);
      out.push({ type: 'reply_received', node: key, payload: { reply_id: button?.reply_id ?? null, advancing_to: next } });
    }
    if (node.type === 'collect_input') out.push({ type: 'reply_received', node: key, payload: { captured_key: node.config.var_key, advancing_to: next } });
    if (node.type === 'send_form') out.push({ type: 'form_submitted', node: key, payload: { captured_key: node.config.var_key, advancing_to: next } });
  });
  return out;
}

export async function seed(db: pg.Client, ctx: DemoCtx): Promise<void> {
  const at = (minutesAgo: number) => new Date(ctx.now.getTime() - minutesAgo * 60_000);
  const days = (n: number) => at(n * 1440);
  const A = ctx.accountId;
  const conversationOf = (contact: number) => (contact <= ctx.conversations ? ctx.conversationId(contact) : null);

  // ---- forms first: the bulk-order flow sends one ----
  for (const form of FORMS) {
    await db.query(
      `INSERT INTO whatsapp_forms(id,account_id,user_id,name,category,definition,flow_json,meta_flow_id,status,uses_endpoint,published_at,whatsapp_config_id,waba_id,created_at,updated_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,false,$10,$11,$12,$13,$14) ON CONFLICT DO NOTHING`,
      [ctx.id(`form-${form.key}`), A, ctx.userId, form.name, form.category, JSON.stringify(form.definition),
        form.published ? JSON.stringify(compileFlowJson(form.definition, { usesEndpoint: false })) : null, form.metaFlowId ?? null,
        form.published ? 'published' : 'draft', form.published ? days(form.createdDaysAgo - 1) : null, ctx.numberId, form.published ? 'demo-waba-1' : null,
        days(form.createdDaysAgo), days(Math.max(form.createdDaysAgo - 1, 0))]);
    for (let i = 0; i < form.responses; i++) {
      const contact = 1 + ((i * 7 + form.key.length * 5) % ctx.contacts);
      await db.query(
        `INSERT INTO whatsapp_form_responses(id,account_id,form_id,contact_id,conversation_id,message_id,response,created_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
        [ctx.id(`form-${form.key}-response-${i}`), A, ctx.id(`form-${form.key}`), ctx.contactId(contact), conversationOf(contact),
          `wamid.demo.form.${form.key}.${i}`, JSON.stringify(form.answers(i)), at(90 + i * 517)]);
    }
  }

  // Each inserted response queues an events.dispatch job (the form.submitted trigger). Demo
  // submissions must not start anything, so only those pending jobs, for this account's seeded
  // responses, are removed; the domain_events rows stay.
  const responseIds = FORMS.flatMap((form) => Array.from({ length: form.responses }, (_, i) => ctx.id(`form-${form.key}-response-${i}`)));
  const cleared = await db.query(
    `DELETE FROM jobs j USING domain_events d
     WHERE j.type='events.dispatch' AND j.status='pending' AND j.tenant_id=$1 AND j.payload->>'eventId'=d.id::text
       AND d.account_id=$1 AND d.type='form.submitted' AND d.subject_kind='form_response' AND d.subject_id=ANY($2::uuid[])`,
    [A, responseIds]);
  if (cleared.rowCount) console.log(`  automation: removed ${cleared.rowCount} pending events.dispatch jobs of the seeded form responses`);

  // ---- flow folders ----
  for (const [key, name] of [['sales', 'Sales and offers'], ['support', 'Customer support']])
    await db.query(`INSERT INTO flow_folders(id,account_id,channel,name,created_by,created_at) VALUES($1,$2,'whatsapp',$3,$4,$5) ON CONFLICT DO NOTHING`,
      [ctx.id(`flow-folder-${key}`), A, name, ctx.userId, days(46)]);

  // ---- flows, their published version, runs, events and tracked links ----
  // Runs in progress take contacts from the end of the list, one each: a contact has one live run at a time.
  let waiting = ctx.contacts;
  for (const [f, flow] of flows(ctx).entries()) {
    const flowId = ctx.id(`flow-${flow.key}`);
    const versionId = flow.status === 'draft' ? null : ctx.id(`flow-${flow.key}-v1`);
    const inserted = await db.query(
      `INSERT INTO flows(id,account_id,user_id,name,description,status,trigger_type,trigger_config,entry_node_id,execution_count,last_executed_at,created_at,updated_at,whatsapp_config_id,channel_scope,folder_id)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,'start',$9,$10,$11,$12,$13,'whatsapp',$14) ON CONFLICT DO NOTHING`,
      [flowId, A, ctx.userId, flow.name, flow.description, flow.status, flow.trigger_type, JSON.stringify(flow.trigger_config), flow.runs,
        flow.runs ? at(35 + f * 50) : null, days(flow.createdDaysAgo), days(Math.max(flow.createdDaysAgo - 2, 0)), flow.onNumber ? ctx.numberId : null,
        flow.folder ? ctx.id(`flow-folder-${flow.folder}`) : null]);
    for (const node of flow.nodes)
      await db.query(`INSERT INTO flow_nodes(id,account_id,flow_id,node_key,node_type,config,created_at) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
        [ctx.id(`flow-${flow.key}-node-${node.key}`), A, flowId, node.key, node.type, JSON.stringify(node.config), days(flow.createdDaysAgo)]);
    if (versionId) {
      // The version is the draft as stored, so the builder shows no unpublished changes.
      await db.query(
        `INSERT INTO flow_versions(id,account_id,flow_id,version,trigger_type,trigger_config,extra_triggers,entry_node_id,fallback_policy,channel_scope,nodes,published_by,published_at)
         SELECT $1,f.account_id,f.id,1,f.trigger_type,f.trigger_config,f.extra_triggers,f.entry_node_id,f.fallback_policy,f.channel_scope,
           (SELECT jsonb_agg(jsonb_build_object('node_key',n.node_key,'node_type',n.node_type,'config',n.config,'position_x',n.position_x,'position_y',n.position_y) ORDER BY n.node_key)
              FROM flow_nodes n WHERE n.account_id=f.account_id AND n.flow_id=f.id),
           $3,$4 FROM flows f WHERE f.account_id=$2 AND f.id=$5 ON CONFLICT DO NOTHING`,
        [versionId, A, ctx.userId, days(Math.max(flow.createdDaysAgo - 2, 0)), flowId]);
      // Only on the run that created the flow: a later run leaves a flow the user has republished alone.
      if (inserted.rowCount) await db.query(`UPDATE flows SET published_version_id=$1, updated_at=$2 WHERE account_id=$3 AND id=$4`, [versionId, days(Math.max(flow.createdDaysAgo - 2, 0)), A, flowId]);
    }
    for (let r = 0; r < flow.runs; r++) {
      const path = flow.paths[r % flow.paths.length];
      const runId = ctx.id(`flow-${flow.key}-run-${r}`);
      // Newest first: run 0 is the flow's last execution.
      const started = at(35 + f * 50 + r * Math.round((flow.createdDaysAgo * 1440 * 0.8) / flow.runs));
      const live = path.status === 'active';
      const contact = live ? waiting-- : 1 + ((f * 11 + r * 7) % (ctx.contacts - 12));
      const events = runEvents(flow, path);
      const ended = live ? null : new Date(started.getTime() + (path.status === 'timed_out' ? 24 * 60 : events.length * 2) * 60_000);
      const run = await db.query(
        `INSERT INTO flow_runs(id,account_id,flow_id,user_id,contact_id,conversation_id,status,current_node_key,vars,started_at,last_advanced_at,ended_at,end_reason,transition_seq,flow_version_id)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) ON CONFLICT DO NOTHING`,
        [runId, A, flowId, ctx.userId, ctx.contactId(contact), conversationOf(contact), path.status, live ? path.nodes[path.nodes.length - 1] : null,
          JSON.stringify(path.vars ?? {}), started, new Date(started.getTime() + Math.min(events.length, 8) * 60_000), ended, live ? null : path.reason ?? path.status,
          path.nodes.length, versionId]);
      if (!run.rowCount) continue;
      for (const [e, event] of events.entries())
        await db.query(`INSERT INTO flow_run_events(id,account_id,flow_run_id,event_type,node_key,payload,created_at) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
          [ctx.id(`flow-${flow.key}-run-${r}-event-${e}`), A, runId, event.type, event.node, JSON.stringify(event.payload),
            new Date(started.getTime() + Math.min(e * 45, events.length * 60) * 1000)]);
      if (path.link) {
        // About two in five sent links are opened: that is the list's click-through rate.
        const clicked = (r * 3 + f) % 5 < 2;
        await db.query(
          `INSERT INTO flow_tracked_links(id,account_id,token,flow_id,flow_run_id,node_key,slot,contact_id,conversation_id,url,created_at,first_clicked_at,click_count)
           VALUES($1,$2,$3,$4,$5,$6,'text',$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING`,
          [ctx.id(`flow-${flow.key}-run-${r}-link`), A, crypto.createHash('md5').update(`${runId}:link`).digest('hex'), flowId, runId, path.link.node,
            ctx.contactId(contact), conversationOf(contact), path.link.url, started, clicked ? new Date(started.getTime() + (4 + r) * 60_000) : null, clicked ? 1 + (r % 3) : 0]);
      }
    }
  }

  // ---- rules (the automations table) with their steps and logs ----
  for (const [a, rule] of rules(ctx).entries()) {
    const ruleId = ctx.id(`rule-${rule.key}`);
    const stepId = (i: number) => ctx.id(`rule-${rule.key}-step-${i}`);
    await db.query(
      `INSERT INTO automations(id,account_id,user_id,name,description,trigger_type,trigger_config,is_active,execution_count,last_executed_at,created_at,updated_at,channel)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11,'whatsapp') ON CONFLICT DO NOTHING`,
      [ruleId, A, ctx.userId, rule.name, rule.description, rule.trigger_type, JSON.stringify(rule.trigger_config), rule.active, rule.logs,
        rule.logs ? at(50 + a * 75 + (rule.active ? 0 : 6 * 1440)) : null, days(rule.createdDaysAgo)]);
    // Children sit under their condition (parent, branch) and number their positions from 0 within it.
    const position = new Map<string, number>();
    for (const [i, step] of rule.steps.entries()) {
      const group = step.parent === undefined ? 'root' : `${step.parent}:${step.branch}`;
      const pos = position.get(group) ?? 0;
      position.set(group, pos + 1);
      await db.query(
        `INSERT INTO automation_steps(id,account_id,automation_id,parent_step_id,branch,step_type,step_config,position,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`,
        [stepId(i), A, ruleId, step.parent === undefined ? null : stepId(step.parent), step.branch ?? null, step.type, JSON.stringify(step.config), pos, days(rule.createdDaysAgo)]);
    }
    for (let l = 0; l < rule.logs; l++) {
      const contact = 1 + ((a * 13 + l * 5) % ctx.contacts);
      const outcome = l % 9 === 4 ? 'failed' : l % 7 === 5 ? 'partial' : 'success';
      const executed = rule.steps.map((step, i) => {
        const broke = outcome !== 'success' && i === rule.steps.length - 1;
        // The after-hours rule skips its reply when the message arrives in shop hours.
        const skipped = step.parent !== undefined && l % 3 === 0;
        return { step_id: stepId(i), step_type: step.type, status: broke ? 'failed' : skipped ? 'skipped' : 'success',
          ...(broke ? { detail: outcome === 'failed' ? 'WhatsApp refused the message: the 24-hour window is closed.' : 'No agent is available to take the conversation.' } : {}) };
      });
      await db.query(
        `INSERT INTO automation_logs(id,account_id,automation_id,user_id,contact_id,trigger_event,steps_executed,status,error_message,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING`,
        [ctx.id(`rule-${rule.key}-log-${l}`), A, ruleId, ctx.userId, ctx.contactId(contact), rule.trigger_type, JSON.stringify(executed), outcome,
          outcome === 'failed' ? 'WhatsApp refused the message: the 24-hour window is closed.' : null,
          at(50 + a * 75 + (rule.active ? 0 : 6 * 1440) + l * Math.round((rule.createdDaysAgo * 1440 * 0.7) / rule.logs))]);
    }
  }

  // ---- WhatsApp sequences: steps, subscribers and what was sent to them ----
  for (const seq of SEQUENCES) {
    const seqId = ctx.id(`sequence-${seq.key}`);
    const messageId = (p: number) => ctx.id(`sequence-${seq.key}-message-${p}`);
    await db.query(
      `INSERT INTO sequences(id,account_id,channel,name,status,created_by,created_at,updated_at,exit_on_reply,exit_on_purchase,exit_on_tag_id)
       VALUES($1,$2,'whatsapp',$3,$4,$5,$6,$6,$7,$8,$9) ON CONFLICT DO NOTHING`,
      [seqId, A, seq.name, seq.status, ctx.userId, days(seq.createdDaysAgo), seq.exit_on_reply, seq.exit_on_purchase, seq.exitTag ? ctx.id(`tag-${seq.exitTag}`) : null]);
    for (const [p, step] of seq.steps.entries())
      await db.query(
        `INSERT INTO sequence_messages(id,account_id,sequence_id,position,delay_amount,delay_unit,active,wa_text,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,true,$7,$8,$8) ON CONFLICT (id) DO NOTHING`,
        [messageId(p), A, seqId, p, step.amount, step.unit, step.text, days(seq.createdDaysAgo)]);
    for (let s = 0; s < seq.subscribers; s++) {
      const contact = seq.from + s;
      const subId = ctx.id(`sequence-${seq.key}-sub-${s}`);
      // Most are part-way through; every fifth finished and every seventh left early.
      const state = s % 5 === 4 ? 'completed' : s % 7 === 3 ? 'unsubscribed' : 'active';
      const done = state === 'completed' ? seq.steps.length : s % seq.steps.length;
      const subscribed = days(2 + ((s * 3) % Math.max(seq.createdDaysAgo - 3, 1)));
      const sub = await db.query(
        `INSERT INTO sequence_subscriptions(id,account_id,sequence_id,contact_id,subscribed_at,next_position,next_due_at,status,ended_at,exit_reason,updated_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING`,
        [subId, A, seqId, ctx.contactId(contact), subscribed, done, state === 'active' ? at(-(1440 + s * 397)) : null, state,
          state === 'active' ? null : at(300 + s * 211), state === 'unsubscribed' ? (s % 2 ? 'replied' : 'opted_out') : null, at(300 + s * 211)]);
      if (!sub.rowCount) continue;
      for (let p = 0; p < done; p++) {
        // A send next to the conversation's messages counts as opened (the person wrote back within a day).
        const opened = conversationOf(contact) !== null && (s + p) % 3 !== 0;
        const outcome = (s * 5 + p) % 11 === 7 ? 'skipped' : (s * 5 + p) % 13 === 9 ? 'failed' : 'sent';
        const sentAt = opened ? at(contact * 23 + 90 + (done - p) * 7) : at(contact * 23 + 1800 + (done - p) * 600);
        await db.query(
          `INSERT INTO sequence_message_sends(id,account_id,subscription_id,round_started_at,sequence_id,sequence_message_id,contact_id,conversation_id,status,reason,attempts,created_at,updated_at,channel_message_id,sent_as)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12,$13,$14) ON CONFLICT DO NOTHING`,
          [ctx.id(`sequence-${seq.key}-sub-${s}-send-${p}`), A, subId, subscribed, seqId, messageId(p), ctx.contactId(contact), conversationOf(contact), outcome,
            outcome === 'skipped' ? 'outside_window_no_template' : outcome === 'failed' ? 'provider_rejected' : null, outcome === 'failed' ? 3 : 1, sentAt,
            outcome === 'sent' ? `wamid.demo.seq.${seq.key}.${s}.${p}` : null, outcome === 'sent' ? 'message' : null]);
      }
    }
  }
}
