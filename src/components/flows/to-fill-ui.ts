// A06 (127): what a flow file could not bring over, in the editor. The marks are in src/lib/flows/to-fill.ts; here is how an edit keeps
// them, how the ones of the server's answer come back, and what each one is called. Pure.
import { SETTINGS_FIELDS, STEP_FIELDS, TRIGGER_FIELDS, type LeftOutKind, type RefKind, type Spec } from '@/lib/flows/flow-file-refs';
import { carryToFill, openToFill, toFillOf, toFillSpot, withoutToFill, withToFill } from '@/lib/flows/to-fill';
import type { ValidationIssue } from '@/lib/flows/validate';
import type { BuilderState } from './flow-editor-state';

type Json = Record<string, unknown>;
type Policy = BuilderState['fallback_policy'];
const isObject = (value: unknown): value is Json => !!value && typeof value === 'object' && !Array.isArray(value);

/** Not readExtraTriggers: that file needs the editor's state, which needs this one. */
const readExtraTriggers = (value: unknown) => (Array.isArray(value) ? value : []) as NonNullable<BuilderState['extra_triggers']>;

/** `next` with the marks its changed steps, triggers and settings must keep. A step or trigger of another type is a new one. */
export function keepMarks(prev: BuilderState, next: BuilderState): BuilderState {
  if (next === prev) return prev;
  const out = { ...next };
  if (next.nodes !== prev.nodes) {
    const before = new Map(prev.nodes.map((node) => [node.node_key, node]));
    out.nodes = next.nodes.map((node) => {
      const old = before.get(node.node_key);
      if (!old || old.config === node.config || old.node_type !== node.node_type) return node;
      const config = carryToFill(old.config, node.config);
      return config === node.config ? node : { ...node, config };
    });
  }
  const was = readExtraTriggers(prev.extra_triggers), now = readExtraTriggers(next.extra_triggers);
  // A further trigger that takes the first place brings its own config along.
  if (next.trigger_config !== prev.trigger_config && next.trigger_type === prev.trigger_type && !was.some((t) => t.config === next.trigger_config)) {
    out.trigger_config = carryToFill(prev.trigger_config, next.trigger_config);
  }
  if (next.extra_triggers !== prev.extra_triggers && was.length === now.length) {
    out.extra_triggers = now.map((t, i) => (t.config === was[i].config || t.trigger_type !== was[i].trigger_type ? t : { ...t, config: carryToFill(was[i].config, t.config) }));
  }
  if (next.fallback_policy !== prev.fallback_policy) out.fallback_policy = carryToFill(prev.fallback_policy, next.fallback_policy);
  return out;
}

/** Without the mark of the WhatsApp number, which PUT /api/flows/[id]/number has answered; the same object when it was not open. */
export const numberChosen = (state: BuilderState): BuilderState =>
  (openToFill(state.fallback_policy).includes('number') ? { ...state, fallback_policy: withoutToFill(state.fallback_policy, ['number']) } : state);

const same = (a: string[], b: string[]) => a.length === b.length && a.every((path) => b.includes(path));
/** `config` with the open marks of the stored one; the same object when they are the same. */
function adopt<C extends object>(config: C, stored: unknown): C {
  const open = openToFill(stored);
  return !isObject(stored) || same(open, openToFill(config)) ? config : withToFill(config, Object.fromEntries(open.map((path) => [path, true])));
}
/**
 * The marks as the server stored them, in every part that is still as it was `sent`: a field that was filled in and emptied again before
 * the save has its mark back there, and the editor would not know.
 */
export function adoptMarks(state: BuilderState, sent: BuilderState, answer: { flow?: unknown; nodes?: unknown }): BuilderState {
  const flow = isObject(answer.flow) ? answer.flow : {};
  const steps = new Map((Array.isArray(answer.nodes) ? answer.nodes : []).filter(isObject).map((node) => [node.node_key, node.config]));
  const sentConfigs = new Map(sent.nodes.map((node) => [node.node_key, node.config]));
  const extras = readExtraTriggers(flow.extra_triggers), sentExtras = sent.extra_triggers ?? [];
  let changed = false;
  const put = <C extends object>(config: C, was: unknown, stored: unknown): C => {
    const next = config === was ? adopt(config, stored) : config;
    if (next !== config) changed = true;
    return next;
  };
  const out: BuilderState = {
    ...state,
    trigger_config: put(state.trigger_config, sent.trigger_config, flow.trigger_config),
    fallback_policy: put(state.fallback_policy, sent.fallback_policy, flow.fallback_policy) as Policy,
    extra_triggers: state.extra_triggers?.map((t, i) => ({ ...t, config: put(t.config, sentExtras[i]?.config, extras[i]?.config) })),
    nodes: state.nodes.map((node) => {
      const config = put(node.config, sentConfigs.get(node.node_key), steps.get(node.node_key));
      return config === node.config ? node : { ...node, config };
    }),
  };
  return changed ? out : state;
}

/** Where marks can be: a step, a trigger (0 is the first one), or the flow's own settings. */
export type FillPlace = { step: string } | { trigger: number } | 'settings';

const stepOf = (state: BuilderState, place: FillPlace) => (typeof place === 'object' && 'step' in place ? state.nodes.find((node) => node.node_key === place.step) : undefined);
function partOf(state: BuilderState, place: FillPlace): { config: object; fields: Readonly<Record<string, Spec>>; name: string } {
  if (place === 'settings') return { config: state.fallback_policy, fields: SETTINGS_FIELDS, name: 'settings' };
  if ('step' in place) {
    const node = stepOf(state, place);
    return { config: node?.config ?? {}, fields: node && Object.hasOwn(STEP_FIELDS, node.node_type) ? STEP_FIELDS[node.node_type as keyof typeof STEP_FIELDS] : {}, name: node?.node_type ?? '' };
  }
  const trigger = place.trigger === 0 ? { trigger_type: state.trigger_type, config: state.trigger_config } : readExtraTriggers(state.extra_triggers)[place.trigger - 1];
  return { config: trigger?.config ?? {}, fields: trigger && Object.hasOwn(TRIGGER_FIELDS, trigger.trigger_type) ? TRIGGER_FIELDS[trigger.trigger_type] : {}, name: 'trigger' };
}
/** The field of a validation issue about `path` of this place (validate.ts, toFillIssues). */
export function issueField(place: FillPlace, path: string): string {
  if (place === 'settings') return path === 'number' ? path : `fallback_policy.${path}`;
  if ('step' in place) return path;
  return place.trigger === 0 ? `trigger_config.${path}` : `extra_triggers.${place.trigger - 1}.config.${path}`;
}

/** Another error on the same field stops the flow anyway (a tag step without a tag): then there is nothing to leave as it is. */
export function neededAnyway(issues: readonly ValidationIssue[], node_key: string | undefined, field: string | undefined): boolean {
  return issues.some((i) => i.severity === 'error' && i.code !== 'toFill' && i.node_key === node_key && i.field === field);
}

/** What Set live goes through: errors first, then what may also stay as it is; a field once. */
export const goLiveOrder = (issues: readonly ValidationIssue[]): ValidationIssue[] => [...issues.filter((i) => i.code !== 'toFill'),
  ...issues.filter((i) => i.code === 'toFill' && !neededAnyway(issues, i.node_key, i.field))];

/** The name of a kind (Flows.file.kinds). */
export type FillKind = RefKind | LeftOutKind | 'text';
/** What an empty field means (Flows.file.fill.empty). */
export const EMPTY_MEANS = {
  'trigger.ad_ids': 'everyAd', 'trigger.instagram_account_id': 'everyAccount', 'trigger.story_ids': 'everyStory', 'trigger.media_ids': 'everyPost', 'trigger.form_id': 'everyForm',
  'trigger.pipeline_id': 'everyPipeline', 'trigger.to_stage_id': 'everyStage', 'trigger.service_ids': 'everyService', 'trigger.agent_id': 'everyMember',
  'trigger.audience.excludeTagIds': 'nobodyExcluded', 'book_appointment.service_ids': 'everyService', 'book_appointment.location_id': 'everyLocation',
  'handoff.assign_to': 'nobodyAssigned', 'api_request.headers.*.value': 'sentEmpty', 'api_request.params.*.value': 'sentEmpty', 'api_request.body': 'noBody',
  'settings.entry_limit': 'noLimit', 'settings.number': 'everyNumber',
} as const;
export type EmptyMeaning = (typeof EMPTY_MEANS)[keyof typeof EMPTY_MEANS] | 'kept' | 'other';

/** What the list of fields (flow-file-refs.ts) says about `path`. */
function specAt(spec: Spec | undefined, value: unknown, beside: Json, path: readonly string[]): Spec | undefined {
  if (!spec) return undefined;
  if (spec.k === 'pick') return specAt(spec.by(beside, value), value, beside, path);
  if (!path.length) return spec;
  const inside = isObject(value) || Array.isArray(value) ? value as Json : {};
  if (spec.k === 'obj') return Object.hasOwn(spec.of, path[0]) ? specAt(spec.of[path[0]], inside[path[0]], inside, path.slice(1)) : undefined;
  if (spec.k === 'list') return specAt(spec.of, inside[path[0]], beside, path.slice(1));
  if (spec.k === 'map') {
    // A name in a map may hold a dot itself.
    const n = path.findIndex((_, i) => Object.hasOwn(inside, path.slice(0, i + 1).join('.'))) + 1 || 1;
    return specAt(spec.of, inside[path.slice(0, n).join('.')], beside, path.slice(n));
  }
  return undefined;
}

/** Number 2 for `headers.1.value`; null outside a list. */
export function entryNumber(path: string): number | null {
  const at = /(?:^|\.)(\d+)(?:\.|$)/.exec(path);
  return at ? Number(at[1]) + 1 : null;
}

export interface FillItem { path: string; kind: FillKind; /** The list entry it is in, by its name, else its number. */ entry: string | number | null; empty: EmptyMeaning }

/** Every open mark of a place, also one that no form shows. A flow's number counts only where flows have one. */
export function fillItems(state: BuilderState, place: FillPlace, numbered = true): FillItem[] {
  const { config, fields, name } = partOf(state, place);
  return openToFill(config).filter((path) => numbered || place !== 'settings' || path !== 'number').map((path) => {
    const { entry, value } = toFillSpot(config, path);
    let spec = specAt({ k: 'obj', of: fields }, config, {}, path.split('.'));
    if (spec?.k === 'list') spec = spec.of;
    const kept = typeof value === 'string' && value.trim() !== '';
    const kind: FillKind = place === 'settings' && path === 'number' ? 'number' : spec?.k === 'ref' || spec?.k === 'omit' ? spec.kind
      : spec?.k === 'url' || spec?.k === 'apiUrl' ? (/(media|image)_url$/.test(path) ? 'file' : 'address') : kept ? 'text' : 'value';
    const named = isObject(entry) ? [entry.key, entry.column, entry.title, entry.label].find((v) => typeof v === 'string' && v.trim()) : undefined;
    return { path, kind, entry: typeof named === 'string' ? named : entryNumber(path),
      empty: kept ? 'kept' : EMPTY_MEANS[`${name}.${path.replace(/(^|\.)\d+(?=\.|$)/g, '$1*')}` as keyof typeof EMPTY_MEANS] ?? 'other' };
  });
}

/** The state after a member said that `path` may stay as it is. */
export function leaveAsIs(state: BuilderState, place: FillPlace, path: string): BuilderState {
  const mark = <C extends object>(config: C): C => withToFill(config, { ...toFillOf(config), [path]: false });
  if (place === 'settings') return { ...state, fallback_policy: mark(state.fallback_policy) };
  if ('step' in place) return { ...state, nodes: state.nodes.map((node) => (node.node_key === place.step ? { ...node, config: mark(node.config) } : node)) };
  if (place.trigger === 0) return { ...state, trigger_config: mark(state.trigger_config) };
  return { ...state, extra_triggers: readExtraTriggers(state.extra_triggers).map((t, i) => (i === place.trigger - 1 ? { ...t, config: mark(t.config) } : t)) };
}
