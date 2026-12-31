/** What the keys of each grouping look like. Shared by the server, which refuses others, and the reader of saved dashboards, which drops them. Pure. */

import type { GroupId } from './catalogue';

const DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const ID = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|none)$/;
const META_ID = /^[\w-]{1,64}$/;
const WORD = /^[a-z_]{1,40}$/;
/** Names people typed: anything but control characters. */
const TEXT = /^[^\u0000-\u001f\u007f]{1,210}$/;

/** What a key of each grouping looks like (ExploreRow.key). */
export const KEY_FORMS: Record<Exclude<GroupId, 'time'> | 'clock', RegExp> = {
  clock: /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3])$/,
  day: DAY, week: DAY, month: /^\d{4}-(0[1-9]|1[0-2])-01$/, hour: /^([01]\d|2[0-3])$/, weekday: /^[1-7]$/,
  channel: /^(whatsapp|instagram|webchat|messenger)$/,
  member: ID, label: ID, tag: ID, pipeline: ID, service: ID, flow: ID, campaign: ID,
  adCampaign: META_ID, ad: META_ID,
  orderSource: WORD, marketing: WORD, buyer: WORD, payment: WORD, dealStatus: WORD, callDirection: WORD, callStatus: WORD,
  bookingStatus: WORD, bookingSource: WORD, runStatus: WORD, aiOutcome: WORD,
  // 'n:' and the name of an order line, as long as the database allows. Any character it lists has to be accepted back.
  product: /^[^\u0000]{1,502}$/u, state: TEXT, utmSource: TEXT,
};
