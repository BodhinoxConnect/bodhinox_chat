# Custom role lock-out

Requirement ids: SEC-03. No customer names, email addresses or ids belong in this file.

- **Detection:** a workspace member or owner says that a page or a button is gone, or that the app answers "You do not have access". Custom roles (v3.2-a) take access away from a member; the owner can never have one, so one person always has full access.
- **Impact:** one member, or every member with the same role. The problem itself gives nobody access. Two of the answers to it do: the support action (step 5) and a rollback (step 6) leave the member a plain agent or viewer, which opens areas the custom role had closed, never above agent.

## Steps

1. A member says a page or button is gone. Ask for the workspace name and the page. Do not change anything for the member.
2. The workspace owner fixes it: Settings > Team members, give the plain role back or change the custom role. Only the owner can do this for a role based on admin. No Bodhinox action is needed. Giving a plain role back also works while `CUSTOM_ROLES_ENABLED` is off.
3. The owner cannot sign in: use the normal password reset, then the existing two-step reset on the platform console after the identity check (it needs `MFA_TEAM_ENFORCEMENT_ENABLED`).
4. The owner is signed in but the change fails: the owner asks in writing from the owner's own email address. A platform super admin (permission `delete_workspace`, fresh authenticator code) opens Platform > Tenants > Team, picks **Remove custom role** under the member and writes the reason (10 to 500 characters).
5. The action removes the custom role, keeps the standing role (agent or viewer), ends the member's sessions in that workspace and writes to the platform trail (`member.custom_role_cleared`) and the workspace's audit log (`platform.member_custom_role_cleared`). The member is now a plain agent or viewer: never above agent, but areas the custom role had closed (for example contacts, deals or reports) are open again until the owner sets the right role. Tell the owner this before you do it, and ask them to set the role at once.
6. Many members affected after a release: fix forward. Do not roll the web or worker back below the release that brought custom roles while any member has one: older code knows only the standing role, so each of those members gets every area of a plain agent or viewer. If a rollback cannot be avoided, the owner first removes those members from the workspace and invites them again later. Then follow [release-rollback.md](release-rollback.md).
7. After such a rollback, a member who still has a custom role cannot be made an admin: the database refuses it and older code does not clear the custom role. Support clears it first (step 4, or the function `crm_platform_clear_custom_role` when the older console has no button); then the owner can promote the member.

Turning `CUSTOM_ROLES_ENABLED` off is not a fix: members who already have a custom role stay limited.

## Verification

The member signs in again and sees the page. The audit log shows the change (`membership.set` for a plain role, `member.custom_role` for a custom one, `role.updated` for an edited role).

## Customer communication and follow-up

Tell the owner which role the member has now and that the change is in their audit log. If the owner's own change failed (step 4), open a bug with the error code of the answer.
