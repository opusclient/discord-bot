import { ActionRowBuilder, AuditLogEvent, ButtonBuilder, ChannelType, EmbedBuilder, PermissionFlagsBits } from 'discord.js';
import type { Guild, GuildAuditLogsEntry, Role } from 'discord.js';
import { config, getGuildConfig } from '../config.js';
import { db } from '../db.js';
import { AuthorityDecisionStore } from './authorityDecisions.js';
import type { RoleConfiguration } from './authorityDecisions.js';

export type OsiMode = 'off' | 'monitor' | 'enforce';

export const SECURITY_ALERT_CHANNEL_NAME = 'security-alerts';

export const DANGEROUS_ROLE_PERMISSION_NAMES: Array<keyof typeof PermissionFlagsBits> = [
  'Administrator',
  'ManageGuild',
  'ManageRoles',
  'ManageChannels',
  'BanMembers',
  'KickMembers',
  'ManageWebhooks',
  'ManageNicknames',
  'ModerateMembers',
  'MentionEveryone',
];

export const DANGEROUS_OVERWRITE_FLAG_NAMES: Array<keyof typeof PermissionFlagsBits> = [
  'Administrator',
  'ManageGuild',
  'ManageRoles',
  'ManageChannels',
  'BanMembers',
  'KickMembers',
  'ManageWebhooks',
  'MentionEveryone',
  'ManageMessages',
  'ManageThreads',
  'ModerateMembers',
];

db.exec(`
  CREATE TABLE IF NOT EXISTS authority_member_snapshots (
    guild_id TEXT NOT NULL,
    member_id TEXT NOT NULL,
    roles_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (guild_id, member_id)
  );
  CREATE TABLE IF NOT EXISTS authority_member_intents (
    id TEXT PRIMARY KEY,
    guild_id TEXT NOT NULL,
    member_id TEXT NOT NULL,
    actor_id TEXT,
    before_json TEXT NOT NULL,
    after_json TEXT NOT NULL,
    reason TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_authority_intents_member ON authority_member_intents(guild_id, member_id, created_at);
  CREATE TABLE IF NOT EXISTS authority_member_departures (
    guild_id TEXT NOT NULL,
    member_id TEXT NOT NULL,
    roles_json TEXT NOT NULL,
    departed_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_authority_member_departures ON authority_member_departures(guild_id, member_id, departed_at);
  CREATE TABLE IF NOT EXISTS authority_baseline_epochs (
    guild_id TEXT NOT NULL,
    epoch_key TEXT NOT NULL,
    accepted_at INTEGER NOT NULL,
    members INTEGER NOT NULL,
    roles INTEGER NOT NULL,
    incidents INTEGER NOT NULL,
    PRIMARY KEY (guild_id, epoch_key)
  );
  CREATE TABLE IF NOT EXISTS authority_role_snapshots (
    guild_id TEXT NOT NULL,
    role_id TEXT NOT NULL,
    definition_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (guild_id, role_id)
  );
  CREATE TABLE IF NOT EXISTS osi_quarantines (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    executor_id TEXT,
    incident_id INTEGER,
    bucket TEXT NOT NULL,
    trigger_reason TEXT NOT NULL,
    stripped_roles_json TEXT NOT NULL,
    before_roles_json TEXT NOT NULL,
    after_roles_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    outcome TEXT NOT NULL,
    resolved_by TEXT,
    resolution_note TEXT,
    resolved_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_osi_quarantines_active ON osi_quarantines(guild_id, user_id, status);
  CREATE TABLE IF NOT EXISTS osi_channel_snapshots (
    guild_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    name TEXT NOT NULL,
    type INTEGER NOT NULL,
    parent_id TEXT,
    position INTEGER NOT NULL,
    topic TEXT,
    nsfw INTEGER NOT NULL DEFAULT 0,
    bitrate INTEGER,
    user_limit INTEGER,
    rate_limit_per_user INTEGER NOT NULL DEFAULT 0,
    overwrites_json TEXT NOT NULL,
    deleted_at INTEGER,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (guild_id, channel_id)
  );
  CREATE TABLE IF NOT EXISTS osi_channel_id_map (
    guild_id TEXT NOT NULL,
    old_id TEXT NOT NULL,
    new_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (guild_id, old_id)
  );
  CREATE TABLE IF NOT EXISTS osi_security_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    category TEXT NOT NULL,
    bucket TEXT NOT NULL,
    actor_id TEXT,
    target_id TEXT,
    severity INTEGER NOT NULL DEFAULT 3,
    action_taken TEXT NOT NULL,
    details_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_osi_events_guild_time ON osi_security_events(guild_id, created_at DESC);
`);

export const store = new AuthorityDecisionStore(db);
export const readyGuilds = new Set<string>();
const alertChannelIds = new Map<string, string | null>();

const internalMembers = new Map<string, number>();
const internalChannels = new Map<string, number>();
const internalRoles = new Map<string, number>();

function incrementLock(map: Map<string, number>, key: string): () => void {
  map.set(key, (map.get(key) ?? 0) + 1);
  return () => {
    const remaining = (map.get(key) ?? 1) - 1;
    if (remaining <= 0) map.delete(key);
    else map.set(key, remaining);
  };
}

export const beginInternalMemberOp = (guildId: string, memberId: string) =>
  incrementLock(internalMembers, `${guildId}:${memberId}`);
export const isInternalMemberOp = (guildId: string, memberId: string) =>
  (internalMembers.get(`${guildId}:${memberId}`) ?? 0) > 0;

export const beginInternalChannelOp = (channelId: string) =>
  incrementLock(internalChannels, channelId);
export const isInternalChannelOp = (channelId: string) =>
  (internalChannels.get(channelId) ?? 0) > 0;

export const beginInternalRoleOp = (roleId: string) =>
  incrementLock(internalRoles, roleId);
export const isInternalRoleOp = (roleId: string) =>
  (internalRoles.get(roleId) ?? 0) > 0;

export function osiMode(): OsiMode {
  const raw = String(process.env.OPUS_SECURITY_MODE ?? process.env.OPUS_AUTHORITY_MODE ?? '').trim().toLowerCase();
  if (['off', 'disabled', 'false', '0'].includes(raw)) return 'off';
  return raw === 'enforce' ? 'enforce' : 'monitor';
}

export const cleanRoleIds = (values: Iterable<string> | null | undefined): string[] =>
  [...new Set(Array.from(values ?? [], String))].sort();

export const sameRoleIdSet = (a: string[], b: string[]): boolean =>
  JSON.stringify(cleanRoleIds(a)) === JSON.stringify(cleanRoleIds(b));

export const safeOsiText = (value: unknown, size = 120): string =>
  String(value ?? '').slice(0, size).replaceAll('\\', '\\\\').replaceAll('`', '\\`');

export function protectedRoleIds(guildId?: string | null): Set<string> {
  const cfg = getGuildConfig(guildId);
  return new Set([
    ...(cfg.roleBranches?.staff ?? []),
    ...(cfg.roleBranches?.development ?? []),
    ...(cfg.roleBranches?.specialties ?? []),
    cfg.staffManagementRoleId,
    cfg.developmentManagementRoleId,
    cfg.developmentAccessRoleId,
    cfg.staffPingRoleId,
    cfg.botRoleId,
    ...(cfg.protectedRoleIds ?? []),
  ].filter(Boolean));
}

export function getDangerousPermissionNames(
  permissions: string | bigint | null | undefined,
  flagNames: Array<keyof typeof PermissionFlagsBits> = DANGEROUS_ROLE_PERMISSION_NAMES
): string[] {
  let bits = 0n;
  try {
    bits = typeof permissions === 'bigint' ? permissions : BigInt(permissions ?? 0);
  } catch {
    return [];
  }
  return flagNames.filter(name => (bits & (PermissionFlagsBits[name] ?? 0n)) !== 0n);
}

export function isOsiExemptExecutor(
  guild: { id?: string; ownerId: string; client?: { user?: { id?: string } | null } },
  actorId: string | null | undefined,
  clientId?: string | null
): boolean {
  if (!actorId) return false;
  const selfId = clientId ?? guild.client?.user?.id ?? null;
  if (actorId === guild.ownerId || (selfId && actorId === selfId)) return true;
  return (getGuildConfig(guild.id).osi?.exemptExecutorIds ?? []).includes(actorId);
}

export function isTrustedBotId(guild: { id?: string; client?: { user?: { id?: string } | null } }, botId: string | null | undefined): boolean {
  if (!botId) return false;
  const selfId = guild.client?.user?.id ?? null;
  if (selfId && botId === selfId) return true;
  return (getGuildConfig(guild.id).osi?.trustedBotIds ?? []).includes(botId);
}

export function serializeRoleDefinition(role: Pick<Role, 'name' | 'permissions' | 'color' | 'hoist' | 'mentionable' | 'position' | 'managed'>): RoleConfiguration {
  return {
    name: role.name,
    permissions: role.permissions.bitfield.toString(),
    color: role.color,
    hoist: Boolean(role.hoist),
    mentionable: Boolean(role.mentionable),
    position: role.position,
    managed: Boolean(role.managed),
  };
}

export async function fetchAuditActor(
  guild: Guild,
  action: AuditLogEvent,
  targetId: string,
  {
    windowMs = 15000,
    match,
  }: { windowMs?: number; match?: (entry: GuildAuditLogsEntry) => boolean } = {}
): Promise<{ actorId: string | null; auditId: string | null; entry: GuildAuditLogsEntry | null }> {
  const audit = await guild.fetchAuditLogs({ type: action, limit: 15 }).catch(() => null);
  if (!audit?.entries?.values) return { actorId: null, auditId: null, entry: null };
  const now = Date.now();
  const entry = [...audit.entries.values()].find(item => {
    if (item.targetId !== targetId) return false;
    if (Math.abs(Number(item.createdTimestamp) - now) >= windowMs) return false;
    return match ? match(item) : true;
  }) ?? null;
  return {
    actorId: entry?.executorId ?? null,
    auditId: entry?.id ?? null,
    entry,
  };
}

export function recordOsiEvent(input: {
  guildId: string;
  category: string;
  bucket: string;
  actorId?: string | null;
  targetId?: string | null;
  severity?: number;
  actionTaken: string;
  details?: Record<string, unknown>;
}): number {
  const now = Date.now();
  const res = db.prepare(
    'INSERT INTO osi_security_events(guild_id,category,bucket,actor_id,target_id,severity,action_taken,details_json,created_at) VALUES (?,?,?,?,?,?,?,?,?)'
  ).run(
    input.guildId,
    input.category,
    input.bucket,
    input.actorId ?? null,
    input.targetId ?? null,
    input.severity ?? 3,
    input.actionTaken,
    JSON.stringify(input.details ?? {}),
    now
  );
  return Number(res.lastInsertRowid);
}

export function getAlertChannelId(guildId: string = config.guildId): string | null {
  return alertChannelIds.get(guildId) ?? null;
}

export function setAlertChannelId(id: string | null, guildId: string = config.guildId): void {
  if (id === null) alertChannelIds.delete(guildId);
  else alertChannelIds.set(guildId, id);
}

export async function ensureSecurityAlertChannel(guild: Guild) {
  const existing = guild.channels.cache.find(
    channel => channel.name === SECURITY_ALERT_CHANNEL_NAME && channel.type === ChannelType.GuildText
  );
  if (existing) {
    setAlertChannelId(existing.id, guild.id);
    return existing;
  }
  const cfg = getGuildConfig(guild.id);
  const anchor = cfg.auditLogChannelId
    ? await guild.channels.fetch(cfg.auditLogChannelId).catch(() => null)
    : null;
  const overwrites = [
    { id: guild.roles.everyone?.id ?? guild.id, deny: [PermissionFlagsBits.ViewChannel] },
    ...(cfg.roleBranches.founder ? [{ id: cfg.roleBranches.founder, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory] }] : []),
    ...(cfg.roleBranches.manager ? [{ id: cfg.roleBranches.manager, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory] }] : []),
  ];
  const channel = await guild.channels.create({
    name: SECURITY_ALERT_CHANNEL_NAME,
    type: ChannelType.GuildText,
    parent: anchor?.parentId ?? undefined,
    permissionOverwrites: overwrites,
    reason: 'Opus Security Integrity: dedicated security review channel',
  });
  setAlertChannelId(channel.id, guild.id);
  return channel;
}

export async function sendSecurityAlertEmbed(
  guild: Guild,
  {
    title,
    level = 3,
    description,
    components = [],
  }: {
    title: string;
    level?: number;
    description: string;
    components?: Array<ActionRowBuilder<ButtonBuilder>>;
  }
): Promise<boolean> {
  const cachedId = getAlertChannelId(guild.id);
  let channel = cachedId ? guild.channels.cache.get(cachedId) ?? null : null;
  if (!channel && guild.channels.cache?.find) {
    channel = guild.channels.cache.find(c => c.name === SECURITY_ALERT_CHANNEL_NAME && c.type === ChannelType.GuildText) ?? null;
    if (channel) setAlertChannelId(channel.id, guild.id);
  }
  if (!channel?.isTextBased?.()) return false;
  const embed = new EmbedBuilder()
    .setColor(level >= 3 ? 0xdc3545 : 0xf0ad4e)
    .setTitle(title)
    .setDescription(safeOsiText(description, 1900))
    .setTimestamp();
  await channel.send({
    embeds: [embed],
    components,
    allowedMentions: { parse: [] },
  }).catch(error => console.error('[OSI] Alert send failed:', error instanceof Error ? error.message : String(error)));
  return true;
}
