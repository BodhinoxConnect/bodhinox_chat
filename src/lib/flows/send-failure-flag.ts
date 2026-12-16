// The Failed path switch (v1.3-f): FLOW_SEND_FAILURE_PATH_ENABLED=true on web and worker. Off (unset or
// anything else) the engine ignores a step's failure_next and a failed send ends the run as before.
// Kept in its own light module: the builder routes and the validator callers read only this.
export function flowSendFailurePathEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.FLOW_SEND_FAILURE_PATH_ENABLED === 'true';
}
