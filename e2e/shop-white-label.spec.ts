import { randomBytes, randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { removeWorkspaces, seedWorkspace, withDb, type Workspace } from './journeys';
import { unsubscribeToken } from '../src/lib/commerce/email-send';
import { deriveStorefrontToken, storefrontTokenHash } from '../src/lib/commerce/storefront-token';

// v1.4-g: what reaches a buyer's browser tab, in the HTML the server sends. Two shops: one hides the Bodhinox name and its plan
// allows it, the other chose to hide it without the plan feature, so it is as before.
const run = randomBytes(4).toString('hex');
interface Shop { workspace: Workspace; handle: string; order: string; unsubscribe: string }
let hidden: Shop, shown: Shop;

async function seedShop(tag: string, allowed: boolean): Promise<Shop> {
  const workspace = await seedWorkspace(`brand-${tag}`);
  const { accountId, owner } = workspace;
  const handle = `brand-${tag}-${run}`, contact = randomUUID(), session = randomUUID();
  const token = deriveStorefrontToken(session, 1);
  await withDb(async (db) => {
    const q = (sql: string, values: unknown[]) => db.query(sql, values);
    await q(`INSERT INTO commerce_settings(account_id,currency,prices_include_tax,default_tax_rate_bps,checkout_enabled,legal_name,state_code,document_prefix,storefront_title)
      VALUES($1,'INR',true,1800,true,'E2E Brand Store','29','RCPT',$2)`, [accountId, `E2E Veda ${run}`]);
    await q("INSERT INTO shop_storefronts(account_id,handle,published,template,hide_branding) VALUES($1,$2,true,'wellness',true)", [accountId, handle]);
    await q("INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,'E2E Brand Buyer',$4)", [contact, accountId, owner.id, `14${String(Date.now()).slice(-7)}${allowed ? 1 : 2}`]);
    await q("INSERT INTO storefront_sessions(id,account_id,token_hash,token_epoch,contact_id,purpose,expires_at) VALUES($1,$2,$3,1,$4,'shop',now() + interval '1 day')",
      [session, accountId, storefrontTokenHash(token), contact]);
    if (allowed) await q(`INSERT INTO account_entitlement_overrides(account_id,features,limits,reason,set_by_email)
      VALUES($1,'{"shop_unbranded": true}','{}','shop branding e2e','ops@bodhinox.test') ON CONFLICT (account_id) DO UPDATE SET features=EXCLUDED.features`, [accountId]);
  });
  return { workspace, handle, order: `/shop/${token}`, unsubscribe: `/unsubscribe/${handle}?t=${unsubscribeToken(accountId, contact)}` };
}

test.beforeAll(async () => {
  hidden = await seedShop('hidden', true);
  shown = await seedShop('shown', false);
});
test.afterAll(async () => {
  const made = [hidden, shown].filter(Boolean).map((shop) => shop.workspace);
  if (made.length) await removeWorkspaces(made.map((w) => w.accountId), made.map((w) => w.owner.id));
});

/** Title, icon addresses and description as a link-preview crawler gets them (its metadata is never streamed late). */
async function tab(request: APIRequestContext, path: string) {
  const response = await request.get(path, { headers: { 'user-agent': 'WhatsApp/2.23.20.0' }, timeout: 120_000 });
  expect(response.status(), path.split('/')[1]).toBe(200);
  const html = await response.text();
  return {
    title: /<title>([^<]*)<\/title>/.exec(html)?.[1] ?? '',
    icons: [...html.matchAll(/<link rel="(?:shortcut )?icon" href="([^"]*)"/g)].map((m) => m[1]),
    description: /<meta name="description" content="([^"]*)"/.exec(html)?.[1] ?? null,
  };
}

test('a shop that hides the name shows its own tab on every buyer page; without the plan feature nothing changes', async ({ request }) => {
  test.setTimeout(240_000);
  expect(await tab(request, `/s/${hidden.handle}`)).toEqual({ title: `E2E Veda ${run}`, icons: ['/shop-icon.svg'], description: null });
  expect(await tab(request, hidden.order)).toEqual({ title: 'Your order', icons: ['/shop-icon.svg'], description: null });
  expect(await tab(request, hidden.unsubscribe)).toEqual({ title: 'Unsubscribe from emails', icons: ['/shop-icon.svg'], description: null });
  expect((await request.get('/shop-icon.svg')).headers()['content-type']).toContain('image/svg+xml');

  for (const [path, title] of [[`/s/${shown.handle}`, `E2E Veda ${run}`], [shown.order, 'Your order — Bodhinox Connect'], [shown.unsubscribe, 'Bodhinox Connect']]) {
    const page = await tab(request, path);
    expect(page.title).toBe(title);
    expect(page.icons.join()).toContain('/icon.png');
  }
});
