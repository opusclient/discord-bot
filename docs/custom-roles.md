# Custom color roles

The `/customrole` command group manages role definitions created specifically as custom color roles. It does not change member assignments, staff ranks, self-role panels or role hierarchy positions.

## Commands

| Command | Parameters | Behavior |
| --- | --- | --- |
| `/customrole create` | `name`, `color` | Creates a unique named role with a six-digit hexadecimal color. |
| `/customrole delete` | `role`, `confirm: true` | Permanently deletes a custom role tracked by the bot. Discord removes the role from all members. |
| `/customrole list` | `page` (optional) | Lists tracked custom roles, color values, Discord IDs and missing-role status. |

Only Founder or the configured Manager role can use these commands. The bot must have Manage Roles. When deleting, both Discord's bot-role hierarchy and the caller's role hierarchy are enforced.

Every created role uses `hoist: false`, `mentionable: false` and `permissions: 0`. It is never automatically included in the self-role panel.

Custom roles are tracked in SQLite using the guild and role IDs. The delete command refuses any role absent from that registry, protecting unrelated Discord roles.

Role order and placement are intentionally left unspecified. Creation uses Discord's default role position without any position-related API call.

Role definition mutations remain subject to Opus Authority Integrity (OAI) monitoring and the server's existing audit handling.
