/**
 * Which templates a member's own screens list (v3.1-d), used only while TEMPLATE_ORGANISE_ENABLED is on. Archived templates
 * and those waiting to be deleted are hidden from everyone; a template limited to teams is hidden from agents and viewers
 * outside them. Only browser reads use it (src/lib/repositories/query.ts): flows, automations, sequences, running campaigns,
 * the public API and the worker keep finding every template.
 *
 * Pure SQL text over fixed identifiers; `alias` must be a trusted table alias.
 */
const ALIAS = /^[a-z_][a-z0-9_]*$/i;

/** SQL boolean: the current member is in one of the teams the template row is limited to, or it is not limited. */
export function templateTeamAllowsSql(alias: string): string {
  if (!ALIAS.test(alias)) throw new Error('Invalid SQL alias');
  return `(NOT EXISTS (SELECT 1 FROM template_team_limits l WHERE l.account_id = ${alias}.account_id AND l.template_id = ${alias}.id)
    OR EXISTS (SELECT 1 FROM template_team_limits l JOIN team_members m ON m.account_id = l.account_id AND m.team_id = l.team_id
      WHERE l.account_id = ${alias}.account_id AND l.template_id = ${alias}.id AND m.user_id = app_user_id()))`;
}

/** SQL boolean: the template row is listed for the member; `restricted` for the roles a team limit applies to. */
export function templateVisibleSql(alias: string, restricted: boolean): string {
  if (!ALIAS.test(alias)) throw new Error('Invalid SQL alias');
  const live = `${alias}.archived_at IS NULL AND ${alias}.delete_requested_at IS NULL`;
  return restricted ? `${live} AND ${templateTeamAllowsSql(alias)}` : live;
}
