// v2.3-d: what a store rule and an order message share about their backup SMS (components/sms/fallback-rule). `edited` is undefined until somebody
// changes the form, so that a save which has nothing to do with it leaves the stored rule alone.
import { sendFallbackUiEnabled, type SavedFallback } from '@/lib/fallback/flag';
import { fallbackBody, toFallbackForm, type FallbackForm } from './fallback-rule';

export const PARENT_KINDS = ['static', 'stop_link', 'field'] as const;
export type EditedFallback = FallbackForm | null | undefined;

export const shownFallback = (edited: EditedFallback, saved: SavedFallback | null | undefined): FallbackForm | null => (edited === undefined ? toFallbackForm(saved) : edited);

/** The part of a store rule's save about its backup; null removes it. `nowMarketing`: the rule got a marketing template, so the server has to look
 * at the stored backup again: its SMS template may be one for service messages, which would then never go out. */
export function fallbackPart(edited: EditedFallback, saved: SavedFallback | null | undefined, nowMarketing = false): { fallback?: SavedFallback | null } {
  if (!sendFallbackUiEnabled() || (edited === undefined && !(saved && nowMarketing))) return {};
  return { fallback: fallbackBody(shownFallback(edited, saved)) ?? null };
}
