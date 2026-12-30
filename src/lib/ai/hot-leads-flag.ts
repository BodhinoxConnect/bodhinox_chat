// v3.4-a: a workspace's own scoring rules, the "A lead is hot" alert and routing on the lead temperature. AI_HOT_LEADS_ENABLED=true
// (exactly) on worker and web, the worker first. Off, no alert is raised, no rule reaches the model (the prompt is as it was) and a
// routing rule with a lead condition matches nothing.

export function hotLeadsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.AI_HOT_LEADS_ENABLED === 'true'
}
