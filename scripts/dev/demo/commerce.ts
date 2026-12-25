// Demo data, commerce: the product catalogue, the online store, orders in every state with their payments,
// shipments, documents, returns and reviews, plus the selling rules (coupons, discounts, groups, loyalty).
//
// Nothing here can reach a provider: the Razorpay keys and the courier login are placeholders, payment links
// and refunds are only seeded in states the reconcile sweep never polls, the courier connection is not
// 'active' (the fulfilment sweep returns before any call), no notice template or cart reminder is switched
// on, and the events.dispatch jobs the order/payment/return insert triggers queue are marked done at the end.
import crypto from 'node:crypto';
import type pg from 'pg';
import type { DemoCtx } from '../seed-demo';
import { parseShopContent } from '../../../src/lib/commerce/shop-sections';
import { parseThemeSettings } from '../../../src/lib/commerce/shop-templates';

type Row = Record<string, unknown>;
/** [option label, price, compare-at price or null, units on hand] */
type V = [string, number, number | null, number];
interface P {
  key: string; name: string; cat: string; type: string; hsn: string; tax: number; grams: number; option: string;
  status?: 'draft' | 'archived'; tags: string[]; desc: string; details: [string, string][]; vars: V[]; color: string;
}

const CATEGORIES: [string, string, string | null][] = [
  ['kurtas', 'Kurtas & Kurtis', null], ['sarees', 'Sarees', null], ['dupattas', 'Dupattas & Stoles', null],
  ['home', 'Home & Decor', null], ['jewellery', 'Jewellery', null], ['block-print', 'Block Print', 'kurtas'],
];

const PRODUCTS: P[] = [
  { key: 'indigo-block-print-kurta', name: 'Indigo Block Print Cotton Kurta', cat: 'block-print', type: 'Kurta', hsn: '6211', tax: 500, grams: 280, option: 'Size', color: '1e3a8a',
    tags: ['cotton', 'block-print', 'bestseller'], desc: 'Hand block printed in Bagru with natural indigo on soft mul cotton. Straight fit with side slits and a mandarin collar.',
    details: [['Fabric', '100% cotton'], ['Craft', 'Bagru hand block print'], ['Care', 'Gentle hand wash, dry in shade']],
    vars: [['S', 129900, 159900, 14], ['M', 129900, 159900, 22], ['L', 129900, 159900, 3], ['XL', 129900, 159900, 0]] },
  { key: 'mustard-chanderi-kurta-set', name: 'Mustard Chanderi Kurta Set', cat: 'kurtas', type: 'Kurta set', hsn: '6211', tax: 500, grams: 520, option: 'Size', color: 'ca8a04',
    tags: ['chanderi', 'festive'], desc: 'A three piece set: Chanderi silk-cotton kurta with gota detailing, cotton pants and an organza dupatta.',
    details: [['Fabric', 'Chanderi silk cotton'], ['Set includes', 'Kurta, pants, dupatta'], ['Care', 'Dry clean only']],
    vars: [['S', 249900, null, 8], ['M', 249900, null, 12], ['L', 249900, null, 6]] },
  { key: 'mens-khadi-short-kurta', name: "Men's Khadi Short Kurta", cat: 'kurtas', type: 'Kurta', hsn: '6211', tax: 500, grams: 260, option: 'Size', color: 'a8a29e',
    tags: ['khadi', 'menswear'], desc: 'Handspun, handwoven khadi in an easy short length. Gets softer with every wash.',
    details: [['Fabric', 'Handspun khadi cotton'], ['Fit', 'Regular'], ['Care', 'Machine wash cold']],
    vars: [['M', 99900, null, 18], ['L', 99900, null, 16], ['XL', 99900, null, 9]] },
  { key: 'kalamkari-cotton-saree', name: 'Kalamkari Cotton Saree', cat: 'sarees', type: 'Saree', hsn: '5208', tax: 500, grams: 620, option: 'Colour', color: '7f1d1d',
    tags: ['kalamkari', 'cotton', 'handloom'], desc: 'Pedana Kalamkari motifs printed by hand with vegetable dyes on a breathable cotton saree. Comes with a running blouse piece.',
    details: [['Length', '5.5 m with 0.8 m blouse piece'], ['Craft', 'Pedana Kalamkari'], ['Care', 'Hand wash separately']],
    vars: [['Maroon', 219900, null, 7], ['Teal', 219900, null, 5]] },
  { key: 'pochampally-ikat-silk-saree', name: 'Pochampally Ikat Silk Saree', cat: 'sarees', type: 'Saree', hsn: '5007', tax: 500, grams: 700, option: 'Colour', color: 'b91c1c',
    tags: ['ikat', 'silk', 'wedding'], desc: 'Double ikat woven in Pochampally by a weaver family we have worked with for six years. Pure mulberry silk with a contrast border.',
    details: [['Fabric', 'Pure mulberry silk'], ['Weave', 'Pochampally double ikat'], ['Silk Mark', 'Certified']],
    vars: [['Red', 649900, 749900, 4], ['Royal Blue', 649900, 749900, 2]] },
  { key: 'mangalgiri-handloom-saree', name: 'Mangalgiri Handloom Saree', cat: 'sarees', type: 'Saree', hsn: '5208', tax: 500, grams: 560, option: 'Colour', color: '15803d',
    tags: ['mangalgiri', 'handloom', 'everyday'], desc: 'A crisp Mangalgiri cotton with the signature Nizam zari border. Light enough for all day wear.',
    details: [['Fabric', 'Handloom cotton'], ['Border', 'Nizam zari'], ['Care', 'Hand wash, starch lightly']],
    vars: [['Bottle Green', 189900, null, 11], ['Rani Pink', 189900, null, 9]] },
  { key: 'ajrakh-modal-dupatta', name: 'Ajrakh Modal Dupatta', cat: 'dupattas', type: 'Dupatta', hsn: '6214', tax: 500, grams: 180, option: 'Colour', color: '312e81',
    tags: ['ajrakh', 'modal'], desc: 'Sixteen step Ajrakh printing from Ajrakhpur, Kutch, on fluid modal silk.',
    details: [['Size', '2.4 m x 1 m'], ['Craft', 'Ajrakh resist print'], ['Care', 'Dry clean']],
    vars: [['Indigo', 149900, null, 15], ['Madder Red', 149900, null, 10]] },
  { key: 'kutch-mirror-work-stole', name: 'Kutch Mirror Work Stole', cat: 'dupattas', type: 'Stole', hsn: '6214', tax: 500, grams: 150, option: 'Colour', color: 'be185d',
    tags: ['kutch', 'embroidery'], desc: 'Hand embroidered with abhla mirrors by the women artisans of Bhuj.',
    details: [['Size', '2 m x 0.7 m'], ['Craft', 'Kutchi mirror embroidery']],
    vars: [['Fuchsia', 89900, 109900, 20]] },
  { key: 'block-print-cushion-covers', name: 'Block Print Cushion Covers (Set of 2)', cat: 'home', type: 'Cushion cover', hsn: '6304', tax: 500, grams: 240, option: 'Size', color: '0f766e',
    tags: ['home', 'block-print', 'gifting'], desc: 'Sanganeri florals on thick cotton canvas, with a concealed zip. Fillers not included.',
    details: [['Material', 'Cotton canvas'], ['Pack', '2 covers']],
    vars: [['16 x 16 in', 69900, null, 25], ['18 x 18 in', 79900, null, 4]] },
  { key: 'blue-pottery-coasters', name: 'Jaipur Blue Pottery Coasters (Set of 4)', cat: 'home', type: 'Coasters', hsn: '6912', tax: 1200, grams: 420, option: 'Pack', color: '1d4ed8',
    tags: ['blue-pottery', 'gifting'], desc: 'Hand painted quartz based blue pottery from Jaipur. Each piece is slightly different.',
    details: [['Diameter', '10 cm'], ['Pack', '4 coasters in a gift box']],
    vars: [['Set of 4', 54900, null, 30]] },
  { key: 'channapatna-wooden-toy-set', name: 'Channapatna Wooden Toy Set', cat: 'home', type: 'Toys', hsn: '9503', tax: 1200, grams: 380, option: 'Pack', color: 'ea580c',
    tags: ['channapatna', 'kids', 'gifting'], desc: 'Lacquered with natural vegetable colours on ivory wood. Safe for toddlers, GI tagged craft.',
    details: [['Age', '12 months and above'], ['Material', 'Hale wood, lac colours']],
    vars: [['Set of 3', 74900, null, 12]] },
  { key: 'brass-diya-pair', name: 'Handcast Brass Diya (Pair)', cat: 'home', type: 'Diya', hsn: '7419', tax: 1200, grams: 350, option: 'Size', color: 'b45309',
    tags: ['brass', 'festive', 'diwali'], desc: 'Sand cast in Moradabad and hand polished. A pair that lasts for generations.',
    details: [['Material', 'Solid brass'], ['Care', 'Polish with tamarind or pitambari']],
    vars: [['Small', 44900, null, 40], ['Large', 79900, null, 2]] },
  { key: 'terracotta-jhumka-earrings', name: 'Terracotta Jhumka Earrings', cat: 'jewellery', type: 'Earrings', hsn: '7117', tax: 300, grams: 40, option: 'Colour', color: '9a3412',
    tags: ['terracotta', 'lightweight'], desc: 'Hand moulded and kiln fired terracotta, painted by hand. Feather light.',
    details: [['Material', 'Terracotta'], ['Hook', 'Nickel free']],
    vars: [['Brick Red', 34900, null, 35], ['Black', 34900, null, 28], ['Mustard', 34900, null, 0]] },
  { key: 'oxidised-silver-choker', name: 'Oxidised Silver Choker', cat: 'jewellery', type: 'Necklace', hsn: '7117', tax: 300, grams: 90, option: 'Finish', color: '475569',
    tags: ['oxidised', 'statement'], desc: 'A tribal inspired choker in oxidised German silver with an adjustable dori.',
    details: [['Material', 'German silver'], ['Closure', 'Adjustable thread']],
    vars: [['Antique', 89900, null, 6]] },
  { key: 'festive-gift-hamper', name: 'Festive Gift Hamper', cat: 'home', type: 'Gift set', hsn: '6304', tax: 1200, grams: 1200, option: 'Pack', color: '9d174d', status: 'draft',
    tags: ['gifting', 'festive'], desc: 'Brass diyas, coasters and a stole in a handmade paper box. Launching for Sankranti.',
    details: [['Includes', 'Diya pair, coasters, stole']],
    vars: [['Classic', 199900, null, 0]] },
  { key: 'winter-wool-shawl', name: 'Kullu Wool Shawl', cat: 'dupattas', type: 'Shawl', hsn: '6214', tax: 500, grams: 400, option: 'Colour', color: '57534e', status: 'archived',
    tags: ['wool', 'winter'], desc: 'Last season. Handwoven Kullu shawl with a geometric border.',
    details: [['Fabric', 'Pure wool']],
    vars: [['Charcoal', 279900, null, 0]] },
];

const COLLECTIONS: [string, string, string, number[]][] = [
  ['festive-edit', 'The Festive Edit', 'Silks, brass and everything that glows.', [1, 4, 6, 11, 7]],
  ['new-arrivals', 'New Arrivals', 'Fresh off the loom this month.', [0, 5, 12, 13]],
  ['under-999', 'Gifts under ₹999', 'Small things, made by hand.', [7, 8, 9, 10, 11, 12, 13]],
  ['handloom-sarees', 'Handloom Sarees', 'Woven on pit looms across Telangana and Andhra.', [3, 4, 5]],
];

const PLACES: Record<string, [string, string, string, string]> = {
  Hyderabad: ['Telangana', '36', '500034', '8-2-293 Road No. 12, Banjara Hills'], Bengaluru: ['Karnataka', '29', '560038', '14 12th Main, Indiranagar'],
  Chennai: ['Tamil Nadu', '33', '600017', '22 Pondy Bazaar, T. Nagar'], Mumbai: ['Maharashtra', '27', '400050', '5 Hill Road, Bandra West'],
  Pune: ['Maharashtra', '27', '411004', '31 Prabhat Road, Deccan'], Delhi: ['Delhi', '07', '110017', 'B-41 Malviya Nagar'], Kochi: ['Kerala', '32', '682016', '9 MG Road, Ernakulam'],
};

type Status = 'new' | 'confirmed' | 'awaiting_payment' | 'payment_review' | 'paid' | 'partially_shipped' | 'dispatched' | 'fulfilled' | 'expired' | 'cancelled';
interface O {
  st: Status; src: 'whatsapp' | 'manual' | 'storefront'; pm?: 'cod'; c: number; days: number; items: [number, number, number][];
  ship?: number; coupon?: [string, number]; auto?: [string, string, number]; paid?: boolean; link?: boolean; via?: string;
  refund?: 'full' | 'partial'; method?: 'pickup' | 'local'; note?: string; tags?: string[]; score?: number;
}
// `paid` is implied for paid / partially_shipped / dispatched / fulfilled online orders.
const ORDERS: O[] = [
  { st: 'new', src: 'whatsapp', c: 1, days: 0.05, items: [[0, 1, 1], [12, 0, 2]], note: 'Came in from the WhatsApp catalogue' },
  { st: 'new', src: 'whatsapp', c: 2, days: 0.4, items: [[9, 0, 1]] },
  { st: 'confirmed', src: 'storefront', pm: 'cod', c: 3, days: 0.6, items: [[5, 0, 1]], ship: 7900 },
  { st: 'confirmed', src: 'manual', pm: 'cod', c: 4, days: 1.2, items: [[2, 1, 2]], ship: 4900, tags: ['phone order'] },
  { st: 'awaiting_payment', src: 'manual', c: 5, days: 0.2, items: [[1, 1, 1]], ship: 0, note: 'Payment link sent on WhatsApp' },
  { st: 'awaiting_payment', src: 'manual', c: 6, days: 0.9, items: [[6, 0, 1], [7, 0, 1]], ship: 7900 },
  { st: 'awaiting_payment', src: 'manual', c: 7, days: 2, items: [[10, 0, 2]], ship: 7900, tags: ['follow up'] },
  { st: 'payment_review', src: 'storefront', c: 8, days: 0.3, items: [[3, 0, 1]], ship: 7900, via: 'upi' },
  { st: 'paid', src: 'storefront', c: 9, days: 0.1, items: [[0, 0, 1], [8, 0, 1]], ship: 0, auto: ['Free delivery over ₹1,499', 'free_shipping_over', 7900], via: 'upi' },
  { st: 'paid', src: 'storefront', c: 10, days: 0.5, items: [[4, 0, 1]], ship: 0, coupon: ['WELCOME10', 50000], via: 'card' },
  { st: 'paid', src: 'manual', c: 11, days: 0.8, items: [[11, 0, 2], [9, 0, 1]], ship: 4900, link: true, via: 'upi' },
  { st: 'paid', src: 'storefront', c: 12, days: 1.1, items: [[13, 0, 1], [12, 1, 1]], ship: 7900, via: 'netbanking', tags: ['gift wrap'] },
  { st: 'paid', src: 'storefront', c: 13, days: 1.6, items: [[2, 0, 1]], ship: 0, method: 'pickup', via: 'upi' },
  { st: 'partially_shipped', src: 'storefront', c: 14, days: 3, items: [[5, 1, 1], [6, 1, 1], [9, 0, 2]], ship: 0, via: 'card' },
  { st: 'dispatched', src: 'storefront', c: 15, days: 2, items: [[1, 0, 1]], ship: 0, via: 'upi' },
  { st: 'dispatched', src: 'storefront', c: 16, days: 3, items: [[3, 1, 1], [12, 0, 1]], ship: 0, coupon: ['FESTIVE15', 38220], via: 'card' },
  { st: 'dispatched', src: 'manual', c: 17, days: 4, items: [[0, 1, 3]], ship: 4900, link: true, via: 'upi', tags: ['wholesale'] },
  { st: 'dispatched', src: 'storefront', pm: 'cod', c: 18, days: 2.5, items: [[8, 1, 1], [10, 0, 1]], ship: 7900 },
  { st: 'fulfilled', src: 'storefront', c: 19, days: 9, items: [[4, 1, 1]], ship: 0, via: 'card', score: 5 },
  { st: 'fulfilled', src: 'storefront', c: 20, days: 12, items: [[0, 1, 1], [7, 0, 1]], ship: 0, via: 'upi', score: 4 },
  { st: 'fulfilled', src: 'manual', c: 21, days: 15, items: [[11, 0, 4]], ship: 4900, link: true, via: 'upi', score: 5 },
  { st: 'fulfilled', src: 'storefront', pm: 'cod', c: 22, days: 18, items: [[5, 0, 1], [12, 0, 1]], ship: 7900, score: 4 },
  { st: 'fulfilled', src: 'storefront', c: 23, days: 22, items: [[6, 0, 2]], ship: 0, coupon: ['FLAT200', 20000], via: 'upi', score: 5 },
  { st: 'fulfilled', src: 'storefront', c: 24, days: 27, items: [[9, 0, 2], [10, 0, 1], [8, 0, 1]], ship: 0, via: 'netbanking', score: 3 },
  { st: 'fulfilled', src: 'storefront', c: 25, days: 34, items: [[1, 2, 1]], ship: 0, via: 'card', refund: 'full', note: 'Returned: size too large' },
  { st: 'fulfilled', src: 'storefront', c: 26, days: 40, items: [[3, 0, 1], [13, 0, 1]], ship: 0, via: 'upi', refund: 'partial', score: 2 },
  { st: 'fulfilled', src: 'storefront', c: 27, days: 46, items: [[2, 2, 1], [0, 0, 1]], ship: 0, via: 'upi', score: 5 },
  { st: 'fulfilled', src: 'manual', c: 28, days: 55, items: [[7, 0, 2]], ship: 4900, link: true, via: 'card' },
  { st: 'cancelled', src: 'storefront', c: 29, days: 6, items: [[13, 0, 1]], ship: 7900, note: 'Customer changed their mind before paying' },
  { st: 'cancelled', src: 'storefront', pm: 'cod', c: 30, days: 11, items: [[5, 1, 1]], ship: 7900 },
  { st: 'cancelled', src: 'storefront', c: 31, days: 14, items: [[4, 0, 1]], ship: 0, paid: true, via: 'card', refund: 'full', note: 'Out of stock after payment, refunded in full' },
  { st: 'expired', src: 'storefront', c: 32, days: 5, items: [[1, 1, 1]], ship: 0 },
];

const COURIERS = ['Delhivery Surface', 'Blue Dart', 'DTDC', 'Ecom Express', 'Xpressbees'];
const REVIEWS = [
  'The print is even more beautiful in person. Fits perfectly.', 'Lovely fabric and fast delivery. Will order again.',
  'Good quality but the colour is a shade darker than the photo.', 'Gifted it to my mother and she loved it.',
  'Packaging was excellent and the piece feels premium.', 'Nice, but delivery took a day longer than promised.',
  'Exactly as described. The weave is very fine.', 'Stitching could be neater on the inside seams.',
];

export async function seed(db: pg.Client, ctx: DemoCtx): Promise<void> {
  const acct = ctx.accountId;
  const at = (daysAgo: number) => new Date(ctx.now.getTime() - daysAgo * 86_400_000);
  const hex = (key: string) => crypto.createHash('sha256').update(`${acct}:${key}`).digest('hex');
  const J = (value: unknown) => JSON.stringify(value);
  /** Insert one row; an existing row (any unique key) is left alone. Returns whether it was inserted. */
  const ins = async (table: string, row: Row): Promise<boolean> => {
    const cols = Object.keys(row);
    try {
      const result = await db.query(
        `INSERT INTO ${table}(${cols.map((c) => `"${c}"`).join(',')}) VALUES(${cols.map((_, i) => `$${i + 1}`).join(',')}) ON CONFLICT DO NOTHING`,
        cols.map((c) => row[c]));
      return !!result.rowCount;
    } catch (error) {
      const e = error as { message?: string; constraint?: string };
      throw new Error(`${table}: ${e.message ?? 'insert failed'}${e.constraint ? ` (${e.constraint})` : ''}`);
    }
  };

  const buyers = (await db.query(`SELECT id::text AS id, name, phone, city FROM contacts WHERE account_id=$1 AND id = ANY($2::uuid[])`,
    [acct, Array.from({ length: ctx.contacts }, (_, i) => ctx.contactId(i + 1))])).rows as { id: string; name: string | null; phone: string; city: string | null }[];
  if (buyers.length < 40) throw new Error('commerce needs the core demo contacts: run the core module first');
  const buyerOf = (i: number) => buyers.find((b) => b.id === ctx.contactId(i))!;
  const addressOf = (i: number) => {
    const b = buyerOf(i);
    const city = b.city && PLACES[b.city] ? b.city : 'Hyderabad';
    const [state, code, pin, line1] = PLACES[city];
    return { name: b.name ?? 'Customer', phone: b.phone.replace(/[^+0-9]/g, ''), line1, city, state, state_code: code, postal_code: pin, country: 'IN' };
  };

  const categoryId = (key: string) => ctx.id(`shop-category-${key}`);
  const productId = (p: number) => ctx.id(`shop-product-${PRODUCTS[p].key}`);
  const variantId = (p: number, v: number) => ctx.id(`shop-variant-${PRODUCTS[p].key}-${v}`);
  const sku = (p: number, v: number) => `SH-${PRODUCTS[p].key.split('-').map((w) => w.slice(0, 3)).join('').toUpperCase().slice(0, 12)}-${PRODUCTS[p].vars[v][0].replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 8)}`;
  const collectionId = (key: string) => ctx.id(`shop-collection-${key}`);
  const picture = (p: number, n: number) =>
    `https://placehold.co/800x1000/${PRODUCTS[p].color}/ffffff/png?text=${encodeURIComponent(PRODUCTS[p].name.split(' ').slice(0, 3).join(' '))}${n ? `+${n + 1}` : ''}`;

  // ---------------------------------------------------------------------------------------------------------
  // Store settings
  await ins('commerce_settings', {
    account_id: acct, currency: 'INR', prices_include_tax: true, default_tax_rate_bps: 500, checkout_enabled: true, low_stock_default: 5,
    legal_name: 'Saanjh Handlooms and Crafts', gstin: '36AAAAA0000A1Z5', address: 'Plot 18, Road No. 3, Banjara Hills, Hyderabad, Telangana 500034',
    state_code: '36', document_prefix: 'SH', storefront_title: 'Saanjh Handlooms & Crafts', return_window_days: 7, cod_enabled: true, cod_fee_minor: 4900,
  });
  await ins('order_settings', { account_id: acct, confirmation_mode: 'off' });
  await ins('shop_buyer_settings', { account_id: acct, buyer_returns_enabled: true, note_enabled: true, gift_message_enabled: true });
  await ins('shop_delivery_options', {
    account_id: acct, pickup_enabled: true, pickup_address: 'Saanjh Studio, Plot 18, Road No. 3, Banjara Hills, Hyderabad 500034',
    pickup_instructions: 'Open 11 am to 7 pm, Tuesday to Sunday. Carry your order number.', local_enabled: true, local_fee_minor: 3000, local_postal_prefixes: ['5000'],
  });
  await ins('shop_loyalty_settings', { account_id: acct, enabled: true, earn_points: 1, earn_spend_minor: 10000, redeem_value_minor: 100, redeem_max_bps: 2000 });
  await ins('shop_marketing_settings', { account_id: acct, order_emails_enabled: false, sender_name: 'Saanjh Handlooms', reply_to: 'hello@saanjh.example', referral_enabled: true, referral_reward_minor: 20000, referral_hold_days: 14 });
  const RATES: Row[] = [
    { name: 'Telangana and Andhra Pradesh', states: ['TELANGANA', 'ANDHRA PRADESH'], fee_minor: 4900, free_over_minor: 149900, position: 0 },
    { name: 'Rest of India', states: [], fee_minor: 7900, free_over_minor: 149900, position: 1 },
    { name: 'Express (metro pin codes)', states: [], postal_prefixes: ['110', '400', '560', '600'], fee_minor: 14900, position: 2, cod_allowed: false },
  ];
  for (const [i, rate] of RATES.entries()) await ins('shipping_rates', { id: ctx.id(`shipping-rate-${i}`), account_id: acct, country: 'IN', ...rate });
  await ins('stock_locations', { id: ctx.id('stock-location-0'), account_id: acct, name: 'Hyderabad Studio', is_default: true, position: 0, created_by: ctx.userId });
  await ins('stock_locations', { id: ctx.id('stock-location-1'), account_id: acct, name: 'Bengaluru Pop-up', is_default: false, position: 1, created_by: ctx.userId });
  // Placeholder credentials only: a test-mode key id that does not exist and an encrypted dummy secret.
  await ins('payment_providers', { id: ctx.id('payment-provider'), account_id: acct, provider: 'razorpay', mode: 'test', key_id: 'rzp_test_DemoLocalOnly00', key_secret_enc: ctx.encrypt('demo-not-a-real-secret'), webhook_secret_enc: ctx.encrypt('demo-not-a-real-webhook-secret') });
  // Not 'active' and without a password or token, so no sweep or screen can log in to the courier.
  const courierId = ctx.id('courier-connection');
  await ins('courier_connections', {
    id: courierId, account_id: acct, provider: 'shiprocket', status: 'token_invalid', api_email: 'dispatch@saanjh.example', pickup_location: 'Hyderabad Studio',
    default_length_cm: 30, default_breadth_cm: 25, default_height_cm: 5, default_weight_grams: 500, last_error_code: 'demo_not_connected', connected_by: ctx.userId, connected_at: at(90),
  });

  // ---------------------------------------------------------------------------------------------------------
  // Catalogue
  for (const [i, [key, name, parent]] of CATEGORIES.entries())
    await ins('shop_categories', { id: categoryId(key), account_id: acct, name, parent_id: parent ? categoryId(parent) : null, position: i, slug: key });
  const reserved = new Map<string, number>();
  for (const [p, product] of PRODUCTS.entries()) {
    const status = product.status ?? 'published';
    await ins('shop_products', {
      id: productId(p), account_id: acct, name: product.name, description: product.desc, category_id: categoryId(product.cat), status,
      content_reviewed_by: status === 'draft' ? null : ctx.userId, content_reviewed_at: status === 'draft' ? null : at(70 - p),
      created_by: ctx.userId, created_at: at(80 - p * 3), tags: product.tags, brand: 'Saanjh', product_type: product.type,
      details: J(product.details.map(([label, value]) => ({ label, value }))), slug: product.key, cod_available: product.vars[0][1] < 500000,
      seo_title: `${product.name} | Saanjh`.slice(0, 70), seo_description: product.desc.slice(0, 160), repurchase_after_days: product.cat === 'home' ? 90 : null,
    });
    for (const n of [0, 1])
      await ins('shop_product_images', { id: ctx.id(`shop-image-${product.key}-${n}`), account_id: acct, product_id: productId(p), url: picture(p, n), position: n });
    for (const [v, [label, price, compareAt, stock]] of product.vars.entries()) {
      await ins('shop_variants', {
        id: variantId(p, v), account_id: acct, product_id: productId(p), sku: sku(p, v), option_values: J({ [product.option]: label }), price_minor: price,
        compare_at_minor: compareAt, tax_rate_bps: product.tax, hsn_code: product.hsn, weight_grams: product.grams, position: v, image_id: ctx.id(`shop-image-${product.key}-0`),
      });
      await ins('inventory_levels', { account_id: acct, variant_id: variantId(p, v), on_hand: stock, reserved: reserved.get(variantId(p, v)) ?? 0, low_stock_threshold: p % 3 === 0 ? 5 : null });
      if (stock > 0)
        await ins('inventory_movements', { id: ctx.id(`stock-move-receipt-${product.key}-${v}`), account_id: acct, variant_id: variantId(p, v), kind: 'receipt', quantity: stock, on_hand_after: stock, reserved_after: 0, reason: 'Opening stock', actor_user_id: ctx.userId, created_at: at(75 - p) });
    }
  }
  // A second location holds part of a few lines (never more than the variant has on hand).
  for (const [p, v, qty] of [[0, 1, 6], [2, 0, 5], [8, 0, 8], [11, 0, 10], [12, 0, 12]] as const)
    await ins('stock_location_levels', { account_id: acct, location_id: ctx.id('stock-location-1'), variant_id: variantId(p, v), quantity: qty });
  for (const [i, [p, v, qty, reason, kind]] of ([[0, 2, -2, 'Damaged in transit from the printer', 'write_off'], [12, 2, -3, 'Stock count correction', 'adjustment'], [11, 1, -1, 'Display piece', 'adjustment']] as const).entries())
    await ins('inventory_movements', { id: ctx.id(`stock-move-adjust-${i}`), account_id: acct, variant_id: variantId(p, v), kind, quantity: qty, on_hand_after: PRODUCTS[p].vars[v][3], reserved_after: 0, reason, actor_user_id: ctx.userId, created_at: at(10 + i * 4) });
  for (const [i, [key, title, description, members]] of COLLECTIONS.entries()) {
    await ins('shop_collections', { id: collectionId(key), account_id: acct, title, slug: key, description, kind: 'manual', sort: i === 2 ? 'price_asc' : 'featured', published: true, created_by: ctx.userId });
    for (const [position, p] of members.entries())
      await ins('shop_collection_products', { account_id: acct, collection_id: collectionId(key), product_id: productId(p), position });
  }

  // The WhatsApp catalogue (its retailer ids are deliberately not shop SKUs, so nothing queues a catalogue push).
  const catalogRow = ctx.id('whatsapp-catalog');
  await ins('whatsapp_catalogs', { id: catalogRow, account_id: acct, whatsapp_config_id: ctx.numberId, catalog_id: '900000000000001', name: 'Saanjh WhatsApp catalogue', last_synced_at: at(1) });
  for (const p of [0, 1, 3, 4, 6, 9, 11, 12])
    await ins('products', {
      id: ctx.id(`wa-product-${p}`), account_id: acct, catalog_row_id: catalogRow, retailer_id: `WA-${PRODUCTS[p].key}`.slice(0, 60), meta_product_id: `90000000000${String(100 + p)}`,
      name: PRODUCTS[p].name, description: PRODUCTS[p].desc, price_minor: PRODUCTS[p].vars[0][1], currency: 'INR', image_url: picture(p, 0),
      availability: PRODUCTS[p].vars[0][3] > 0 ? 'in stock' : 'out of stock', synced_at: at(1),
    });

  // ---------------------------------------------------------------------------------------------------------
  // The online store: brand settings and the home page, checked by the editor's own validators.
  const theme = parseThemeSettings({
    colors: { primary: '#7c2d12', accent: '#b45309', background: '#fffbf5' }, font: { heading: 'playfair', body: 'dm_sans' },
    headline: 'Handloom, handmade, honestly priced', subheadline: 'Sarees, kurtas and home pieces made by artisan families across India.',
    announcement: 'Free delivery across India on orders above ₹1,499', social: { instagram: 'https://www.instagram.com/saanjh.handlooms.demo' },
  });
  const content = parseShopContent({
    sections: [
      { id: 'ann1', type: 'announcement', settings: { text: 'Sankranti sale: 15% off sarees with code FESTIVE15', link: '/collections/handloom-sarees' } },
      { id: 'banner1', type: 'banner', settings: { style: 'split', image: picture(4, 0), heading: 'Woven by hand, worn for years', text: 'New Pochampally ikats and Mangalgiri cottons have just arrived.', buttonLabel: 'Shop sarees', buttonLink: '/collections/handloom-sarees' } },
      { id: 'trust1', type: 'trust_badges', settings: { title: 'Why shop with us' }, items: [
        { icon: 'truck', text: 'Free delivery over ₹1,499' }, { icon: 'returns', text: '7 day easy returns' }, { icon: 'cash', text: 'Cash on delivery' }, { icon: 'leaf', text: 'Natural dyes' }] },
      { id: 'cats1', type: 'categories', settings: { title: 'Shop by category' }, items: [] },
      { id: 'feat1', type: 'featured_collection', settings: { title: 'The Festive Edit', collection: collectionId('festive-edit'), limit: 4 } },
      { id: 'story1', type: 'image_text', settings: { image: picture(6, 0), heading: 'Meet the makers', text: 'We work directly with 40 weaver and artisan families in Pochampally, Mangalgiri, Bagru and Kutch.\nEvery order pays them a fair, agreed price.', buttonLabel: 'Our story', buttonLink: '/pages/about', imageSide: 'right' } },
      { id: 'grid1', type: 'product_grid', settings: { title: 'All products', sort: 'featured', limit: 8 } },
      { id: 'best1', type: 'best_sellers', settings: { title: 'Best sellers this month', days: 60, limit: 4 } },
      { id: 'testi1', type: 'testimonials', settings: { title: 'What customers say' }, items: [
        { quote: 'The ikat saree is stunning and arrived beautifully packed.', name: 'Meera, Chennai' }, { quote: 'My go-to shop for gifts. The brass diyas are heirloom quality.', name: 'Arjun, Pune' },
        { quote: 'Quick replies on WhatsApp and an easy exchange for size.', name: 'Kavya, Bengaluru' }] },
      { id: 'faq1', type: 'faq', settings: { title: 'Good to know' }, items: [
        { question: 'How long does delivery take?', answer: 'Orders ship within 2 working days and reach most pin codes in 3 to 6 days.' },
        { question: 'Can I return or exchange?', answer: 'Yes, within 7 days of delivery, for unused pieces with tags.' }] },
      { id: 'chat1', type: 'whatsapp', settings: { heading: 'Need help choosing?', text: 'Chat with us on WhatsApp for sizes, colours and bulk orders.', buttonLabel: 'Chat on WhatsApp', message: 'Hi, I would like some help with an order.' } },
    ],
    menu: [{ label: 'Sarees', link: '/collections/handloom-sarees' }, { label: 'Festive Edit', link: '/collections/festive-edit' }, { label: 'Gifts under ₹999', link: '/collections/under-999' }, { label: 'All products', link: '/all' }, { label: 'About', link: '/pages/about' }],
    footer: {
      text: 'Saanjh Handlooms & Crafts. Made by hand in India.', links: [{ label: 'Shipping', link: '/pages/shipping' }, { label: 'Returns', link: '/pages/refund' }, { label: 'Contact', link: '/pages/contact' }],
      contact: { phone: '+91 98000 00001', email: 'hello@saanjh.example', address: 'Plot 18, Road No. 3, Banjara Hills\nHyderabad 500034', hours: 'Tuesday to Sunday, 11 am to 7 pm' },
    },
    pages: {
      about: { title: 'Our story', body: 'Saanjh began in 2019 with one loom in Pochampally and a WhatsApp group of forty customers.\n\nToday we work with weaver and artisan families across five states, and every piece is still packed by hand in our Hyderabad studio.', image: picture(3, 0) },
      contact: { title: 'Talk to us', body: 'WhatsApp is the fastest way to reach us. We reply within working hours.' },
      faq: { title: 'Questions', items: [
        { question: 'Are the colours exactly as shown?', answer: 'Natural dyes and handlooms vary a little from piece to piece. We photograph in daylight to stay as close as we can.' },
        { question: 'Do you take bulk or wedding orders?', answer: 'Yes. Message us on WhatsApp with the quantity and date you need.' },
        { question: 'Which payment methods do you accept?', answer: 'UPI, cards, net banking and cash on delivery for most pin codes.' }] },
    },
    policies: { shipping: 'Orders above ₹1,499 ship free. Express delivery is available for metro pin codes.', refund: 'Refunds reach the original payment method within 5 to 7 working days of the return reaching us.', privacy: null, terms: null },
  });
  await ins('shop_storefronts', {
    account_id: acct, handle: `saanjh-${acct.slice(0, 8)}`, published: true, template: 'fashion', theme: J(theme), document: J(content), whatsapp_config_id: ctx.numberId,
    whatsapp_phone: '919800000001', version: 2, draft_version: 0, published_at: at(30), access_mode: 'open',
  });
  await ins('shop_theme_versions', { id: ctx.id('shop-theme-version-1'), account_id: acct, number: 1, template: 'fashion', theme: J(theme), document: J(content), published_by: ctx.userId, created_at: at(30) });
  await ins('shop_link_page', {
    account_id: acct, enabled: true, bio: 'Handloom sarees, kurtas and handmade home pieces. Ships across India.',
    links: J([{ label: 'Shop the Festive Edit', url: 'https://www.instagram.com/saanjh.handlooms.demo' }, { label: 'Chat on WhatsApp', url: 'https://wa.me/919800000001' }, { label: 'Visit our Hyderabad studio', url: 'https://maps.google.com/?q=Banjara+Hills+Hyderabad' }]),
    featured_product_ids: J([productId(4), productId(0), productId(11)]),
  });
  await ins('shop_redirects', { id: ctx.id('shop-redirect-0'), account_id: acct, from_path: '/diwali', to_path: '/collections/festive-edit', status_code: 302, created_by: ctx.userId });
  await ins('shop_redirects', { id: ctx.id('shop-redirect-1'), account_id: acct, from_path: '/sarees', to_path: '/collections/handloom-sarees', status_code: 301, created_by: ctx.userId });

  // ---------------------------------------------------------------------------------------------------------
  // Selling rules
  const COUPONS: Row[] = [
    { code: 'WELCOME10', kind: 'percent', value: 1000, max_discount_minor: 50000, per_contact_limit: 1 },
    { code: 'FESTIVE15', kind: 'percent', value: 1500, min_subtotal_minor: 199900, starts_at: at(20), ends_at: at(-25), max_redemptions: 200 },
    { code: 'FLAT200', kind: 'fixed', value: 20000, min_subtotal_minor: 149900 },
    { code: 'DIWALI25', kind: 'percent', value: 2500, starts_at: at(60), ends_at: at(35), max_redemptions: 100 },
    { code: 'WHOLESALE5', kind: 'percent', value: 500, min_subtotal_minor: 1000000, active: false },
  ];
  const couponId = (code: string) => ctx.id(`coupon-${code}`);
  for (const coupon of COUPONS) await ins('coupons', { id: couponId(coupon.code as string), account_id: acct, created_by: ctx.userId, ...coupon });
  await ins('shop_auto_discounts', { id: ctx.id('auto-discount-0'), account_id: acct, name: 'Free delivery over ₹1,499', kind: 'free_shipping_over', min_subtotal_minor: 149900, created_by: ctx.userId });
  await ins('shop_auto_discounts', { id: ctx.id('auto-discount-1'), account_id: acct, name: '₹300 off above ₹4,999', kind: 'amount_off_over', min_subtotal_minor: 499900, amount_minor: 30000, created_by: ctx.userId });
  await ins('shop_auto_discounts', { id: ctx.id('auto-discount-2'), account_id: acct, name: 'Year end 10% off above ₹2,999', kind: 'percent_off_over', min_subtotal_minor: 299900, percent_bps: 1000, active: false, starts_at: at(-20), ends_at: at(-27), created_by: ctx.userId });
  for (const [i, name] of ['Wholesale buyers', 'VIP customers'].entries()) {
    await ins('shop_customer_groups', { id: ctx.id(`customer-group-${i}`), account_id: acct, name, created_by: ctx.userId });
    for (let c = 1; c <= 6; c++)
      await ins('shop_customer_group_members', { account_id: acct, group_id: ctx.id(`customer-group-${i}`), contact_id: ctx.contactId(i * 20 + c * 3), added_by: ctx.userId });
  }
  await ins('shop_discount_rules', { id: ctx.id('discount-rule-0'), account_id: acct, name: 'Jewellery 10% off', category_id: categoryId('jewellery'), kind: 'percent', value: 1000, created_by: ctx.userId });
  await ins('shop_discount_rules', { id: ctx.id('discount-rule-1'), account_id: acct, name: 'VIP 5% on everything', group_id: ctx.id('customer-group-1'), kind: 'percent', value: 500, created_by: ctx.userId });
  await ins('shop_discount_rules', { id: ctx.id('discount-rule-2'), account_id: acct, name: '₹100 off Khadi kurta', product_id: productId(2), kind: 'fixed', value: 10000, active: false, created_by: ctx.userId });
  await ins('shop_gift_rules', { id: ctx.id('gift-rule-0'), account_id: acct, name: 'Free coasters above ₹4,999', min_subtotal_minor: 499900, gift_variant_id: variantId(9, 0), created_by: ctx.userId });
  await ins('shop_gift_rules', { id: ctx.id('gift-rule-1'), account_id: acct, name: 'Earrings with every ikat saree', trigger_product_id: productId(4), gift_variant_id: variantId(12, 0), created_by: ctx.userId });
  await ins('shop_price_lists', { id: ctx.id('price-list-0'), account_id: acct, name: 'Wholesale price list', group_id: ctx.id('customer-group-0'), created_by: ctx.userId });
  for (const [p, v, minQty, price] of [[0, 1, 5, 99900], [0, 1, 20, 89900], [2, 0, 5, 79900], [8, 0, 10, 54900], [11, 0, 10, 34900], [12, 0, 12, 24900]] as const)
    await ins('shop_price_list_prices', { account_id: acct, price_list_id: ctx.id('price-list-0'), variant_id: variantId(p, v), min_qty: minQty, price_minor: price });
  await ins('shop_referral_codes', { id: ctx.id('referral-code-0'), account_id: acct, code: 'SAANJHAB', kind: 'affiliate', name: 'Anita (Hyderabad Handloom Diaries)', commission_bps: 800, created_by: ctx.userId });
  await ins('shop_referral_codes', { id: ctx.id('referral-code-1'), account_id: acct, code: 'KAVYA2DE', kind: 'affiliate', name: 'Kavya styles', commission_bps: 500, active: false, created_by: ctx.userId });
  await ins('shop_referral_codes', { id: ctx.id('referral-code-2'), account_id: acct, code: 'FRNDMEER', kind: 'contact', contact_id: ctx.contactId(19) });
  const PURCHASES: [string, string, string, number, [number, number, number, number, number][]][] = [
    ['Sri Lakshmi Weavers Co-op, Pochampally', 'PO-2026-041', 'ordered', 6, [[4, 0, 6, 0, 420000], [4, 1, 6, 0, 420000]]],
    ['Bagru Print House', 'PO-2026-038', 'partially_received', 16, [[0, 2, 20, 12, 62000], [0, 3, 20, 0, 62000], [8, 1, 15, 15, 31000]]],
    ['Moradabad Brass Works', 'PO-2026-033', 'received', 38, [[11, 0, 40, 40, 21000], [11, 1, 10, 10, 39000]]],
    ['Channapatna Crafts Park', 'PO-2026-044', 'draft', 1, [[10, 0, 24, 0, 36000]]],
  ];
  for (const [i, [supplier, reference, status, days, lines]] of PURCHASES.entries()) {
    await ins('purchase_orders', { id: ctx.id(`purchase-order-${i}`), account_id: acct, supplier_name: supplier, reference, currency: 'INR', status, ordered_at: status === 'draft' ? null : at(days), closed_at: status === 'received' ? at(days - 9) : null, note: i === 1 ? 'XL size delayed by two weeks' : null, created_by: ctx.userId, created_at: at(days + 1) });
    for (const [p, v, ordered, received, cost] of lines)
      await ins('purchase_order_lines', { id: ctx.id(`purchase-line-${i}-${p}-${v}`), account_id: acct, purchase_order_id: ctx.id(`purchase-order-${i}`), variant_id: variantId(p, v), qty_ordered: ordered, qty_received: received, unit_cost_minor: cost });
  }

  // ---------------------------------------------------------------------------------------------------------
  // Orders, with everything that hangs off them
  const orderId = (n: number) => ctx.id(`order-${n}`);
  const itemId = (n: number, i: number) => ctx.id(`order-item-${n}-${i}`);
  const paymentId = (n: number) => ctx.id(`customer-payment-${n}`);
  const refundId = (n: number) => ctx.id(`customer-refund-${n}`);
  const returnId = (n: number) => ctx.id(`order-return-${n}`);
  const linkId = (key: string) => ctx.id(`payment-link-${key}`);
  const quiet: string[] = [];
  let documentNumber = 0;
  const document = async (key: string, issued: Date, row: Row) => {
    documentNumber += 1;
    await ins('commerce_documents', { id: ctx.id(`document-${key}`), account_id: acct, number: `SH/2026-27/${documentNumber}`, fy: '2026-27', currency: 'INR', issued_at: issued, created_at: issued, ...row });
  };
  const seller = { legal_name: 'Saanjh Handlooms and Crafts', gstin: '36AAAAA0000A1Z5', address: 'Plot 18, Road No. 3, Banjara Hills, Hyderabad, Telangana 500034', state_code: '36' };
  const link = (key: string, row: Row) => ins('payment_links', {
    id: linkId(key), account_id: acct, provider: 'razorpay', provider_link_id: `plink_Demo${hex(`plink-${key}`).slice(0, 10)}`, reference_id: `demo${hex(`plref-${key}`).slice(0, 24)}`,
    short_url: `https://example.com/pay/${hex(`plurl-${key}`).slice(0, 8)}`, currency: 'INR', created_by: ctx.userId, ...row,
  });

  for (const [index, o] of ORDERS.entries()) {
    const n = index + 1;
    const id = orderId(n);
    const created = at(o.days);
    const address = addressOf(o.c);
    const cod = o.pm === 'cod';
    const priced = o.src !== 'whatsapp';
    const lines = o.items.map(([p, v, qty]) => ({ p, v, qty, unit: PRODUCTS[p].vars[v][1], gross: PRODUCTS[p].vars[v][1] * qty }));
    const subtotal = lines.reduce((sum, l) => sum + l.gross, 0);
    const discount = o.coupon?.[1] ?? 0;
    const shipping = o.method ? 0 : o.ship ?? 0;
    const codFee = cod ? 4900 : 0;
    let left = discount;
    const priceLines = lines.map((l, i) => {
      const share = i === lines.length - 1 ? left : Math.floor((discount * l.gross) / subtotal);
      left -= share;
      const total = l.gross - share;
      const bps = PRODUCTS[l.p].tax;
      return { ...l, discount: share, total, bps, tax: Math.round((total * bps) / (10000 + bps)) };
    });
    const tax = priceLines.reduce((sum, l) => sum + l.tax, 0);
    const total = subtotal - discount + shipping + codFee;
    const online = !cod && (o.paid ?? ['paid', 'partially_shipped', 'dispatched', 'fulfilled', 'payment_review'].includes(o.st));
    const cashPaid = cod && o.st === 'fulfilled';
    const paidAt = online ? at(o.days - 0.01) : cashPaid ? at(o.days - 3.5) : null;
    const shipped = ['partially_shipped', 'dispatched', 'fulfilled'].includes(o.st);
    const dispatchedAt = shipped && o.st !== 'partially_shipped' ? at(Math.max(o.days - 0.8, 0.02)) : null;
    const deliveredAt = o.st === 'fulfilled' ? at(o.days - 3.5) : null;
    const refunded = o.refund === 'full' ? total : o.refund === 'partial' ? priceLines[priceLines.length - 1].total : 0;

    const fresh = await ins('orders', {
      id, account_id: acct, source: o.src, external_id: o.src === 'whatsapp' ? null : `SH-${1040 + n}`, message_id: o.src === 'whatsapp' ? `wamid.demo.order.${n}` : null,
      contact_id: ctx.contactId(o.c), conversation_id: o.src === 'storefront' ? null : ctx.conversationId(o.c), whatsapp_config_id: ctx.numberId,
      catalog_id: o.src === 'whatsapp' ? '900000000000001' : null, currency: 'INR', subtotal_minor: subtotal, total_minor: priced ? total : null, status: o.st,
      note: o.note ?? null, customer_note: n % 7 === 0 ? 'Please call before delivery.' : null, created_at: created, updated_at: deliveredAt ?? dispatchedAt ?? paidAt ?? created,
      discount_minor: priced ? discount : 0, shipping_minor: priced ? shipping : 0, tax_minor: priced ? tax : 0, tax_inclusive: priced ? true : null, priced_at: priced ? created : null,
      coupon_code: o.coupon?.[0] ?? null, shipping_address: priced ? J(address) : null, paid_at: paidAt, amount_paid_minor: online || cashPaid ? total : 0,
      amount_refunded_minor: refunded, refund_state: o.refund ?? 'none', dispatched_at: dispatchedAt, delivered_at: deliveredAt,
      fulfilment_recorded_by: dispatchedAt ? ctx.userId : null, tracking_note: o.method === 'pickup' && shipped ? 'Collected from the studio' : null, feedback_score: o.score ?? null,
      checkout_attempt: o.src === 'storefront' ? 1 : 0, marketing_opt_in: o.src === 'storefront' ? n % 2 === 0 : null, marketing_opt_in_at: o.src === 'storefront' && n % 2 === 0 ? created : null,
      marketing_opt_in_version: o.src === 'storefront' && n % 2 === 0 ? 'v1' : null, payment_method: cod ? 'cod' : 'online', cod_fee_minor: priced ? codFee : 0,
      discount_details: o.auto ? J([{ name: o.auto[0], kind: o.auto[1], saving_minor: o.auto[2] }]) : null, cod_confirmation: cod ? (o.st === 'cancelled' ? 'declined' : 'confirmed') : null,
      tags: o.tags ?? [], delivery_method: o.method ?? 'ship', buyer_email: n % 3 === 0 ? `${address.name.toLowerCase().replace(/[^a-z]+/g, '.')}@example.com` : null,
    });
    quiet.push(id);
    for (const [i, l] of priceLines.entries())
      await ins('order_items', {
        id: itemId(n, i), account_id: acct, order_id: id, retailer_id: priced ? sku(l.p, l.v) : `WA-${PRODUCTS[l.p].key}`.slice(0, 60),
        name: `${PRODUCTS[l.p].name} (${PRODUCTS[l.p].vars[l.v][0]})`, quantity: l.qty, unit_price_minor: l.unit, currency: 'INR', variant_id: priced ? variantId(l.p, l.v) : null,
        submitted_unit_price_minor: priced ? null : l.unit, tax_rate_bps: priced ? l.bps : null, tax_minor: priced ? l.tax : null, discount_minor: priced ? l.discount : null,
        line_total_minor: priced ? l.total : null, hsn_code: priced ? PRODUCTS[l.p].hsn : null, sku: priced ? sku(l.p, l.v) : null,
      });
    if (!fresh) continue;

    // The status history a real order would have collected.
    const steps: [string, string, number, 'system' | 'staff' | 'customer'][] = [];
    if (o.st === 'confirmed') steps.push(['new', 'confirmed', o.days - 0.01, 'customer']);
    else if (cod && o.st !== 'new') steps.push(['new', 'confirmed', o.days - 0.01, 'customer']);
    else if (o.st !== 'new') steps.push(['new', 'awaiting_payment', o.days - 0.001, 'system']);
    if (o.st === 'payment_review') steps.push(['awaiting_payment', 'payment_review', o.days - 0.01, 'system']);
    if (online && o.st !== 'payment_review') steps.push(['awaiting_payment', 'paid', o.days - 0.01, 'system']);
    if (o.st === 'partially_shipped') steps.push(['paid', 'partially_shipped', o.days - 0.8, 'staff']);
    if (dispatchedAt) steps.push([cod ? 'confirmed' : 'paid', 'dispatched', Math.max(o.days - 0.8, 0.02), 'staff']);
    if (deliveredAt) steps.push(['dispatched', 'fulfilled', o.days - 3.5, 'system']);
    if (o.st === 'cancelled') steps.push([online ? 'paid' : cod ? 'confirmed' : 'awaiting_payment', 'cancelled', o.days - 0.5, 'staff']);
    if (o.st === 'expired') steps.push(['awaiting_payment', 'expired', o.days - 0.02, 'system']);
    for (const [i, [from, to, days, actor]] of steps.entries())
      await ins('order_events', { id: ctx.id(`order-event-${n}-${i}`), account_id: acct, order_id: id, kind: 'status_changed', from_status: from, to_status: to, actor, actor_user_id: actor === 'staff' ? ctx.userId : null, created_at: at(Math.max(days, 0)) });
    if (o.coupon) await ins('coupon_redemptions', { id: ctx.id(`coupon-redemption-${n}`), account_id: acct, coupon_id: couponId(o.coupon[0]), order_id: id, contact_id: ctx.contactId(o.c), status: 'committed', created_at: created });

    // Payment: a settled Razorpay capture for online orders (some through a payment link), cash for a delivered COD order.
    if (online) {
      if (o.link) await link(`order-${n}`, { amount_minor: total, description: `Order SH-${1040 + n}`, contact_id: ctx.contactId(o.c), conversation_id: ctx.conversationId(o.c), order_id: id, status: 'paid', paid_at: paidAt, last_event_at: paidAt, expires_at: at(o.days - 3), created_at: created });
      const review = o.st === 'payment_review';
      await ins('customer_payments', {
        id: paymentId(n), account_id: acct, source: 'razorpay', provider_payment_id: `pay_Demo${hex(`pay-${n}`).slice(0, 10)}`, provider_account_id: 'acc_DemoLocalOnly', payment_link_id: o.link ? linkId(`order-${n}`) : null,
        order_id: id, amount_minor: review ? total - 10000 : total, currency: 'INR', status: 'captured', method: o.via ?? 'upi', captured_at: paidAt, refunded_minor: refunded, settlement: review ? 'exception' : 'settled', created_at: paidAt,
      });
      quiet.push(paymentId(n));
      if (review) await ins('payment_exceptions', { id: ctx.id(`payment-exception-${n}`), account_id: acct, kind: 'amount_mismatch', subject_key: `payment:${paymentId(n).replace(/-/g, '').slice(0, 20)}`, order_id: id, payment_id: paymentId(n), detail: 'paid_less_than_total', created_at: paidAt });
      else {
        const split = address.state_code === '36' ? { cgst_minor: Math.floor(tax / 2), sgst_minor: tax - Math.floor(tax / 2) } : { igst_minor: tax };
        const documentLines = priceLines.map((l) => ({ name: `${PRODUCTS[l.p].name} (${PRODUCTS[l.p].vars[l.v][0]})`, sku: sku(l.p, l.v), hsn_code: PRODUCTS[l.p].hsn, quantity: l.qty, unit_price_minor: l.unit, discount_minor: l.discount, tax_rate_bps: l.bps, tax_minor: l.tax, line_total_minor: l.total }));
        const totals = { order_id: id, seller: J(seller), address: J(address), subtotal_minor: subtotal, discount_minor: discount, shipping_minor: shipping, tax_minor: tax, total_minor: total, ...split };
        await document(`receipt-${n}`, paidAt!, { ...totals, payment_id: paymentId(n), kind: 'receipt', buyer: J({ name: address.name, gstin: null, legal_name: null, place_of_supply: null }), line_items: J(documentLines) });
        if (o.tags?.includes('wholesale'))
          await document(`invoice-${n}`, paidAt!, { ...totals, payment_id: paymentId(n), kind: 'tax_invoice', buyer: J({ name: address.name, gstin: '29AAAAA0000A1Z5', legal_name: 'Sunrise Traders', place_of_supply: address.state_code }), line_items: J(documentLines.map((l) => ({ ...l, taxable_minor: l.line_total_minor - l.tax_minor }))) });
        await ins('order_messages', { id: ctx.id(`order-message-${n}-receipt`), account_id: acct, order_id: id, kind: 'receipt', status: n % 9 === 0 ? 'skipped' : 'sent', reason: n % 9 === 0 ? 'window_closed' : null, created_at: paidAt });
      }
    } else if (cashPaid) {
      await ins('customer_payments', { id: paymentId(n), account_id: acct, source: 'offline', order_id: id, amount_minor: total, currency: 'INR', status: 'captured', method: 'cash', offline_reference: `COD remittance ${1040 + n}`, recorded_by: ctx.userId, captured_at: paidAt, settlement: 'settled', created_at: paidAt });
      quiet.push(paymentId(n));
    }

    // Shipment: one parcel per shipped order (the part-shipped order has sent its first line only).
    if (shipped && !o.method) {
      const shipmentId = ctx.id(`order-shipment-${n}`);
      const state = o.st === 'fulfilled' ? 'delivered' : n % 2 ? 'in_transit' : 'out_for_delivery';
      const trail: [string, string, number][] = [['awb_assigned', 'AWB', o.days - 0.7], ['picked_up', 'PKD', o.days - 1], ['in_transit', 'IT', o.days - 1.6]];
      if (state !== 'in_transit') trail.push(['out_for_delivery', 'OFD', o.days - 3.3]);
      if (state === 'delivered') trail.push(['delivered', 'DLV', o.days - 3.5]);
      const scans = trail.map(([status, code, days], i) => [status, code, Math.max(days, 0.01 - i * 0.002)] as const).filter((_, i) => i < 2 || o.days > 1 || state !== 'in_transit');
      const last = scans[scans.length - 1];
      const rank: Record<string, number> = { awb_assigned: 20, picked_up: 30, in_transit: 40, out_for_delivery: 50, delivered: 90 };
      await ins('order_shipments', {
        id: shipmentId, account_id: acct, order_id: id, connection_id: courierId, provider: 'shiprocket', reference: `bx${hex(`shipment-${n}`).slice(0, 12)}`, create_state: 'created', awb_state: 'assigned',
        sr_order_id: `${700000 + n}`, sr_shipment_id: `${800000 + n}`, awb: `SRDEMO${String(100000 + n * 137)}`, courier_name: COURIERS[n % COURIERS.length], tracking_status: last[0], tracking_rank: rank[last[0]],
        tracking_event_at: at(last[2]), provider_dispatched_at: dispatchedAt ?? at(o.days - 0.8), provider_delivered_at: deliveredAt, length_cm: 30, breadth_cm: 25, height_cm: 5,
        weight_grams: Math.max(lines.reduce((sum, l) => sum + PRODUCTS[l.p].grams * l.qty, 0), 100), created_by: ctx.userId, created_at: at(Math.max(o.days - 0.6, 0.02)),
      });
      for (const [i, l] of priceLines.entries())
        if (o.st !== 'partially_shipped' || i === 0) await ins('shipment_items', { id: ctx.id(`shipment-item-${n}-${i}`), account_id: acct, shipment_id: shipmentId, order_item_id: itemId(n, i), quantity: l.qty });
      for (const [i, [status, code, days]] of scans.entries())
        await ins('shipment_tracking_events', { id: ctx.id(`tracking-event-${n}-${i}`), account_id: acct, shipment_id: shipmentId, status, provider_code: code, event_at: at(days), source: i === 0 ? 'create' : 'poll' });
      await ins('order_messages', { id: ctx.id(`order-message-${n}-dispatched`), account_id: acct, order_id: id, kind: 'dispatched', status: 'sent', created_at: dispatchedAt ?? at(o.days - 0.8) });
      if (deliveredAt) await ins('order_messages', { id: ctx.id(`order-message-${n}-delivered`), account_id: acct, order_id: id, kind: 'delivered', status: 'sent', created_at: deliveredAt });
      if (n === 18) await ins('shipment_exceptions', { id: ctx.id(`shipment-exception-${n}`), account_id: acct, shipment_id: shipmentId, kind: 'stale_tracking', observed_status: last[0], created_at: at(0.3) });
      for (const [i, l] of priceLines.entries())
        if (o.st === 'fulfilled' && PRODUCTS[l.p].vars[l.v][3] > 0)
          await ins('inventory_movements', { id: ctx.id(`stock-move-sale-${n}-${i}`), account_id: acct, variant_id: variantId(l.p, l.v), kind: 'sale', quantity: -l.qty, on_hand_after: PRODUCTS[l.p].vars[l.v][3] + n, reserved_after: 0, order_id: id, created_at: dispatchedAt });
    }

    // Loyalty points for delivered, paid orders (1 point per ₹100).
    if (o.st === 'fulfilled' && !o.refund)
      await ins('shop_points_ledger', { id: ctx.id(`points-earn-${n}`), account_id: acct, contact_id: ctx.contactId(o.c), points: Math.floor(total / 10000), kind: 'earn', order_id: id, dedupe_key: `demo:earn:${id}`, created_at: deliveredAt });

    // Reviews: the buyer rated the first product of most delivered orders.
    if (o.st === 'fulfilled' && o.score) {
      const state = o.score <= 2 ? 'hidden' : n % 4 === 0 ? 'pending' : 'published';
      await ins('shop_reviews', {
        id: ctx.id(`shop-review-${n}`), account_id: acct, product_id: productId(o.items[0][0]), order_id: id, contact_id: ctx.contactId(o.c), rating: o.score, body: REVIEWS[n % REVIEWS.length], status: state,
        reviewer_initial: `${address.name.charAt(0).toUpperCase()}.`, rated_at: at(o.days - 5), body_closed_at: at(o.days - 5), moderated_by: state === 'pending' ? null : ctx.userId, moderated_at: state === 'pending' ? null : at(o.days - 6), created_at: at(o.days - 5),
      });
      if (o.items.length > 1 && o.score >= 4)
        await ins('shop_reviews', { id: ctx.id(`shop-review-${n}-b`), account_id: acct, product_id: productId(o.items[1][0]), order_id: id, contact_id: ctx.contactId(o.c), rating: 5, body: null, status: 'published', reviewer_initial: `${address.name.charAt(0).toUpperCase()}.`, rated_at: at(o.days - 5), moderated_by: ctx.userId, moderated_at: at(o.days - 6), created_at: at(o.days - 5) });
    }

    // Refunds (and the return that led to one): processed, so the reconcile sweep has nothing to ask the provider.
    if (o.refund) {
      const returned = o.st === 'fulfilled';
      const lineIndex = priceLines.length - 1;
      if (returned)
        await ins('order_returns', {
          id: returnId(n), account_id: acct, order_id: id, items: J([{ order_item_id: itemId(n, o.refund === 'full' ? 0 : lineIndex), qty: 1 }]), status: 'closed',
          disposition: J({ [itemId(n, o.refund === 'full' ? 0 : lineIndex)]: o.refund === 'full' ? 'restock' : 'discard' }), note: o.refund === 'full' ? 'Unused, tags intact' : 'Clasp broken on arrival', restocked_at: o.refund === 'full' ? at(o.days - 9) : null,
          created_by: ctx.userId, created_at: at(o.days - 5), source: 'buyer', reason: o.refund === 'full' ? 'size_fit' : 'damaged', contact_id: ctx.contactId(o.c), client_request_id: ctx.id(`return-request-${n}`), approved_at: at(o.days - 5.5), approved_by: ctx.userId,
        });
      await ins('customer_refunds', {
        id: refundId(n), account_id: acct, payment_id: paymentId(n), order_id: id, source: 'bodhinox', amount_minor: refunded, currency: 'INR', reason_code: returned ? 'return' : 'out_of_stock', note: o.note ?? null, status: 'processed',
        provider_refund_id: `rfnd_Demo${hex(`refund-${n}`).slice(0, 10)}`, requested_by: ctx.userId, restock: o.refund === 'full', return_id: returned ? returnId(n) : null, processed_at: at(returned ? o.days - 9 : o.days - 0.4), created_at: at(returned ? o.days - 9.1 : o.days - 0.5),
      });
      if (returned) await db.query(`UPDATE order_returns SET refund_id=$3 WHERE account_id=$1 AND id=$2 AND refund_id IS NULL`, [acct, returnId(n), refundId(n)]);
      await document(`credit-note-${n}`, at(returned ? o.days - 9 : o.days - 0.4), {
        order_id: id, refund_id: refundId(n), kind: 'credit_note', seller: J(seller), buyer: J({ name: address.name, gstin: null, legal_name: null, place_of_supply: null }), address: J(address),
        line_items: J([{ name: 'Refund', sku: null, hsn_code: null, quantity: 1, unit_price_minor: refunded, discount_minor: 0, tax_rate_bps: null, tax_minor: 0, line_total_minor: refunded }]), subtotal_minor: refunded, total_minor: refunded,
      });
    }
  }
  await ins('commerce_document_sequences', { account_id: acct, fy: '2026-27', next_number: documentNumber + 1 });

  // Returns still in progress, on delivered orders that were not refunded.
  const OPEN_RETURNS: [number, string, string, 'buyer' | 'staff', string | null][] = [[20, 'requested', 'size_fit', 'buyer', 'Would like a size L instead'], [24, 'received', 'not_as_described', 'buyer', null], [23, 'inspected', 'changed_mind', 'staff', 'Customer called the studio'], [27, 'rejected', 'other', 'buyer', 'Worn and washed, outside policy']];
  for (const [n, status, reason, source, note] of OPEN_RETURNS) {
    const o = ORDERS[n - 1];
    await ins('order_returns', {
      id: returnId(n), account_id: acct, order_id: orderId(n), items: J([{ order_item_id: itemId(n, 0), qty: 1 }]), status, disposition: status === 'inspected' ? J({ [itemId(n, 0)]: 'restock' }) : null, note,
      created_by: source === 'staff' ? ctx.userId : null, created_at: at(Math.max(o.days - 5, 0.2)), source, reason, contact_id: ctx.contactId(o.c), client_request_id: source === 'buyer' ? ctx.id(`return-request-${n}`) : null,
      approved_at: status === 'requested' || status === 'rejected' ? null : at(Math.max(o.days - 5.5, 0.1)), approved_by: status === 'requested' || status === 'rejected' ? null : ctx.userId,
      exchange: n === 20 ? J({ [itemId(n, 0)]: variantId(0, 2) }) : null,
    });
    quiet.push(returnId(n));
  }

  // Standalone payment links (not tied to an order), only in states the reconcile sweep never polls.
  for (const [key, status, amount, text, c, days] of [['a', 'expired', 249900, 'Advance for a custom bridal dupatta', 33, 12], ['b', 'expired', 89900, 'Stole, held for Rekha', 34, 20], ['c', 'cancelled', 649900, 'Ikat saree, order changed', 35, 7], ['d', 'failed', 129900, 'Kurta, link could not be created', 36, 3]] as const)
    await link(key, { amount_minor: amount, description: text, contact_id: ctx.contactId(c), conversation_id: ctx.conversationId(c), status, expires_at: status === 'expired' ? at(days - 3) : null, last_event_at: at(days - 3), created_at: at(days), provider_link_id: status === 'failed' ? null : `plink_Demo${hex(`plink-${key}`).slice(0, 10)}`, short_url: status === 'failed' ? null : `https://example.com/pay/${hex(`plurl-${key}`).slice(0, 8)}` });
  await ins('payment_exceptions', { id: ctx.id('payment-exception-resolved'), account_id: acct, kind: 'duplicate_payment', subject_key: `order:${orderId(19).replace(/-/g, '').slice(0, 20)}`, order_id: orderId(19), payment_id: paymentId(19), detail: 'second_capture_refunded', status: 'resolved', resolution: 'refunded', resolved_by: ctx.userId, resolved_at: at(8), created_at: at(8.5) });

  // Store credit and a manual points adjustment.
  await ins('shop_credit_ledger', { id: ctx.id('credit-0'), account_id: acct, contact_id: ctx.contactId(26), amount_minor: 30000, currency: 'INR', kind: 'adjust', reason: 'Goodwill credit for the damaged choker', dedupe_key: 'demo:credit:0', created_by: ctx.userId, created_at: at(30) });
  await ins('shop_credit_ledger', { id: ctx.id('credit-1'), account_id: acct, contact_id: ctx.contactId(19), amount_minor: 20000, currency: 'INR', kind: 'referral', order_id: orderId(20), dedupe_key: 'demo:credit:1', created_at: at(8) });
  await ins('shop_points_ledger', { id: ctx.id('points-adjust-0'), account_id: acct, contact_id: ctx.contactId(19), points: 100, kind: 'adjust', reason: 'Birthday bonus', dedupe_key: 'demo:points:adjust:0', created_by: ctx.userId, created_at: at(4) });
  await ins('shop_referrals', { id: ctx.id('referral-0'), account_id: acct, order_id: orderId(20), code_id: ctx.id('referral-code-2'), kind: 'contact', referrer_contact_id: ctx.contactId(19), buyer_contact_id: ctx.contactId(20), status: 'rewarded', currency: 'INR', net_minor: 219800, reward_minor: 20000, settled_at: at(8), created_at: at(12) });
  await ins('shop_referrals', { id: ctx.id('referral-1'), account_id: acct, order_id: orderId(15), code_id: ctx.id('referral-code-0'), kind: 'affiliate', buyer_contact_id: ctx.contactId(15), status: 'pending', currency: 'INR', net_minor: 249900, commission_minor: 19992, created_at: at(2) });

  // ---------------------------------------------------------------------------------------------------------
  // Shoppers: open carts (abandoned checkouts), saved addresses, wishlists, back-in-stock requests
  const CARTS: [number, number, [number, number, number][], boolean][] = [[41, 0.08, [[4, 1, 1]], false], [42, 0.3, [[0, 1, 1], [12, 0, 2]], false], [43, 1.2, [[1, 0, 1]], true], [44, 2.5, [[6, 1, 1], [9, 0, 1]], true], [45, 4, [[11, 0, 3]], false], [46, 6, [[5, 0, 1], [7, 0, 1], [8, 0, 2]], true]];
  for (const [i, [c, days, cart, reminded]] of CARTS.entries())
    await ins('storefront_sessions', {
      id: ctx.id(`storefront-session-${i}`), account_id: acct, token_hash: hex(`storefront-session-${i}`), contact_id: ctx.contactId(c), conversation_id: c <= ctx.conversations ? ctx.conversationId(c) : null, whatsapp_config_id: ctx.numberId,
      purpose: 'shop', expires_at: at(days - 7), cart: J(cart.map(([p, v, qty]) => ({ variant_id: variantId(p, v), qty }))), address: i % 2 ? J(addressOf(c)) : null, coupon_code: i === 1 ? 'WELCOME10' : null,
      created_by: ctx.userId, created_at: at(days), updated_at: at(days - 0.02), reminded_at: reminded ? at(days - 0.1) : null, reminder_skip: !reminded && days > 3 ? 'reminders_off' : null,
    });
  for (const c of [9, 10, 19, 20, 23, 27])
    await ins('shop_customer_addresses', (({ state_code, postal_code, ...rest }) => ({ id: ctx.id(`customer-address-${c}`), account_id: acct, contact_id: ctx.contactId(c), ...rest, state_code, postal_code }))(addressOf(c)));
  for (const [i, [c, p, v]] of ([[9, 4, 0], [9, 1, 1], [10, 5, 1], [19, 13, 0], [20, 4, 1], [23, 11, 1], [27, 6, 0], [41, 4, 1]] as const).entries())
    await ins('shop_wishlist_items', { id: ctx.id(`wishlist-${i}`), account_id: acct, contact_id: ctx.contactId(c), variant_id: variantId(p, v), created_at: at(3 + i) });
  for (const [i, [code, p, v, c]] of ([['BKSTKA', 0, 3, 12], ['BKSTKB', 12, 2, 14], ['BKSTKC', 0, 3, 21], ['BKSTKD', 12, 2, null]] as const).entries())
    await ins('shop_stock_alerts', { id: ctx.id(`stock-alert-${i}`), account_id: acct, code, variant_id: variantId(p, v), contact_id: c ? ctx.contactId(c) : null, conversation_id: c ? ctx.conversationId(c) : null, expires_at: at(-30 + i), claimed_at: c ? at(2 + i) : null, claim_expires_at: c ? at(-28 + i) : null, created_at: at(2 + i) });
  for (const c of [9, 10, 12, 16, 20, 24])
    await ins('shop_email_prefs', { account_id: acct, contact_id: ctx.contactId(c), opted_in_at: at(c), opt_in_source: 'checkout', unsubscribed_at: c === 24 ? at(2) : null });
  await ins('shop_email_campaigns', { id: ctx.id('email-campaign-0'), account_id: acct, name: 'Sankranti sale announcement', subject: 'Sankranti sale: 15% off handloom sarees', body: 'Namaste,\n\nOur Sankranti sale is on. Use the code FESTIVE15 for 15% off all handloom sarees above ₹1,999.\n\nWarmly,\nTeam Saanjh', status: 'draft', created_by: ctx.userId });
  // A little live traffic for the insights screen (kept for a few minutes by the app, then purged).
  for (const [i, [page, hits]] of ([['home', 7], [`product:${productId(4)}`, 4], [`product:${productId(0)}`, 3], [`category:${categoryId('sarees')}`, 2], ['cart', 1]] as [string, number][]).entries())
    await db.query(`INSERT INTO shop_live_hits(account_id, minute, page, hits) VALUES($1, date_trunc('minute', now()) - make_interval(mins => $2), $3, $4) ON CONFLICT DO NOTHING`, [acct, i % 3, page, hits]);

  // The order, payment and return insert triggers each queue an events.dispatch job (workflows, webhooks). Seeded
  // history must not start automations, so those jobs, and only those, are closed before the transaction commits.
  await db.query(
    `UPDATE jobs SET status='done' WHERE tenant_id=$1 AND type='events.dispatch' AND status='pending'
       AND dedupe_key IN (SELECT 'domain-event:' || e.id::text FROM domain_events e WHERE e.account_id=$1 AND e.subject_id = ANY($2::uuid[]))`,
    [acct, quiet]);
}
