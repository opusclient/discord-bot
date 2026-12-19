# Opus Security Integrity (OSI)

## Purpose

Opus Security Integrity (OSI) upgrades the original Opus Authority Integrity (OAI) layer into a unified runtime protection system covering member role authorization, role security properties, Anti-Nuke circuit breaking, channel permission guarding, and persistent server structure recovery.

## Scope

- **Authority & Role Integrity**: Trusted per-member & per-role SQLite snapshots (`authority_member_snapshots`, `authority_role_snapshots`), per-mutation intents, hash-linked journal (`authority_decision_journal`), and silent cascade syncing for pure `position` shifts.
- **Anti-Nuke Circuit Breaker (`osiAntiNuke.ts`)**: Real-time `GuildAuditLogEntryCreate` sliding-window monitoring for burst channel/role deletions or creations, mass bans/kicks/prunes, webhook tampering, unapproved `BotAdd` additions, privilege escalations, and guild security setting edits. Only Server Owner and `Opus System` (plus configured `exemptExecutorIds`) are exempt.
- **Quarantine & Mitigation**: Strips all dangerous/protected roles below the bot hierarchy (`Administrator`, `ManageGuild`, `ManageRoles`, `ManageChannels`, `BanMembers`, `KickMembers`, `ManageWebhooks`, `ManageNicknames`, `ModerateMembers`, `MentionEveryone`, plus `protectedRoleIds`) into `osi_quarantines`, bans unapproved bots immediately, and provides Owner-only `Unquarantine` / `Ban Executor` controls in `#security-alerts` and `/security`.
- **Permission Guard & Structure Recovery (`osiStructure.ts`)**: Snapshots persistent guild categories and channels (`osi_channel_snapshots`, excluding evidence log channels owned by `logIntegrity.ts` and dynamic ticket/voice rooms), reverts dangerous `@everyone` or unauthorized admin/private channel overwrites, and automatically recreates deleted persistent categories/channels while remapping child channels and config IDs.

## Enforcement modes

`OPUS_SECURITY_MODE=off` / `OPUS_AUTHORITY_MODE=off` (or `disabled`) temporarily turns off OSI startup scanning, periodic reconciliation, live anti-nuke/incident detection, review buttons, and automatic blocking while preserving SQLite snapshots/incidents and keeping serialized bot role mutations operational.

`OPUS_SECURITY_MODE=monitor` / `OPUS_AUTHORITY_MODE=monitor` is the default. It records incidents/events and sends review cards to `#security-alerts` without automatically rolling back or quarantining.

`OPUS_SECURITY_MODE=enforce` / `OPUS_AUTHORITY_MODE=enforce` enables active Anti-Nuke quarantine & bot-add banning, live role & channel overwrite rollback, and persistent deleted channel/role auto-recovery.

The baseline on first activation is seeded from the current Discord guild state. After a baseline exists, previously unseen members/roles and mismatched state are not silently trusted after a restart.

## Decision rights

| Incident decision | Founder | Manager not involved | Involved Manager |
| --- | --- | --- | --- |
| Level 2/3 Keep | Yes | Yes if actor is attributable | No |
| Level 2/3 Restore | Yes | Yes if actor is attributable and case pending | No |
| Override a Manager Keep | Yes | No | No |
| Override a Founder Keep | Founder only | No | No |

A Manager is involved if they executed the action, are the affected member, are a beneficiary, or hold a role that was edited. For historical cases where the executor cannot be reliably identified, only Founder reviews.

When Founder overrules a Manager Keep, the case transitions to `founder_revoked` only after Discord restoration is confirmed. The earlier Manager Keep remains permanently represented in the journal. The previous Manager is notified by DM.

## Safety

Restoration changes only the role delta from the incident and refuses to overwrite conflicting later authorized changes. Unrecoverable changes, managed roles, inaccessible role hierarchy positions, role deletion and incomplete audit evidence are recorded and escalated rather than falsely marked as restored. Role positions are not automatically reordered because moving one role can alter many other positions.

Opus Manager's existing Administrator bypass remains unchanged. It can still exceed the Opus System bot's effective role hierarchy. The SQLite journal can detect in-place tampering only when the trusted hash state survives; separately secured off-host append-only backups are still required for stronger protection.

## Production controls

Check the deployment authority in `AGENTS.md` before every production operation. Production is `nbi-edge-01` on `root@14.241.111.183:15564`. Never deploy via Core 01.

Do not enable automatic rollback until the initial snapshots, alert delivery, authorized bot role paths and regression suite have been verified in monitor mode. Treat the system's initial baseline as an approved state as of activation, not retrospective proof that all old changes were authorized.

## Source

- `src/services/authorityDecisions.ts`
- `src/services/osiCore.ts`
- `src/services/osiAntiNuke.ts`
- `src/services/osiStructure.ts`
- `src/services/roleIntegrity.ts`
- `src/commands/security.ts`
- `src/events/guildAuditLogEntryCreate.ts`
- `src/events/guildMemberAdd.ts`
- `src/events/guildMemberUpdate.ts`
- `src/events/channelCreate.ts`
- `src/events/channelUpdate.ts`
- `src/events/channelDelete.ts`
- `src/events/guildRoleCreate.ts`
- `src/events/guildRoleUpdate.ts`
- `src/events/guildRoleDelete.ts`
- `src/events/clientReady.ts`
- `src/events/interactionCreate.ts`
- `tests/authorityDecisions.test.js`
- `tests/roleIntegrity.test.js`
- `tests/osiSecurity.test.js`

## Founder and Manager notification policy

- Founder receives the same OAI monitoring as every other actor. Direct Discord role changes by Founder that lack an authorized bot transaction are logged as incidents in `#security-alerts`, without mentions or direct messages.
- Every OAI channel alert uses `allowedMentions: { parse: [] }`. Incident creation must never ping Founder, Manager, staff or the actor.
- When an unrelated Manager successfully confirms Keep or Restore for a Level 2/3 incident, Opus System sends the guild Founder a private direct message containing the Manager ID, incident ID, action, target and resulting status. It sends no DM to the actor or affected user.
- When Founder confirms Keep, Restore or overrides a Manager decision, the outcome is recorded to the incident journal and displayed in `#security-alerts` without a ping or direct message to any other person.
- Unsuccessful or unauthorized review attempts do not notify Founder. DM delivery failures do not invalidate a confirmed decision, but they are logged for operational diagnosis.


## Supreme Authority

The primary guild can designate an existing role by its Discord ID using `supremeAuthorityRoleId`. This is the highest internal authority tier, followed by Founder and Manager. Independent Supreme Authority reviewers can override Founder decisions through the verified restoration workflow. A Founder cannot override a Supreme Authority keep through the bot.

The role is not assignable through the bot. OSI recognizes its administrative role changes only when the member holds the configured role, a trusted member snapshot already contains it, the audit attribution is verified, and the change does not modify Supreme Authority membership itself. Such operations remain journaled. Other Anti-Nuke detection, native Discord permission requirements, and the server-owner and role-hierarchy constraints remain in place. A quarantined reviewer cannot use Supreme Authority to release their own quarantine.

Quarantine release verifies restored roles with Discord, resolves the quarantine and its linked authority incident in a single SQLite transaction, and reconciles email entitlement. Failed role restoration leaves both records open. Review-suspended emails are retried during the periodic email sync only when the member is eligible and the authority review is resolved.
