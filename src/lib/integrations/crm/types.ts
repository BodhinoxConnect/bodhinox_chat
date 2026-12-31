// The contract every CRM adapter fills in (v2.1-d). Frozen here: v2.1-e (Zoho), f (Salesforce) and g (LeadSquared) each edit only their
// own folder. v2.1-f added the optional sign-in choices: parseConnectOptions and providerOptions.
import type { CrmCoreSource, CrmField, CrmProvider } from './providers';

/**
 * auth          the CRM refused our token (401), or the connection needs a new sign-in. Nothing was written.
 * rejected      a definite no (4xx). Nothing was written.
 * rate_limited  429. Nothing was written.
 * blocked       our own check refused the address before any call.
 * unavailable   no usable answer (timeout, network, 5xx, unreadable 2xx): a write may or may not have happened.
 */
export type CrmErrorKind = 'auth' | 'rejected' | 'rate_limited' | 'unavailable' | 'blocked';
/** `code` is a short fixed word. It never holds an answer's text, an address or a token. */
export class CrmError extends Error {
  constructor(readonly kind: CrmErrorKind, readonly code: string) {
    super(`CRM ${kind}: ${code}`);
    this.name = 'CrmError';
  }
}
/** The token could not be renewed because the CRM did not answer. Raised before the actual call was made. */
export const TOKEN_UNAVAILABLE = 'token_unavailable';
/** True when nothing can have been written in the CRM. */
export const definitelyNotSent = (error: CrmError): boolean => error.kind !== 'unavailable' || error.code === TOKEN_UNAVAILABLE;

/** What a sign-in or a renewal gives. `credentials` is stored encrypted and only ever handed back to the adapter. */
export interface CrmGrant {
  credentials: Record<string, string>;
  expiresAt: Date | null;
  /** The account in the CRM. Empty only on a renewal whose answer does not name it. */
  externalAccountId: string;
  externalLabel: string;
  apiBase: string | null;
  scopes: string[];
  /** Choices made at sign-in, kept in crm_connections.provider_options. The app role can read them, so never a secret. Left out: kept as stored. */
  providerOptions?: Record<string, string>;
}
export interface CrmSession {
  connectionId: string;
  credentials: Record<string, string>;
  externalAccountId: string;
  apiBase: string | null;
  providerOptions?: Record<string, string>;
}
export interface CrmRecord {
  object: string;
  id: string;
  /** More than one record matched; this is the oldest. */
  several?: boolean;
}
/** v3.4-e. A field the AI may propose a value for. updateRecord takes the value as it is here. */
export interface CrmAiField {
  name: string;
  label: string;
  /** 'choice': exactly the `value` of one option. 'date': YYYY-MM-DD, a day without a time. */
  type: 'text' | 'number' | 'choice' | 'date';
  /** Only for 'choice', never empty. */
  options?: { value: string; label: string }[];
  /** The kinds of record (CrmRecord.object) that have this field. Do not propose it for a linked record of another kind. */
  objects: string[];
  /**
   * A stage, status or money field as far as the CRM shows it: never "apply without asking". Missing is no proof that it is harmless, and
   * number fields always need a person.
   */
  staffOnly?: 'stage' | 'money';
}
export type CrmAvailability = { enabled: true } | { enabled: false; reason: 'flag_off' | 'not_configured' };

export interface CrmCall {
  at: Date;
  direction: 'inbound' | 'outbound';
  durationSeconds: number;
  completed: boolean;
  title: string;
  text?: string;
  recordingUrl?: string;
}

export interface CrmAdapter {
  provider: CrmProvider;
  auth: 'oauth' | 'keys';
  usesPkce: boolean;
  status(env?: Record<string, string | undefined>): CrmAvailability;
  /** The OAuth client secret; a key derived from it signs the state cookie. */
  stateSecret(): string;
  /** A fixed list or a strict suffix: the only hosts crmFetch will call for this provider. */
  hostAllowed(host: string): boolean;
  coreFields: Record<CrmCoreSource, string>;
  redirectUri?(): string;
  /** Checks the choices an admin makes before signing in; they travel in the signed state. Throws 'invalid_options' on anything unexpected. */
  parseConnectOptions?(input: unknown): Record<string, string> | undefined;
  /** v2.1-k: access a connection must hold before the chat-link field can be chosen (Zoho asks for it only on a chat-link sign-in). */
  chatLinkScopes?: readonly string[];
  authorizeUrl?(input: { state: string; codeChallenge: string; redirectUri: string; options: Record<string, string> }): string;
  exchangeCode?(input: { code: string; verifier: string; redirectUri: string; params: URLSearchParams; options?: Record<string, string> }): Promise<CrmGrant>;
  /** auth = the sign-in is no longer valid. Any other error = try again later. */
  refresh?(credentials: Record<string, string>): Promise<CrmGrant>;
  connectWithKeys?(input: unknown): Promise<CrmGrant>;
  /** 'map' (the default): fields an admin may fill, writable text and number ones. 'display': every field that may be shown beside the chat (v2.1-h). */
  listFields(session: CrmSession, purpose?: 'map' | 'display'): Promise<CrmField[]>;
  /** 'ai' (v3.4-e): writable fields the AI may propose. Never the core fields, owners, and read-only, calculated, hidden or multi-select ones. */
  listFields(session: CrmSession, purpose: 'ai'): Promise<CrmAiField[]>;
  /** 'possible': only numbers without a country code fit (phoneMatch), so it may be somebody else. The caller links nobody on that. */
  findByPhone(session: CrmSession, e164: string): Promise<CrmRecord | 'possible' | null>;
  findByEmail(session: CrmSession, email: string): Promise<CrmRecord | null>;
  createRecord(session: CrmSession, values: Record<string, string>): Promise<CrmRecord>;
  /** v2.1-h. Null when the record is gone. */
  getRecord(session: CrmSession, object: string, id: string, fields: string[]): Promise<Record<string, string | null> | null>;
  /** v2.1-h. Turns the ids of a record's owner and stage into names. A part that is refused is null; every other problem is thrown. */
  describeRecord?(session: CrmSession, object: string, values: Record<string, string | null>): Promise<{ owner?: string | null; stage?: string | null }>;
  /** v2.1-i. */
  addNote(session: CrmSession, object: string, id: string, note: { text: string; at: Date }): Promise<{ id: string }>;
  /** v2.1-j. */
  logCall(session: CrmSession, object: string, id: string, call: CrmCall): Promise<{ id: string }>;
  /** left-b. This CRM insists on a last name: a person without one was created with the first name as the last name. */
  lastNameRequired?: true;
  /**
   * v2.1-k. Writes these fields on a linked record (the chat link; left-b: later changes). Core fields are named as in coreFields; the adapter
   * shortens them and renames or drops the ones this kind of record does not have. Nothing left to write is a success without a call.
   */
  updateRecord(session: CrmSession, object: string, id: string, values: Record<string, string>): Promise<void>;
  recordUrl(connection: { externalAccountId: string; externalLabel?: string; apiBase?: string | null }, object: string, id: string): string | null;
}
