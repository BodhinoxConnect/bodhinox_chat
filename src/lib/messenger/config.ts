// v2.3-f: the Facebook Messenger switch (no node imports, the browser may read this file too).
// While MESSENGER_ENABLED is anything but exactly 'true' nothing of Messenger is offered, connected or stored, and the plan keys messenger
// and messenger_pages are left out of the customer plan payloads. Chats that already exist stay readable and cannot be answered. There is no
// NEXT_PUBLIC twin.

/** Facebook Messenger is on only when MESSENGER_ENABLED is exactly 'true'. */
export function messengerEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.MESSENGER_ENABLED === 'true';
}
