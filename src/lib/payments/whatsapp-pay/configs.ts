/**
 * WhatsApp Pay settings per number (admin). Saving with pay in chat on checks
 * the configuration name against Meta (outside any database transaction):
 * Active -> 'active'; Needs_Connecting / Needs_Testing -> saved with that
 * status (not eligible); Meta says it does not exist (4xx, not in the body, or
 * another gateway) -> config_not_found and nothing is saved; Meta unreachable
 * or an unreadable answer -> saved as 'unchecked' (not eligible; "Check again").
 * Turning it off never calls Meta. No secrets in any view.
 */

import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { getPaymentProvider } from '@/lib/payments/providers';
import { decrypt } from '@/lib/whatsapp/encryption';
import { getPaymentConfiguration, MetaApiError } from '@/lib/whatsapp/meta-api';
import { getNumberConfig, isNumberDisconnected, listNumbers, NoNumberError } from '@/lib/whatsapp/numbers';
import { WhatsAppPayError } from './errors';
import type { GoodsType } from './eligibility';
import type { WaPayImporterAddress } from './payload';

export type VerifiedStatus = 'unchecked' | 'active' | 'needs_connecting' | 'needs_testing';

export interface WaPayConfigView {
  whatsapp_config_id: string;
  enabled: boolean;
  gateway: 'razorpay';
  configuration_name: string;
  goods_type: GoodsType;
  country_of_origin: string;
  importer_name: string;
  importer_address: WaPayImporterAddress;
  verified_status: VerifiedStatus;
  verified_at: string | null;
  updated_at: string;
}

interface ConfigRow {
  whatsapp_config_id: string;
  enabled: boolean;
  configuration_name: string;
  goods_type: GoodsType;
  country_of_origin: string;
  importer_name: string;
  importer_address: WaPayImporterAddress;
  verified_status: VerifiedStatus;
  verified_at: Date | null;
  updated_at: Date;
}

const toView = (row: ConfigRow): WaPayConfigView => ({
  whatsapp_config_id: row.whatsapp_config_id,
  enabled: row.enabled,
  gateway: 'razorpay',
  configuration_name: row.configuration_name,
  goods_type: row.goods_type,
  country_of_origin: row.country_of_origin,
  importer_name: row.importer_name,
  importer_address: row.importer_address,
  verified_status: row.verified_status,
  verified_at: row.verified_at ? new Date(row.verified_at).toISOString() : null,
  updated_at: new Date(row.updated_at).toISOString(),
});

const SELECT_CONFIGS = (tx: TenantTransaction, accountId: string) => tx.$queryRaw<ConfigRow[]>`
  SELECT whatsapp_config_id::text AS whatsapp_config_id,enabled,configuration_name,goods_type,country_of_origin,
    importer_name,importer_address,verified_status,verified_at,updated_at
  FROM whatsapp_pay_configs WHERE account_id=${accountId}::uuid`;

export interface PayConfigNumber {
  whatsapp_config_id: string;
  display_name: string | null;
  display_phone_number: string | null;
  connected: boolean;
  config: WaPayConfigView | null;
}

/** The workspace's numbers (removed ones left out) with their settings, and whether Razorpay is connected. */
export async function listPayConfigs(tx: TenantTransaction, accountId: string): Promise<{ razorpay_connected: boolean; numbers: PayConfigNumber[] }> {
  const [numbers, configs, provider] = [await listNumbers(tx, accountId), await SELECT_CONFIGS(tx, accountId), await getPaymentProvider(tx, accountId)];
  const byNumber = new Map(configs.map((row) => [row.whatsapp_config_id, row]));
  return {
    razorpay_connected: Boolean(provider),
    numbers: numbers.filter((n) => !n.removed).map((n) => {
      const row = byNumber.get(n.id);
      return {
        whatsapp_config_id: n.id,
        display_name: n.display_name,
        display_phone_number: n.display_phone_number ?? null,
        connected: n.status !== 'disconnected',
        config: row ? toView(row) : null,
      };
    }),
  };
}

export interface PayConfigInput {
  whatsappConfigId: string;
  enabled: boolean;
  configurationName: string;
  goodsType: GoodsType;
  countryOfOrigin: string;
  importerName: string;
  importerAddress: WaPayImporterAddress;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CONFIGURATION_NAME = /^[A-Za-z0-9_.-]{1,60}$/;

const text = (value: unknown, min: number, max: number): string | null => {
  if (value === undefined || value === null) return min === 0 ? '' : null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length >= min && trimmed.length <= max ? trimmed : null;
};

/** The PUT body as a validated input; throws WhatsAppPayError('invalid_config'). */
export function validateConfigInput(body: Record<string, unknown>): PayConfigInput {
  const invalid = () => new WhatsAppPayError('invalid_config');
  const id = body.whatsapp_config_id;
  if (typeof id !== 'string' || !UUID.test(id)) throw invalid();
  if (typeof body.enabled !== 'boolean') throw invalid();
  const configurationName = typeof body.configuration_name === 'string' ? body.configuration_name.trim() : '';
  if (!CONFIGURATION_NAME.test(configurationName)) throw invalid();
  const goodsType = body.goods_type;
  if (goodsType !== 'digital-goods' && goodsType !== 'physical-goods') throw invalid();
  const importerName = text(body.importer_name, 1, 200);
  if (importerName === null) throw invalid();
  const countryOfOrigin = body.country_of_origin === undefined || body.country_of_origin === null || body.country_of_origin === ''
    ? 'India' : text(body.country_of_origin, 2, 60);
  if (countryOfOrigin === null) throw invalid();
  const address = body.importer_address;
  if (!address || typeof address !== 'object' || Array.isArray(address)) throw invalid();
  const a = address as Record<string, unknown>;
  const line1 = text(a.address_line1, 1, 100);
  const line2 = text(a.address_line2, 0, 100);
  const city = text(a.city, 1, 60);
  const zone = typeof a.zone_code === 'string' ? a.zone_code.trim().toUpperCase() : '';
  const postal = typeof a.postal_code === 'string' ? a.postal_code.trim() : '';
  if (line1 === null || line2 === null || city === null || !/^[A-Z]{2,3}$/.test(zone) || !/^[0-9]{6}$/.test(postal)) throw invalid();
  if (a.country_code !== undefined && a.country_code !== 'IN') throw invalid();
  return {
    whatsappConfigId: id,
    enabled: body.enabled,
    configurationName,
    goodsType,
    countryOfOrigin,
    importerName,
    importerAddress: { address_line1: line1, ...(line2 ? { address_line2: line2 } : {}), city, zone_code: zone, postal_code: postal, country_code: 'IN' },
  };
}

const NOT_A_LOOKUP_ANSWER_CODES = new Set([190, 10, 200, 4, 80008]);

/** Meta said this configuration does not exist (404 or invalid parameter), not "you may not ask right now". */
function isConfigNotFound(error: MetaApiError): boolean {
  if ([401, 403, 429].includes(error.httpStatus)) return false;
  if (error.code !== null && NOT_A_LOOKUP_ANSWER_CODES.has(error.code)) return false;
  return error.httpStatus === 404 || error.code === 100;
}

/** Meta's answer for a configuration name, as the stored verified_status. */
async function checkWithMeta(wabaId: string, accessTokenEnc: string, name: string): Promise<VerifiedStatus> {
  try {
    const found = await getPaymentConfiguration({ wabaId, accessToken: decrypt(accessTokenEnc), name });
    if (!found) throw new WhatsAppPayError('config_not_found');
    // A configuration for another gateway cannot take Razorpay payments; a missing provider name is not proof either way.
    if (found.provider !== null && found.provider.trim().toLowerCase() !== 'razorpay') throw new WhatsAppPayError('config_not_found');
    // A missing provider or a status we do not know is unreadable, not wrong: saved, checked again later.
    if (found.provider === null || found.status === null) return 'unchecked';
    return found.status;
  } catch (error) {
    if (error instanceof WhatsAppPayError) throw error;
    // Only Meta saying the object does not exist means the name is wrong. An expired token, a missing
    // permission or a rate limit (401/403/429, codes 190/10/200/4/80008) is saved as 'unchecked'.
    if (error instanceof MetaApiError && isConfigNotFound(error)) throw new WhatsAppPayError('config_not_found');
    // Unreachable, 5xx or an unreadable answer: saved, not eligible until checked again.
    console.warn('[whatsapp-pay] payment configuration check unavailable', { code: error instanceof MetaApiError ? error.code ?? error.httpStatus : 'network' });
    return 'unchecked';
  }
}

/** Saves one number's settings (admin; RLS refuses anyone else). Returns the stored view. */
export async function savePayConfig(ctx: TenantContext, input: PayConfigInput): Promise<WaPayConfigView> {
  const number = await withTenant(ctx, async (tx) => {
    const row = await getNumberConfig(tx, ctx.accountId, input.whatsappConfigId).catch((error: unknown) => {
      if (error instanceof NoNumberError) throw new WhatsAppPayError('number_not_found');
      throw error;
    });
    return { id: row.id, wabaId: row.waba_id, accessTokenEnc: row.access_token, disconnected: isNumberDisconnected(row) };
  });
  let verified: VerifiedStatus | null = null;
  if (input.enabled) {
    if (number.disconnected || !number.wabaId || !number.accessTokenEnc) throw new WhatsAppPayError('number_unavailable');
    verified = await checkWithMeta(number.wabaId, number.accessTokenEnc, input.configurationName);
  }
  return withTenant(ctx, async (tx) => {
    const checked = verified !== null;
    const rows = await tx.$queryRaw<ConfigRow[]>`
      INSERT INTO whatsapp_pay_configs(account_id,whatsapp_config_id,enabled,configuration_name,goods_type,country_of_origin,
        importer_name,importer_address,verified_status,verified_at,updated_by)
      VALUES(${ctx.accountId}::uuid,${number.id}::uuid,${input.enabled},${input.configurationName},${input.goodsType},${input.countryOfOrigin},
        ${input.importerName},${JSON.stringify(input.importerAddress)}::jsonb,${verified ?? 'unchecked'},
        ${checked ? new Date() : null}::timestamptz,${ctx.userId ?? null}::uuid)
      ON CONFLICT (account_id,whatsapp_config_id) DO UPDATE SET
        enabled=EXCLUDED.enabled, configuration_name=EXCLUDED.configuration_name, goods_type=EXCLUDED.goods_type,
        country_of_origin=EXCLUDED.country_of_origin, importer_name=EXCLUDED.importer_name,
        importer_address=EXCLUDED.importer_address, updated_by=EXCLUDED.updated_by,
        verified_status=CASE WHEN ${checked} THEN EXCLUDED.verified_status
          WHEN whatsapp_pay_configs.configuration_name=EXCLUDED.configuration_name THEN whatsapp_pay_configs.verified_status
          ELSE 'unchecked' END,
        verified_at=CASE WHEN ${checked} THEN EXCLUDED.verified_at
          WHEN whatsapp_pay_configs.configuration_name=EXCLUDED.configuration_name THEN whatsapp_pay_configs.verified_at
          ELSE NULL END
      RETURNING whatsapp_config_id::text AS whatsapp_config_id,enabled,configuration_name,goods_type,country_of_origin,
        importer_name,importer_address,verified_status,verified_at,updated_at`;
    return toView(rows[0]);
  });
}
