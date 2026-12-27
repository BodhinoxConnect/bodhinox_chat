// A06 (127): what a flow file could not bring over ("still to fill in"). The loaded draft keeps a mark for each such field inside the config it
// belongs to, so it survives saving, duplicating, copying to the other channel and saving to a file again without a column of its own:
//
//   config.to_fill = { 'headers.0.value': true, 'audience.excludeTagIds': true }
//
// The same key is used in a step's config, a trigger's config (also of an extra trigger) and flows.fallback_policy (the flow's own settings, and
// `number`: the WhatsApp number it was bound to). Going live, and testing a draft, is refused while a mark is open (validate.ts, code `toFill`),
// so a published version never has one and the engine never sees one. A config without a mark is never touched, so its hash stays the same.
//
// A mark goes away when a member gives the field a value, or says that it may stay as it is: `false` instead of `true`, which the server
// takes as the answer and does not store. A mark that is only absent is no answer: the server puts it back while the field is as it was, so an
// editor or app that knows nothing of it cannot lose it. Pure and client-safe: the editor uses carryToFill for every change.
export const TO_FILL = 'to_fill';

type Json = Record<string, unknown>;
type Marks = Record<string, boolean>;
const isObject = (value: unknown): value is Json => !!value && typeof value === 'object' && !Array.isArray(value);

/** The marks of a config: true is open, false is confirmed (only between the editor and the server). */
export function toFillOf(config: unknown): Marks {
  const marks = isObject(config) && Object.hasOwn(config, TO_FILL) ? config[TO_FILL] : null;
  return isObject(marks) ? Object.fromEntries(Object.entries(marks).filter((e): e is [string, boolean] => typeof e[1] === 'boolean' && e[0].length <= 300)) : {};
}
/** The fields a member still has to fill in or confirm. */
export const openToFill = (config: unknown): string[] => Object.entries(toFillOf(config)).filter(([, open]) => open).map(([path]) => path);

/** The config with exactly these marks; without any it has no key at all. */
export function withToFill<C extends object>(config: C, marks: Marks): C {
  const rest = { ...config } as Json;
  delete rest[TO_FILL];
  return (Object.keys(marks).length ? { ...rest, [TO_FILL]: marks } : rest) as C;
}
/** Without the marks of fields that are gone from the config for good. */
export function withoutToFill<C extends object>(config: C, fields: readonly string[]): C {
  return Object.hasOwn(config, TO_FILL) ? withToFill(config, Object.fromEntries(Object.entries(toFillOf(config)).filter(([path]) => !fields.includes(path)))) : config;
}

const printed = new WeakMap<object, string>();
/** Equal values print equal; every kind of empty is ''. */
function print(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value !== 'object') return JSON.stringify(value);
  let text = printed.get(value);
  if (text === undefined) {
    text = JSON.stringify(value, (key, item) => (key === TO_FILL ? undefined : isObject(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1))) : item));
    if (text === '[]' || text === '{}') text = '';
    printed.set(value, text);
  }
  return text;
}

/** One place in a config. `entry`: the outermost list entry it is in; `type`: of the entry it is directly in (an action, a button). */
interface Spot { path: string; value: unknown; entry?: unknown; type?: unknown }
const patternOf = (path: string) => path.replace(/(^|\.)\d+(?=\.|$)/g, '$1*');
/** Every place that a pattern such as `headers.*.value` names. A name in a config may hold a dot itself. */
function spots(value: unknown, pattern: readonly string[], at: Spot = { path: '', value }): Spot[] {
  if (!pattern.length) return [{ ...at, value }];
  const path = (key: string) => (at.path ? `${at.path}.${key}` : key);
  if (pattern[0] === '*') {
    const entries = Array.isArray(value) ? value.map((item, i): [string, unknown] => [String(i), item]) : isObject(value) ? Object.entries(value).filter(([key]) => /^\d+$/.test(key)) : [];
    return entries.flatMap(([key, item]) => spots(item, pattern.slice(1), { ...at, path: path(key), entry: at.entry ?? item, type: isObject(item) ? item.type : undefined }));
  }
  if (isObject(value)) for (let n = 1; n <= pattern.length; n++) {
    const key = pattern.slice(0, n).join('.');
    if (Object.hasOwn(value, key)) return spots(value[key], pattern.slice(n), { ...at, path: path(key) });
  }
  return pattern.includes('*') ? [] : [{ ...at, path: path(pattern.join('.')), value: undefined }];
}
/** The entry of a list a path is in (undefined outside a list), and the value there now. */
export function toFillSpot(config: unknown, path: string): { entry?: unknown; value: unknown } {
  const spot = spots(config, patternOf(path).split('.')).find((found) => found.path === path);
  return { entry: spot?.entry, value: spot?.value };
}
const byPattern = (paths: readonly string[]) => {
  const groups = new Map<string, string[]>();
  for (const path of paths) {
    const key = patternOf(path), group = groups.get(key);
    if (group) group.push(path); else groups.set(key, [path]);
  }
  return groups;
};

/** Patterns of marks taken from a request that the stored config does not have; far more than a step has fields. */
const MAX_NEW_PATTERNS = 200;

/**
 * `after` with the marks it must have when it replaces `before` (undefined: a new step or trigger). A marked field that is as it was, or is empty,
 * stays marked, also when its list entry moved; one with another value, or whose list entry is gone, does not. When an entry with an
 * empty field cannot be told from the marked one, both are marked.
 */
export function carryToFill<C extends object>(before: unknown, after: C): C {
  const was = toFillOf(before), now = toFillOf(after);
  if (!Object.keys(was).length && !Object.hasOwn(after, TO_FILL)) return after;
  const marks: Marks = {};
  for (const [key, paths] of byPattern(Object.keys(was))) {
    const pattern = key.split('.');
    const old = new Map(spots(before, pattern).map((spot) => [spot.path, spot]));
    const marked = paths.flatMap((path) => old.get(path) ?? []);
    const values = new Set(['', ...marked.map((spot) => print(spot.value))]), types = new Set(marked.map((spot) => spot.type));
    // Fewer entries in a list do not fill in the missing one; a new entry does.
    const entries = new Set(marked.flatMap((spot) => (Array.isArray(spot.value) ? spot.value.map(print) : [])));
    const asBefore = (value: unknown) => values.has(print(value)) || (Array.isArray(value) && value.every((item) => entries.has(print(item))));
    for (const spot of spots(after, pattern)) {
      if (!asBefore(spot.value) || (marked.length && !types.has(spot.type))) continue;
      const then = old.get(spot.path);
      const same = !!then && print(then.value) === print(spot.value) && print(then.entry) === print(spot.entry);
      const known = Object.hasOwn(was, spot.path);
      if (!known && same) continue;
      // An answer counts for the entry it was given for.
      marks[spot.path] = !(now[spot.path] === false && (!known || was[spot.path] || same));
    }
  }
  // Marks of a step or trigger that is new here (pasted, duplicated), or that an undo brought back.
  const added = Object.keys(now).filter((path) => now[path] && !Object.hasOwn(was, path) && !Object.hasOwn(marks, path));
  for (const [key, paths] of [...byPattern(added)].slice(0, MAX_NEW_PATTERNS)) {
    const wanted = new Set(paths), pattern = key.split('.'), old = new Map(spots(before, pattern).map((spot) => [spot.path, print(spot.value)]));
    // Beside the very value that is stored, it is a copy from before the member answered.
    for (const spot of spots(after, pattern)) if (wanted.has(spot.path) && (before === undefined || print(spot.value) === '' || print(spot.value) !== (old.get(spot.path) ?? ''))) marks[spot.path] = true;
  }
  return withToFill(after, marks);
}

/** What is stored: the open marks only. */
const settled = <C extends object>(config: C): C => (Object.hasOwn(config, TO_FILL) ? withToFill(config, Object.fromEntries(openToFill(config).map((path) => [path, true]))) : config);

interface Trigger { trigger_type: string; config: unknown }
interface Step { node_key: string; node_type: string; config?: unknown }
const configOf = (value: unknown): Json => (isObject(value) ? value : {});
const triggersOf = (value: unknown): Trigger[] => (Array.isArray(value) ? value : []).filter(isObject).map((t) => ({ ...t, trigger_type: String(t.trigger_type), config: t.config }));

/** The stored trigger each new one replaces: the same one, else one of its type, a marked one before others. */
function carryTriggers(before: Trigger[], after: Trigger[]): Trigger[] {
  const free = new Set(before), match = new Map<Trigger, Trigger>();
  const take = (test: (old: Trigger, next: Trigger, i: number) => boolean) => after.forEach((next, i) => {
    if (match.has(next)) return;
    const old = [...free].find((t) => t.trigger_type === next.trigger_type && test(t, next, i));
    if (old) { match.set(next, old); free.delete(old); }
  });
  take((old, next) => print(configOf(old.config)) === print(configOf(next.config)));
  take((old, _, i) => before.length === after.length && before[i] === old);
  take((old) => openToFill(old.config).length > 0);
  take(() => true);
  return after.map((next) => (isObject(next.config) ? { ...next, config: settled(carryToFill(match.get(next)?.config, next.config)) } : next));
}

/** The draft as it is stored. */
export interface StoredDraft { trigger_type: string; trigger_config: unknown; extra_triggers?: unknown; fallback_policy: unknown; nodes: readonly Step[] }

/** The parts of a draft that a save changes, with the marks that must stay. Parts that are left out stay left out. */
export function keepToFill<P extends { trigger_type?: string; trigger_config?: unknown; extra_triggers?: unknown; fallback_policy?: unknown }, N extends Step>(
  stored: StoredDraft, patch: P, nodes?: readonly N[]): { patch: P; nodes: N[] | undefined } {
  const next = { ...patch };
  if (patch.trigger_type !== undefined || patch.trigger_config !== undefined || patch.extra_triggers !== undefined) {
    const [primary, ...extra] = carryTriggers([{ trigger_type: stored.trigger_type, config: stored.trigger_config }, ...triggersOf(stored.extra_triggers)],
      [{ trigger_type: patch.trigger_type ?? stored.trigger_type, config: patch.trigger_config ?? stored.trigger_config }, ...triggersOf(patch.extra_triggers ?? stored.extra_triggers)]);
    if (patch.trigger_config !== undefined) next.trigger_config = primary.config;
    if (Array.isArray(patch.extra_triggers)) next.extra_triggers = extra;
  }
  if (isObject(patch.fallback_policy)) {
    // The number is chosen elsewhere (PUT /api/flows/[id]/number): an older copy of its mark does not bring it back.
    const known = Object.hasOwn(toFillOf(stored.fallback_policy), 'number');
    next.fallback_policy = settled(carryToFill(configOf(stored.fallback_policy), known ? patch.fallback_policy : withoutToFill(patch.fallback_policy, ['number'])));
  }
  const before = new Map(stored.nodes.map((node) => [node.node_key, node]));
  return { patch: next, nodes: nodes?.map((node) => {
    const old = before.get(node.node_key);
    return isObject(node.config) ? { ...node, config: settled(carryToFill(old && old.node_type === node.node_type ? configOf(old.config) : undefined, node.config)) } : node;
  }) };
}
