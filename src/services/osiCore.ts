import { ActionRowBuilder, AuditLogEvent, ButtonBuilder, ChannelType, EmbedBuilder, PermissionFlagsBits } from 'discord.js';
import type { Guild, GuildAuditLogsEntry, Role } from 'discord.js';
import { config, getGuildConfig, hasSupremeAuthority } from '../config.js';
import { db } from '../db.js';
import { AuthorityDecisionStore } from './authorityDecisions.js';
import type { RoleConfiguration } from './authorityDecisions.js';

export type OsiMode = 'off' | 'monitor' | 'enforce';

export type OsiWhitelistScope = 'all' | 'roles' | 'channels' | 'members' | 'logs' | 'antinuke';

export const OSI_WHITELIST_SCOPES: OsiWhitelistScope[] = [
  'all',
  'roles',
  'channels',
  'members',
  'logs',
  'antinuke',
];

export type OsiWhitelistRecord = {
  guild_id: string;
  user_id: string;
  scopes: OsiWhitelistScope[];
  reason: string;
  added_by: string;
  expires_at: number | null;
  created_at: number;
  updated_at: number;
};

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
  CREATE TABLE IF NOT EXISTS osi_whitelisted_actors (
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    scopes_json TEXT NOT NULL,
    reason TEXT NOT NULL,
    added_by TEXT NOT NULL,
    expires_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (guild_id, user_id)
  );
  CREATE INDEX IF NOT EXISTS idx_osi_whitelist_expiry ON osi_whitelisted_actors(guild_id, expires_at);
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
    cfg.supremeAuthorityRoleId,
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

export async function isTrustedSupremeAuthority(guild: Guild, actorId: string | null | undefined): Promise<boolean> {
  if (!actorId || !getGuildConfig(guild.id).supremeAuthorityRoleId) return false;
  if (db.prepare("SELECT 1 FROM osi_quarantines WHERE guild_id=? AND user_id=? AND status='active' LIMIT 1").get(guild.id, actorId)) return false;
  const roleId = getGuildConfig(guild.id).supremeAuthorityRoleId;
  const snapshot = db.prepare('SELECT roles_json FROM authority_member_snapshots WHERE guild_id=? AND member_id=?').get(guild.id, actorId);
  if (!snapshot || !JSON.parse(String(snapshot.roles_json)).includes(roleId)) return false;
  const member = await guild.members.fetch({ user: actorId, force: true, cache: true }).catch(() => null);
  return Boolean(member && !member.user?.bot && hasSupremeAuthority(member, guild.id));
}

type OsiRoleLike = { id?: string; position?: number; managed?: boolean };
type OsiMemberLike = {
  id?: string;
  user?: { bot?: boolean } | null;
  roles?: {
    highest?: OsiRoleLike | null;
    cache?: { values?: () => Iterable<unknown> } | null;
  } | null;
};
export type OsiActorGuildLike = {
  id?: string;
  ownerId: string;
  client?: { user?: { id?: string } | null };
  members?: {
    me?: OsiMemberLike | null;
    fetchMe?: () => Promise<OsiMemberLike | null>;
    cache?: { get?: (id: string) => OsiMemberLike | undefined };
    fetch?: (opts: { user: string; force?: boolean; cache?: boolean }) => Promise<OsiMemberLike | null>;
  };
};

function asActorGuild(guild: Guild | OsiActorGuildLike): OsiActorGuildLike {
  return guild as unknown as OsiActorGuildLike;
}

function hasActiveOsiQuarantine(guildId: string | undefined, actorId: string): boolean {
  if (!guildId) return false;
  return Boolean(db.prepare("SELECT 1 FROM osi_quarantines WHERE guild_id=? AND user_id=? AND status='active' LIMIT 1").get(guildId, actorId));
}

function iterateMemberRoles(cache: unknown): OsiRoleLike[] {
  if (!cache || typeof cache !== 'object') return [];
  const valuesFn = (cache as { values?: () => Iterable<unknown> }).values;
  if (typeof valuesFn !== 'function') return [];
  const roles: OsiRoleLike[] = [];
  for (const entry of valuesFn.call(cache)) {
    if (Array.isArray(entry) && entry.length === 2 && entry[1] && typeof entry[1] === 'object') {
      roles.push(entry[1] as OsiRoleLike);
    } else if (entry && typeof entry === 'object') {
      roles.push(entry as OsiRoleLike);
    }
  }
  return roles;
}

function highestBotRolePosition(guildId: string, me: OsiMemberLike | null | undefined): number | null {
  if (!me?.roles) return null;
  let highest = typeof me.roles.highest?.position === 'number' && me.roles.highest.id !== guildId
    ? me.roles.highest.position
    : 0;
  for (const role of iterateMemberRoles(me.roles.cache)) {
    if (role.id !== guildId && typeof role.position === 'number' && role.position > highest) {
      highest = role.position;
    }
  }
  return highest > 0 ? highest : null;
}

function highestActorRolePosition(guildId: string, member: OsiMemberLike | null | undefined): number {
  if (!member || member.user?.bot || !member.roles) return 0;
  const cachedRoles = iterateMemberRoles(member.roles.cache);
  if (cachedRoles.length > 0) {
    let highest = 0;
    for (const role of cachedRoles) {
      if (role.id !== guildId && !role.managed && typeof role.position === 'number' && role.position > highest) {
        highest = role.position;
      }
    }
    return highest;
  }
  const top = member.roles.highest;
  if (top && top.id !== guildId && !top.managed && typeof top.position === 'number') {
    return top.position;
  }
  return 0;
}

export function hasCachedRoleAboveBot(guild: Guild | OsiActorGuildLike, actorId: string | null | undefined): boolean {
  const g = asActorGuild(guild);
  if (!g.id || !actorId || hasActiveOsiQuarantine(g.id, actorId)) return false;
  const botHighest = highestBotRolePosition(g.id, g.members?.me ?? null);
  if (botHighest === null) return false;
  const member = g.members?.cache?.get?.(actorId) ?? null;
  return highestActorRolePosition(g.id, member) > botHighest;
}

/**
 * Check whether an actor holds a live non-managed role strictly above the bot's highest role.
 * Never rely on stale DB snapshots alone, and never exempt actively quarantined actors.
 */
export async function isRoleAboveBotExecutor(guild: Guild | OsiActorGuildLike, actorId: string | null | undefined): Promise<boolean> {
  const g = asActorGuild(guild);
  if (!g.id || !actorId || hasActiveOsiQuarantine(g.id, actorId)) return false;
  const me = g.members?.me
    ?? (typeof g.members?.fetchMe === 'function' ? await g.members.fetchMe().catch(() => null) : null);
  const botHighest = highestBotRolePosition(g.id, me);
  if (botHighest === null) return false;
  const fetched = typeof g.members?.fetch === 'function'
    ? await g.members.fetch({ user: actorId, force: true, cache: true }).catch(() => null)
    : null;
  const member = fetched ?? g.members?.cache?.get?.(actorId) ?? null;
  return highestActorRolePosition(g.id, member) > botHighest;
}

function normalizeWhitelistScopes(scopes: Iterable<string> | null | undefined): OsiWhitelistScope[] {
  const valid = new Set<string>(OSI_WHITELIST_SCOPES);
  const picked = [...new Set(Array.from(scopes ?? [], s => String(s).trim().toLowerCase()))]
    .filter((s): s is OsiWhitelistScope => valid.has(s));
  if (!picked.length || picked.includes('all')) return ['all'];
  return picked;
}

export function parseWhitelistDurationMs(duration: string | null | undefined): number | null {
  const raw = String(duration ?? 'permanent').trim().toLowerCase();
  if (!raw || raw === 'perm' || raw === 'permanent' || raw === 'none') return null;
  const table: Record<string, number> = {
    '15m': 15 * 60_000,
    '1h': 60 * 60_000,
    '6h': 6 * 60 * 60_000,
    '24h': 24 * 60 * 60_000,
    '1d': 24 * 60 * 60_000,
    '7d': 7 * 24 * 60 * 60_000,
  };
  if (raw in table) return table[raw];
  throw new Error(`Unsupported whitelist duration: ${raw}`);
}

export function upsertOsiWhitelistActor(input: {
  guildId: string;
  userId: string;
  scopes?: OsiWhitelistScope[];
  reason: string;
  addedBy: string;
  expiresAt?: number | null;
}): OsiWhitelistRecord {
  const now = Date.now();
  const scopes = normalizeWhitelistScopes(input.scopes);
  const reason = String(input.reason ?? '').trim().slice(0, 300) || 'Owner whitelist';
  const expiresAt = typeof input.expiresAt === 'number' && Number.isFinite(input.expiresAt) ? Math.floor(input.expiresAt) : null;
  db.prepare(`
    INSERT INTO osi_whitelisted_actors(guild_id, user_id, scopes_json, reason, added_by, expires_at, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(guild_id, user_id) DO UPDATE SET
      scopes_json=excluded.scopes_json,
      reason=excluded.reason,
      added_by=excluded.added_by,
      expires_at=excluded.expires_at,
      updated_at=excluded.updated_at
  `).run(input.guildId, input.userId, JSON.stringify(scopes), reason, input.addedBy, expiresAt, now, now);
  return {
    guild_id: input.guildId,
    user_id: input.userId,
    scopes,
    reason,
    added_by: input.addedBy,
    expires_at: expiresAt,
    created_at: now,
    updated_at: now,
  };
}

export function removeOsiWhitelistActor(guildId: string, userId: string): boolean {
  const res = db.prepare('DELETE FROM osi_whitelisted_actors WHERE guild_id=? AND user_id=?').run(guildId, userId);
  return Number(res.changes ?? 0) > 0;
}

export function listOsiWhitelistActors(guildId: string, { now = Date.now(), pruneExpired = true }: { now?: number; pruneExpired?: boolean } = {}): OsiWhitelistRecord[] {
  if (pruneExpired) {
    db.prepare('DELETE FROM osi_whitelisted_actors WHERE guild_id=? AND expires_at IS NOT NULL AND expires_at <= ?').run(guildId, now);
  }
  const rows = db.prepare(
    'SELECT guild_id, user_id, scopes_json, reason, added_by, expires_at, created_at, updated_at FROM osi_whitelisted_actors WHERE guild_id=? AND (expires_at IS NULL OR expires_at > ?) ORDER BY updated_at DESC'
  ).all(guildId, now);
  return rows.map(row => {
    let scopes: OsiWhitelistScope[] = ['all'];
    try {
      scopes = normalizeWhitelistScopes(JSON.parse(String(row.scopes_json)));
    } catch {
      scopes = ['all'];
    }
    return {
      guild_id: String(row.guild_id),
      user_id: String(row.user_id),
      scopes,
      reason: String(row.reason),
      added_by: String(row.added_by),
      expires_at: row.expires_at === null || row.expires_at === undefined ? null : Number(row.expires_at),
      created_at: Number(row.created_at),
      updated_at: Number(row.updated_at),
    };
  });
}

export function isOsiWhitelistedActor(
  guildId: string | undefined,
  actorId: string | null | undefined,
  scope: OsiWhitelistScope = 'all',
  now: number = Date.now()
): boolean {
  if (!guildId || !actorId) return false;
  // Quarantined actors can never bypass OSI through static or dynamic whitelists.
  if (hasActiveOsiQuarantine(guildId, actorId)) return false;
  if ((getGuildConfig(guildId).osi?.exemptExecutorIds ?? []).includes(actorId)) return true;
  const row = db.prepare(
    'SELECT scopes_json, expires_at FROM osi_whitelisted_actors WHERE guild_id=? AND user_id=?'
  ).get(guildId, actorId);
  if (!row) return false;
  if (row.expires_at !== null && row.expires_at !== undefined && Number(row.expires_at) <= now) {
    db.prepare('DELETE FROM osi_whitelisted_actors WHERE guild_id=? AND user_id=?').run(guildId, actorId);
    return false;
  }
  let scopes: OsiWhitelistScope[] = ['all'];
  try {
    scopes = normalizeWhitelistScopes(JSON.parse(String(row.scopes_json)));
  } catch {
    scopes = ['all'];
  }
  return scopes.includes('all') || scopes.includes(scope);
}

export function isOsiExemptExecutor(
  guild: Guild | OsiActorGuildLike,
  actorId: string | null | undefined,
  clientId?: string | null,
  scope: OsiWhitelistScope = 'all'
): boolean {
  const g = asActorGuild(guild);
  if (!actorId) return false;
  const selfId = clientId ?? g.client?.user?.id ?? null;
  if (actorId === g.ownerId || (selfId && actorId === selfId)) return true;
  if (isOsiWhitelistedActor(g.id, actorId, scope)) return true;
  return hasCachedRoleAboveBot(g, actorId);
}

/**
 * Async exemption check resolving live Discord role hierarchy (roles strictly above bot's highest role)
 * alongside owner, self-bot, static exemptExecutorIds, and dynamic scoped/timed whitelist entries.
 */
export async function isOsiExemptActor(
  guild: Guild | OsiActorGuildLike,
  actorId: string | null | undefined,
  clientId?: string | null,
  options?: { includeOwner?: boolean; scope?: OsiWhitelistScope }
): Promise<boolean> {
  const g = asActorGuild(guild);
  if (!actorId) return false;
  const includeOwner = options?.includeOwner ?? true;
  const scope = options?.scope ?? 'all';
  const selfId = clientId ?? g.client?.user?.id ?? null;
  if (selfId && actorId === selfId) return true;
  if (includeOwner && actorId === g.ownerId) return true;
  if (isOsiWhitelistedActor(g.id, actorId, scope)) return true;
  return isRoleAboveBotExecutor(g, actorId);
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
