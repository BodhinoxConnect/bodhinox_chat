/**
 * A contact's saved addresses on the contact page (A07, 175). It is the shop's own table (shop_customer_addresses, only for the worker
 * role), so a change by a member is what the buyer sees in the shop, and the other way round. As manual orders: the member's own
 * transaction on the worker connection, agents and above in the area Shop (the route's area, route-areas.ts).
 *
 * At most five when adding, counted together with the shop under the same lock. A merged contact can have more: members see up to 50.
 * Adding one that is saved already, every field the same, saves nothing: a click repeated after a lost answer makes no second one.
 * A member with masked numbers reads them, without the number, and changes none. Audit rows hold ids only.
 */
import { ForbiddenError } from '@/lib/auth/errors';
import type { TenantTransaction } from '@/lib/db/tenant';
import { loadPhoneMask, maskAddress, PHONE_MASKED_MESSAGE } from '@/lib/inbox/masking-apply';
import { assertStaff, asStaff, type StaffContext } from './order-lifecycle';
import { listAddressesTx, lockAddressesTx, writeAddressTx, type AddressOwner, type SavedAddress } from './shop-customer';
import { isUuid, StoreError } from './store-settings';
import { parseAddress, type StorefrontAddress } from './storefront';

/** What every route below answers. */
export interface ContactAddresses {
  addresses: SavedAddress[];
  /** false for a member with masked numbers. */
  can_change: boolean;
}

const MAX_SHOWN = 50;

const shown = async (tx: TenantTransaction, owner: AddressOwner, masked: boolean): Promise<ContactAddresses> => {
  const addresses = await listAddressesTx(tx, owner, MAX_SHOWN);
  return { can_change: !masked, addresses: masked ? addresses.map(maskAddress) : addresses };
};

/** `work` for this contact. An unknown contact, also one of another workspace, reads as not found. */
function forContact(ctx: StaffContext, contactId: string, change: ((tx: TenantTransaction, owner: AddressOwner) => Promise<{ action: string; addressId: string } | null>) | null): Promise<ContactAddresses> {
  assertStaff(ctx);
  if (!isUuid(contactId)) throw new StoreError('not_found');
  return asStaff(ctx, async (tx) => {
    // The lock a foreign key takes: a merge or an erasure waits, so the contact is there until the address is saved.
    const found = await tx.$queryRaw<unknown[]>`SELECT 1 FROM contacts WHERE account_id=${ctx.accountId}::uuid AND id=${contactId}::uuid FOR KEY SHARE`;
    if (!found.length) throw new StoreError('not_found');
    const owner = { accountId: ctx.accountId, contactId };
    const masked = await loadPhoneMask(tx, ctx);
    if (change) {
      if (masked) throw new ForbiddenError(PHONE_MASKED_MESSAGE);
      const done = await change(tx, owner);
      if (done) await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
        VALUES(${ctx.accountId}::uuid,${ctx.userId}::uuid,${done.action},${contactId},${JSON.stringify({ address_id: done.addressId })}::jsonb)`;
    }
    return shown(tx, owner, masked);
  });
}

export const listContactAddresses = (ctx: StaffContext, contactId: string) => forContact(ctx, contactId, null);

export const addContactAddress = (ctx: StaffContext, contactId: string, address: unknown) =>
  forContact(ctx, contactId, async (tx, owner) => {
    const fields = Object.entries(parseAddress(address)) as [keyof StorefrontAddress, string | null][];
    await lockAddressesTx(tx, owner);
    if ((await listAddressesTx(tx, owner, MAX_SHOWN)).some((saved) => fields.every(([key, value]) => saved[key] === value))) return null;
    return { action: 'contacts.address_added', addressId: await writeAddressTx(tx, owner, { address }) };
  });

export function changeContactAddress(ctx: StaffContext, contactId: string, addressId: string, address: unknown): Promise<ContactAddresses> {
  if (!isUuid(addressId)) throw new StoreError('not_found');
  return forContact(ctx, contactId, async (tx, owner) =>
    ({ action: 'contacts.address_changed', addressId: await writeAddressTx(tx, owner, { id: addressId, address }) }));
}

export function deleteContactAddress(ctx: StaffContext, contactId: string, addressId: string): Promise<ContactAddresses> {
  if (!isUuid(addressId)) throw new StoreError('not_found');
  return forContact(ctx, contactId, async (tx, owner) => {
    const gone = await tx.$executeRaw`DELETE FROM shop_customer_addresses
      WHERE account_id=${owner.accountId}::uuid AND id=${addressId}::uuid AND contact_id=${owner.contactId}::uuid`;
    if (!gone) throw new StoreError('not_found');
    return { action: 'contacts.address_deleted', addressId };
  });
}

/** One of this contact's addresses, as an order stores it; null for any other id. */
export async function contactAddressTx(tx: TenantTransaction, accountId: string, contactId: string, addressId: string): Promise<StorefrontAddress | null> {
  const found = (await listAddressesTx(tx, { accountId, contactId }, MAX_SHOWN)).find((a) => a.id === addressId);
  if (!found) return null;
  const { id: _id, ...address } = found;
  void _id;
  return address;
}
