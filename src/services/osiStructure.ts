import { AuditLogEvent, ChannelType } from 'discord.js';
import type { Client, Guild, GuildBasedChannel, GuildChannel, OverwriteType } from 'discord.js';
import { getGuildConfig, isConfiguredGuildId, updateFileConfig } from '../config.js';
import { db, getTicketByChannel, getVoiceRowByChannel } from '../db.js';
import { isProtectedLogChannel } from './logIntegrity.js';
import { quarantineExecutor } from './osiAntiNuke.js';
import {
  beginInternalChannelOp,
  DANGEROUS_OVERWRITE_FLAG_NAMES,
  fetchAuditActor,
  getDangerousPermissionNames,
  isInternalChannelOp,
  isOsiExemptActor,
  osiMode,
  recordOsiEvent,
  safeOsiText,
  SECURITY_ALERT_CHANNEL_NAME,
  sendSecurityAlertEmbed,
} from './osiCore.js';

export type ChannelOverwriteSnapshot = {
  id: string;
  type: OverwriteType;
  allow: string;
  deny: string;
};

export type ChannelSnapshotRow = {
  guild_id: string;
  channel_id: string;
  name: string;
  type: number;
  parent_id: string | null;
  position: number;
  topic: string | null;
  nsfw: number;
  bitrate: number | null;
  user_limit: number | null;
  rate_limit_per_user: number;
  overwrites_json: string;
  deleted_at: number | null;
  updated_at: number;
};

const SUPPORTED_CHANNEL_TYPES = new Set<number>([
  ChannelType.GuildCategory,
  ChannelType.GuildText,
  ChannelType.GuildVoice,
  ChannelType.GuildAnnouncement,
  ChannelType.GuildStageVoice,
  ChannelType.GuildForum,
  ChannelType.GuildMedia,
]);

const recoveryLocks = new Set<string>();

function isPersistentSnapshotCandidate(guildId: string, channel: { id: string; type?: number; name?: string }): boolean {
  if (!channel || !channel.id || channel.id === guildId) return false;
  if (typeof channel.type === 'number' && !SUPPORTED_CHANNEL_TYPES.has(channel.type)) return false;
  if (isProtectedLogChannel(channel.id)) return false;
  if (getTicketByChannel(guildId, channel.id)) return false;
  if (getVoiceRowByChannel(guildId, channel.id)) return false;
  return true;
}

export function serializeOverwrites(channel: GuildChannel | GuildBasedChannel | null | undefined): ChannelOverwriteSnapshot[] {
  if (!channel || !('permissionOverwrites' in channel) || !channel.permissionOverwrites?.cache) return [];
  return [...channel.permissionOverwrites.cache.values()]
    .map(ow => ({
      id: ow.id,
      type: ow.type,
      allow: (ow.allow?.bitfield ?? 0n).toString(),
      deny: (ow.deny?.bitfield ?? 0n).toString(),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

export function saveChannelSnapshot(channel: GuildChannel | GuildBasedChannel, guildId: string = channel.guild.id): ChannelSnapshotRow | null {
  if (!isPersistentSnapshotCandidate(guildId, channel)) return null;
  const now = Date.now();
  const topic = 'topic' in channel ? (channel.topic ?? null) : null;
  const nsfw = 'nsfw' in channel && channel.nsfw ? 1 : 0;
  const bitrate = 'bitrate' in channel && typeof channel.bitrate === 'number' ? channel.bitrate : null;
  const userLimit = 'userLimit' in channel && typeof channel.userLimit === 'number' ? channel.userLimit : null;
  const rateLimit = 'rateLimitPerUser' in channel && typeof channel.rateLimitPerUser === 'number' ? channel.rateLimitPerUser : 0;
  const position = 'rawPosition' in channel && typeof channel.rawPosition === 'number'
    ? channel.rawPosition
    : ('position' in channel && typeof channel.position === 'number' ? channel.position : 0);
  const overwrites = JSON.stringify(serializeOverwrites(channel));

  db.prepare(`
    INSERT INTO osi_channel_snapshots(
      guild_id, channel_id, name, type, parent_id, position, topic, nsfw, bitrate, user_limit, rate_limit_per_user, overwrites_json, deleted_at, updated_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,NULL,?)
    ON CONFLICT(guild_id, channel_id) DO UPDATE SET
      name=excluded.name,
      type=excluded.type,
      parent_id=excluded.parent_id,
      position=excluded.position,
      topic=excluded.topic,
      nsfw=excluded.nsfw,
      bitrate=excluded.bitrate,
      user_limit=excluded.user_limit,
      rate_limit_per_user=excluded.rate_limit_per_user,
      overwrites_json=excluded.overwrites_json,
      deleted_at=NULL,
      updated_at=excluded.updated_at
  `).run(
    guildId,
    channel.id,
    channel.name,
    channel.type,
    channel.parentId ?? null,
    position,
    topic,
    nsfw,
    bitrate,
    userLimit,
    rateLimit,
    overwrites,
    now
  );
  return getChannelSnapshot(guildId, channel.id);
}

export function getChannelSnapshot(guildId: string, channelId: string): ChannelSnapshotRow | null {
  const row = db.prepare('SELECT * FROM osi_channel_snapshots WHERE guild_id = ? AND channel_id = ?')
    .get(guildId, channelId) as unknown as ChannelSnapshotRow | undefined;
  return row ?? null;
}

export function listAliveChannelSnapshots(guildId: string): ChannelSnapshotRow[] {
  return db.prepare('SELECT * FROM osi_channel_snapshots WHERE guild_id = ? AND deleted_at IS NULL ORDER BY type = 4 DESC, position ASC')
    .all(guildId) as unknown as ChannelSnapshotRow[];
}

export function markChannelSnapshotDeleted(guildId: string, channelId: string): void {
  db.prepare('UPDATE osi_channel_snapshots SET deleted_at = ?, updated_at = ? WHERE guild_id = ? AND channel_id = ?')
    .run(Date.now(), Date.now(), guildId, channelId);
}

function resolveMappedParentId(guildId: string, parentId: string | null): string | null {
  if (!parentId) return null;
  const row = db.prepare('SELECT new_id FROM osi_channel_id_map WHERE guild_id = ? AND old_id = ?')
    .get(guildId, parentId) as unknown as { new_id: string } | undefined;
  return row?.new_id ?? parentId;
}

function syncConfigChannelRemap(oldId: string, newId: string, guildId?: string | null): void {
  if (!oldId || !newId || oldId === newId) return;
  const cfg = getGuildConfig(guildId);
  const patch: Parameters<typeof updateFileConfig>[0] = {};
  if (cfg.mutedBotCmdsChannelId === oldId) patch.mutedBotCmdsChannelId = newId;
  if (cfg.botStatusChannelId === oldId) patch.botStatusChannelId = newId;
  if (cfg.serverStatsChannelId === oldId) patch.serverStatsChannelId = newId;
  if (cfg.webStatus?.channelId === oldId) patch.webStatus = { ...cfg.webStatus, channelId: newId };
  if (cfg.teamUpdates?.channelId === oldId) patch.teamUpdates = { ...cfg.teamUpdates, channelId: newId };
  if (cfg.onboarding?.waitingChannelId === oldId) patch.onboarding = { ...cfg.onboarding, waitingChannelId: newId };
  if (cfg.serverStatsVoiceChannelId === oldId) patch.serverStatsVoiceChannelId = newId;
  if (cfg.welcome?.channelId === oldId) patch.welcome = { ...cfg.welcome, channelId: newId };
  if (cfg.boosts?.channelId === oldId) patch.boosts = { channelId: newId };
  if (cfg.email?.logChannelId === oldId) patch.email = { logChannelId: newId };
  if (cfg.verify?.channelId === oldId) patch.verify = { channelId: newId };
  if (cfg.selfRoles?.channelId === oldId) patch.selfRoles = { channelId: newId };
  if (cfg.createVoice?.lobbyChannelId === oldId) patch.createVoice = { lobbyChannelId: newId };
  if (cfg.doNotType?.channelId === oldId) patch.doNotType = { ...cfg.doNotType, channelId: newId };
  if (cfg.overlay?.eventChannelId === oldId) patch.overlay = { ...cfg.overlay, eventChannelId: newId };

  if (Array.isArray(cfg.muteInternalCategoryIds) && cfg.muteInternalCategoryIds.includes(oldId)) {
    patch.muteInternalCategoryIds = cfg.muteInternalCategoryIds.map(id => (id === oldId ? newId : id));
  }

  if (cfg.tickets) {
    const ticketPatch: Record<string, unknown> = {};
    if (cfg.tickets.panelChannelId === oldId) ticketPatch.panelChannelId = newId;
    if (cfg.tickets.generalCategoryId === oldId) ticketPatch.generalCategoryId = newId;
    if (cfg.tickets.applicationCategoryId === oldId) ticketPatch.applicationCategoryId = newId;
    if (cfg.tickets.archiveCategoryId === oldId) ticketPatch.archiveCategoryId = newId;
    const typeEntries = Object.entries(cfg.tickets.typeCategoryIds ?? {});
    if (typeEntries.some(([, id]) => id === oldId)) {
      ticketPatch.typeCategoryIds = Object.fromEntries(typeEntries.map(([k, id]) => [k, id === oldId ? newId : id]));
    }
    if (Object.keys(ticketPatch).length) {
      patch.tickets = ticketPatch as NonNullable<typeof patch.tickets>;
    }
  }

  if (Object.keys(patch).length) {
    updateFileConfig(patch, guildId);
  }
}

async function recreateChannelFromSnapshot(guild: Guild, snap: ChannelSnapshotRow): Promise<GuildChannel | null> {
  const overwrites = (JSON.parse(snap.overwrites_json || '[]') as ChannelOverwriteSnapshot[])
    .filter(ow => ow.id === guild.id || guild.roles.cache.has(ow.id) || guild.members.cache.has(ow.id))
    .map(ow => ({
      id: ow.id,
      type: ow.type,
      allow: BigInt(ow.allow),
      deny: BigInt(ow.deny),
    }));

  const mappedParent = resolveMappedParentId(guild.id, snap.parent_id);
  const parentValid = mappedParent && (guild.channels.cache.get(mappedParent)?.type === ChannelType.GuildCategory)
    ? mappedParent
    : undefined;

  const createPayload = {
    name: snap.name,
    type: snap.type as ChannelType.GuildText,
    ...(parentValid && snap.type !== ChannelType.GuildCategory ? { parent: parentValid } : {}),
    position: snap.position,
    ...(snap.topic ? { topic: snap.topic } : {}),
    ...(snap.nsfw ? { nsfw: true } : {}),
    ...(snap.rate_limit_per_user ? { rateLimitPerUser: snap.rate_limit_per_user } : {}),
    ...(snap.bitrate ? { bitrate: snap.bitrate } : {}),
    ...(snap.user_limit ? { userLimit: snap.user_limit } : {}),
    permissionOverwrites: overwrites,
    reason: `OSI Structure Recovery: recreate deleted channel (${snap.channel_id})`,
  };

  const release = beginInternalChannelOp('__creating__');
  try {
    const replacement = await guild.channels.create(createPayload) as unknown as GuildChannel;
    const lockNew = beginInternalChannelOp(replacement.id);
    try {
      markChannelSnapshotDeleted(guild.id, snap.channel_id);
      saveChannelSnapshot(replacement, guild.id);
      db.prepare(
        'INSERT INTO osi_channel_id_map(guild_id,old_id,new_id,kind,updated_at) VALUES (?,?,?,?,?) ON CONFLICT(guild_id,old_id) DO UPDATE SET new_id=excluded.new_id,updated_at=excluded.updated_at'
      ).run(guild.id, snap.channel_id, replacement.id, snap.type === ChannelType.GuildCategory ? 'category' : 'channel', Date.now());
      syncConfigChannelRemap(snap.channel_id, replacement.id, guild.id);

      if (snap.type === ChannelType.GuildCategory) {
        db.prepare('UPDATE osi_channel_snapshots SET parent_id = ? WHERE guild_id = ? AND parent_id = ?')
          .run(replacement.id, guild.id, snap.channel_id);
        const childSnaps = db.prepare('SELECT channel_id FROM osi_channel_snapshots WHERE guild_id = ? AND parent_id = ? AND deleted_at IS NULL')
          .all(guild.id, replacement.id) as unknown as Array<{ channel_id: string }>;
        for (const childRow of childSnaps) {
          const liveChild = guild.channels.cache.get(childRow.channel_id);
          if (liveChild && 'setParent' in liveChild && !liveChild.parentId) {
            const releaseChild = beginInternalChannelOp(liveChild.id);
            try {
              await liveChild.setParent(replacement.id, { lockPermissions: false, reason: 'OSI: re-link channel to recreated category' }).catch(() => {});
            } finally {
              releaseChild();
            }
          }
        }
      }
      return replacement;
    } finally {
      lockNew();
    }
  } finally {
    release();
  }
}

export async function handleOsiChannelCreate(channel: GuildBasedChannel): Promise<void> {
  if (!channel?.guild || !isConfiguredGuildId(channel.guild.id)) return;
  if (osiMode() === 'off' || isInternalChannelOp(channel.id) || isInternalChannelOp('__creating__')) return;
  if (!isPersistentSnapshotCandidate(channel.guild.id, channel)) return;

  const audit = await fetchAuditActor(channel.guild, AuditLogEvent.ChannelCreate, channel.id, { windowMs: 15000 });
  if (await isOsiExemptActor(channel.guild, audit.actorId, channel.guild.client?.user?.id, { scope: 'channels' })) {
    saveChannelSnapshot(channel, channel.guild.id);
  }
}

export async function handleOsiChannelDelete(
  channel: GuildBasedChannel | { id: string; name: string; type?: number; parentId?: string | null; guild: Guild },
  client: Client
): Promise<boolean> {
  const guild = channel?.guild;
  if (!guild || !isConfiguredGuildId(guild.id)) return false;
  if (osiMode() === 'off' || isInternalChannelOp(channel.id)) return false;
  if (!isPersistentSnapshotCandidate(guild.id, channel)) return false;
  if (recoveryLocks.has(channel.id)) return true;

  recoveryLocks.add(channel.id);
  try {
    const snap = getChannelSnapshot(guild.id, channel.id) ?? (
      'permissionOverwrites' in channel
        ? saveChannelSnapshot(channel, guild.id)
        : null
    );
    const audit = await fetchAuditActor(guild, AuditLogEvent.ChannelDelete, channel.id, { windowMs: 15000 });
    if (await isOsiExemptActor(guild, audit.actorId, client.user?.id, { scope: 'channels' })) {
      markChannelSnapshotDeleted(guild.id, channel.id);
      return true;
    }

    const mode = osiMode();
    const cfg = getGuildConfig(guild.id);
    if (mode !== 'enforce' || cfg.osi?.autoRecoverChannels === false || !snap) {
      recordOsiEvent({
        guildId: guild.id,
        category: 'structure',
        bucket: 'channelDelete',
        actorId: audit.actorId,
        targetId: channel.id,
        severity: 3,
        actionTaken: snap ? 'alert_only' : 'missing_snapshot',
        details: { name: channel.name },
      });
      await sendSecurityAlertEmbed(guild, {
        title: 'OPUS SECURITY INTEGRITY  ·  CHANNEL DELETED',
        level: 3,
        description: [
          `**Channel:** \`${safeOsiText(channel.name, 80)}\` (\`${channel.id}\`)`,
          `**Actor:** ${audit.actorId ? `<@${audit.actorId}> (\`${audit.actorId}\`)` : 'Unverified'}`,
          `**Status:** ${mode === 'enforce' ? 'Missing snapshot' : `\`${mode}\` mode (no auto-recreate)`}`,
        ].join('\n'),
      });
      return true;
    }

    const replacement = await recreateChannelFromSnapshot(guild, snap).catch(error => {
      console.error('[OSI] Channel recreate failed:', channel.id, error instanceof Error ? error.message : String(error));
      return null;
    });
    recordOsiEvent({
      guildId: guild.id,
      category: 'structure',
      bucket: 'channelDelete',
      actorId: audit.actorId,
      targetId: channel.id,
      severity: 3,
      actionTaken: replacement ? 'recreated' : 'recreate_failed',
      details: { name: snap.name, replacementId: replacement?.id ?? null },
    });
    await sendSecurityAlertEmbed(guild, {
      title: replacement ? 'OPUS SECURITY INTEGRITY  ·  CHANNEL RECOVERED' : 'OPUS SECURITY INTEGRITY  ·  CHANNEL RECOVERY FAILED',
      level: 3,
      description: [
        `**Original Channel:** \`${safeOsiText(snap.name, 80)}\` (\`${snap.channel_id}\`)`,
        replacement ? `**Recreated:** <#${replacement.id}> (\`${replacement.id}\`)` : '**Recreated:** Failed',
        `**Actor:** ${audit.actorId ? `<@${audit.actorId}> (\`${audit.actorId}\`)` : 'Unverified'}`,
      ].join('\n'),
    });
    return true;
  } finally {
    recoveryLocks.delete(channel.id);
  }
}

function hasDangerousEveryoneAllow(overwrites: ChannelOverwriteSnapshot[], everyoneId: string): string[] {
  const everyone = overwrites.find(row => row.id === everyoneId);
  if (!everyone) return [];
  return getDangerousPermissionNames(everyone.allow, DANGEROUS_OVERWRITE_FLAG_NAMES);
}

function isProtectedPrivateChannel(channel: GuildBasedChannel, snapshotOverwrites: ChannelOverwriteSnapshot[], guildId: string): boolean {
  if (channel.name === SECURITY_ALERT_CHANNEL_NAME) return true;
  if (channel.parentId && (getGuildConfig(guildId).muteInternalCategoryIds ?? []).includes(channel.parentId)) return true;
  const everyoneSnap = snapshotOverwrites.find(ow => ow.id === guildId);
  if (!everyoneSnap) return false;
  const viewBit = BigInt(0x400); // ViewChannel = 1 << 10
  return (BigInt(everyoneSnap.deny) & viewBit) !== 0n;
}

export async function handleOsiChannelUpdate(
  previous: GuildBasedChannel,
  channel: GuildBasedChannel,
  client: Client
): Promise<boolean> {
  if (!channel?.guild || !isConfiguredGuildId(channel.guild.id)) return false;
  if (osiMode() === 'off' || isInternalChannelOp(channel.id)) return false;
  if (!isPersistentSnapshotCandidate(channel.guild.id, channel)) return false;

  const beforeOverwrites = serializeOverwrites(previous);
  const afterOverwrites = serializeOverwrites(channel);
  if (JSON.stringify(beforeOverwrites) === JSON.stringify(afterOverwrites)) return false;
  if (getGuildConfig(channel.guild.id).osi?.guardChannelPermissions === false) {
    saveChannelSnapshot(channel, channel.guild.id);
    return false;
  }

  let audit = await fetchAuditActor(channel.guild, AuditLogEvent.ChannelOverwriteUpdate, channel.id, { windowMs: 12000 });
  if (!audit.actorId) {
    audit = await fetchAuditActor(channel.guild, AuditLogEvent.ChannelOverwriteCreate, channel.id, { windowMs: 12000 });
  }
  if (!audit.actorId) {
    audit = await fetchAuditActor(channel.guild, AuditLogEvent.ChannelOverwriteDelete, channel.id, { windowMs: 12000 });
  }

  if (await isOsiExemptActor(channel.guild, audit.actorId, client.user?.id, { scope: 'channels' })) {
    saveChannelSnapshot(channel, channel.guild.id);
    return false;
  }

  const snap = getChannelSnapshot(channel.guild.id, channel.id);
  const trustedOverwrites: ChannelOverwriteSnapshot[] = snap
    ? JSON.parse(snap.overwrites_json || '[]')
    : beforeOverwrites;

  const dangerousEveryone = hasDangerousEveryoneAllow(afterOverwrites, channel.guild.id);
  const dangerousEveryoneBefore = new Set(hasDangerousEveryoneAllow(trustedOverwrites, channel.guild.id));
  const newlyDangerousEveryone = dangerousEveryone.filter(flag => !dangerousEveryoneBefore.has(flag));

  const trustedMap = new Map(trustedOverwrites.map(row => [row.id, row]));
  const escalatedAdmin = afterOverwrites.some(row => {
    const prev = trustedMap.get(row.id);
    const prevAllow = BigInt(prev?.allow ?? '0');
    const addedBits = BigInt(row.allow) & ~prevAllow;
    return getDangerousPermissionNames(addedBits, ['Administrator', 'ManageRoles', 'ManageChannels', 'ManageWebhooks', 'ManageGuild']).length > 0;
  });

  const privateEscalation = isProtectedPrivateChannel(channel, trustedOverwrites, channel.guild.id) && afterOverwrites.some(row => {
    const prev = trustedMap.get(row.id);
    const prevAllow = BigInt(prev?.allow ?? '0');
    const addedBits = BigInt(row.allow) & ~prevAllow;
    return addedBits !== 0n;
  });

  if (!newlyDangerousEveryone.length && !escalatedAdmin && !privateEscalation) return false;

  const reason = newlyDangerousEveryone.length
    ? `@everyone granted dangerous channel permission(s): ${newlyDangerousEveryone.join(', ')}`
    : escalatedAdmin
      ? 'Unauthorized channel permission escalation (Manage/Admin overwrite)'
      : 'Unauthorized overwrite exposure on protected private channel';

  const mode = osiMode();
  let reverted = false;
  if (mode === 'enforce' && 'permissionOverwrites' in channel) {
    const release = beginInternalChannelOp(channel.id);
    try {
      await channel.permissionOverwrites.set(
        trustedOverwrites
          .filter(ow => ow.id === channel.guild.id || channel.guild.roles.cache.has(ow.id) || channel.guild.members.cache.has(ow.id))
          .map(ow => ({ id: ow.id, type: ow.type, allow: BigInt(ow.allow), deny: BigInt(ow.deny) })),
        `OSI Permission Guard: ${reason}`.slice(0, 480)
      );
      reverted = true;
    } catch (error) {
      console.error('[OSI] Failed to revert channel overwrites:', channel.id, error instanceof Error ? error.message : String(error));
    } finally {
      release();
    }
  }

  recordOsiEvent({
    guildId: channel.guild.id,
    category: 'permission_guard',
    bucket: 'channelTamper',
    actorId: audit.actorId,
    targetId: channel.id,
    severity: 3,
    actionTaken: reverted ? 'reverted' : 'alert_only',
    details: { reason },
  });

  if (audit.actorId && newlyDangerousEveryone.length > 0) {
    await quarantineExecutor(channel.guild, audit.actorId, {
      bucket: 'privilegeEscalation',
      reason: `${reason} in <#${channel.id}>`,
    });
  } else {
    await sendSecurityAlertEmbed(channel.guild, {
      title: reverted
        ? 'OPUS SECURITY INTEGRITY  ·  CHANNEL PERMISSIONS REVERTED'
        : 'OPUS SECURITY INTEGRITY  ·  CHANNEL PERMISSION TAMPERING',
      level: 3,
      description: [
        `**Channel:** <#${channel.id}> (\`${channel.id}\`)`,
        `**Actor:** ${audit.actorId ? `<@${audit.actorId}> (\`${audit.actorId}\`)` : 'Unverified'}`,
        `**Finding:** ${reason}`,
        `**Outcome:** ${reverted ? 'Reverted overwrites from snapshot' : `Mode \`${mode}\` (alert only)`}`,
      ].join('\n'),
    });
  }
  return true;
}

export function snapshotAllGuildStructure(guild: Guild): { categories: number; channels: number } {
  const existing = new Set(listAliveChannelSnapshots(guild.id).map(r => r.channel_id));
  const seen = new Set<string>();
  const all = [...guild.channels.cache.values()].sort((a, b) => Number(b.type === ChannelType.GuildCategory) - Number(a.type === ChannelType.GuildCategory));
  let categories = 0;
  let channels = 0;
  for (const channel of all) {
    const saved = saveChannelSnapshot(channel, guild.id);
    if (!saved) continue;
    seen.add(channel.id);
    if (channel.type === ChannelType.GuildCategory) categories++;
    else channels++;
  }
  for (const oldId of existing) {
    if (!seen.has(oldId)) markChannelSnapshotDeleted(guild.id, oldId);
  }
  return { categories, channels };
}

export function structureStats(guildId: string): { total: number; categories: number; channels: number } {
  const rows = listAliveChannelSnapshots(guildId);
  const categories = rows.filter(r => r.type === ChannelType.GuildCategory).length;
  return { total: rows.length, categories, channels: rows.length - categories };
}

export async function restoreMissingStructure(
  guild: Guild,
  { apply = false }: { apply?: boolean } = {}
): Promise<{ missing: ChannelSnapshotRow[]; recreated: string[]; failed: string[] }> {
  const allChannels = await guild.channels.fetch().catch(() => guild.channels.cache);
  const snapshots = listAliveChannelSnapshots(guild.id);
  const missing = snapshots.filter(row => !allChannels.has(row.channel_id) && !isProtectedLogChannel(row.channel_id));
  if (!apply) return { missing, recreated: [], failed: [] };

  const recreated: string[] = [];
  const failed: string[] = [];
  for (const row of missing) {
    const created = await recreateChannelFromSnapshot(guild, row).catch(() => null);
    if (created) recreated.push(created.id);
    else failed.push(row.channel_id);
  }
  return { missing, recreated, failed };
}

export async function initializeOsiStructure(guild: Guild, client: Client) {
  if (!guild || !isConfiguredGuildId(guild.id)) return null;
  const cfg = getGuildConfig(guild.id);
  if (osiMode() === 'off') {
    return { disabled: true, snapshotted: 0, recovered: 0, guarded: 0 };
  }
  await guild.channels.fetch().catch(() => {});
  const countRow = db.prepare('SELECT COUNT(*) AS n FROM osi_channel_snapshots WHERE guild_id = ?')
    .get(guild.id) as unknown as { n: number };
  if (Number(countRow.n) === 0) {
    const counts = snapshotAllGuildStructure(guild);
    console.info('[OSI] Initialized structure baseline:', JSON.stringify(counts));
    return { baseline: true, ...counts, recovered: 0, guarded: 0 };
  }

  let guarded = 0;
  let recovered = 0;
  if (osiMode() === 'enforce' && cfg.osi?.guardChannelPermissions !== false) {
    for (const channel of guild.channels.cache.values()) {
      if (!isPersistentSnapshotCandidate(guild.id, channel)) continue;
      const overwrites = serializeOverwrites(channel);
      const snap = getChannelSnapshot(guild.id, channel.id);
      const snapOverwrites: ChannelOverwriteSnapshot[] = snap ? JSON.parse(snap.overwrites_json || '[]') : [];
      const everyoneSnap = new Set(hasDangerousEveryoneAllow(snapOverwrites, guild.id));
      const newDanger = hasDangerousEveryoneAllow(overwrites, guild.id).filter(f => !everyoneSnap.has(f));
      if (newDanger.length > 0 && 'permissionOverwrites' in channel && snap) {
        const release = beginInternalChannelOp(channel.id);
        try {
          await channel.permissionOverwrites.set(
            snapOverwrites
              .filter(ow => ow.id === guild.id || guild.roles.cache.has(ow.id) || guild.members.cache.has(ow.id))
              .map(ow => ({ id: ow.id, type: ow.type, allow: BigInt(ow.allow), deny: BigInt(ow.deny) })),
            'OSI startup guard: revert dangerous @everyone overwrites'
          );
          guarded++;
        } finally {
          release();
        }
      }
    }
  }

  const missingRows = listAliveChannelSnapshots(guild.id).filter(row => !guild.channels.cache.has(row.channel_id));
  if (missingRows.length > 0) {
    const audit = await guild.fetchAuditLogs({ type: AuditLogEvent.ChannelDelete, limit: 30 }).catch(() => null);
    for (const row of missingRows) {
      const deletedEntry = [...(audit?.entries?.values?.() ?? [])].find(e => e.targetId === row.channel_id);
      if (deletedEntry && await isOsiExemptActor(guild, deletedEntry.executorId, client.user?.id)) {
        markChannelSnapshotDeleted(guild.id, row.channel_id);
        continue;
      }
      if (osiMode() === 'enforce' && cfg.osi?.autoRecoverChannels !== false) {
        const created = await recreateChannelFromSnapshot(guild, row).catch(() => null);
        if (created) recovered++;
      }
    }
  }

  // Capture newly added live channels so Owner offline edits become part of snapshot.
  for (const channel of guild.channels.cache.values()) {
    if (!getChannelSnapshot(guild.id, channel.id)) {
      saveChannelSnapshot(channel, guild.id);
    }
  }
  console.info('[OSI] Structure guard ready:', JSON.stringify({ ...structureStats(guild.id), recovered, guarded }));
  return { baseline: false, ...structureStats(guild.id), recovered, guarded };
}
