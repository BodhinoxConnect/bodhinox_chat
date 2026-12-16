// P3 row 10a (Rules into Flows) loop guard, shared by the flow engine's tag and field writes.
// A run started by a contact event carries the event id in `_contact_event_id` (as a rule run
// does); its own tag removals and field writes pass it on, so the event they raise has the same
// id and the queue's dedupe key (`flow-contact-event:<contact>:<event id>:<subject>`, and the
// rules' `contact-event:<automation>:<contact>:<event id>`) refuses to start the same flow or
// rule again for it. Pure: no database imports.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** The originating contact event a run carries, as write options (empty when it has none). */
export function contactEventOptions(vars: Readonly<Record<string, unknown>> | null | undefined): { eventId?: string } {
  const id = vars?._contact_event_id;
  return typeof id === 'string' && UUID.test(id) ? { eventId: id } : {};
}
