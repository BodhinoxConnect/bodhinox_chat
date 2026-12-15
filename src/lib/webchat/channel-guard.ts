// V1.2 website chat (v1.2-w2): entry guards. Flows, automations, AI and scheduled replies refuse a
// web chat at their entry; the WhatsApp send core refuses it again (channel_not_supported).

/** True for a conversation row's channel 'webchat'. */
export const isWebchat = (channel: unknown): boolean => channel === 'webchat';

/** The refusal reason the guards log and return. */
export const WEBCHAT_UNSUPPORTED = 'channel_not_supported';
