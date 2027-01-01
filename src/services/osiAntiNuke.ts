import { ActionRowBuilder, AuditLogEvent, ButtonBuilder, ButtonStyle, MessageFlags } from 'discord.js';
import type { ButtonInteraction, Client, Guild, GuildAuditLogsEntry, GuildMember } from 'discord.js';
import { getGuildConfig, isConfiguredGuildId } from '../config.js';
import { db } from '../db.js';
import {
  beginInternalMemberOp,
  beginInternalRoleOp,
  cleanRoleIds,
  DANGEROUS_ROLE_PERMISSION_NAMES,
  fetchAuditActor,
  getDangerousPermissionNames,
  isOsiExemptActor,
  isOsiWhitelistedActor,
  isRoleAboveBotExecutor,
  isTrustedSupremeAuthority,
  isTrustedBotId,
  osiMode,
  protectedRoleIds,
  recordOsiEvent,
  safeOsiText,
  sendSecurityAlertEmbed,
  store,
} from './osiCore.js';
import type { RoleConfiguration } from './authorityDecisions.js';

export type OsiBucket =
  | 'channelDelete'
  | 'channelCreate'
  | 'roleDelete'
  | 'roleCreate'
  | 'memberBan'
  | 'memberKick'
  | 'memberPrune'
  | 'webhookCreate'
  | 'webhookDelete'
  | 'botAdd'
  | 'privilegeEscalation'
  | 'guildTamper';

export type QuarantineRecord = {
  id: number;
  guild_id: string;
  user_id: string;
  executor_id: string | null;
  incident_id: number | null;
  bucket: string;
  trigger_reason: string;
  stripped_roles_json: string;
  before_roles_json: string;
  after_roles_json: string;
  status: string;
  outcome: string;
  resolved_by: string | null;
  resolution_note: string | null;
  resolved_at: number | null;
  created_at: number;
  updated_at: number;
};

type WindowEntry = { ts: number; targetId?: string | null };

const DEFAULT_THRESHOLDS: Record<OsiBucket, number> = {
  channelDelete: 2,
  channelCreate: 4,
  roleDelete: 2,
  roleCreate: 4,
  memberBan: 2,
  memberKick: 3,
  memberPrune: 1,
  webhookCreate: 2,
  webhookDelete: 3,
  botAdd: 1,
  privilegeEscalation: 1,
  guildTamper: 1,
};

const actionWindows = new Map<string, WindowEntry[]>();
const seenAuditIds = new Set<string>();
const handledRogueBots = new Set<string>();
const quarantineLocks = new Map<string, Promise<unknown>>();

function windowMs(guildId?: string | null): number {
  const sec = Number(getGuildConfig(guildId).osi?.windowSeconds ?? 15);
  return Math.max(3, Math.min(120, Number.isFinite(sec) ? sec : 15)) * 1000;
}

function thresholdFor(bucket: OsiBucket, guildId?: string | null): number {
  const configured = Number(getGuildConfig(guildId).osi?.thresholds?.[bucket]);
  return Number.isFinite(configured) && configured >= 1 ? Math.floor(configured) : DEFAULT_THRESHOLDS[bucket];
}

function recordSlidingHit(guildId: string, executorId: string, bucket: OsiBucket, targetId?: string | null): WindowEntry[] {
  const now = Date.now();
  const cutoff = now - windowMs(guildId);
  const key = `${guildId}:${executorId}:${bucket}`;
  const list = (actionWindows.get(key) ?? []).filter(item => item.ts >= cutoff);
  list.push({ ts: now, targetId: targetId ?? null });
  actionWindows.set(key, list);
  if (actionWindows.size > 500) {
    const oldest = [...actionWindows.keys()].slice(0, 200);
    for (const k of oldest) actionWindows.delete(k);
  }
  return list;
}

function withActorLock<T>(guildId: string, actorId: string, fn: () => Promise<T>): Promise<T> {
  const key = `${guildId}:${actorId}`;
  const prev = quarantineLocks.get(key) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  quarantineLocks.set(key, next);
  return next.finally(() => {
    if (quarantineLocks.get(key) === next) quarantineLocks.delete(key);
  });
}

export function clearAntiNukeWindows(): void {
  actionWindows.clear();
  seenAuditIds.clear();
  handledRogueBots.clear();
}

export function getActiveQuarantine(guildId: string, userId: string): QuarantineRecord | null {
  const row = db.prepare(
    "SELECT * FROM osi_quarantines WHERE guild_id = ? AND user_id = ? AND status = 'active' ORDER BY id DESC LIMIT 1"
  ).get(guildId, userId) as unknown as QuarantineRecord | undefined;
  return row ?? null;
}

export function getQuarantineById(id: number): QuarantineRecord | null {
  const row = db.prepare('SELECT * FROM osi_quarantines WHERE id = ?').get(id) as unknown as QuarantineRecord | undefined;
  return row ?? null;
}

export function listActiveQuarantines(guildId: string): QuarantineRecord[] {
  return db.prepare(
    "SELECT * FROM osi_quarantines WHERE guild_id = ? AND status = 'active' ORDER BY id DESC"
  ).all(guildId) as unknown as QuarantineRecord[];
}

export function isMemberQuarantined(guildId: string, userId: string): boolean {
  if (osiMode() === 'off') return false;
  return Boolean(getActiveQuarantine(guildId, userId));
}

function buildQuarantineComponents(record: QuarantineRecord): Array<ActionRowBuilder<ButtonBuilder>> {
  if (record.status !== 'active') return [];
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`osi:unquarantine:${record.id}`)
        .setLabel('Review & Release')
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(`osi:ban:${record.id}`)
        .setLabel('Ban Executor (Founder)')
        .setStyle(ButtonStyle.Danger)
    ),
  ];
}

function isBucketEnforced(bucket: OsiBucket, guildId?: string | null): boolean {
  if (osiMode() !== 'enforce') return false;
  const list = getGuildConfig(guildId).osi?.enforceBuckets;
  if (!Array.isArray(list) || list.length === 0) return true;
  return list.includes(bucket);
}

async function cleanupBurstArtifacts(guild: Guild, bucket: OsiBucket, entries: WindowEntry[]): Promise<number> {
  if (!isBucketEnforced(bucket, guild.id)) return 0;
  let cleaned = 0;
  const targets = [...new Set(entries.map(item => item.targetId).filter((id): id is string => Boolean(id)))];
  if (bucket === 'channelCreate') {
    for (const channelId of targets) {
      const ch = guild.channels.cache.get(channelId) ?? await guild.channels.fetch(channelId).catch(() => null);
      if (ch && 'delete' in ch) {
        const ok = await ch.delete('OSI Anti-Nuke: cleanup unauthorized burst channel').then(() => true).catch(() => false);
        if (ok) cleaned++;
      }
    }
  } else if (bucket === 'roleCreate') {
    for (const roleId of targets) {
      const role = guild.roles.cache.get(roleId) ?? await guild.roles.fetch(roleId).catch(() => null);
      if (role && !role.managed && role.id !== guild.id) {
        const release = beginInternalRoleOp(role.id);
        try {
          const ok = await role.delete('OSI Anti-Nuke: cleanup unauthorized burst role').then(() => true).catch(() => false);
          if (ok) cleaned++;
        } finally {
          release();
        }
      }
    }
  } else if (bucket === 'webhookCreate') {
    const webhooks = await guild.fetchWebhooks?.().catch(() => null);
    if (webhooks) {
      for (const hook of webhooks.values()) {
        if (targets.includes(hook.id)) {
          const ok = await hook.delete('OSI Anti-Nuke: remove unauthorized webhook').then(() => true).catch(() => false);
          if (ok) cleaned++;
        }
      }
    }
  }
  return cleaned;
}

export async function quarantineExecutor(
  guild: Guild,
  executorId: string,
  {
    bucket,
    reason,
    hits = [],
    incidentId = null,
    severity = 3,
  }: {
    bucket: OsiBucket;
    reason: string;
    hits?: WindowEntry[];
    incidentId?: number | null;
    severity?: number;
  }
): Promise<QuarantineRecord | null> {
  if (!executorId || await isOsiExemptActor(guild, executorId, guild.client?.user?.id)) return null;
  const mode = osiMode();
  if (mode === 'off') return null;

  return withActorLock(guild.id, executorId, async () => {
    const existing = getActiveQuarantine(guild.id, executorId);
    if (existing) {
      recordOsiEvent({
        guildId: guild.id,
        category: 'antinuke',
        bucket,
        actorId: executorId,
        severity,
        actionTaken: 'already_quarantined',
        details: { quarantineId: existing.id, reason },
      });
      return existing;
    }

    const member = await guild.members.fetch({ user: executorId, force: true, cache: true }).catch(() => null);
    if (!member) {
      recordOsiEvent({
        guildId: guild.id,
        category: 'antinuke',
        bucket,
        actorId: executorId,
        severity,
        actionTaken: 'actor_unavailable',
        details: { reason },
      });
      return null;
    }

    const beforeIds = cleanRoleIds(
      [...member.roles.cache.keys()].filter(id => id !== guild.id && !member.roles.cache.get(id)?.managed)
    );
    const botMember = guild.members.me ?? await guild.members.fetchMe().catch(() => null);
    const botHighest = botMember?.roles?.highest?.position ?? 0;

    if (!isBucketEnforced(bucket, guild.id)) {
      recordOsiEvent({
        guildId: guild.id,
        category: 'antinuke',
        bucket,
        actorId: executorId,
        severity,
        actionTaken: 'monitor_alert_only',
        details: { reason, hitCount: hits.length, mode },
      });
      await sendSecurityAlertEmbed(guild, {
        title: `OPUS SECURITY INTEGRITY  ·  ANTI-NUKE ALERT (${bucket})`,
        level: severity,
        description: [
          `**Mode:** \`monitor\` (no quarantine applied for \`${bucket}\`)`,
          `**Executor:** <@${executorId}> (\`${executorId}\`)`,
          `**Trigger:** ${reason}`,
          `**Events in window:** ${hits.length || 1}`,
        ].join('\n'),
      });
      return null;
    }

    // If executor is a non-exempt bot, ban directly since managed bot roles cannot be stripped piecemeal.
    if (member.user?.bot) {
      let outcome = 'banned_bot';
      const highestRole = member.roles?.highest?.position ?? 0;
      if (highestRole >= botHighest) {
        outcome = 'bot_above_hierarchy';
      } else {
        const banned = await member.ban({ reason: `OSI Anti-Nuke (${bucket}): ${reason}`.slice(0, 480) })
          .then(() => true)
          .catch(() => false);
        if (!banned) outcome = 'bot_ban_failed';
      }
      const now = Date.now();
      const res = db.prepare(
        'INSERT INTO osi_quarantines(guild_id,user_id,executor_id,incident_id,bucket,trigger_reason,stripped_roles_json,before_roles_json,after_roles_json,status,outcome,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)'
      ).run(
        guild.id,
        executorId,
        executorId,
        incidentId,
        bucket,
        reason,
        '[]',
        JSON.stringify(beforeIds),
        JSON.stringify(beforeIds),
        outcome === 'banned_bot' ? 'banned' : 'active',
        outcome,
        now,
        now
      );
      const record = getQuarantineById(Number(res.lastInsertRowid));
      await sendSecurityAlertEmbed(guild, {
        title: `OPUS SECURITY INTEGRITY  ·  ROGUE BOT MITIGATION`,
        level: 3,
        description: [
          `**Executor Bot:** <@${executorId}> (\`${executorId}\`)`,
          `**Bucket:** \`${bucket}\``,
          `**Trigger:** ${reason}`,
          `**Outcome:** \`${outcome}\``,
        ].join('\n'),
        components: record ? buildQuarantineComponents(record) : [],
      });
      return record;
    }

    const protectedSet = protectedRoleIds(guild.id);
    const dangerousToStrip = [...member.roles.cache.values()].filter(role => {
      if (role.id === guild.id || role.managed) return false;
      return protectedSet.has(role.id) || getDangerousPermissionNames(role.permissions.bitfield).length > 0;
    });
    const strippable = dangerousToStrip.filter(role => role.position < botHighest);
    const blockedAboveBot = dangerousToStrip.filter(role => role.position >= botHighest);
    const strippableIds = strippable.map(role => role.id);
    const remainingIds = [...member.roles.cache.keys()].filter(id => id !== guild.id && !strippableIds.includes(id));

    let outcome = 'quarantined';
    const releaseInternal = beginInternalMemberOp(guild.id, executorId);
    try {
      if (strippableIds.length > 0) {
        await member.roles.set(remainingIds, `OSI Anti-Nuke quarantine (${bucket}): ${reason}`.slice(0, 480));
        const afterSnapshotIds = cleanRoleIds(
          remainingIds.filter(id => !member.roles.cache.get(id)?.managed)
        );
        db.prepare(
          'INSERT INTO authority_member_snapshots(guild_id,member_id,roles_json,updated_at) VALUES (?,?,?,?) ON CONFLICT(guild_id,member_id) DO UPDATE SET roles_json=excluded.roles_json,updated_at=excluded.updated_at'
        ).run(guild.id, executorId, JSON.stringify(afterSnapshotIds), Date.now());
      }
      if (blockedAboveBot.length > 0 && strippableIds.length > 0) outcome = 'partial_hierarchy';
      else if (blockedAboveBot.length > 0) outcome = 'blocked_above_hierarchy';
      else if (strippableIds.length === 0) outcome = 'no_dangerous_roles';
    } catch (error) {
      outcome = 'strip_failed';
      console.error('[OSI] Failed to quarantine executor:', executorId, error instanceof Error ? error.message : String(error));
    } finally {
      releaseInternal();
    }

    const afterIds = cleanRoleIds(remainingIds.filter(id => !member.roles.cache.get(id)?.managed));
    const openedIncidentId = incidentId ?? store.open({
      guildId: guild.id,
      incidentKey: `osi:antinuke:${bucket}:${executorId}:${Date.now()}`,
      level: 3,
      executorId,
      targetId: executorId,
      beforeRoles: beforeIds,
      afterRoles: afterIds,
      context: { kind: 'antinuke_quarantine', bucket, reason, strippedRoleIds: strippableIds, blockedRoleIds: blockedAboveBot.map(r => r.id) },
    }).id;

    const now = Date.now();
    const res = db.prepare(
      'INSERT INTO osi_quarantines(guild_id,user_id,executor_id,incident_id,bucket,trigger_reason,stripped_roles_json,before_roles_json,after_roles_json,status,outcome,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)'
    ).run(
      guild.id,
      executorId,
      executorId,
      openedIncidentId,
      bucket,
      reason,
      JSON.stringify(strippableIds),
      JSON.stringify(beforeIds),
      JSON.stringify(afterIds),
      'active',
      outcome,
      now,
      now
    );
    const record = getQuarantineById(Number(res.lastInsertRowid));
    const artifactsCleaned = await cleanupBurstArtifacts(guild, bucket, hits);
    recordOsiEvent({
      guildId: guild.id,
      category: 'antinuke',
      bucket,
      actorId: executorId,
      targetId: executorId,
      severity: 3,
      actionTaken: outcome,
      details: { quarantineId: record?.id, strippedRoleIds: strippableIds, blockedRoleIds: blockedAboveBot.map(r => r.id), artifactsCleaned },
    });

    const lines = [
      `**Quarantine ID:** \`#${record?.id ?? 'N/A'}\``,
      `**Executor:** <@${executorId}> (\`${executorId}\`)`,
      `**Trigger:** ${reason} (\`${bucket}\`, ${hits.length || 1} event(s) in ${Math.round(windowMs(guild.id) / 1000)}s)`,
      `**Outcome:** \`${outcome}\``,
      `**Stripped roles (${strippableIds.length}):** ${strippableIds.length ? strippableIds.map(id => `<@&${id}>`).join(', ') : 'None'}`,
    ];
    if (blockedAboveBot.length) {
      lines.push(`**Above bot hierarchy (${blockedAboveBot.length}):** ${blockedAboveBot.map(r => `<@&${r.id}>`).join(', ')} — manual Owner action required`);
    }
    if (artifactsCleaned > 0) {
      lines.push(`**Burst cleanup:** removed ${artifactsCleaned} unauthorized artifact(s)`);
    }
    await sendSecurityAlertEmbed(guild, {
      title: `OPUS SECURITY INTEGRITY  ·  QUARANTINE TRIGGERED`,
      level: 3,
      description: lines.join('\n'),
      components: record ? buildQuarantineComponents(record) : [],
    });
    return record;
  });
}

async function isAutoBanUnapprovedBotsEnabled(guildId?: string | null): Promise<boolean> {
  return getGuildConfig(guildId).osi?.autoBanUnapprovedBots === true;
}

async function isBotAddAllowedActor(guild: Guild, actorId: string | null | undefined, clientId?: string | null): Promise<boolean> {
  if (!actorId) return false;
  if (await isOsiExemptActor(guild, actorId, clientId, { scope: 'antinuke' })) return true;
  const principalId = getGuildConfig(guild.id).roleBranches?.principal;
  if (!principalId) return false;
  const quarantined = db.prepare(
    "SELECT 1 FROM osi_quarantines WHERE guild_id=? AND user_id=? AND status='active' LIMIT 1"
  ).get(guild.id, actorId);
  if (quarantined) return false;
  const fetched = typeof guild.members?.fetch === 'function'
    ? await guild.members.fetch({ user: actorId, force: true, cache: true }).catch(() => null)
    : null;
  const member = fetched ?? guild.members?.cache?.get?.(actorId) ?? null;
  return Boolean(member && !member.user?.bot && member.roles?.cache?.has?.(principalId));
}

async function banUnapprovedBot(
  guild: Guild,
  botId: string,
  executorId: string | null,
  { forceAutoBan = false }: { forceAutoBan?: boolean } = {}
): Promise<string> {
  if (handledRogueBots.has(botId)) return 'already_handled';
  handledRogueBots.add(botId);
  if (handledRogueBots.size > 200) handledRogueBots.clear();
  if (osiMode() !== 'enforce' && !forceAutoBan) return 'monitor_only';

  const botMember = await guild.members.fetch({ user: botId, force: true, cache: true }).catch(() => null);
  const me = guild.members.me ?? await guild.members.fetchMe().catch(() => null);
  const botHighest = me?.roles?.highest?.position ?? 0;
  if (botMember && (botMember.roles?.highest?.position ?? 0) >= botHighest) {
    return 'bot_above_hierarchy';
  }
  const banned = await guild.members.ban(botId, {
    reason: `OSI Anti-Nuke: unapproved bot added by ${executorId ?? 'unknown'}`.slice(0, 480),
  }).then(() => true).catch(() => false);
  return banned ? 'banned' : 'ban_failed';
}

async function tryRecreateDeletedRole(guild: Guild, roleId: string): Promise<string | null> {
  if (osiMode() !== 'enforce') return null;
  const row = db.prepare('SELECT definition_json FROM authority_role_snapshots WHERE guild_id = ? AND role_id = ?')
    .get(guild.id, roleId) as unknown as { definition_json: string } | undefined;
  if (!row) return null;
  const def = JSON.parse(row.definition_json) as RoleConfiguration;
  if (def.managed || roleId === guild.id) return null;
  const release = beginInternalRoleOp('__creating__');
  try {
    const recreated = await guild.roles.create({
      name: def.name,
      permissions: BigInt(def.permissions),
      color: def.color,
      hoist: def.hoist,
      mentionable: def.mentionable,
      reason: `OSI Anti-Nuke: recreate deleted role snapshot (${roleId})`,
    });
    const now = Date.now();
    db.prepare(
      'INSERT INTO authority_role_snapshots(guild_id,role_id,definition_json,updated_at) VALUES (?,?,?,?) ON CONFLICT(guild_id,role_id) DO UPDATE SET definition_json=excluded.definition_json,updated_at=excluded.updated_at'
    ).run(guild.id, recreated.id, JSON.stringify({ ...def, position: recreated.position }), now);
    return recreated.id;
  } catch (error) {
    console.error('[OSI] Failed to recreate deleted role:', roleId, error instanceof Error ? error.message : String(error));
    return null;
  } finally {
    release();
  }
}

export async function handleAuditLogSecurity(entry: GuildAuditLogsEntry, guild: Guild, client: Client): Promise<void> {
  const mode = osiMode();
  const forceAutoBan = await isAutoBanUnapprovedBotsEnabled(guild?.id);
  if (!entry || !guild || !isConfiguredGuildId(guild.id)) return;
  if (mode === 'off' && !(forceAutoBan && entry.action === AuditLogEvent.BotAdd)) return;
  const dedupeKey = entry.id || `${entry.action}:${entry.createdTimestamp}:${entry.targetId}`;
  if (seenAuditIds.has(dedupeKey)) return;
  seenAuditIds.add(dedupeKey);
  if (seenAuditIds.size > 1000) {
    const oldest = [...seenAuditIds].slice(0, 400);
    for (const id of oldest) seenAuditIds.delete(id);
  }

  const executorId = entry.executorId ?? null;
  if (!executorId) return;

  if (entry.action === AuditLogEvent.BotAdd && entry.targetId) {
    if (isTrustedBotId(guild, entry.targetId)) return;
    if (await isBotAddAllowedActor(guild, executorId, client.user?.id)) return;
    const botOutcome = await banUnapprovedBot(guild, entry.targetId, executorId, { forceAutoBan });
    if (botOutcome === 'already_handled') return;
    recordOsiEvent({
      guildId: guild.id,
      category: 'antinuke',
      bucket: 'botAdd',
      actorId: executorId,
      targetId: entry.targetId,
      severity: 3,
      actionTaken: botOutcome,
      details: { auditId: entry.id, mode, forceAutoBan },
    });
    if (mode === 'enforce') {
      const hits = recordSlidingHit(guild.id, executorId, 'botAdd', entry.targetId);
      await quarantineExecutor(guild, executorId, {
        bucket: 'botAdd',
        reason: `Added unapproved bot <@${entry.targetId}> (\`${entry.targetId}\`, bot action: \`${botOutcome}\`)`,
        hits,
      });
    } else {
      await sendSecurityAlertEmbed(guild, {
        title: 'OPUS SECURITY INTEGRITY  ·  UNAPPROVED BOT AUTO-BANNED',
        level: 3,
        description: [
          `**Bot:** <@${entry.targetId}> (\`${entry.targetId}\`)`,
          `**Invited by:** <@${executorId}> (\`${executorId}\`)`,
          `**Bot action:** \`${botOutcome}\``,
          `**Staff action:** None (\`mode=${mode}\`, bot-only guard active)`,
        ].join('\n'),
      });
    }
    return;
  }

  if (mode === 'off') return;
  const auditScope =
    entry.action === AuditLogEvent.RoleCreate ||
    entry.action === AuditLogEvent.RoleUpdate ||
    entry.action === AuditLogEvent.RoleDelete
      ? 'roles'
      : entry.action === AuditLogEvent.ChannelCreate ||
        entry.action === AuditLogEvent.ChannelDelete ||
        entry.action === AuditLogEvent.ChannelOverwriteCreate ||
        entry.action === AuditLogEvent.ChannelOverwriteUpdate ||
        entry.action === AuditLogEvent.ChannelOverwriteDelete
        ? 'channels'
        : entry.action === AuditLogEvent.MemberRoleUpdate
          ? 'members'
          : 'antinuke';
  if (await isOsiExemptActor(guild, executorId, client.user?.id, { scope: auditScope })) {
    if (executorId !== client.user?.id && executorId !== guild.ownerId && isOsiWhitelistedActor(guild.id, executorId, auditScope)) {
      recordOsiEvent({
        guildId: guild.id,
        category: 'whitelist',
        bucket: auditScope,
        actorId: executorId,
        targetId: entry.targetId ?? null,
        severity: 1,
        actionTaken: 'whitelisted_action_allowed',
        details: { auditId: entry.id, action: entry.action, scope: auditScope },
      });
    }
    if (executorId !== client.user?.id && entry.action === AuditLogEvent.MemberRoleUpdate && entry.targetId) {
      const addedIds = (entry.changes ?? [])
        .filter(change => change.key === '$add')
        .flatMap(change => (Array.isArray(change.new) ? change.new : []).map((r: { id?: string }) => String(r.id ?? '')));
      const removedIds = (entry.changes ?? [])
        .filter(change => change.key === '$remove')
        .flatMap(change => (Array.isArray(change.new) ? change.new : []).map((r: { id?: string }) => String(r.id ?? '')));
      const supremeRoleId = getGuildConfig(guild.id).supremeAuthorityRoleId;
      const shouldRecord = executorId !== guild.ownerId && (
        (supremeRoleId && ![...addedIds, ...removedIds].includes(supremeRoleId) && await isTrustedSupremeAuthority(guild, executorId))
        || (!supremeRoleId && await isRoleAboveBotExecutor(guild, executorId))
      );
      if (shouldRecord) {
        recordOsiEvent({ guildId: guild.id, category: 'authority', bucket: 'memberRoleUpdate', actorId: executorId, targetId: entry.targetId, severity: 2, actionTaken: 'supreme_role_change_recorded', details: { auditId: entry.id, addedIds, removedIds } });
      }
    }
    return;
  }

  if (entry.action === AuditLogEvent.BotAdd && entry.targetId) {
    if (isTrustedBotId(guild, entry.targetId)) return;
    const hits = recordSlidingHit(guild.id, executorId, 'botAdd', entry.targetId);
    const botOutcome = await banUnapprovedBot(guild, entry.targetId, executorId);
    await quarantineExecutor(guild, executorId, {
      bucket: 'botAdd',
      reason: `Added unapproved bot <@${entry.targetId}> (\`${entry.targetId}\`, bot action: \`${botOutcome}\`)`,
      hits,
    });
    return;
  }

  const mapSimple: Partial<Record<AuditLogEvent, { bucket: OsiBucket; label: string }>> = {
    [AuditLogEvent.ChannelDelete]: { bucket: 'channelDelete', label: 'Deleted channels' },
    [AuditLogEvent.ChannelCreate]: { bucket: 'channelCreate', label: 'Created channels' },
    [AuditLogEvent.RoleDelete]: { bucket: 'roleDelete', label: 'Deleted roles' },
    [AuditLogEvent.RoleCreate]: { bucket: 'roleCreate', label: 'Created roles' },
    [AuditLogEvent.MemberBanAdd]: { bucket: 'memberBan', label: 'Banned members' },
    [AuditLogEvent.MemberKick]: { bucket: 'memberKick', label: 'Kicked members' },
    [AuditLogEvent.MemberPrune]: { bucket: 'memberPrune', label: 'Pruned members' },
    [AuditLogEvent.WebhookCreate]: { bucket: 'webhookCreate', label: 'Created webhooks' },
    [AuditLogEvent.WebhookDelete]: { bucket: 'webhookDelete', label: 'Deleted webhooks' },
  };

  const mapped = mapSimple[entry.action];
  if (mapped) {
    if (entry.action === AuditLogEvent.RoleDelete && entry.targetId && isBucketEnforced('roleDelete', guild.id)) {
      const restoredId = await tryRecreateDeletedRole(guild, entry.targetId);
      if (restoredId) {
        recordOsiEvent({
          guildId: guild.id,
          category: 'role_recovery',
          bucket: 'roleDelete',
          actorId: executorId,
          targetId: entry.targetId,
          severity: 3,
          actionTaken: 'role_recreated',
          details: { replacementRoleId: restoredId },
        });
      }
    }
    const hits = recordSlidingHit(guild.id, executorId, mapped.bucket, entry.targetId);
    const limit = thresholdFor(mapped.bucket, guild.id);
    if (hits.length >= limit) {
      await quarantineExecutor(guild, executorId, {
        bucket: mapped.bucket,
        reason: `${mapped.label} threshold exceeded (${hits.length}/${limit})`,
        hits,
      });
    }
    return;
  }

  if (entry.action === AuditLogEvent.RoleUpdate && entry.targetId) {
    const permChange = (entry.changes ?? []).find(change => change.key === 'permissions');
    if (!permChange) return;
    const oldBits = BigInt(String(permChange.old ?? 0));
    const newBits = BigInt(String(permChange.new ?? 0));
    const addedBits = newBits & ~oldBits;
    const addedDanger = getDangerousPermissionNames(addedBits, DANGEROUS_ROLE_PERMISSION_NAMES);
    if (!addedDanger.length) return;
    const hits = recordSlidingHit(guild.id, executorId, 'privilegeEscalation', entry.targetId);
    if (hits.length >= thresholdFor('privilegeEscalation', guild.id)) {
      await quarantineExecutor(guild, executorId, {
        bucket: 'privilegeEscalation',
        reason: `Added dangerous role permissions (${addedDanger.join(', ')}) to role <@&${entry.targetId}>`,
        hits,
      });
    }
    return;
  }

  if (entry.action === AuditLogEvent.MemberRoleUpdate && entry.targetId) {
    const addedIds = (entry.changes ?? [])
      .filter(change => change.key === '$add')
      .flatMap(change => (Array.isArray(change.new) ? change.new : []).map((r: { id?: string }) => String(r.id ?? '')));
    const supremeRoleId = getGuildConfig(guild.id).supremeAuthorityRoleId;
    const removedIds = (entry.changes ?? []).filter(change => change.key === '$remove').flatMap(change => (Array.isArray(change.new) ? change.new : []).map((r: { id?: string }) => String(r.id ?? '')));
    if (supremeRoleId && ![...addedIds, ...removedIds].includes(supremeRoleId) && await isTrustedSupremeAuthority(guild, executorId)) {
      recordOsiEvent({ guildId: guild.id, category: 'authority', bucket: 'memberRoleUpdate', actorId: executorId, targetId: entry.targetId, severity: 2, actionTaken: 'supreme_role_change_recorded', details: { auditId: entry.id, addedIds, removedIds } });
      return;
    }
    const sensitive = protectedRoleIds(guild.id);
    const riskyAdded = addedIds.filter(id => {
      if (sensitive.has(id)) return true;
      const role = guild.roles.cache.get(id);
      return Boolean(role && getDangerousPermissionNames(role.permissions.bitfield).length > 0);
    });
    if (!riskyAdded.length) return;
    const hits = recordSlidingHit(guild.id, executorId, 'privilegeEscalation', entry.targetId);
    if (hits.length >= thresholdFor('privilegeEscalation', guild.id)) {
      await quarantineExecutor(guild, executorId, {
        bucket: 'privilegeEscalation',
        reason: `Granted protected/privileged role(s) (${riskyAdded.map(id => `<@&${id}>`).join(', ')}) to <@${entry.targetId}> outside Opus System`,
        hits,
      });
    }
    return;
  }

  if (entry.action === AuditLogEvent.GuildUpdate) {
    const watchedKeys = new Set(['vanity_url_code', 'verification_level', 'mfa_level', 'explicit_content_filter']);
    const touched = (entry.changes ?? []).filter(c => watchedKeys.has(c.key)).map(c => c.key);
    if (!touched.length) return;
    const hits = recordSlidingHit(guild.id, executorId, 'guildTamper', guild.id);
    if (hits.length >= thresholdFor('guildTamper', guild.id)) {
      await quarantineExecutor(guild, executorId, {
        bucket: 'guildTamper',
        reason: `Modified protected guild security setting(s): ${touched.join(', ')}`,
        hits,
      });
    }
  }
}

export async function handleBotJoinSecurity(member: GuildMember, client: Client): Promise<boolean> {
  if (!member?.user?.bot || !isConfiguredGuildId(member.guild?.id)) return false;
  if (isTrustedBotId(member.guild, member.id)) return false;
  const mode = osiMode();
  const forceAutoBan = await isAutoBanUnapprovedBotsEnabled(member.guild.id);
  if (mode === 'off' && !forceAutoBan) return false;

  const audit = await fetchAuditActor(member.guild, AuditLogEvent.BotAdd, member.id, { windowMs: 20000 });
  if (audit.actorId && await isBotAddAllowedActor(member.guild, audit.actorId, client.user?.id)) {
    return false;
  }
  const outcome = await banUnapprovedBot(member.guild, member.id, audit.actorId, { forceAutoBan });
  if (outcome === 'already_handled') return true;

  if (audit.actorId && mode === 'enforce') {
    const hits = recordSlidingHit(member.guild.id, audit.actorId, 'botAdd', member.id);
    await quarantineExecutor(member.guild, audit.actorId, {
      bucket: 'botAdd',
      reason: `Added unapproved bot <@${member.id}> (\`${member.id}\`, bot action: \`${outcome}\`)`,
      hits,
    });
  } else {
    recordOsiEvent({
      guildId: member.guild.id,
      category: 'antinuke',
      bucket: 'botAdd',
      actorId: audit.actorId ?? null,
      targetId: member.id,
      severity: 3,
      actionTaken: outcome,
      details: { botUsername: member.user.username, mode, forceAutoBan },
    });
    await sendSecurityAlertEmbed(member.guild, {
      title: 'OPUS SECURITY INTEGRITY  ·  UNAPPROVED BOT AUTO-BANNED',
      level: 3,
      description: [
        `**Bot:** <@${member.id}> (\`${member.id}\`)`,
        `**Invited by:** ${audit.actorId ? `<@${audit.actorId}> (\`${audit.actorId}\`)` : 'Unverified in audit log'}`,
        `**Bot action:** \`${outcome}\``,
        `**Staff action:** None (\`mode=${mode}\`, bot-only guard active)`,
      ].join('\n'),
    });
  }
  return outcome === 'banned';
}

type QuarantineReleaseResult = { ok: true; restored: string[]; missing: string[]; record: QuarantineRecord; emailRecovery: string } | { ok: false; error: string };

function finalizeQuarantine(record: QuarantineRecord, actorId: string, reason: string, status: 'released' | 'banned', roles: string[] | null): QuarantineRecord {
  const incident = record.incident_id === null ? null : store.get(record.incident_id);
  if (record.incident_id !== null && (!incident || incident.guild_id !== record.guild_id || incident.target_id !== record.user_id)) {
    throw new Error('Quarantine incident linkage is invalid. Manual review required.');
  }
  const now = Date.now();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = db.prepare("UPDATE osi_quarantines SET status=?, resolved_by=?, resolution_note=?, resolved_at=?, updated_at=? WHERE id=? AND status='active'")
      .run(status, actorId, reason, now, now, record.id);
    if (result.changes !== 1) throw new Error('Quarantine changed concurrently.');
    if (incident) {
      const resolved = db.prepare('UPDATE authority_incidents SET status=?, decision_actor_id=?, decision_at=?, restoration_actor_id=?, restoration_at=?, last_error=NULL, updated_at=? WHERE id=? AND status=?')
        .run(status === 'released' ? 'quarantine_released' : 'quarantine_banned', actorId, now, status === 'released' ? actorId : null, status === 'released' ? now : null, now, incident.id, incident.status);
      if (resolved.changes !== 1) throw new Error('Linked authority incident changed concurrently.');
      store.appendJournal(record.guild_id, incident.id, status === 'released' ? 'quarantine_release_verified' : 'quarantine_ban_verified', actorId, { quarantineId: record.id, previousStatus: incident.status, reason, roles }, now);
    }
    if (roles !== null) {
      db.prepare('INSERT INTO authority_member_snapshots(guild_id,member_id,roles_json,updated_at) VALUES (?,?,?,?) ON CONFLICT(guild_id,member_id) DO UPDATE SET roles_json=excluded.roles_json,updated_at=excluded.updated_at')
        .run(record.guild_id, record.user_id, JSON.stringify(roles), now);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return getQuarantineById(record.id)!;
}

export async function releaseQuarantine(
  guild: Guild,
  quarantineId: number,
  actorId: string,
  reason = 'Released by Founder'
): Promise<QuarantineReleaseResult> {
  if (actorId !== guild.ownerId && !await isTrustedSupremeAuthority(guild, actorId)) {
    return { ok: false, error: 'Only the Server Owner (Founder) or an independent Supreme Authority reviewer may release an OSI quarantine.' };
  }
  const initial = getQuarantineById(quarantineId);
  if (!initial || initial.guild_id !== guild.id) return { ok: false, error: 'Quarantine record not found.' };
  if (initial.user_id === actorId && actorId !== guild.ownerId) return { ok: false, error: 'Supreme Authority cannot release its own quarantine.' };
  return withActorLock(guild.id, initial.user_id, async () => {
    const record = getQuarantineById(quarantineId);
    if (!record || record.status !== 'active') return { ok: false, error: 'Quarantine is no longer active.' };
    const linked = record.incident_id === null ? null : store.get(record.incident_id);
    if (record.incident_id !== null && (!linked || linked.guild_id !== guild.id || linked.target_id !== record.user_id)) {
      return { ok: false, error: 'Quarantine incident linkage is invalid. Manual review required.' };
    }
    const member = await guild.members.fetch({ user: record.user_id, force: true, cache: true }).catch(() => null);
    if (!member) return { ok: false, error: 'Quarantined member is unavailable; no state was resolved.' };
    const bot = guild.members.me ?? await guild.members.fetchMe().catch(() => null);
    if (!bot) return { ok: false, error: 'Bot member is unavailable; no state was resolved.' };
    const strippedIds = cleanRoleIds(JSON.parse(record.stripped_roles_json) as string[]);
    const missing: string[] = [];
    const toAdd: string[] = [];
    const supremeRoleId = getGuildConfig(guild.id).supremeAuthorityRoleId;
    for (const id of strippedIds) {
      if (member.roles.cache.has(id)) continue;
      const role = guild.roles.cache.get(id) ?? await guild.roles.fetch(id).catch(() => null);
      if (!role || role.managed || role.position >= bot.roles.highest.position || id === supremeRoleId) missing.push(id);
      else toAdd.push(id);
    }
    if (missing.length) return { ok: false, error: 'Cannot verify restoration of all stripped roles; quarantine remains active: ' + missing.join(', ') };
    let verified: GuildMember;
    let updated: QuarantineRecord;
    const releaseInternal = beginInternalMemberOp(guild.id, record.user_id);
    try {
      for (const id of toAdd) {
        await member.roles.add(id, `OSI Unquarantine #${record.id} by ${actorId}: ${reason}`.slice(0, 480));
      }
      verified = await guild.members.fetch({ user: record.user_id, force: true, cache: true });
      if (!verified || strippedIds.some(id => !verified.roles.cache.has(id))) {
        throw new Error('Discord did not confirm restoration of all stripped roles.');
      }
      const snapshot = cleanRoleIds([...verified.roles.cache.keys()].filter(id => id !== guild.id && !verified.roles.cache.get(id)?.managed));
      updated = finalizeQuarantine(record, actorId, reason, 'released', snapshot);
    } catch (error) {
      console.error('[OSI] Quarantine release failed:', record.id, error instanceof Error ? error.message : String(error));
      return { ok: false, error: 'Release could not be verified. Quarantine remains active.' };
    } finally {
      releaseInternal();
    }
    let emailRecovery = 'unchanged';
    try {
      const { syncMemberEmailOnRoleUpdate } = await import('./emailService.js');
      emailRecovery = await syncMemberEmailOnRoleUpdate(verified);
    } catch (error) {
      emailRecovery = 'retry_pending';
      console.error('[OSI] Email recovery after quarantine release failed:', record.id, error instanceof Error ? error.message : String(error));
    }
    return { ok: true, restored: strippedIds, missing: [], record: updated, emailRecovery };
  });
}

export async function banQuarantinedActor(
  guild: Guild,
  quarantineId: number,
  actorId: string,
  reason = 'Confirmed Anti-Nuke violation by Founder'
): Promise<{ ok: true; record: QuarantineRecord } | { ok: false; error: string }> {
  if (actorId !== guild.ownerId) {
    return { ok: false, error: 'Only the Server Owner (Founder) may permanently ban a quarantined actor.' };
  }
  const initial = getQuarantineById(quarantineId);
  if (!initial || initial.guild_id !== guild.id) return { ok: false, error: 'Quarantine record not found.' };
  return withActorLock(guild.id, initial.user_id, async () => {
    const record = getQuarantineById(quarantineId);
    if (!record || record.status !== 'active') return { ok: false, error: 'Quarantine is no longer active.' };
    const member = await guild.members.fetch({ user: record.user_id, force: true, cache: true }).catch(() => null);
    const me = guild.members.me ?? await guild.members.fetchMe().catch(() => null);
    if (member && (member.roles?.highest?.position ?? 0) >= (me?.roles?.highest?.position ?? 0)) {
      return { ok: false, error: 'Target member holds a role at or above Opus System in Discord hierarchy.' };
    }
    try {
      await guild.members.ban(record.user_id, { reason: `OSI Anti-Nuke #${record.id} by Founder: ${reason}`.slice(0, 480) });
      return { ok: true, record: finalizeQuarantine(record, actorId, reason, 'banned', null) };
    } catch (error) {
      console.error('[OSI] Quarantine ban resolution failed:', record.id, error instanceof Error ? error.message : String(error));
      return { ok: false, error: 'Ban resolution could not be verified. Manual review required.' };
    }
  });
}

export async function handleOsiButtonInteraction(interaction: ButtonInteraction<'cached'>): Promise<boolean> {
  if (!interaction.isButton() || !interaction.customId.startsWith('osi:')) return false;
  if (!isConfiguredGuildId(interaction.guildId)) return false;
  if (osiMode() === 'off') {
    await interaction.reply({ content: 'Opus Security Integrity is temporarily disabled.', flags: MessageFlags.Ephemeral });
    return true;
  }
  const [, action, rawId] = interaction.customId.split(':');
  const id = Number(rawId);
  if (!Number.isSafeInteger(id) || id <= 0) return false;
  if (interaction.user.id !== interaction.guild.ownerId && (action !== 'unquarantine' || !await isTrustedSupremeAuthority(interaction.guild, interaction.user.id))) {
    await interaction.reply({ content: 'Only the Server Owner (Founder) or an authorized independent Supreme Authority reviewer may release a quarantine.', flags: MessageFlags.Ephemeral });
    return true;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  if (action === 'unquarantine') {
    const res = await releaseQuarantine(interaction.guild, id, interaction.user.id);
    if (!res.ok) {
      await interaction.editReply('OSI: ' + safeOsiText(res.error, 400));
      return true;
    }
    if ('message' in interaction && interaction.message?.editable) {
      await interaction.message.edit({ components: [] }).catch(() => {});
    }
    await interaction.editReply(
      `OSI #${id}: Released <@${res.record.user_id}>. Restored ${res.restored.length} role(s)` +
      `. Email reconciliation: ${res.emailRecovery}.`
    );
    return true;
  }

  if (action === 'ban') {
    const res = await banQuarantinedActor(interaction.guild, id, interaction.user.id);
    if (!res.ok) {
      await interaction.editReply('OSI: ' + safeOsiText(res.error, 400));
      return true;
    }
    if ('message' in interaction && interaction.message?.editable) {
      await interaction.message.edit({ components: [] }).catch(() => {});
    }
    await interaction.editReply(`OSI #${id}: Permanently banned <@${res.record.user_id}>.`);
    return true;
  }

  await interaction.editReply('Unknown OSI action.');
  return true;
}
