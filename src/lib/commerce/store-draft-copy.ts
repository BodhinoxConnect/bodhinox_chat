/**
 * The store builder's unsaved changes, kept in this browser in case the tab closes before they reach the draft. Each copy belongs to one
 * user, one shop and one tab; a tab only writes and removes its own, and is offered those of tabs that are gone. A few at most, for two
 * weeks. Signing out removes them all, in every tab; a session that only ran out does not.
 */
import type { ShopDocument } from './shop-sections';

const PREFIX = 'bodhinox-store-unsaved';
export const COPIES_KEPT = 5;
export const COPY_AGE_MS = 14 * 24 * 60 * 60 * 1000;

export interface CopyOwner { user: string; account: string }
export interface CopyPlace extends CopyOwner { tab: string }
export interface DraftCopy extends CopyPlace {
  /** The draft the changes were made on. */
  version: number;
  at: number;
  doc: ShopDocument;
}

/** Signed out: a builder that is still on the screen keeps nothing any more. */
let closed = false;
let ears: BroadcastChannel | null = null;
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const keyOf = ({ user, account, tab }: CopyPlace): string => `${PREFIX}:${user}:${account}:${tab}`;

/** Only the shape; the values are checked when they are used. */
function parseCopy(raw: string | null): DraftCopy | null {
  let kept: unknown;
  try { kept = JSON.parse(raw ?? 'null'); } catch { return null; }
  if (!isObject(kept) || ![kept.user, kept.account, kept.tab].every((v) => typeof v === 'string' && v) || !Number.isInteger(kept.version) || !Number.isFinite(kept.at) || !isObject(kept.doc)) return null;
  const { template, theme, sections, menu, footer, pages, policies } = kept.doc;
  if (typeof template !== 'string' || !Array.isArray(sections) || !Array.isArray(menu) || ![theme, footer, pages, policies].every(isObject)) return null;
  return kept as unknown as DraftCopy;
}

const keys = (): string[] => Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).filter((key): key is string => !!key?.startsWith(PREFIX));
/** Every copy in this browser, the latest first. What is broken or too old is removed, and what is not `user`'s when one is given. */
function copies(user?: string): DraftCopy[] {
  return keys().flatMap((key) => {
    const copy = parseCopy(localStorage.getItem(key));
    if (copy && key === keyOf(copy) && Date.now() - copy.at < COPY_AGE_MS && (user === undefined || copy.user === user)) return [copy];
    localStorage.removeItem(key);
    return [];
  }).sort((a, b) => b.at - a.at);
}
const clear = () => { closed = true; try { keys().forEach((key) => localStorage.removeItem(key)); } catch { /* nothing kept */ } };

/** A builder opens: the copies of this user in this shop, from any tab. */
export function openDraftCopies({ user, account }: CopyOwner): DraftCopy[] {
  closed = false;
  if (!ears && typeof BroadcastChannel !== 'undefined') {
    ears = new BroadcastChannel(PREFIX);
    ears.onmessage = clear;
  }
  try { return copies(user).filter((copy) => copy.account === account); } catch { return []; }
}

const lockOf = (tab: string): string => `${PREFIX}:${tab}`;
/** Says that this tab is open, until the returned function is called or the tab is gone. */
export function holdTab(tab: string): () => void {
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  if (typeof navigator !== 'undefined') void navigator.locks?.request(lockOf(tab), () => held).catch(() => {});
  return () => release();
}
/** The copies whose tab is gone. Another open tab looks after its own. */
export async function abandonedCopies(owner: CopyOwner, tab: string): Promise<DraftCopy[]> {
  const found = openDraftCopies(owner).filter((copy) => copy.tab !== tab);
  if (!found.length) return found;
  const open = await navigator.locks?.query().catch(() => null);
  const names = new Set(open?.held?.map((lock) => lock.name));
  return found.filter((copy) => !names.has(lockOf(copy.tab)));
}

export function writeDraftCopy(copy: DraftCopy): void {
  if (closed) return;
  try {
    localStorage.setItem(keyOf(copy), JSON.stringify(copy));
    copies().filter((other) => keyOf(other) !== keyOf(copy)).slice(COPIES_KEPT - 1).forEach(removeDraftCopy);
  } catch { /* a browser that keeps nothing, or is full */ }
}

export function removeDraftCopy(place: CopyPlace): void {
  try { localStorage.removeItem(keyOf(place)); } catch { /* nothing kept */ }
}

/** On sign-out, for every open tab too. */
export function forgetDraftCopies(): void {
  clear();
  if (typeof BroadcastChannel === 'undefined') return;
  const channel = new BroadcastChannel(PREFIX);
  channel.postMessage('signed-out');
  channel.close();
}
