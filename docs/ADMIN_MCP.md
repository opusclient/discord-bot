# Opus System Admin MCP & CLI Guide (For AI Agents and Operators)

> **Opus Manager has been merged into Opus System.**
> Do **not** start `opus-manager.service` or `opus-manager-presence.service`, do **not** spawn a second Discord Gateway bot, and do **not** ask for Chrome / browser extension control to manage Discord roles or channels.

All server-configuration operations now run inside the single live **`opus-system-bot.service`** process (`Opus System#2494`) on **`nbi-edge-01`** through a loopback-only MCP JSON-RPC 2.0 server and matching CLI.

## 1. Whitelisted Discord Guilds

| Label | Guild ID | Notes |
| --- | --- | --- |
| **Main (Opus Client)** | `1566400594267213887` | Default guild when `guildId` is omitted. Has `ENHANCED_ROLE_COLORS` (supports gradient `secondaryColor` / `tertiaryColor`). Primary source of truth for bidirectional `roleSync`. |
| **HQ (Opus Client Headquarters)** | `1579372027435814962` | Explicitly whitelisted. Currently has no `ENHANCED_ROLE_COLORS` feature, so gradient `colors` automatically fall back to flat `primaryColor`. |

Requests targeting any guild ID outside the whitelist (`ADMIN_MCP_ALLOWED_GUILD_IDS`, defaulting to configured guilds) are rejected.

## 2. Production Connection Preflight

Before any production call:
1. Read `~/.config/opusclient/discord-bot-production.json` and require `environment=production`, `hostname=nbi-edge-01`, `connection.mode=ssh-direct`, `productionSshTarget=root@14.241.111.183`, `productionSshPort=15564`.
2. Connect directly over SSH and independently verify `hostname -s` equals `nbi-edge-01`.
3. Never use `nbi-core-01` as a proxy or deployment target.
4. Never print `.env`, `DISCORD_TOKEN`, or `ADMIN_MCP_API_KEY`.

## 3. How to Call Admin MCP (No Chrome Extension Needed)

The server binds strictly to **`http://127.0.0.1:8792`** inside `opus-system-bot.service`:
- `GET /health` — unauthenticated status summary (no secrets)
- `POST /mcp` — Streamable HTTP JSON-RPC 2.0 (`initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`) with `Authorization: Bearer <ADMIN_MCP_API_KEY>`

### Environment Variables (in `/srv/discord-bots/opus-system-bot/.env`)

| Variable | Default | Purpose |
| --- | --- | --- |
| `ADMIN_MCP_API_KEY` | *(required, >= 16 chars)* | Bearer secret for `POST /mcp` and `npm run admin`. If absent, the MCP server stays disabled. |
| `ADMIN_MCP_HOST` | `127.0.0.1` | Loopback bind address (refuses non-loopback unless `ADMIN_MCP_ALLOW_REMOTE_BIND=true`). |
| `ADMIN_MCP_PORT` | `8792` | Loopback HTTP port (separate from Overlay Bridge `8790` and Dictate Web `8791`). |
| `ADMIN_MCP_WRITE_ENABLED` | `false` | Must be `true` to execute any write tool. |
| `ADMIN_MCP_ALLOW_PRIVILEGED_PERMISSIONS` | `false` | Blocks granting `Administrator`, `ManageGuild`, `ManageRoles`, `ManageWebhooks`, `BanMembers`, `KickMembers`, `ModerateMembers`, `ManageChannels`, `ManageMessages`, `MentionEveryone`, `ManageEvents` when `false`. |
| `ADMIN_MCP_ALLOWED_GUILD_IDS` | *(configured guilds)* | Comma-separated guild allowlist (`1566400594267213887,1579372027435814962`). |
| `ADMIN_MCP_ALLOWED_HOSTS` | *(loopback only)* | Extra allowed `Host` headers if tunneled. |
| `ADMIN_MCP_ALLOWED_ORIGINS` | *(empty)* | Allowed CORS browser origins if any. |

### Option A — CLI over SSH (Recommended for Dot / Codex / Scripts)

Run directly on `nbi-edge-01` as user `zvwgvx`:

```bash
ssh -p 15564 root@14.241.111.183 '
  test "$(hostname -s)" = "nbi-edge-01" || exit 1
  su - zvwgvx -c "cd /srv/discord-bots/opus-system-bot && npm run admin -- health"
'
```

Common read commands:

```bash
npm run admin -- health
npm run admin -- tools
npm run admin -- guilds
npm run admin -- roles '{"guildId":"1566400594267213887"}'
npm run admin -- roles '{"guildId":"1579372027435814962"}'
npm run admin -- channels '{"guildId":"1566400594267213887"}'
npm run admin -- snapshot '{"guildId":"1579372027435814962"}'
npm run admin -- audit-permissions '{"guildId":"1566400594267213887"}'
npm run admin -- member-permissions '{"guildId":"1566400594267213887","memberId":"USER_ID","channelId":"CHANNEL_ID"}'
npm run admin -- audit '{"limit":20}'
```

Common write commands (every write requires `confirm: true` and `reason` of 4–300 chars):

```bash
# Create a gradient role on Main (automatically becomes flat primaryColor on HQ)
npm run admin -- create-role '{"guildId":"1566400594267213887","name":"Advisor","colors":{"primaryColor":12536532,"secondaryColor":3543885},"hoist":true,"reason":"Approved Advisor role setup","confirm":true}'

# Update role display color
npm run admin -- update-role '{"guildId":"1566400594267213887","roleId":"ROLE_ID","colors":{"primaryColor":9661664,"secondaryColor":3678824},"reason":"Harmonize leadership palette","confirm":true}'

# Reorder roles (both current and target position must be strictly below bot highest role)
npm run admin -- set-role-positions '{"guildId":"1566400594267213887","positions":[{"roleId":"ROLE_ID","position":24}],"reason":"Update role hierarchy","confirm":true}'

# Sync roles, definitions, and order across Main <-> HQ
npm run admin -- sync-roles '{"scope":"all","direction":"main_to_hq","dryRun":true,"reason":"Preview Main to HQ sync","confirm":true}'
```

### Option B — Optional SSH Port Forward for Remote MCP Clients

If an MCP client connects over HTTP, forward loopback port `8792` directly from `nbi-edge-01` (never `nbi-core-01`):

```bash
ssh -p 15564 -N -L 127.0.0.1:8792:127.0.0.1:8792 zvwgvx@14.241.111.183
```

Then configure the client to call `POST http://127.0.0.1:8792/mcp` with `Authorization: Bearer <ADMIN_MCP_API_KEY>`.

## 4. Available MCP Tools (15)

| Tool | CLI alias | Type | Summary |
| --- | --- | --- | --- |
| `list_allowed_guilds` | `guilds` | Read | Lists whitelisted guilds, `supportsEnhancedColors`, and `botHighestPosition`. |
| `get_server_info` | `server` | Read | Metadata for a whitelisted guild. |
| `list_roles` | `roles` | Read | All roles sorted descending by position, including `colors` and `permissionNames`. |
| `list_channels` | `channels` | Read | All categories/channels sorted by position with permission overwrites. |
| `get_server_snapshot` | `snapshot` | Read | Combined guild + roles + channels snapshot. |
| `audit_permissions` | `audit-permissions` | Read | Advisory audit for `Administrator` roles, `@everyone` grants, and `Muted` denies. |
| `get_member_permissions` | `member-permissions` | Read | Effective permissions for one member in one channel. |
| `get_admin_audit` | `audit` | Read | Recent Admin MCP write entries from SQLite `admin_mcp_audit_log`. |
| `create_role` | `create-role` | Write | Creates a role (supports gradient `colors`, optional `position`), saves OSI role snapshot. |
| `update_role` | `update-role` | Write | Edits name, `color`/`colors`, `hoist`, `mentionable`, `permissions`; blocks unsafe branch renames. |
| `set_role_positions` | `set-role-positions` | Write | Reorders non-managed roles strictly below bot highest role. |
| `create_channel` | `create-channel` | Write | Creates `text`, `voice`, or `category` channel and saves OSI structure snapshot. |
| `update_channel` | `update-channel` | Write | Updates name, category, topic, slowmode, or NSFW and refreshes OSI snapshot. |
| `set_role_channel_permissions` | `set-role-overwrite` | Write | Replaces one role's overwrite on a channel (refuses opening protected evidence log flags). |
| `sync_roles` | `sync-roles` | Write | Runs cross-guild `roleSync` (`all`, `members`, `order`, `definitions`; `auto`, `main_to_hq`, `hq_to_main`; `dryRun`). |

## 5. Built-in Safety & OSI Integration

1. **No OSI false alarms**: Every write wraps Discord mutations with `beginInternalRoleOp` / `beginInternalChannelOp` and immediately refreshes `authority_role_snapshots` / `osi_channel_snapshots`.
2. **Branch rename guard**: `update_role` simulates `validateRoleBranchConfig` before renaming any tracked branch role (e.g., `Founder`, `Manager`, `Administrator`, `Moderator`, `Support`, `Principal Engineer`, `Developer`, specialties, `Staff`). If renaming `Manager` to `Community Manager`, add the alias to `src/services/roleBranchPolicy.ts` first, verify, deploy, and then rename.
3. **Hierarchy & protected roles**: Editing `@everyone`, integration-managed roles, or roles/positions `>= botHighestPosition` is blocked.
4. **Evidence log protection**: `set_role_channel_permissions` refuses adding allow flags (`ManageMessages`, `ManageChannels`, `ManageThreads`, `ManageWebhooks`, `SendMessages`, `SendMessagesInThreads`, `CreatePublicThreads`, `CreatePrivateThreads`) on protected log channels.
5. **Cross-guild sync**: Changes made on Main or HQ to mapped roles automatically propagate through `guildRoleUpdate` (`syncDefinitions: true`, `syncPositions: true`, `syncPermissions: false`). Gradient colors on Main are preserved when syncing from HQ.
6. **Audit trail**: Every write attempt (success or failure) is stored in SQLite table `admin_mcp_audit_log`.
