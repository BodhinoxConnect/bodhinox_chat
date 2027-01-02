// Backlog 276: CleverTap's public REST API (pages and date: docs/integrations/clevertap.md). Every call goes through crmFetch: https only, no
// redirects, no private addresses, a 10 s timeout and a size cap, to a host from the fixed list. Nothing here logs, and no error carries
// the passcode, a profile or the answer.
import { crmFetch, parseObject, type CrmAnswer } from '@/lib/integrations/crm/http';
import { CrmError } from '@/lib/integrations/crm/types';
import { CLEVERTAP_HOSTS, type ClevertapRegion } from './config';

const PROJECT_ID = /^[A-Za-z0-9-]{5,40}$/;
/** Visible ASCII only: it goes into a header. */
const PASSCODE = /^[\x21-\x7e]{6,200}$/;
const ADAPTER = { hostAllowed: (host: string) => (Object.values(CLEVERTAP_HOSTS) as string[]).includes(host) };

export interface ClevertapAuth { region: ClevertapRegion; projectId: string; passcode: string }

/** The three values, or null for anything that is not exactly that. */
export function parseClevertapAuth(raw: unknown): ClevertapAuth | null {
  const b = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const projectId = typeof b.projectId === 'string' ? b.projectId.trim() : '';
  const passcode = typeof b.passcode === 'string' ? b.passcode.trim() : '';
  if (typeof b.region !== 'string' || !Object.hasOwn(CLEVERTAP_HOSTS, b.region) || !PROJECT_ID.test(projectId) || !PASSCODE.test(passcode)) return null;
  return { region: b.region as ClevertapRegion, projectId, passcode };
}

/**
 * busy:       refused before anything was taken (429, 503): the same records may be sent again later.
 * unclear:    no answer, or a server error: it may have been taken. An upload of profiles may be repeated, one of events may not.
 * key_invalid: the project or passcode was refused.
 * refused:    the whole request was refused; repeating it changes nothing.
 */
export type ClevertapFailure = 'busy' | 'unclear' | 'key_invalid' | 'refused';
export type ClevertapResult = { ok: true; refused: number } | { ok: false; status: ClevertapFailure };

export function classifyClevertapAnswer(answer: CrmAnswer): ClevertapResult {
  if (answer.status === 401 || answer.status === 403) return { ok: false, status: 'key_invalid' };
  if (answer.status === 429 || answer.status === 503) return { ok: false, status: 'busy' };
  if (answer.status >= 400 && answer.status < 500) return { ok: false, status: 'refused' };
  const body = answer.status >= 200 && answer.status < 300 ? parseObject(answer.body) : null;
  // 'partial' and 'fail' are answers too: the records in `unprocessed` were refused for good, the others were taken.
  const unprocessed = Array.isArray(body?.unprocessed) ? body.unprocessed.length : 0;
  if (body?.status === 'success' || body?.status === 'partial') return { ok: true, refused: unprocessed };
  if (body?.status === 'fail') return unprocessed ? { ok: true, refused: unprocessed } : { ok: false, status: 'refused' };
  return { ok: false, status: 'unclear' };
}

async function post(auth: ClevertapAuth, path: string, body: unknown): Promise<ClevertapResult> {
  try {
    return classifyClevertapAnswer(await crmFetch(ADAPTER, `https://${CLEVERTAP_HOSTS[auth.region]}${path}`, {
      method: 'POST',
      headers: { 'X-CleverTap-Account-Id': auth.projectId, 'X-CleverTap-Passcode': auth.passcode, 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify(body),
    }));
  } catch (error) {
    // A blocked address never becomes a retry.
    return { ok: false, status: error instanceof CrmError && error.kind === 'unavailable' ? 'unclear' : 'refused' };
  }
}

/** Profiles or events, at most 1,000. `refused` counts the records CleverTap did not take. */
export const clevertapUpload = (auth: ClevertapAuth, records: unknown[]): Promise<ClevertapResult> => post(auth, '/1/upload', { d: records });

/** CleverTap checks the passcode and the record and stores nothing (dryRun). */
export const clevertapTest = (auth: ClevertapAuth): Promise<ClevertapResult> => post(auth, '/1/upload?dryRun=1',
  { d: [{ identity: 'bodhinox-connection-test', type: 'profile', profileData: { Name: 'Connection test' } }] });

/** Asks for the profiles to be deleted (at most 100); CleverTap does it a day or two later. */
export const clevertapDelete = (auth: ClevertapAuth, identities: string[]): Promise<ClevertapResult> =>
  post(auth, '/1/delete/profiles.json', { identity: identities });
