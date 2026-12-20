// V1.2 website chat (v1.2-w2): entry guards. Flows, automations, AI and scheduled replies refuse a
// web chat at their entry; the WhatsApp send core refuses it again (channel_not_supported).
// v1.5-i: the AI auto-reply answers a web chat when WEBCHAT_AI_ENABLED, the workspace switch and the
// widget's ai_replies are all on (src/lib/ai/webchat-send.ts stores its reply; never a WhatsApp send).

/** True for a conversation row's channel 'webchat'. */
export const isWebchat = (channel: unknown): boolean => channel === 'webchat';

/** The refusal reason the guards log and return. */
export const WEBCHAT_UNSUPPORTED = 'channel_not_supported';
