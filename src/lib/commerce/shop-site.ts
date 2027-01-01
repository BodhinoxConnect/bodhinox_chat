/**
 * Admin side of the public shop (store plan Phase 1): the shop's address,
 * template, brand settings and how buyers order, plus the setup checklist.
 * Browser routes call these with the caller's live session (withTenant, app
 * role): agents read, admins write (RLS and the column grants enforce the
 * same rule). Changes are version-checked and audited with field names only.
 */
import { requireFeature } from '@/lib/billing/entitlements';
import { appOrigin } from '@/lib/auth/csrf';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { shopSmsCodesEnabled } from '@/lib/sms/config';
import { listSmsCodeTemplates, smsCodeVariable } from '@/lib/sms/templates';
import { isUniqueViolation } from './returns';
import { shopCodeWays } from './public-shop';
import { shopBaseUrlTx } from './shop-base-url';
import { shopBrandingSettingTx, type ShopBrandingSetting } from './shop-branding';
import { shopCustomDomainEnabled } from './shop-domain-config';
import { forgetShopDomain } from './shop-domain-lookup';
import {
  checkThemeSize, isShopTemplateId, normaliseHandle, parseThemeSettings, PUBLIC_SHOP_PATH, readThemeSettings, ShopThemeError, suggestHandle,
  type ShopTemplateId, type ShopThemeSettings,
} from './shop-templates';
import { isUuid, onlinePaymentReady, StoreError } from './store-settings';
import { SITEMAP_GROUP_LIMIT, SITEMAP_PRODUCT_LIMIT } from './shop-sitemap';
import { CATALOGUE_CATEGORY_LIMIT } from './storefront';

export interface ShopSiteSettings {
  /** False until the first save: the values are suggestions. */
  saved: boolean;
  handle: string;
  published: boolean;
  template: ShopTemplateId;
  theme: ShopThemeSettings;
  whatsappConfigId: string | null;
  whatsappPhone: string | null;
  otpTemplateId: string | null;
  /** v2.3-c: the template by which buyers' codes go as SMS instead of on WhatsApp; null: on WhatsApp. Absent while SHOP_SMS_CODE_ENABLED is off. */
  otpSmsTemplateId?: string | null;
  version: number;
  url: string;
}

export type ChecklistKey = 'settings' | 'product' | 'template' | 'payments' | 'shipping' | 'checkout' | 'ordering' | 'published';
export interface ChecklistItem { key: ChecklistKey; done: boolean; href: string }

export interface ShopSiteView {
  site: ShopSiteSettings;
  checklist: ChecklistItem[];
  numbers: Array<{ id: string; name: string | null; wabaId: string | null; connected: boolean }>;
  otpTemplates: Array<{ id: string; name: string; language: string | null; wabaId: string | null }>;
  /** v2.3-c: the SMS templates a code can go with (marked as code, tested, one variable). Absent while SHOP_SMS_CODE_ENABLED is off. */
  otpSmsTemplates?: Array<{ id: string; name: string; header: string }>;
  /** Store Batch 6: the shop's own caps it has reached (each a cheap count with LIMIT cap+1), shown as a notice to the seller. */
  limits: ShopLimitHit[];
  /** v1.4-g: the "Remove Bodhinox branding" setting. Absent while SHOP_WHITE_LABEL_ENABLED is off. */
  branding?: ShopBrandingSetting;
}

/** A cap of the public shop that this shop has passed: what it is and the number. */
export interface ShopLimitHit { key: 'sitemap_products' | 'categories' | 'sitemap_collections'; limit: number }

/** Which caps the shop has passed. Runs on the seller's store screen only, never on a public page. */
async function limitsOf(tx: TenantTransaction, accountId: string): Promise<ShopLimitHit[]> {
  const [row] = await tx.$queryRaw<{ products: number; categories: number; collections: number }[]>`
    SELECT
      (SELECT count(*) FROM (SELECT 1 FROM shop_products p WHERE p.account_id=${accountId}::uuid AND shop_product_live(p.status, p.publish_at, p.hide_at)
        AND EXISTS (SELECT 1 FROM shop_variants v WHERE v.account_id=p.account_id AND v.product_id=p.id AND v.archived_at IS NULL AND v.price_minor IS NOT NULL)
        LIMIT ${SITEMAP_PRODUCT_LIMIT + 1}) x)::int AS products,
      (SELECT count(*) FROM (SELECT 1 FROM shop_categories WHERE account_id=${accountId}::uuid AND archived_at IS NULL LIMIT ${CATALOGUE_CATEGORY_LIMIT + 1}) y)::int AS categories,
      (SELECT count(*) FROM (SELECT 1 FROM shop_collections WHERE account_id=${accountId}::uuid AND published LIMIT ${SITEMAP_GROUP_LIMIT + 1}) z)::int AS collections`;
  const hits: ShopLimitHit[] = [];
  if ((row?.products ?? 0) > SITEMAP_PRODUCT_LIMIT) hits.push({ key: 'sitemap_products', limit: SITEMAP_PRODUCT_LIMIT });
  if ((row?.categories ?? 0) > CATALOGUE_CATEGORY_LIMIT) hits.push({ key: 'categories', limit: CATALOGUE_CATEGORY_LIMIT });
  if ((row?.collections ?? 0) > SITEMAP_GROUP_LIMIT) hits.push({ key: 'sitemap_collections', limit: SITEMAP_GROUP_LIMIT });
  return hits;
}

interface Row {
  handle: string; published: boolean; template: string; theme: unknown; whatsapp_config_id: string | null;
  whatsapp_phone: string | null; otp_template_id: string | null; otp_sms_template_id: string | null; version: number;
}

async function loadRow(tx: TenantTransaction, accountId: string, lock = false): Promise<Row | null> {
  const rows = await tx.$queryRawUnsafe<Row[]>(`SELECT handle, published, template, theme, whatsapp_config_id::text AS whatsapp_config_id,
    whatsapp_phone, otp_template_id::text AS otp_template_id, otp_sms_template_id::text AS otp_sms_template_id, version FROM shop_storefronts WHERE account_id=$1::uuid${lock ? ' FOR UPDATE' : ''}`,
  accountId);
  return rows[0] ?? null;
}

async function siteOf(tx: TenantTransaction, accountId: string): Promise<ShopSiteSettings> {
  const row = await loadRow(tx, accountId);
  if (row) return {
    saved: true, handle: row.handle, published: row.published, template: isShopTemplateId(row.template) ? row.template : 'wellness',
    theme: readThemeSettings(row.theme), whatsappConfigId: row.whatsapp_config_id, whatsappPhone: row.whatsapp_phone,
    otpTemplateId: row.otp_template_id, ...(shopSmsCodesEnabled() ? { otpSmsTemplateId: row.otp_sms_template_id } : {}), version: row.version, url: await shopBaseUrlTx(tx, accountId, row.handle),
  };
  const [account] = await tx.$queryRaw<{ name: string }[]>`SELECT name FROM accounts WHERE id=${accountId}::uuid`;
  const handle = suggestHandle(account?.name ?? '');
  return {
    saved: false, handle, published: false, template: 'wellness', theme: readThemeSettings({}), whatsappConfigId: null,
    whatsappPhone: null, otpTemplateId: null, ...(shopSmsCodesEnabled() ? { otpSmsTemplateId: null } : {}), version: 0, url: `${appOrigin()}${PUBLIC_SHOP_PATH}${handle}`,
  };
}

export async function checklistOf(tx: TenantTransaction, accountId: string, site: ShopSiteSettings): Promise<ChecklistItem[]> {
  const [row] = await tx.$queryRaw<{ settings: boolean; checkout: boolean; cod: boolean; product: boolean; shipping: boolean }[]>`SELECT
    EXISTS (SELECT 1 FROM commerce_settings WHERE account_id=${accountId}::uuid) AS settings,
    COALESCE((SELECT checkout_enabled FROM commerce_settings WHERE account_id=${accountId}::uuid), false) AS checkout,
    COALESCE((SELECT cod_enabled FROM commerce_settings WHERE account_id=${accountId}::uuid), false) AS cod,
    EXISTS (SELECT 1 FROM shop_products p WHERE p.account_id=${accountId}::uuid AND shop_product_live(p.status, p.publish_at, p.hide_at)
      AND EXISTS (SELECT 1 FROM shop_variants v WHERE v.account_id=p.account_id AND v.product_id=p.id AND v.archived_at IS NULL
        AND v.price_minor IS NOT NULL)) AS product,
    EXISTS (SELECT 1 FROM shipping_rates WHERE account_id=${accountId}::uuid AND active) AS shipping`;
  const online = await onlinePaymentReady(tx, accountId);
  const codes = await shopCodeWays(tx, accountId, { whatsapp_config_id: site.whatsappConfigId, otp_template_id: site.otpTemplateId, otp_sms_template_id: site.otpSmsTemplateId ?? null });
  const ordering = codes.sms || codes.whatsapp || (!!site.whatsappConfigId && !!site.whatsappPhone);
  return [
    { key: 'settings', done: !!row?.settings, href: '/commerce/settings?section=general' },
    { key: 'product', done: !!row?.product, href: '/commerce/catalogue' },
    { key: 'template', done: site.saved, href: '/commerce/store/editor' },
    { key: 'payments', done: online || !!row?.cod, href: '/commerce/payments' },
    { key: 'shipping', done: !!row?.shipping, href: '/commerce/settings?section=shipping' },
    { key: 'checkout', done: !!row?.checkout, href: '/commerce/settings?section=checkout' },
    { key: 'ordering', done: ordering, href: '#ordering' },
    { key: 'published', done: site.saved && site.published, href: '#publish' },
  ];
}

export async function getShopSite(ctx: TenantContext): Promise<ShopSiteView> {
  return withTenant(ctx, async (tx) => {
    await requireFeature(tx, ctx.accountId, 'storefront');
    const site = await siteOf(tx, ctx.accountId);
    // Never the access token: status alone says whether the number can send.
    const numbers = await tx.$queryRaw<{ id: string; display_name: string | null; waba_id: string | null; status: string }[]>`
      SELECT id::text AS id, display_name, waba_id, status FROM whatsapp_config
      WHERE account_id=${ctx.accountId}::uuid ORDER BY is_default DESC, created_at, id LIMIT 50`;
    const templates = await tx.$queryRaw<{ id: string; name: string; language: string | null; waba_id: string | null }[]>`
      SELECT id::text AS id, name, language, waba_id FROM message_templates
      WHERE account_id=${ctx.accountId}::uuid AND template_kind='authentication' AND upper(coalesce(status,''))='APPROVED'
      ORDER BY name, language LIMIT 100`;
    const branding = await shopBrandingSettingTx(tx, ctx.accountId);
    return {
      site, checklist: await checklistOf(tx, ctx.accountId, site),
      numbers: numbers.map((n) => ({ id: n.id, name: n.display_name, wabaId: n.waba_id, connected: n.status !== 'disconnected' })),
      otpTemplates: templates.map((t) => ({ id: t.id, name: t.name, language: t.language, wabaId: t.waba_id })),
      ...(shopSmsCodesEnabled() ? { otpSmsTemplates: await listSmsCodeTemplates(tx, ctx.accountId, site.otpSmsTemplateId ?? null) } : {}),
      limits: await limitsOf(tx, ctx.accountId),
      ...(branding ? { branding } : {}),
    };
  });
}

export interface ShopSiteInput {
  expectedVersion: number;
  handle: string;
  published: boolean;
  /** Absent: unchanged. The theme editor (shop-theme.ts) publishes template and brand changes through its draft. */
  template?: ShopTemplateId;
  theme?: ShopThemeSettings;
  whatsappConfigId: string | null;
  whatsappPhone: string | null;
  otpTemplateId: string | null;
  /** Absent: unchanged. */
  otpSmsTemplateId?: string | null;
}

/** Validate the admin form. Throws StoreError('invalid', { field }) or ('invalid_handle'). */
export function parseShopSiteInput(body: unknown): ShopSiteInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new StoreError('invalid');
  const b = body as Record<string, unknown>;
  if (!Number.isInteger(b.expectedVersion) || (b.expectedVersion as number) < 0) throw new StoreError('invalid', { field: 'expectedVersion' });
  const handle = normaliseHandle(b.handle);
  if (!handle) throw new StoreError('invalid_handle', { field: 'handle' });
  if (typeof b.published !== 'boolean') throw new StoreError('invalid', { field: 'published' });
  if (b.template !== undefined && !isShopTemplateId(b.template)) throw new StoreError('invalid', { field: 'template' });
  let theme: ShopThemeSettings | undefined;
  try {
    theme = b.theme === undefined ? undefined : parseThemeSettings(b.theme);
    if (theme) checkThemeSize(theme);
  } catch (error) {
    if (error instanceof ShopThemeError) throw new StoreError('invalid', { field: `theme.${error.field}` });
    throw error;
  }
  const optionalId = (value: unknown, field: string): string | null => {
    if (value === null || value === undefined || value === '') return null;
    if (!isUuid(value)) throw new StoreError('invalid', { field });
    return value;
  };
  let whatsappPhone: string | null = null;
  if (b.whatsappPhone !== null && b.whatsappPhone !== undefined && b.whatsappPhone !== '') {
    const digits = typeof b.whatsappPhone === 'string' ? b.whatsappPhone.replace(/[\s()+.-]/g, '') : '';
    if (!/^[1-9][0-9]{7,14}$/.test(digits)) throw new StoreError('invalid', { field: 'whatsappPhone' });
    whatsappPhone = digits;
  }
  return {
    expectedVersion: b.expectedVersion as number, handle, published: b.published, template: b.template as ShopTemplateId | undefined, theme,
    whatsappConfigId: optionalId(b.whatsappConfigId, 'whatsappConfigId'), whatsappPhone,
    otpTemplateId: optionalId(b.otpTemplateId, 'otpTemplateId'),
    ...(b.otpSmsTemplateId === undefined ? {} : { otpSmsTemplateId: optionalId(b.otpSmsTemplateId, 'otpSmsTemplateId') }),
  };
}

/** Save (admins). Version-checked: expectedVersion 0 creates the shop. */
export async function saveShopSite(ctx: TenantContext & { userId: string }, input: ShopSiteInput): Promise<ShopSiteView> {
  // v1.4-f: the shop's own address and its handle until now, to forget after the save.
  let address: { hostname: string | null; handle: string | null } | null = null;
  try {
    await withTenant(ctx, async (tx) => {
      await requireFeature(tx, ctx.accountId, 'storefront');
      const current = await loadRow(tx, ctx.accountId, true);
      if (shopCustomDomainEnabled()) {
        const [row] = await tx.$queryRaw<{ hostname: string }[]>`SELECT hostname FROM shop_domains WHERE account_id=${ctx.accountId}::uuid AND purpose='shop' AND status='active'`;
        address = { hostname: row?.hostname ?? null, handle: current?.handle ?? null };
      }
      if ((current?.version ?? 0) !== input.expectedVersion) throw new StoreError('conflict');
      let wabaId: string | null = null;
      if (input.whatsappConfigId) {
        const [number] = await tx.$queryRaw<{ waba_id: string | null }[]>`SELECT waba_id FROM whatsapp_config
          WHERE account_id=${ctx.accountId}::uuid AND id=${input.whatsappConfigId}::uuid`;
        if (!number) throw new StoreError('invalid', { field: 'whatsappConfigId' });
        wabaId = number.waba_id;
      }
      if (input.otpTemplateId) {
        if (!input.whatsappConfigId) throw new StoreError('invalid', { field: 'otpTemplateId' });
        const [template] = await tx.$queryRaw<{ kind: string; status: string | null; waba_id: string | null }[]>`
          SELECT template_kind AS kind, status, waba_id FROM message_templates
          WHERE account_id=${ctx.accountId}::uuid AND id=${input.otpTemplateId}::uuid`;
        // An authentication template on the chosen number's WABA (a template of another WABA is refused by Meta).
        if (!template || template.kind !== 'authentication' || (template.waba_id && wabaId && template.waba_id !== wabaId))
          throw new StoreError('invalid', { field: 'otpTemplateId' });
      }
      // Checked when it changes: a template archived later does not stand in the way of other settings.
      const smsTemplateId = input.otpSmsTemplateId === undefined ? current?.otp_sms_template_id ?? null : input.otpSmsTemplateId;
      if (smsTemplateId && smsTemplateId !== (current?.otp_sms_template_id ?? null)
        && !(shopSmsCodesEnabled() && (await smsCodeVariable(tx, ctx.accountId, smsTemplateId)))) throw new StoreError('invalid', { field: 'otpSmsTemplateId' });
      const template = input.template ?? (current && isShopTemplateId(current.template) ? current.template : 'wellness');
      const themeValue = input.theme ?? (current ? readThemeSettings(current.theme) : readThemeSettings({}));
      const theme = JSON.stringify(themeValue);
      if (!current)
        await tx.$executeRaw`INSERT INTO shop_storefronts(account_id,handle,published,template,theme,whatsapp_config_id,whatsapp_phone,otp_template_id,otp_sms_template_id)
          VALUES(${ctx.accountId}::uuid,${input.handle},${input.published},${template},${theme}::jsonb,${input.whatsappConfigId}::uuid,
            ${input.whatsappPhone},${input.otpTemplateId}::uuid,${smsTemplateId}::uuid)`;
      else
        await tx.$executeRaw`UPDATE shop_storefronts SET handle=${input.handle}, published=${input.published}, template=${template},
          theme=${theme}::jsonb, whatsapp_config_id=${input.whatsappConfigId}::uuid, whatsapp_phone=${input.whatsappPhone},
          otp_template_id=${input.otpTemplateId}::uuid, otp_sms_template_id=${smsTemplateId}::uuid, version=version+1 WHERE account_id=${ctx.accountId}::uuid`;
      const fields = !current ? ['created'] : (['handle', 'published', 'template', 'theme', 'whatsapp_config_id', 'whatsapp_phone', 'otp_template_id', 'otp_sms_template_id'] as const)
        .filter((k) => {
          const next = { handle: input.handle, published: input.published, template, theme: themeValue,
            whatsapp_config_id: input.whatsappConfigId, whatsapp_phone: input.whatsappPhone, otp_template_id: input.otpTemplateId,
            otp_sms_template_id: smsTemplateId }[k];
          return JSON.stringify(next) !== JSON.stringify(k === 'theme' ? readThemeSettings(current.theme) : current[k]);
        });
      await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
        VALUES(${ctx.accountId}::uuid,${ctx.userId}::uuid,'commerce.shop_site_updated',${ctx.accountId},${JSON.stringify({ fields })}::jsonb)`;
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new StoreError('handle_taken', { field: 'handle' });
    throw error;
  }
  forgetAddress(address, input.handle);
  return getShopSite(ctx);
}

/** A saved handle or published state changes what an address opens: this process asks again at once, the others within 60 seconds. */
function forgetAddress(before: { hostname: string | null; handle: string | null } | null, handle: string): void {
  if (!before) return;
  forgetShopDomain(before.hostname, before.handle);
  forgetShopDomain(null, handle);
}
