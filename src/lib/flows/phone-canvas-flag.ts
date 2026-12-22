// The flow canvas on a phone (v2.2-c): FLOW_PHONE_CANVAS_ENABLED=true on web. Off (unset or anything else)
// the editor shows only the Simple builder below 768 px, as before. Read at run time, so a restart is enough.
export function flowPhoneCanvasEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.FLOW_PHONE_CANVAS_ENABLED === 'true';
}
