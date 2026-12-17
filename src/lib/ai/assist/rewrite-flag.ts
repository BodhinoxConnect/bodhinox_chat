// The Polish switch (v1.3-g): AI_REWRITE_ENABLED=true on web. Off (unset or anything else) there is no
// Polish menu, no dictation button and no provider call, whatever the workspace switch says.
export function aiRewriteEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.AI_REWRITE_ENABLED === 'true';
}
