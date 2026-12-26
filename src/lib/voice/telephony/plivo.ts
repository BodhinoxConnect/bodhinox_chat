/**
 * Plivo's answers about an application and a number (ca3-b), read with our main credentials. Server only, worker only.
 *
 *   GET /v1/Account/{auth_id}/PhoneNumber/Compliance/{compliance_id}?subaccount={id}   { compliance: { compliance_id, status, .. } }
 *   GET /v1/Account/{auth_id}/Number/{number}/                                         { number, sub_account, .. }
 *
 * Plivo's page names the owner of a number `subaccount` in its list of fields and `sub_account` in its example, so both are read. Not
 * documented, so to be proven on a test account before the switch is turned on: which of the two is sent and in what form, that a number
 * of a sub-account is found with the main credentials, and that an unknown number is a 404. Anything unexpected is 'bad_reply', never a guess.
 */
import { plivoCredentials, plivoGet, type PlivoCredentials } from './plivo-http';
import { KYC_STATUSES, type KycStatus, type NumberProvider } from './provider';

const SUBACCOUNT = /^[A-Za-z0-9]{8,40}$/;
const BAD_REPLY = { error: 'bad_reply' } as const;

/** Null without credentials or on staging: not configured. */
export function plivoNumbers(credentials: PlivoCredentials | null = plivoCredentials(), fetcher: typeof fetch = fetch): NumberProvider | null {
  if (!credentials) return null;
  return {
    async kyc(subaccountId, complianceId) {
      // Both become parts of the address, so their form is checked first (the same form as in the database).
      if (!SUBACCOUNT.test(subaccountId) || !/^[A-Za-z0-9-]{8,64}$/.test(complianceId)) return BAD_REPLY;
      const got = await plivoGet(credentials, `PhoneNumber/Compliance/${complianceId}?subaccount=${subaccountId}`, fetcher);
      if (!got.ok) return got.notFound ? 'not_found' : { error: got.error };
      const found = got.reply.compliance as { compliance_id?: unknown; status?: unknown; subaccount?: unknown } | null | undefined;
      const status = KYC_STATUSES.find((known): known is KycStatus => known === found?.status);
      // An answer about another application or another customer never counts for this one.
      if (!status || String(found?.compliance_id).toLowerCase() !== complianceId.toLowerCase()
        || (found?.subaccount != null && found.subaccount !== subaccountId)) return BAD_REPLY;
      return { status };
    },
    async number(phone) {
      if (!/^[1-9][0-9]{7,14}$/.test(phone)) return BAD_REPLY;
      const got = await plivoGet(credentials, `Number/${phone}/`, fetcher);
      if (!got.ok) return got.notFound ? 'not_ours' : { error: got.error };
      const { number, sub_account: example, subaccount: listed } = got.reply;
      if (String(number).replace(/^\+/, '') !== phone || (example === undefined && listed === undefined)) return BAD_REPLY;
      const owner = example ?? listed ?? null;
      if (owner === null) return { subaccountId: null };
      if (typeof owner !== 'string' || !SUBACCOUNT.test(owner) || (listed != null && listed !== owner)) return BAD_REPLY;
      return { subaccountId: owner };
    },
  };
}
