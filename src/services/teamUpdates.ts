import { AuditLogEvent, ContainerBuilder, MessageFlags, TextDisplayBuilder, escapeMarkdown } from 'discord.js';
import type { Guild, GuildMember, GuildTextBasedChannel } from 'discord.js';
import { getGuildConfig, isConfiguredGuildId } from '../config.js';
import { COLORS } from '../constants.js';

export type TeamUpdateMode = 'promote' | 'demote' | 'add' | 'remove' | 'sync' | 'update' | 'leave';

export type TeamUpdatePayloadInput = {
  guild: Guild;
  userId: string;
  avatarUrl?: string | null;
  addedIds: string[];
  removedIds: string[];
  currentIds: string[];
  mode?: TeamUpdateMode;
  actorId?: string | null;
  sourceLabel?: string | null;
  reason?: string | null;
  roleNames?: Map<string, string>;
};

const DEDUPE_TTL_MS = 12_000;
const recentAnnouncements = new Map<string, number>();

function cleanExpiredDedupe(): void {
  const now = Date.now();
  for (const [key, expiresAt] of recentAnnouncements.entries()) {
    if (expiresAt <= now) recentAnnouncements.delete(key);
  }
}

function makeDedupeKey(guildId: string, userId: string, beforeIds: string[], afterIds: string[]): string {
  const prev = [...new Set(beforeIds)].sort().join(',');
  const next = [...new Set(afterIds)].sort().join(',');
  return `${guildId}:${userId}:${prev}=>${next}`;
}

export function markTeamUpdateAnnounced(guildId: string, userId: string, beforeIds: string[], afterIds: string[]): boolean {
  cleanExpiredDedupe();
  const key = makeDedupeKey(guildId, userId, beforeIds, afterIds);
  const existing = recentAnnouncements.get(key);
  if (existing && existing > Date.now()) return false;
  recentAnnouncements.set(key, Date.now() + DEDUPE_TTL_MS);
  return true;
}

export function collectPersonnelRoleIds(guildId: string): Set<string> {
  const cfg = getGuildConfig(guildId);
  const excluded = new Set(
    [
      guildId,
      cfg.verifiedRoleId,
      cfg.staffPingRoleId,
      cfg.unlinkedRoleId,
      cfg.linkedRoleId,
      cfg.muteRoleId,
      cfg.botRoleId,
      cfg.botsRoleId,
      cfg.botPermsRoleId,
      cfg.staffManagementRoleId,
      cfg.developmentManagementRoleId,
      cfg.developmentAccessRoleId,
    ].filter((id): id is string => Boolean(id && /^\d{17,20}$/.test(id))),
  );

  const ids = new Set<string>();
  const add = (value?: string | null) => {
    if (value && /^\d{17,20}$/.test(value) && !excluded.has(value)) ids.add(value);
  };

  for (const id of cfg.roleBranches?.staff ?? []) add(id);
  for (const id of cfg.roleBranches?.development ?? []) add(id);
  for (const id of cfg.roleBranches?.specialties ?? []) add(id);
  for (const id of cfg.teamRoleIds ?? []) add(id);
  for (const targetId of Object.values(cfg.roleSync?.roleMap ?? {})) add(targetId);

  return ids;
}

export function extractPersonnelRoleIds(guildId: string, roleIds: Iterable<string>): string[] {
  const tracked = collectPersonnelRoleIds(guildId);
  return [...new Set([...roleIds].filter((id) => tracked.has(id)))].sort();
}

function resolveRoleName(guild: Guild, id: string, fallbackNames?: Map<string, string>): string {
  return guild.roles?.cache?.get(id)?.name ?? fallbackNames?.get(id) ?? id;
}

function summarizeUpdate(input: TeamUpdatePayloadInput): {
  tag: string;
  color: number;
  line: string;
} {
  const { guild, userId, addedIds, removedIds, mode = 'update', roleNames } = input;
  const addedSummary = addedIds.map((id) => `**${escapeMarkdown(resolveRoleName(guild, id, roleNames))}**`).join(', ');
  const removedSummary = removedIds.map((id) => `**${escapeMarkdown(resolveRoleName(guild, id, roleNames))}**`).join(', ');

  if (mode === 'leave') {
    return {
      tag: 'TEAM UPDATES  ·  DEPARTURE',
      color: COLORS.warn,
      line: `<@${userId}> left the server.`,
    };
  }
  if (mode === 'promote') {
    return {
      tag: 'TEAM UPDATES  ·  PROMOTION',
      color: COLORS.success,
      line: addedIds.length
        ? `<@${userId}> was promoted to ${addedSummary}.`
        : `<@${userId}> was promoted.`,
    };
  }
  if (mode === 'demote') {
    return {
      tag: 'TEAM UPDATES  ·  DEMOTION',
      color: COLORS.warn,
      line: addedIds.length
        ? `<@${userId}> was demoted to ${addedSummary}.`
        : removedIds.length
          ? `<@${userId}> was demoted from ${removedSummary}.`
          : `<@${userId}> stepped down from the team.`,
    };
  }
  if (mode === 'add' || (addedIds.length && !removedIds.length)) {
    return {
      tag: 'TEAM UPDATES  ·  ROLE ADDED',
      color: COLORS.success,
      line: `<@${userId}> was given ${addedSummary}.`,
    };
  }
  if (mode === 'remove' || (removedIds.length && !addedIds.length)) {
    return {
      tag: 'TEAM UPDATES  ·  ROLE REMOVED',
      color: COLORS.warn,
      line: `${removedSummary} was removed from <@${userId}>.`,
    };
  }
  return {
    tag: 'TEAM UPDATES  ·  ROLE UPDATE',
    color: COLORS.info,
    line: `<@${userId}>: +${addedSummary || 'none'} / -${removedSummary || 'none'}.`,
  };
}

// Intentionally omits reason, actor, source, and other held roles to prevent internal leaks.
export function buildTeamUpdatePayload(input: TeamUpdatePayloadInput) {
  const summary = summarizeUpdate(input);
  const container = new ContainerBuilder()
    .setAccentColor(summary.color)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(`-# ${summary.tag}\n${summary.line}`));

  return {
    flags: MessageFlags.IsComponentsV2,
    components: [container],
    allowedMentions: { parse: [] as never[], users: [] as string[], roles: [] as string[] },
  };
}

async function resolveTeamUpdatesChannel(guild: Guild): Promise<GuildTextBasedChannel | null> {
  const channelId = getGuildConfig(guild.id).teamUpdates?.channelId;
  if (!channelId) return null;
  const channel = guild.channels?.cache?.get(channelId) ?? (await guild.channels?.fetch?.(channelId).catch(() => null));
  if (!channel || !channel.isTextBased() || !('send' in channel)) return null;
  return channel as GuildTextBasedChannel;
}

export async function announceTeamUpdate(input: TeamUpdatePayloadInput & { beforeIds?: string[] }): Promise<boolean> {
  const { guild, userId, addedIds, removedIds, currentIds } = input;
  if (!guild || !isConfiguredGuildId(guild.id)) return false;
  if (!addedIds.length && !removedIds.length) return false;
  if (!getGuildConfig(guild.id).teamUpdates?.channelId) return false;

  const beforeIds =
    input.beforeIds ??
    [...new Set([...currentIds.filter((id) => !addedIds.includes(id)), ...removedIds])].sort();

  if (!markTeamUpdateAnnounced(guild.id, userId, beforeIds, currentIds)) {
    return false;
  }

  const channel = await resolveTeamUpdatesChannel(guild);
  if (!channel) return false;

  const payload = buildTeamUpdatePayload(input);
  const sent = await channel
    .send(payload as Parameters<typeof channel.send>[0])
    .catch((err) => {
      console.error('[team-updates] Failed to post announcement:', guild.id, userId, err instanceof Error ? err.message : String(err));
      return null;
    });
  return Boolean(sent);
}

async function resolveManualAuditExecutor(guild: Guild, userId: string): Promise<string | null> {
  if (typeof guild.fetchAuditLogs !== 'function') return null;
  try {
    const logs = await guild.fetchAuditLogs({ type: AuditLogEvent.MemberRoleUpdate, limit: 10 });
    const now = Date.now();
    for (const entry of logs.entries.values()) {
      if (entry.targetId !== userId) continue;
      if (now - entry.createdTimestamp > 15_000) continue;
      if (entry.executorId && entry.executorId !== guild.client?.user?.id) {
        return entry.executorId;
      }
    }
  } catch {
    // Ignore audit log read failures.
  }
  return null;
}

export async function announceTeamUpdateFromMemberDiff(
  previous: Pick<GuildMember, 'id' | 'roles'> | null | undefined,
  member: GuildMember,
  options: {
    mode?: TeamUpdateMode;
    actorId?: string | null;
    sourceLabel?: string | null;
    reason?: string | null;
  } = {},
): Promise<boolean> {
  if (!member || member.user?.bot || !isConfiguredGuildId(member.guild?.id)) return false;
  if (!getGuildConfig(member.guild.id).teamUpdates?.channelId) return false;

  const beforeIds = previous ? extractPersonnelRoleIds(member.guild.id, previous.roles.cache.keys()) : [];
  const afterIds = extractPersonnelRoleIds(member.guild.id, member.roles.cache.keys());

  const addedIds = afterIds.filter((id) => !beforeIds.includes(id));
  const removedIds = beforeIds.filter((id) => !afterIds.includes(id));
  if (!addedIds.length && !removedIds.length) return false;

  const actorId = options.actorId !== undefined
    ? options.actorId
    : await resolveManualAuditExecutor(member.guild, member.id);

  return announceTeamUpdate({
    guild: member.guild,
    userId: member.id,
    avatarUrl: typeof member.user?.displayAvatarURL === 'function' ? member.user.displayAvatarURL({ size: 256 }) : null,
    beforeIds,
    addedIds,
    removedIds,
    currentIds: afterIds,
    mode: options.mode ?? 'update',
    actorId,
    sourceLabel: options.sourceLabel ?? (actorId ? null : 'Discord Server Role Update'),
    reason: options.reason ?? null,
  });
}

export async function announceTeamDeparture(member: GuildMember): Promise<boolean> {
  if (!member || member.user?.bot || !isConfiguredGuildId(member.guild?.id)) return false;
  if (!getGuildConfig(member.guild.id).teamUpdates?.channelId) return false;
  const formerIds = extractPersonnelRoleIds(member.guild.id, member.roles.cache.keys());
  if (!formerIds.length) return false;

  return announceTeamUpdate({
    guild: member.guild,
    userId: member.id,
    avatarUrl: typeof member.user?.displayAvatarURL === 'function' ? member.user.displayAvatarURL({ size: 256 }) : null,
    beforeIds: formerIds,
    addedIds: [],
    removedIds: formerIds,
    currentIds: [],
    mode: 'leave',
    sourceLabel: 'Member Left or Removed',
  });
}
