// The End step is optional (as in AiSensy and ManyChat): a step with no next step ends the run.
// New flows, templates, AI drafts and guided setups carry no End step, and a flow opened in the
// builder loses its End steps when that changes nothing about how it runs. The engine still runs
// an End step, so saved and live flows keep working until they are next saved.

/**
 * Ports where an empty value ends the run as completed, exactly as an End step there would.
 * The publish check accepts them empty (validate.ts).
 */
export const END_WHEN_EMPTY_PORTS: ReadonlySet<string> = new Set([
  "next_node_key", "true_next", "false_next", "fallback_next", "paid_next", "success_next", "handoff_next", "finish_next",
]);

/**
 * Ports an End step can be dropped from as well: they were optional already, and empty they end
 * the run as completed too (a payment link that expired, an appointment that is unavailable or
 * cancelled). Skip, reply-timeout, attempts-used-up and Failed ports are not here: unset, those
 * mean "not offered" or end the run as failed, so an End step they point at is kept.
 */
const DROPPABLE_PORTS: ReadonlySet<string> = new Set([...END_WHEN_EMPTY_PORTS, "expired_next", "unavailable_next", "cancelled_next"]);

type StepLike = { node_key: string; node_type: string; config: object };

/** The field names, anywhere in a config, whose value is `key`. */
function fieldsNaming(value: unknown, key: string, out: string[] = []): string[] {
  if (Array.isArray(value)) value.forEach((item) => fieldsNaming(item, key, out));
  else if (value && typeof value === "object") {
    for (const [field, item] of Object.entries(value)) {
      if (item === key) out.push(field);
      else fieldsNaming(item, key, out);
    }
  }
  return out;
}

/** The config with every droppable port naming `key` emptied (""). */
function clearPorts<T>(value: T, key: string): T {
  if (Array.isArray(value)) return value.map((item) => clearPorts(item, key)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([field, item]) =>
      [field, item === key && DROPPABLE_PORTS.has(field) ? "" : clearPorts(item, key)])) as T;
  }
  return value;
}

/**
 * The steps without their End steps, each port that led to one left empty. An End step stays when it is
 * the entry, the Start step points at it, or a port that must name a step does. Returns `nodes` itself
 * when nothing changes.
 */
export function withoutEndSteps<T extends StepLike>(nodes: T[], entry?: string | null): T[] {
  const drop = new Set(nodes.filter((end) => end.node_type === "end" && end.node_key !== entry && nodes.every((n) => {
    const fields = fieldsNaming(n.config, end.node_key);
    return fields.length === 0 || (n.node_type !== "start" && fields.every((field) => DROPPABLE_PORTS.has(field)));
  })).map((end) => end.node_key));
  if (drop.size === 0) return nodes;
  return nodes.filter((n) => !drop.has(n.node_key)).map((n) => {
    let config = n.config;
    for (const key of drop) config = clearPorts(config, key);
    return config === n.config ? n : { ...n, config };
  });
}

/**
 * The reverse, for code that matches a flow against the shape it was built with (the guided setups'
 * read-back): when no step is called `key`, each step's empty top-level port names a new End step `key`.
 */
export function withEndStep<T extends { node_key: string; node_type: string; config: unknown }>(
  nodes: readonly T[], key = "end",
): Array<T | { node_key: string; node_type: "end"; config: Record<string, never> }> {
  if (nodes.some((n) => n.node_key === key)) return [...nodes];
  const filled = nodes.map((n) => {
    if (!n.config || typeof n.config !== "object" || Array.isArray(n.config)) return n;
    const config = Object.fromEntries(Object.entries(n.config).map(([field, value]) =>
      [field, value === "" && DROPPABLE_PORTS.has(field) ? key : value]));
    return { ...n, config };
  });
  return [...filled, { node_key: key, node_type: "end", config: {} }];
}
