// A06 (127): the browser's side of flow files: the check before a file is sent, the two requests, and the code of each refusal
// (texts: Flows.file.errors). The routes (src/app/api/flows/export and import) check everything again.
import { authFetch } from '@/lib/auth/client';
import type { MissingItem } from '@/lib/flows/flow-file';
import { FLOW_FILE_FORMAT, FLOW_FILE_LIMITS, FLOW_FILE_VERSION } from '@/lib/flows/flow-file-refs';

export const FILE_ERRORS = ['invalid_request', 'flow_not_found', 'too_many_flows', 'too_many_steps', 'file_too_large', 'invalid_file', 'wrong_format', 'unsupported_version',
  'unknown_step', 'unknown_trigger', 'step_not_enabled', 'trigger_not_enabled', 'setting_not_enabled', 'channel_not_available', 'secret_needs_admin', 'discount_code_needs_admin', 'already_loaded',
  'cannot_be_saved', 'not_available'] as const;
/** `invalid_flow`: which flow of the file is wrong is known. `unclear`: no answer, so the flows may have been added. */
export interface FileError { code: (typeof FILE_ERRORS)[number] | 'invalid_flow' | 'busy' | 'forbidden' | 'failed' | 'unclear'; detail: Record<string, string | number> }
export interface LoadedFlowRow { id: string; name: string; channel: 'whatsapp' | 'instagram' | 'webchat' | 'messenger'; missing: MissingItem[] }
export interface ChosenFile { name: string; text: string; flows: string[] }
type Answer<T> = { ok: true; value: T } | { ok: false; error: FileError };

const refused = (code: FileError['code'], detail: FileError['detail'] = {}): { ok: false; error: FileError } => ({ ok: false, error: { code, detail } });

/** The refusal in an answer. Only words and numbers go into a text. */
export function fileErrorOf(status: number, body: unknown): FileError {
  const all = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const detail = Object.fromEntries(Object.entries(all).filter((e): e is [string, string | number] => typeof e[1] === 'string' || typeof e[1] === 'number'));
  const code = FILE_ERRORS.find((known) => known === all.code);
  if (code === 'invalid_file' && typeof detail.flow_number === 'number') return { code: 'invalid_flow', detail };
  if (code) return { code, detail };
  return { code: status === 429 ? 'busy' : status === 401 || status === 403 ? 'forbidden' : status === 413 ? 'file_too_large' : 'failed', detail };
}

/** Whether it is one of our files, before anything is sent. */
export async function readChosenFile(file: Pick<File, 'name' | 'size' | 'text'>): Promise<Answer<ChosenFile>> {
  if (file.size > FLOW_FILE_LIMITS.bytes) return refused('file_too_large');
  let json: unknown, text: string;
  try {
    text = await file.text();
    json = JSON.parse(text);
  } catch {
    return refused('wrong_format');
  }
  const { format, version, flows } = (json ?? {}) as Record<string, unknown>;
  if (format !== FLOW_FILE_FORMAT) return refused('wrong_format');
  if (version !== FLOW_FILE_VERSION) return refused('unsupported_version');
  if (!Array.isArray(flows) || !flows.length) return refused('invalid_file');
  if (flows.length > FLOW_FILE_LIMITS.flows) return refused('too_many_flows', { max: FLOW_FILE_LIMITS.flows });
  const names = flows.map((flow) => (typeof flow?.name === 'string' ? flow.name.trim() : ''));
  const bad = names.indexOf('');
  return bad >= 0 ? refused('invalid_flow', { flow_number: bad + 1 }) : { ok: true, value: { name: file.name, text, flows: names } };
}

async function post<T>(path: 'export' | 'import', body: string, read: (res: Response) => Promise<T>, noAnswer: FileError['code']): Promise<Answer<T>> {
  try {
    const res = await authFetch(`/api/flows/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
    if (res.ok) return { ok: true, value: await read(res) };
    // A gateway's answer: the app may still have done it.
    if (res.status > 501) return refused(noAnswer);
    return { ok: false, error: fileErrorOf(res.status, await res.json().catch(() => null)) };
  } catch {
    return refused(noAnswer);
  }
}
export const saveFlowFile = (ids: string[]) => post('export', JSON.stringify({ flow_ids: ids }), (res) => res.blob(), 'failed');
export const loadFlowFile = (text: string) => post('import', text, async (res) => ((await res.json()) as { flows: LoadedFlowRow[] }).flows, 'unclear');
