// v1.2-w4 chat frame: the conversation as a pure reducer. Local messages carry a clientId until the
// server answers with their id; polled rows are de-duplicated by id. A visitor row the frame does not
// know yet is held back while a send is in flight (it is most likely that send, answered before the
// POST returned), so the same message never shows twice. Unread = team rows newer than the read
// marker while the chat is closed.
import type { ServerMessage } from './api-client';
import type { ItemFile } from './file-link';

export type SendState = 'sending' | 'sent' | 'failed';
export interface ChatItem {
  id: string | null; clientId: string | null; from: 'visitor' | 'team'; text: string; at: string; state: SendState;
  /** v1.2-w5: a photo or PDF. */
  file?: ItemFile;
  /** v1.5-i: suggested replies on an AI answer. */
  chips?: string[];
  /** v1.5-j: the AI wrote this reply. */
  ai?: boolean;
}
export interface ChatState { items: ChatItem[]; held: ServerMessage[]; open: boolean; readAt: string | null; cursor: string | null }

export type ChatAction =
  | { type: 'queued'; clientId: string; text: string; at: string; file?: ItemFile }
  | { type: 'sendOk'; clientId: string; id: string; at: string }
  | { type: 'sendFailed'; clientId: string }
  | { type: 'retry'; clientId: string }
  | { type: 'polled'; rows: ServerMessage[] }
  /** Rows listed again only for their fresh file links. */
  | { type: 'refreshed'; rows: ServerMessage[] }
  | { type: 'cursorLost' }
  | { type: 'opened' }
  | { type: 'closed' };

export const initialChat = (readAt: string | null = null): ChatState => ({ items: [], held: [], open: false, readAt, cursor: null });

const inFlight = (items: ChatItem[]) => items.some((item) => item.state === 'sending');
const hasId = (items: ChatItem[], id: string) => items.some((item) => item.id === id);
const fromServer = (row: ServerMessage): ChatItem => ({ id: row.id, clientId: null, from: row.from, text: row.text, at: row.at, state: 'sent',
  ...(row.file ? { file: row.file } : {}), ...(row.chips?.length ? { chips: row.chips } : {}), ...(row.ai === true ? { ai: true } : {}) });

// How much older than the local copy a stored row may look (clock difference) and still be that send.
const ADOPT_SKEW_MS = 5000;

/**
 * Server rows go before local messages that have no id yet, in arrival order. A visitor row with the
 * text of a failed send, stored no earlier than it was written, is that send (only its answer was
 * lost): the local copy takes the row's id instead of showing the message twice. An older row with the
 * same text is history and never hides a failed send.
 */
function insertServer(current: ChatItem[], incoming: ServerMessage[]): ChatItem[] {
  let items = current;
  const rows: ServerMessage[] = [];
  for (const row of incoming) {
    const match = row.from !== 'visitor' ? undefined : items.find((item) => item.state === 'failed' && item.id === null
      && !item.file && !row.file && item.text === row.text && Date.parse(row.at) >= Date.parse(item.at) - ADOPT_SKEW_MS);
    if (match) items = items.map((item) => item === match ? { ...item, id: row.id, at: row.at, state: 'sent' as const } : item);
    else rows.push(row);
  }
  if (!rows.length) return items;
  const firstLocal = items.findIndex((item) => item.id === null);
  const at = firstLocal === -1 ? items.length : firstLocal;
  return [...items.slice(0, at), ...rows.map(fromServer), ...items.slice(at)];
}

function release(state: ChatState): ChatState {
  if (!state.held.length || inFlight(state.items)) return state;
  const rows = state.held.filter((row, index, all) => !hasId(state.items, row.id) && all.findIndex((r) => r.id === row.id) === index);
  return { ...state, held: [], items: insertServer(state.items, rows) };
}

function newestTeamAt(items: ChatItem[]): string | null {
  let newest: string | null = null;
  for (const item of items) if (item.from === 'team' && item.id && (!newest || item.at > newest)) newest = item.at;
  return newest;
}

function markRead(state: ChatState): ChatState {
  const newest = newestTeamAt(state.items);
  return newest && (!state.readAt || newest > state.readAt) ? { ...state, readAt: newest } : state;
}

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case 'queued':
      return { ...state, items: [...state.items, { id: null, clientId: action.clientId, from: 'visitor', text: action.text, at: action.at, state: 'sending',
        ...(action.file ? { file: action.file } : {}) }] };
    case 'sendOk': {
      const items = hasId(state.items, action.id)
        ? state.items.filter((item) => item.clientId !== action.clientId || item.id === action.id)
        : state.items.map((item) => item.clientId === action.clientId ? { ...item, id: action.id, at: action.at, state: 'sent' as const } : item);
      return release({ ...state, items });
    }
    case 'sendFailed':
      return release({ ...state, items: state.items.map((item) => item.clientId === action.clientId && item.state === 'sending' ? { ...item, state: 'failed' } : item) });
    case 'retry':
      return { ...state, items: state.items.map((item) => item.clientId === action.clientId && item.state === 'failed' ? { ...item, state: 'sending' } : item) };
    case 'polled': {
      const busy = inFlight(state.items);
      const fresh: ServerMessage[] = [];
      const held = [...state.held];
      for (const row of action.rows) {
        if (hasId(state.items, row.id) || fresh.some((r) => r.id === row.id)) continue;
        if (row.from === 'visitor' && busy) { if (!held.some((r) => r.id === row.id)) held.push(row); continue; }
        fresh.push(row);
      }
      const cursor = action.rows[action.rows.length - 1]?.id ?? state.cursor;
      const next = release({ ...state, cursor, held, items: insertServer(state.items, fresh) });
      return next.open ? markRead(next) : next;
    }
    case 'refreshed': {
      const listed = new Map(action.rows.map((row) => [row.id, row] as const));
      return { ...state, items: state.items.map((item) => {
        const row = item.id ? listed.get(item.id) : undefined;
        return row?.file && row.file.url !== item.file?.url ? { ...item, file: row.file, text: row.text } : item;
      }) };
    }
    case 'cursorLost':
      return { ...state, cursor: null };
    case 'opened':
      return markRead({ ...state, open: true });
    case 'closed':
      return { ...state, open: false };
    default:
      return state;
  }
}

/** Team rows newer than the read marker, while closed (0 while open), at most 99. */
export function unreadCount(state: ChatState): number {
  if (state.open) return 0;
  const count = state.items.filter((item) => item.from === 'team' && item.id && (!state.readAt || item.at > state.readAt)).length;
  return Math.min(count, 99);
}

/**
 * The `after` cursor for GET messages: the last row of the last poll. A message this frame sent never
 * moves it, so a team reply stored before that message but not polled yet is not skipped. The server
 * refuses a cursor of another conversation (a new visitor after a lost token): cursorLost starts again
 * from the newest page, de-duplicated by id.
 */
export const cursorOf = (state: ChatState): string | null => state.cursor;
