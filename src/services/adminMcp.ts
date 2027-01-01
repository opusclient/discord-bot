import { ChannelType, PermissionsBitField } from 'discord.js';
import type { Client, Guild, GuildBasedChannel, Role } from 'discord.js';
import { config, configuredGuildIds, getGuildConfig } from '../config.js';
import { db } from '../db.js';
import { isProtectedLogChannel } from './logIntegrity.js';
import { beginInternalChannelOp, beginInternalRoleOp } from './osiCore.js';
import { saveChannelSnapshot } from './osiStructure.js';
import { getRoleBranches, validateRoleBranchConfig } from './roleBranchPolicy.js';
import { saveRoleSnapshot } from './roleIntegrity.js';
import {
  getBidirectionalPairs,
  getConfiguredRoleSyncPairs,
  syncAllTargetGuildMembers,
  syncBidirectionalRoleStructure,
  syncRoleDefinitionsBetweenGuilds,
  syncRolePositionsBetweenGuilds,
} from './roleSync.js';
import type { RoleSyncDirection, RoleSyncScope } from './roleSync.js';

export type AdminMcpToolDefinition = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

export type AdminMcpOptions = {
  writeEnabled?: boolean;
  allowPrivilegedPermissions?: boolean;
  allowedGuildIds?: string[];
};

const PRIVILEGED_PERMISSIONS = new Set([
  'Administrator',
  'ManageGuild',
  'ManageRoles',
  'ManageWebhooks',
  'BanMembers',
  'KickMembers',
  'ModerateMembers',
  'ManageChannels',
  'ManageMessages',
  'MentionEveryone',
  'ManageEvents',
]);

const PROTECTED_LOG_DENY_FLAGS = new Set([
  'ManageMessages',
  'ManageChannels',
  'ManageThreads',
  'ManageWebhooks',
  'SendMessages',
  'SendMessagesInThreads',
  'CreatePublicThreads',
  'CreatePrivateThreads',
]);

const PERMISSION_FLAGS = PermissionsBitField.Flags as unknown as Record<string, bigint>;
const SNOWFLAKE_RE = /^\d{16,23}$/;
const DEFAULT_HQ_GUILD_ID = '1579372027435814962';

db.exec(`
CREATE TABLE IF NOT EXISTS admin_mcp_audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id TEXT,
  action TEXT NOT NULL,
  input_json TEXT NOT NULL,
  outcome_json TEXT,
  ok INTEGER NOT NULL,
  error TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_admin_mcp_audit_created
  ON admin_mcp_audit_log(created_at DESC);
`);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function asSnowflake(value: unknown, field: string): string {
  const id = String(value ?? '').trim();
  if (!SNOWFLAKE_RE.test(id)) throw new Error(`Invalid Discord snowflake for ${field}.`);
  return id;
}

function asReason(value: unknown): string {
  const text = String(value ?? '').trim();
  if (text.length < 4 || text.length > 300) {
    throw new Error('reason must be between 4 and 300 characters.');
  }
  return text;
}

function requireConfirm(args: Record<string, unknown>): void {
  if (args.confirm !== true) {
    throw new Error('Write operation requires confirm: true.');
  }
}

function asStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${field} must be an array of permission names.`);
  return value.map((item) => {
    const name = String(item ?? '').trim();
    if (!name || name.length > 64) throw new Error(`Invalid permission name in ${field}.`);
    return name;
  });
}

function toPermissionBits(names: string[], allowPrivileged: boolean): bigint {
  let bits = 0n;
  for (const name of names) {
    const flag = PERMISSION_FLAGS[name];
    if (typeof flag !== 'bigint') throw new Error(`Unknown Discord permission: ${name}`);
    if (!allowPrivileged && PRIVILEGED_PERMISSIONS.has(name)) {
      throw new Error(`Privileged permission blocked: ${name}`);
    }
    bits |= flag;
  }
  return bits;
}

function fromPermissionBits(raw: string | bigint | number): string[] {
  const bits = BigInt(raw);
  return Object.entries(PERMISSION_FLAGS)
    .filter(([, bit]) => typeof bit === 'bigint' && (bits & bit) === bit)
    .map(([name]) => name);
}

function asColorInt(value: unknown, field: string): number {
  const num = Number(value);
  if (!Number.isInteger(num) || num < 0 || num > 0xffffff) {
    throw new Error(`${field} must be an integer between 0 and 16777215 (0xFFFFFF).`);
  }
  return num;
}

type RoleColorsInput = {
  primaryColor: number;
  secondaryColor: number | null;
  tertiaryColor: number | null;
};

function parseRoleColors(
  args: Record<string, unknown>,
  guild: Guild,
): RoleColorsInput | undefined {
  if (args.colors !== undefined) {
    if (!isRecord(args.colors)) throw new Error('colors must be an object with primaryColor.');
    const primary = asColorInt(args.colors.primaryColor ?? args.colors.primary_color, 'colors.primaryColor');
    const rawSecondary = args.colors.secondaryColor ?? args.colors.secondary_color;
    const rawTertiary = args.colors.tertiaryColor ?? args.colors.tertiary_color;
    const enhanced = Boolean(guild.features?.includes?.('ENHANCED_ROLE_COLORS'));
    if (!enhanced) {
      return { primaryColor: primary, secondaryColor: null, tertiaryColor: null };
    }
    return {
      primaryColor: primary,
      secondaryColor: rawSecondary === null || rawSecondary === undefined ? null : asColorInt(rawSecondary, 'colors.secondaryColor'),
      tertiaryColor: rawTertiary === null || rawTertiary === undefined ? null : asColorInt(rawTertiary, 'colors.tertiaryColor'),
    };
  }
  if (args.color !== undefined) {
    return {
      primaryColor: asColorInt(args.color, 'color'),
      secondaryColor: null,
      tertiaryColor: null,
    };
  }
  return undefined;
}

function guildSupportsEnhancedColors(guild: Guild): boolean {
  return Boolean(guild.features?.includes?.('ENHANCED_ROLE_COLORS'));
}

function botHighestPosition(guild: Guild): number {
  const me = guild.members?.me;
  return typeof me?.roles?.highest?.position === 'number' ? me.roles.highest.position : 0;
}

async function ensureBotMember(guild: Guild): Promise<void> {
  if (!guild.members?.me && typeof guild.members?.fetchMe === 'function') {
    await guild.members.fetchMe().catch(() => null);
  }
}

function formatRole(role: Role) {
  const permissions = String(role.permissions?.bitfield ?? 0n);
  const colors = role.colors ?? { primaryColor: role.color ?? 0, secondaryColor: null, tertiaryColor: null };
  return {
    id: role.id,
    name: role.name,
    position: role.position,
    permissions,
    permissionNames: fromPermissionBits(permissions),
    color: colors.primaryColor ?? role.color ?? 0,
    colors: {
      primaryColor: colors.primaryColor ?? role.color ?? 0,
      secondaryColor: colors.secondaryColor ?? null,
      tertiaryColor: colors.tertiaryColor ?? null,
    },
    hoist: Boolean(role.hoist),
    mentionable: Boolean(role.mentionable),
    managed: Boolean(role.managed),
  };
}

function formatChannel(channel: GuildBasedChannel) {
  const rawOverwrites = 'permissionOverwrites' in channel && channel.permissionOverwrites?.cache
    ? [...channel.permissionOverwrites.cache.values()]
    : [];
  return {
    id: channel.id,
    name: channel.name,
    type: channel.type,
    position: 'rawPosition' in channel && typeof channel.rawPosition === 'number' ? channel.rawPosition : 0,
    parentId: channel.parentId ?? null,
    topic: 'topic' in channel ? (channel.topic ?? null) : null,
    nsfw: 'nsfw' in channel ? Boolean(channel.nsfw) : false,
    slowmode: 'rateLimitPerUser' in channel && typeof channel.rateLimitPerUser === 'number' ? channel.rateLimitPerUser : 0,
    overwrites: rawOverwrites.map((ow) => ({
      id: ow.id,
      type: ow.type,
      allow: String(ow.allow?.bitfield ?? 0n),
      deny: String(ow.deny?.bitfield ?? 0n),
    })),
  };
}

function formatReason(reason: string): string {
  return `Opus System Admin MCP: ${reason}`.slice(0, 512);
}

function recordAdminAudit(
  guildId: string | null,
  action: string,
  input: unknown,
  ok: boolean,
  outcome: unknown,
  error: string | null,
): void {
  try {
    db.prepare(
      'INSERT INTO admin_mcp_audit_log(guild_id,action,input_json,outcome_json,ok,error,created_at) VALUES (?,?,?,?,?,?,?)',
    ).run(
      guildId,
      action,
      JSON.stringify(input ?? {}),
      ok ? JSON.stringify(outcome ?? null) : null,
      ok ? 1 : 0,
      error,
      Date.now(),
    );
  } catch (err) {
    console.error('[admin-mcp] Failed to record audit log:', err instanceof Error ? err.message : String(err));
  }
}

export function getAdminAuditLog(limit = 50) {
  const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)));
  return db.prepare(
    'SELECT id, guild_id, action, input_json, outcome_json, ok, error, created_at FROM admin_mcp_audit_log ORDER BY id DESC LIMIT ?',
  ).all(safeLimit);
}

export function getAdminMcpAllowedGuildIds(override?: string[]): string[] {
  const configured = new Set(configuredGuildIds());
  // Ensure configured HQ is always eligible unless explicitly filtered out via env override.
  if (config.guilds?.[DEFAULT_HQ_GUILD_ID] || configured.has(DEFAULT_HQ_GUILD_ID)) {
    configured.add(DEFAULT_HQ_GUILD_ID);
  }
  const envRaw = process.env.ADMIN_MCP_ALLOWED_GUILD_IDS?.trim();
  const explicit = override ?? (envRaw ? envRaw.split(',').map((s) => s.trim()).filter(Boolean) : undefined);
  if (!explicit || !explicit.length) return [...configured];
  return explicit.filter((id) => SNOWFLAKE_RE.test(id) && configured.has(id));
}

function assertWriteAllowed(options: AdminMcpOptions): void {
  const enabled = options.writeEnabled ?? String(process.env.ADMIN_MCP_WRITE_ENABLED ?? '').trim().toLowerCase() === 'true';
  if (!enabled) {
    throw new Error('Write operations disabled. Set ADMIN_MCP_WRITE_ENABLED=true in .env to allow mutations.');
  }
}

function resolveGuild(client: Client, rawGuildId: unknown, options: AdminMcpOptions): Guild {
  const allowed = getAdminMcpAllowedGuildIds(options.allowedGuildIds);
  const guildId = rawGuildId !== undefined && rawGuildId !== null && String(rawGuildId).trim() !== ''
    ? asSnowflake(rawGuildId, 'guildId')
    : config.guildId;
  if (!allowed.includes(guildId)) {
    throw new Error(`Guild ${guildId} is not whitelisted for Admin MCP. Allowed: ${allowed.join(', ')}`);
  }
  const guild = client.guilds.cache.get(guildId);
  if (!guild) {
    throw new Error(`Guild ${guildId} is not currently loaded in the Opus System bot client.`);
  }
  return guild;
}

function trySaveRoleSnapshot(role: Role): void {
  try {
    saveRoleSnapshot(role);
  } catch {
    // Allow isolated mock contexts without initialized authority tables.
  }
}

function trySaveChannelSnapshot(channel: GuildBasedChannel, guildId: string): void {
  try {
    saveChannelSnapshot(channel, guildId);
  } catch {
    // Allow isolated mock contexts without initialized structure tables.
  }
}

const guildIdProp = {
  type: 'string',
  description: 'Target Discord guild ID (defaults to Main guild; HQ 1579372027435814962 is whitelisted).',
};

const confirmProp = {
  type: 'boolean',
  const: true,
  description: 'Must be true to execute a write operation.',
};

const reasonProp = {
  type: 'string',
  minLength: 4,
  maxLength: 300,
  description: 'Audit log reason (4-300 chars).',
};

export const ADMIN_MCP_TOOLS: AdminMcpToolDefinition[] = [
  {
    name: 'list_allowed_guilds',
    description: 'List all Discord guilds whitelisted for Opus System Admin MCP (Main and HQ).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_server_info',
    description: 'Read metadata for a whitelisted Discord guild.',
    inputSchema: { type: 'object', properties: { guildId: guildIdProp }, additionalProperties: false },
  },
  {
    name: 'list_roles',
    description: 'List all roles with positions, colors/gradients, and permission names.',
    inputSchema: { type: 'object', properties: { guildId: guildIdProp }, additionalProperties: false },
  },
  {
    name: 'list_channels',
    description: 'List categories and channels including permission overwrites.',
    inputSchema: { type: 'object', properties: { guildId: guildIdProp }, additionalProperties: false },
  },
  {
    name: 'get_server_snapshot',
    description: 'Read a complete guild, roles, and channels snapshot before edits.',
    inputSchema: { type: 'object', properties: { guildId: guildIdProp }, additionalProperties: false },
  },
  {
    name: 'audit_permissions',
    description: 'Advisory audit for Administrator roles, @everyone grants, and incomplete Muted overwrites.',
    inputSchema: { type: 'object', properties: { guildId: guildIdProp }, additionalProperties: false },
  },
  {
    name: 'get_member_permissions',
    description: 'Resolve a member effective permissions in a specific channel.',
    inputSchema: {
      type: 'object',
      properties: {
        guildId: guildIdProp,
        memberId: { type: 'string' },
        channelId: { type: 'string' },
      },
      required: ['memberId', 'channelId'],
      additionalProperties: false,
    },
  },
  {
    name: 'create_role',
    description: 'Create a Discord role (supports gradient colors with automatic fallback on guilds without ENHANCED_ROLE_COLORS).',
    inputSchema: {
      type: 'object',
      properties: {
        guildId: guildIdProp,
        name: { type: 'string', minLength: 1, maxLength: 100 },
        color: { type: 'integer', minimum: 0, maximum: 16777215 },
        colors: {
          type: 'object',
          properties: {
            primaryColor: { type: 'integer', minimum: 0, maximum: 16777215 },
            secondaryColor: { type: ['integer', 'null'], minimum: 0, maximum: 16777215 },
            tertiaryColor: { type: ['integer', 'null'], minimum: 0, maximum: 16777215 },
          },
          required: ['primaryColor'],
        },
        hoist: { type: 'boolean' },
        mentionable: { type: 'boolean' },
        permissions: { type: 'array', items: { type: 'string' } },
        position: { type: 'integer', minimum: 1 },
        reason: reasonProp,
        confirm: confirmProp,
      },
      required: ['name', 'reason', 'confirm'],
      additionalProperties: false,
    },
  },
  {
    name: 'update_role',
    description: 'Edit a non-managed role strictly below the bot highest role (supports gradient colors and validates roleBranches).',
    inputSchema: {
      type: 'object',
      properties: {
        guildId: guildIdProp,
        roleId: { type: 'string' },
        name: { type: 'string', minLength: 1, maxLength: 100 },
        color: { type: 'integer', minimum: 0, maximum: 16777215 },
        colors: {
          type: 'object',
          properties: {
            primaryColor: { type: 'integer', minimum: 0, maximum: 16777215 },
            secondaryColor: { type: ['integer', 'null'], minimum: 0, maximum: 16777215 },
            tertiaryColor: { type: ['integer', 'null'], minimum: 0, maximum: 16777215 },
          },
          required: ['primaryColor'],
        },
        hoist: { type: 'boolean' },
        mentionable: { type: 'boolean' },
        permissions: { type: 'array', items: { type: 'string' } },
        reason: reasonProp,
        confirm: confirmProp,
      },
      required: ['roleId', 'reason', 'confirm'],
      additionalProperties: false,
    },
  },
  {
    name: 'set_role_positions',
    description: 'Reorder one or more non-managed roles strictly below the bot highest role.',
    inputSchema: {
      type: 'object',
      properties: {
        guildId: guildIdProp,
        positions: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: {
              roleId: { type: 'string' },
              position: { type: 'integer', minimum: 1 },
            },
            required: ['roleId', 'position'],
            additionalProperties: false,
          },
        },
        reason: reasonProp,
        confirm: confirmProp,
      },
      required: ['positions', 'reason', 'confirm'],
      additionalProperties: false,
    },
  },
  {
    name: 'create_channel',
    description: 'Create a text, voice, or category channel and record its OSI structure snapshot.',
    inputSchema: {
      type: 'object',
      properties: {
        guildId: guildIdProp,
        name: { type: 'string', minLength: 1, maxLength: 100 },
        kind: { type: 'string', enum: ['text', 'voice', 'category'] },
        parentId: { type: ['string', 'null'] },
        topic: { type: 'string', maxLength: 1024 },
        slowmode: { type: 'integer', minimum: 0, maximum: 21600 },
        nsfw: { type: 'boolean' },
        reason: reasonProp,
        confirm: confirmProp,
      },
      required: ['name', 'kind', 'reason', 'confirm'],
      additionalProperties: false,
    },
  },
  {
    name: 'update_channel',
    description: 'Update a channel name, parent category, topic, slowmode, or nsfw flag and refresh its OSI snapshot.',
    inputSchema: {
      type: 'object',
      properties: {
        guildId: guildIdProp,
        channelId: { type: 'string' },
        name: { type: 'string', minLength: 1, maxLength: 100 },
        parentId: { type: ['string', 'null'] },
        topic: { type: 'string', maxLength: 1024 },
        slowmode: { type: 'integer', minimum: 0, maximum: 21600 },
        nsfw: { type: 'boolean' },
        reason: reasonProp,
        confirm: confirmProp,
      },
      required: ['channelId', 'reason', 'confirm'],
      additionalProperties: false,
    },
  },
  {
    name: 'set_role_channel_permissions',
    description: 'Replace allow/deny permission overwrite for one role on one channel (protects evidence log channels).',
    inputSchema: {
      type: 'object',
      properties: {
        guildId: guildIdProp,
        channelId: { type: 'string' },
        roleId: { type: 'string' },
        allow: { type: 'array', items: { type: 'string' } },
        deny: { type: 'array', items: { type: 'string' } },
        reason: reasonProp,
        confirm: confirmProp,
      },
      required: ['channelId', 'roleId', 'allow', 'deny', 'reason', 'confirm'],
      additionalProperties: false,
    },
  },
  {
    name: 'sync_roles',
    description: 'Run cross-guild role sync (members, definitions, order, or all) between Main and HQ.',
    inputSchema: {
      type: 'object',
      properties: {
        guildId: guildIdProp,
        scope: { type: 'string', enum: ['all', 'members', 'order', 'definitions'] },
        direction: { type: 'string', enum: ['auto', 'main_to_hq', 'hq_to_main'] },
        dryRun: { type: 'boolean' },
        reason: reasonProp,
        confirm: confirmProp,
      },
      required: ['reason', 'confirm'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_admin_audit',
    description: 'Read recent Admin MCP write operations from SQLite.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
      additionalProperties: false,
    },
  },
];

async function fetchRoles(guild: Guild): Promise<Role[]> {
  const fetched = typeof guild.roles.fetch === 'function' ? await guild.roles.fetch().catch(() => null) : null;
  const col = fetched ?? guild.roles.cache;
  return [...col.values()].sort((a, b) => b.position - a.position);
}

async function fetchChannels(guild: Guild): Promise<GuildBasedChannel[]> {
  const fetched = typeof guild.channels.fetch === 'function' ? await guild.channels.fetch().catch(() => null) : null;
  const col = fetched ?? guild.channels.cache;
  return [...col.values()]
    .filter((ch): ch is GuildBasedChannel => Boolean(ch))
    .sort((a, b) => {
      const pa = 'rawPosition' in a && typeof a.rawPosition === 'number' ? a.rawPosition : 0;
      const pb = 'rawPosition' in b && typeof b.rawPosition === 'number' ? b.rawPosition : 0;
      return pa - pb;
    });
}

export async function executeAdminMcpTool(
  client: Client,
  name: string,
  rawArgs: unknown,
  options: AdminMcpOptions = {},
): Promise<unknown> {
  const args = isRecord(rawArgs) ? rawArgs : {};
  const allowPrivileged = options.allowPrivilegedPermissions
    ?? String(process.env.ADMIN_MCP_ALLOW_PRIVILEGED_PERMISSIONS ?? '').trim().toLowerCase() === 'true';

  if (name === 'list_allowed_guilds') {
    const ids = getAdminMcpAllowedGuildIds(options.allowedGuildIds);
    const guilds = [];
    for (const id of ids) {
      const g = client.guilds.cache.get(id);
      if (g) await ensureBotMember(g);
      guilds.push({
        id,
        loaded: Boolean(g),
        name: g?.name ?? null,
        ownerId: g?.ownerId ?? null,
        supportsEnhancedColors: g ? guildSupportsEnhancedColors(g) : false,
        botHighestPosition: g ? botHighestPosition(g) : null,
      });
    }
    return { guilds };
  }

  if (name === 'get_admin_audit') {
    return { entries: getAdminAuditLog(Number(args.limit ?? 50)) };
  }

  const readOnly = new Set([
    'get_server_info',
    'list_roles',
    'list_channels',
    'get_server_snapshot',
    'audit_permissions',
    'get_member_permissions',
  ]);
  const isWrite = !readOnly.has(name);

  let auditGuildId: string | null = null;
  try {
    const guild = resolveGuild(client, args.guildId, options);
    auditGuildId = guild.id;
    await ensureBotMember(guild);

    if (name === 'get_server_info') {
      return {
        id: guild.id,
        name: guild.name,
        description: guild.description ?? null,
        ownerId: guild.ownerId,
        verificationLevel: guild.verificationLevel,
        features: guild.features ?? [],
        preferredLocale: guild.preferredLocale ?? null,
        supportsEnhancedColors: guildSupportsEnhancedColors(guild),
        botHighestPosition: botHighestPosition(guild),
      };
    }

    if (name === 'list_roles') {
      return (await fetchRoles(guild)).map(formatRole);
    }

    if (name === 'list_channels') {
      return (await fetchChannels(guild)).map(formatChannel);
    }

    if (name === 'get_server_snapshot') {
      const [roles, channels] = await Promise.all([fetchRoles(guild), fetchChannels(guild)]);
      return {
        guild: {
          id: guild.id,
          name: guild.name,
          ownerId: guild.ownerId,
          features: guild.features ?? [],
          supportsEnhancedColors: guildSupportsEnhancedColors(guild),
          botHighestPosition: botHighestPosition(guild),
        },
        roles: roles.map(formatRole),
        channels: channels.map(formatChannel),
      };
    }

    if (name === 'audit_permissions') {
      const [roles, channels] = await Promise.all([fetchRoles(guild), fetchChannels(guild)]);
      const findings: Array<{ severity: string; target: string; message: string }> = [];
      for (const role of roles) {
        const bits = BigInt(role.permissions?.bitfield ?? 0n);
        if (role.id !== guild.id && (bits & PermissionsBitField.Flags.Administrator) !== 0n) {
          findings.push({ severity: 'high', target: role.name, message: 'Role has Administrator permission.' });
        }
        if (role.id === guild.id && (bits & PermissionsBitField.Flags.MentionEveryone) !== 0n) {
          findings.push({ severity: 'medium', target: '@everyone', message: '@everyone can mention everyone.' });
        }
      }
      const muted = roles.filter((r) => /^(muted|mute|silenced|timeout)$/i.test(r.name));
      for (const ch of channels.filter((c) => c.type === ChannelType.GuildText)) {
        const ows = 'permissionOverwrites' in ch && ch.permissionOverwrites?.cache ? ch.permissionOverwrites.cache : null;
        const everyoneOw = ows?.get(guild.id);
        if (everyoneOw && (BigInt(everyoneOw.allow?.bitfield ?? 0n) & PermissionsBitField.Flags.SendMessages) !== 0n) {
          findings.push({ severity: 'info', target: ch.name, message: '@everyone has explicit SendMessages allow override.' });
        }
        for (const role of muted) {
          const ow = ows?.get(role.id);
          if (!ow || (BigInt(ow.deny?.bitfield ?? 0n) & PermissionsBitField.Flags.SendMessages) === 0n) {
            findings.push({ severity: 'medium', target: `${ch.name} / ${role.name}`, message: 'Missing explicit SendMessages deny for muted role.' });
          }
        }
      }
      return {
        guildId: guild.id,
        rolesScanned: roles.length,
        channelsScanned: channels.length,
        findings,
      };
    }

    if (name === 'get_member_permissions') {
      const memberId = asSnowflake(args.memberId, 'memberId');
      const channelId = asSnowflake(args.channelId, 'channelId');
      const member = await guild.members.fetch({ user: memberId, force: true, cache: true });
      const channel = (await guild.channels.fetch(channelId).catch(() => null)) ?? guild.channels.cache.get(channelId);
      if (!channel) throw new Error(`Channel ${channelId} not found in guild ${guild.id}.`);
      const perms = 'permissionsFor' in channel && typeof channel.permissionsFor === 'function'
        ? channel.permissionsFor(member)
        : null;
      const bits = perms?.bitfield ?? 0n;
      return {
        guildId: guild.id,
        memberId,
        channelId,
        owner: guild.ownerId === memberId,
        administrator: (bits & PermissionsBitField.Flags.Administrator) !== 0n,
        permissionNames: fromPermissionBits(bits),
        viewable: (bits & PermissionsBitField.Flags.ViewChannel) !== 0n,
        canSendMessages: (bits & PermissionsBitField.Flags.ViewChannel) !== 0n && (bits & PermissionsBitField.Flags.SendMessages) !== 0n,
      };
    }

    // Write operations
    if (!isWrite) throw new Error(`Unknown tool: ${name}`);
    assertWriteAllowed(options);
    requireConfirm(args);
    const reason = asReason(args.reason);
    const auditReason = formatReason(reason);

    let result: unknown;
    if (name === 'create_role') {
      const roleName = String(args.name ?? '').trim();
      if (!roleName || roleName.length > 100) throw new Error('name must be 1-100 characters.');
      const colors = parseRoleColors(args, guild);
      const permissions = args.permissions !== undefined
        ? toPermissionBits(asStringArray(args.permissions, 'permissions'), allowPrivileged)
        : 0n;
      const position = args.position !== undefined ? Number(args.position) : undefined;
      const botPos = botHighestPosition(guild);
      if (position !== undefined) {
        if (!Number.isInteger(position) || position < 1) throw new Error('position must be an integer >= 1.');
        if (botPos > 0 && position >= botPos) throw new Error(`position ${position} must be strictly below bot highest role (${botPos}).`);
      }
      const release = beginInternalRoleOp('__creating__');
      try {
        const createColors = colors
          ? {
              primaryColor: colors.primaryColor,
              ...(colors.secondaryColor !== null ? { secondaryColor: colors.secondaryColor } : {}),
              ...(colors.tertiaryColor !== null ? { tertiaryColor: colors.tertiaryColor } : {}),
            }
          : undefined;
        const created = await guild.roles.create({
          name: roleName,
          ...(createColors ? { colors: createColors } : {}),
          hoist: Boolean(args.hoist),
          mentionable: Boolean(args.mentionable),
          permissions,
          ...(position !== undefined ? { position } : {}),
          reason: auditReason,
        });
        trySaveRoleSnapshot(created);
        result = formatRole(created);
      } finally {
        release();
      }
    } else if (name === 'update_role') {
      const roleId = asSnowflake(args.roleId, 'roleId');
      if (roleId === guild.id) throw new Error('Editing @everyone is blocked.');
      await fetchRoles(guild);
      const role = guild.roles.cache.get(roleId);
      if (!role) throw new Error(`Role ${roleId} not found in guild ${guild.id}.`);
      if (role.managed) throw new Error('Integration-managed roles cannot be edited.');
      const botPos = botHighestPosition(guild);
      if (botPos > 0 && role.position >= botPos) {
        throw new Error(`Role "${role.name}" (pos ${role.position}) is at or above bot highest role (${botPos}).`);
      }
      const patch: Record<string, unknown> = { reason: auditReason };
      let hasChange = false;
      if (args.name !== undefined) {
        const nextName = String(args.name).trim();
        if (!nextName || nextName.length > 100) throw new Error('name must be 1-100 characters.');
        if (nextName !== role.name) {
          // Guard against renaming branch-tracked roles into a name rejected by validateRoleBranchConfig.
          const simulated = new Map<string, { id: string; name: string; managed: boolean }>();
          for (const r of guild.roles.cache.values()) {
            simulated.set(r.id, { id: r.id, name: r.id === role.id ? nextName : r.name, managed: Boolean(r.managed) });
          }
          try {
            validateRoleBranchConfig(simulated, getRoleBranches(guild.id), guild.id);
          } catch (err) {
            throw new Error(`Rename blocked by roleBranchPolicy: ${err instanceof Error ? err.message : String(err)}. Update src/services/roleBranchPolicy.ts aliases first.`);
          }
          patch.name = nextName;
          hasChange = true;
        }
      }
      const colors = parseRoleColors(args, guild);
      if (colors) {
        patch.colors = colors;
        hasChange = true;
      }
      if (args.hoist !== undefined) {
        patch.hoist = Boolean(args.hoist);
        hasChange = true;
      }
      if (args.mentionable !== undefined) {
        patch.mentionable = Boolean(args.mentionable);
        hasChange = true;
      }
      if (args.permissions !== undefined) {
        patch.permissions = toPermissionBits(asStringArray(args.permissions, 'permissions'), allowPrivileged);
        hasChange = true;
      }
      if (!hasChange) throw new Error('No role changes were provided.');
      const release = beginInternalRoleOp(role.id);
      try {
        const updated = await role.edit(patch as Parameters<Role['edit']>[0]);
        trySaveRoleSnapshot(updated);
        result = formatRole(updated);
      } finally {
        release();
      }
    } else if (name === 'set_role_positions') {
      if (!Array.isArray(args.positions) || !args.positions.length) {
        throw new Error('positions must be a non-empty array of { roleId, position }.');
      }
      await fetchRoles(guild);
      const botPos = botHighestPosition(guild);
      const parsed = args.positions.map((item) => {
        if (!isRecord(item)) throw new Error('Each positions entry must be an object.');
        const roleId = asSnowflake(item.roleId, 'positions[].roleId');
        const position = Number(item.position);
        if (!Number.isInteger(position) || position < 1) throw new Error('positions[].position must be an integer >= 1.');
        const role = guild.roles.cache.get(roleId);
        if (!role) throw new Error(`Role ${roleId} not found in guild ${guild.id}.`);
        if (role.id === guild.id) throw new Error('Cannot reposition @everyone.');
        if (role.managed) throw new Error(`Role "${role.name}" is managed and cannot be repositioned.`);
        if (botPos > 0 && (role.position >= botPos || position >= botPos)) {
          throw new Error(`Role "${role.name}" and target position ${position} must both stay below bot highest role (${botPos}).`);
        }
        return { role: roleId, position };
      });
      const releases = parsed.map((p) => beginInternalRoleOp(p.role));
      try {
        await guild.roles.setPositions(parsed);
        const refreshed = await fetchRoles(guild);
        for (const p of parsed) {
          const r = refreshed.find((x) => x.id === p.role);
          if (r) trySaveRoleSnapshot(r);
        }
        result = {
          guildId: guild.id,
          updated: parsed.map((p) => {
            const r = refreshed.find((x) => x.id === p.role);
            return { roleId: p.role, name: r?.name ?? p.role, position: r?.position ?? p.position };
          }),
        };
      } finally {
        for (const release of releases) release();
      }
    } else if (name === 'create_channel') {
      const chName = String(args.name ?? '').trim();
      if (!chName || chName.length > 100) throw new Error('name must be 1-100 characters.');
      const kind = String(args.kind ?? '');
      if (kind !== 'text' && kind !== 'voice' && kind !== 'category') {
        throw new Error('kind must be text, voice, or category.');
      }
      const typeMap = {
        text: ChannelType.GuildText,
        voice: ChannelType.GuildVoice,
        category: ChannelType.GuildCategory,
      } as const;
      const parentId = kind === 'category' || args.parentId === null || args.parentId === undefined
        ? undefined
        : asSnowflake(args.parentId, 'parentId');
      if (parentId) {
        const parent = (await guild.channels.fetch(parentId).catch(() => null)) ?? guild.channels.cache.get(parentId);
        if (!parent || parent.type !== ChannelType.GuildCategory) {
          throw new Error(`parentId ${parentId} must be a category in guild ${guild.id}.`);
        }
      }
      const release = beginInternalChannelOp('__creating__');
      try {
        const created = await guild.channels.create({
          name: chName,
          type: typeMap[kind],
          ...(parentId ? { parent: parentId } : {}),
          ...(kind === 'text' && typeof args.topic === 'string' ? { topic: args.topic } : {}),
          ...(kind === 'text' && args.slowmode !== undefined ? { rateLimitPerUser: Number(args.slowmode) } : {}),
          ...(kind === 'text' && args.nsfw !== undefined ? { nsfw: Boolean(args.nsfw) } : {}),
          reason: auditReason,
        });
        trySaveChannelSnapshot(created, guild.id);
        result = formatChannel(created);
      } finally {
        release();
      }
    } else if (name === 'update_channel') {
      const channelId = asSnowflake(args.channelId, 'channelId');
      const channel = (await guild.channels.fetch(channelId).catch(() => null)) ?? guild.channels.cache.get(channelId);
      if (!channel) throw new Error(`Channel ${channelId} not found in guild ${guild.id}.`);
      const patch: Record<string, unknown> = { reason: auditReason };
      let hasChange = false;
      if (args.name !== undefined) {
        patch.name = String(args.name).trim();
        hasChange = true;
      }
      if (args.parentId !== undefined) {
        if (channel.type === ChannelType.GuildCategory && args.parentId !== null) {
          throw new Error('Categories cannot have a parent.');
        }
        if (args.parentId === null) {
          patch.parent = null;
        } else {
          const parentId = asSnowflake(args.parentId, 'parentId');
          const parent = (await guild.channels.fetch(parentId).catch(() => null)) ?? guild.channels.cache.get(parentId);
          if (!parent || parent.type !== ChannelType.GuildCategory) {
            throw new Error(`parentId ${parentId} must be a category in guild ${guild.id}.`);
          }
          patch.parent = parentId;
        }
        hasChange = true;
      }
      if (args.topic !== undefined) {
        if (channel.type !== ChannelType.GuildText) throw new Error('topic only supports text channels.');
        patch.topic = String(args.topic);
        hasChange = true;
      }
      if (args.slowmode !== undefined) {
        if (channel.type !== ChannelType.GuildText) throw new Error('slowmode only supports text channels.');
        patch.rateLimitPerUser = Number(args.slowmode);
        hasChange = true;
      }
      if (args.nsfw !== undefined) {
        patch.nsfw = Boolean(args.nsfw);
        hasChange = true;
      }
      if (!hasChange) throw new Error('No channel changes were provided.');
      const release = beginInternalChannelOp(channel.id);
      try {
        const updated = await (channel as GuildBasedChannel & { edit: (data: Record<string, unknown>) => Promise<GuildBasedChannel> }).edit(patch);
        trySaveChannelSnapshot(updated, guild.id);
        result = formatChannel(updated);
      } finally {
        release();
      }
    } else if (name === 'set_role_channel_permissions') {
      const channelId = asSnowflake(args.channelId, 'channelId');
      const roleId = asSnowflake(args.roleId, 'roleId');
      const allowNames = asStringArray(args.allow, 'allow');
      const denyNames = asStringArray(args.deny, 'deny');
      const allowBits = toPermissionBits(allowNames, allowPrivileged);
      const denyBits = toPermissionBits(denyNames, true);
      if ((allowBits & denyBits) !== 0n) {
        throw new Error('A permission cannot be allowed and denied simultaneously.');
      }
      if (isProtectedLogChannel(channelId, guild.id)) {
        const violating = allowNames.filter((flag) => PROTECTED_LOG_DENY_FLAGS.has(flag));
        if (violating.length) {
          throw new Error(`Protected log channel refuses allowing: ${violating.join(', ')}.`);
        }
      }
      const channel = (await guild.channels.fetch(channelId).catch(() => null)) ?? guild.channels.cache.get(channelId);
      if (!channel || !('permissionOverwrites' in channel)) {
        throw new Error(`Channel ${channelId} does not support permission overwrites.`);
      }
      await fetchRoles(guild);
      if (!guild.roles.cache.has(roleId)) {
        throw new Error(`Role ${roleId} not found in guild ${guild.id}.`);
      }
      const patch: Record<string, boolean> = {};
      for (const flag of allowNames) patch[flag] = true;
      for (const flag of denyNames) patch[flag] = false;
      const release = beginInternalChannelOp(channel.id);
      try {
        await channel.permissionOverwrites.set(
          [
            ...[...channel.permissionOverwrites.cache.values()]
              .filter((ow) => ow.id !== roleId)
              .map((ow) => ({ id: ow.id, type: ow.type, allow: ow.allow.bitfield, deny: ow.deny.bitfield })),
            { id: roleId, type: 0, allow: allowBits, deny: denyBits },
          ],
          auditReason,
        );
        const refreshed = (await guild.channels.fetch(channelId).catch(() => channel)) ?? channel;
        trySaveChannelSnapshot(refreshed, guild.id);
        result = {
          guildId: guild.id,
          channelId,
          roleId,
          allow: allowBits.toString(),
          deny: denyBits.toString(),
          allowNames: fromPermissionBits(allowBits),
          denyNames: fromPermissionBits(denyBits),
        };
      } finally {
        release();
      }
    } else if (name === 'sync_roles') {
      const rawScope = String(args.scope ?? 'all');
      const scope: RoleSyncScope =
        rawScope === 'members' || rawScope === 'order' || rawScope === 'definitions' ? rawScope : 'all';
      const rawDirection = String(args.direction ?? 'auto');
      const direction: RoleSyncDirection =
        rawDirection === 'main_to_hq' || rawDirection === 'hq_to_main' ? rawDirection : 'auto';
      const dryRun = Boolean(args.dryRun);
      const pairs = getConfiguredRoleSyncPairs(guild.id);
      if (!pairs.length) throw new Error(`No roleSync pair configured for guild ${guild.id}.`);
      const results = [];
      for (const { sourceGuildId, targetGuildId, mode } of pairs) {
        const src = client.guilds.cache.get(sourceGuildId);
        const dst = client.guilds.cache.get(targetGuildId);
        if (!src || !dst) continue;
        const entry: Record<string, unknown> = { sourceGuildId, targetGuildId, mode, scope, direction, dryRun };
        if (scope !== 'members') {
          const wantDefs = scope === 'all' || scope === 'definitions';
          const wantOrder = scope === 'all' || scope === 'order';
          if (mode === 'bidirectional' || getBidirectionalPairs(src.id).length > 0) {
            entry.structure = await syncBidirectionalRoleStructure(src, dst, {
              direction,
              reason: auditReason,
              dryRun,
              syncDefs: wantDefs,
              syncOrder: wantOrder,
            });
          } else {
            if (wantDefs) entry.definitions = await syncRoleDefinitionsBetweenGuilds(src, dst, { reason: auditReason, dryRun });
            if (wantOrder) entry.order = await syncRolePositionsBetweenGuilds(src, dst, { reason: auditReason, dryRun });
          }
        }
        if (scope === 'all' || scope === 'members') {
          const batch = await syncAllTargetGuildMembers(src, dst, { reason: auditReason, dryRun, direction });
          entry.members = {
            scanned: batch.scanned,
            updated: batch.updated,
            unchanged: batch.unchanged,
            blocked: batch.blocked,
            failed: batch.failed,
          };
        }
        results.push(entry);
      }
      result = { results };
    } else {
      throw new Error(`Unknown tool: ${name}`);
    }

    recordAdminAudit(auditGuildId, name, args, true, result, null);
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (isWrite) {
      recordAdminAudit(auditGuildId, name, args, false, null, message.slice(0, 600));
    }
    throw err;
  }
}

export function getAdminMcpStatus(options: AdminMcpOptions = {}) {
  return {
    writeEnabled: options.writeEnabled ?? String(process.env.ADMIN_MCP_WRITE_ENABLED ?? '').trim().toLowerCase() === 'true',
    allowPrivilegedPermissions: options.allowPrivilegedPermissions
      ?? String(process.env.ADMIN_MCP_ALLOW_PRIVILEGED_PERMISSIONS ?? '').trim().toLowerCase() === 'true',
    allowedGuildIds: getAdminMcpAllowedGuildIds(options.allowedGuildIds),
    toolCount: ADMIN_MCP_TOOLS.length,
    defaultGuildId: config.guildId,
    hqGuildConfigured: Boolean(config.guilds?.[DEFAULT_HQ_GUILD_ID] || getGuildConfig(DEFAULT_HQ_GUILD_ID).guildId === DEFAULT_HQ_GUILD_ID),
  };
}
