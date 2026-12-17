/**
 * How a verified shop address is connected to our servers (v1.4-f). Today: by Bodhinox staff in the hosting console ("manual"), who
 * then type the records the seller must add and press Activate. An automatic provider can be added here later without touching callers.
 */
export interface DnsRecord { purpose: 'ownership' | 'routing' | 'hosting'; type: 'TXT' | 'CNAME'; name: string; value: string }
export interface ShopDomainRecordsInput { hostname: string; token: string; cname_target: string | null; provider_txt_name: string | null; provider_txt_value: string | null }
export interface ShopDomainProvider { name: 'manual'; activation: 'staff'; records(domain: ShopDomainRecordsInput): DnsRecord[] }

export const ownershipRecordName = (hostname: string): string => `_bodhinox-shop.${hostname}`;
export const ownershipRecordValue = (token: string): string => `bodhinox-verify=${token}`;

export const manualProvider: ShopDomainProvider = {
  name: 'manual',
  activation: 'staff',
  records(d) {
    const records: DnsRecord[] = [{ purpose: 'ownership', type: 'TXT', name: ownershipRecordName(d.hostname), value: ownershipRecordValue(d.token) }];
    if (d.cname_target) records.push({ purpose: 'routing', type: 'CNAME', name: d.hostname, value: d.cname_target });
    if (d.provider_txt_name && d.provider_txt_value) records.push({ purpose: 'hosting', type: 'TXT', name: d.provider_txt_name, value: d.provider_txt_value });
    return records;
  },
};

export const shopDomainProvider: ShopDomainProvider = manualProvider;
