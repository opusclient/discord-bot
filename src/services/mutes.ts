import { withAuthorizedRoleMutation } from './roleIntegrity.js';
// Mute business logic: manages the Muted role + per-channel overwrites, role assign/remove, cases, timers.
import { ChannelType, PermissionsBitField } from 'discord.js';
import type { Guild, GuildMember, GuildChannel, GuildBasedChannel, Role } from 'discord.js';

type MuteActionOptions = {
  moderatorId: string;
  reason?: string | null;
  durationMs?: number | null;
  clientId?: string | null;
  dm?: boolean;
};

type UnmuteActionOptions = Omit<MuteActionOptions, 'durationMs' | 'dm'> & {
  userId: string;
  member?: GuildMember | null;
};

type TimeoutActionOptions = Omit<MuteActionOptions, 'durationMs'> & {
  durationMs: number;
};

import { MAX_TIMEOUT_MS } from '../constants.js';
import { getGuildConfig, updateFileConfig } from '../config.js';
import { createCase, getActiveCases, hideCase, revokeCase, setCaseStatus } from '../db.js';
import type { CaseRecord } from '../db.js';
import { logCase, updateCaseLogMessage } from './log.js';
import { sendPunishmentDm } from './notify.js';
import { cancelCaseTimer, scheduleCase } from './scheduler.js';

// Finds or creates the Muted role (config.muteRoleId takes priority; the created role id is persisted).
export async function ensureMuteRole(guild: Guild, { createIfMissing = true, reason = 'Mute role setup' }: { createIfMissing?: boolean; reason?: string } = {}): Promise<Role | null> {
  const cfg = getGuildConfig(guild.id);
  let role = cfg.muteRoleId ? await guild.roles.fetch(cfg.muteRoleId).catch(() => null) : null;

  if (!role) {
    role =
      guild.roles.cache.find(
        (r) => !r.managed && r.name.toLowerCase() === String(cfg.muteRoleName).toLowerCase(),
      ) ?? null;
  }
  if (!role && !createIfMissing) return null;
  if (!role) {
    role = await guild.roles.create({
      name: cfg.muteRoleName,
      color: '#030408',
      hoist: false,
      mentionable: false,
      permissions: [],
      reason,
    });
    console.log(`[mute] Created the "${role.name}" role (${role.id}).`);
  }
  if (cfg.muteRoleId !== role.id) {
    updateFileConfig({ muteRoleId: role.id }, guild.id);
    console.log(`[mute] Saved muteRoleId=${role.id} to config.json.`);
  }
  return role;
}

// Channel overwrite applied to every channel for the Muted role. Voice channels also
// carry a text chat, so the text restrictions apply there too (not just Speak/Stream).
export function muteOverwriteOptions(channel: GuildChannel) {
  const text = {
    SendMessages: false,
    SendMessagesInThreads: false,
    // Inherit @everyone's AddReactions so muted members keep minimal vote/reaction access
    // in channels that permit it while clearing any legacy deny overwrite.
    AddReactions: null as boolean | null,
    CreatePublicThreads: false,
    CreatePrivateThreads: false,
    SendVoiceMessages: false,
    SendPolls: false,
    UseApplicationCommands: false,
  };
  if (channel.isVoiceBased()) {
    return { ...text, Connect: false, Speak: false, Stream: false };
  }
  return { ...text, Speak: false };
}

// The "muted bot commands" channel is the one place muted users may still talk/use commands.
export function mutedCmdsOverwriteOptions(channel: GuildChannel) {
  if (channel.isVoiceBased()) return { ViewChannel: true, Connect: true, Speak: true };
  return {
    ViewChannel: true,
    SendMessages: true,
    SendMessagesInThreads: true,
    AddReactions: false,
    ReadMessageHistory: true,
    UseApplicationCommands: true,
  };
}

// @everyone is locked out of the muted-commands channel; muted users/staff/the bot keep explicit allows.
export function mutedCmdsEveryoneOptions(channel: GuildChannel) {
  if (channel.isVoiceBased()) return { ViewChannel: false, Connect: false, SendMessages: false };
  return {
    ViewChannel: false,
    SendMessages: false,
    AddReactions: false,
    CreatePublicThreads: false,
    CreatePrivateThreads: false,
  };
}

export async function applyMutedCmdsOverwrite(channel: GuildChannel, role: Role, reason: string = 'Allow muted users to use commands here'): Promise<void> {
  const guild = channel.guild;

  // Hide the channel from everyone else.
  await channel.permissionOverwrites.edit(guild.roles.everyone, mutedCmdsEveryoneOptions(channel), { reason });

  // Muted users keep full access (view + chat + slash commands).
  await channel.permissionOverwrites.edit(role, mutedCmdsOverwriteOptions(channel), { reason });

  // Staff keeps access to watch what muted users are doing there.
  const cfg = getGuildConfig(guild.id);
  if (cfg.modRoleId && cfg.modRoleId !== role.id) {
    const modRole = guild.roles.cache.get(cfg.modRoleId) ?? (await guild.roles.fetch(cfg.modRoleId).catch(() => null));
    if (modRole) {
      await channel.permissionOverwrites.edit(
        modRole,
        channel.isVoiceBased()
          ? { ViewChannel: true, Connect: true, Speak: true }
          : { ViewChannel: true, SendMessages: true, ReadMessageHistory: true, UseApplicationCommands: true },
        { reason },
      );
    }
  }

  // The bot must still be able to post/refresh its notice in the sealed channel.
  // Never fall back to @everyone here - an allow for @everyone would unseal the channel.
  const botRole =
    (cfg.botRoleId ? guild.roles.cache.get(cfg.botRoleId) : null) ?? guild.members.me?.roles.highest ?? null;
  if (botRole && botRole.id !== role.id && botRole.id !== guild.id) {
    await channel.permissionOverwrites.edit(
      botRole,
      { ViewChannel: true, SendMessages: true, EmbedLinks: true, ReadMessageHistory: true },
      { reason },
    );
  }
}

export function isMuteInternalChannel(channel: GuildChannel, policy?: ReturnType<typeof getGuildConfig>): boolean {
  const cfg = policy ?? getGuildConfig(channel.guild?.id);
  const ids = cfg.muteInternalCategoryIds ?? [];
  if (!Array.isArray(ids) || !ids.length) return false;
  return ids.includes(channel.id) || ids.includes(channel.parentId ?? '');
}

export async function applyMuteOverwrite(channel: GuildChannel, role: Role, reason: string = 'Apply Muted role restrictions'): Promise<void> {
  if (isMuteInternalChannel(channel)) {
    if (channel.permissionOverwrites.cache.has(role.id)) {
      await channel.permissionOverwrites.delete(role, reason);
    }
    return;
  }
  await channel.permissionOverwrites.edit(role, muteOverwriteOptions(channel), { reason });
}

// Applies the overwrite to every existing channel (categories are skipped).
// The muted-commands channel is excluded and explicitly kept open for muted users.
export async function applyMuteOverwritesAll(guild: Guild, role: Role): Promise<{ ok: number; failed: number }> {
  const cfg = getGuildConfig(guild.id);
  let ok = 0;
  let failed = 0;
  for (const channel of guild.channels.cache.values()) {
    if (!('permissionOverwrites' in channel)) continue;
    try {
      if (cfg.mutedBotCmdsChannelId && channel.id === cfg.mutedBotCmdsChannelId) {
        await applyMutedCmdsOverwrite(channel, role);
      } else {
        await applyMuteOverwrite(channel, role);
      }
      ok += 1;
    } catch {
      failed += 1;
    }
  }
  return { ok, failed };
}

// Applies a mute: assigns the role, creates the case, logs it and schedules the timer.
export async function applyMute(guild: Guild, member: GuildMember, { moderatorId, reason = null, durationMs = null, clientId = null, dm = true }: MuteActionOptions) {
  const role = await ensureMuteRole(guild);
  if (!role) throw new Error('Muted role unavailable');
  const caseRow = createCase({
    guildId: guild.id,
    userId: member.id,
    moderatorId,
    type: 'mute',
    reason,
    durationMs,
  });
  try {
    await withAuthorizedRoleMutation(member, { action: 'add', roles: role, reason: `Mute - Case #${caseRow.case_number}${reason ? ` | ${reason}` : ''}`, actorId: moderatorId });
  } catch (err) {
    setCaseStatus(caseRow.id, 'removed');
    hideCase(caseRow.id);
    throw err;
  }
  if (member.voice?.channelId) {
    await member.voice
      .disconnect(`Mute - Case #${caseRow.case_number}${reason ? ` | ${reason}` : ''}`.slice(0, 512))
      .catch(() => {});
  }
  if (durationMs) scheduleCase(caseRow.id);
  await logCase(guild, caseRow, { clientId });
  if (dm) await sendPunishmentDm(member, { guild, caseRow, clientId });
  return { caseRow, role };
}

// Removes a mute: removes the Muted role and marks existing active mute cases Revoked in place
// (without creating a redundant unmute record). Returns null when there is nothing to unmute.
export async function removeMute(
  guild: Guild,
  { userId, member = null, moderatorId, reason = null, clientId = null }: UnmuteActionOptions,
): Promise<{ revokedCases: CaseRecord[]; roleRemoved: boolean } | null> {
  const cfg = getGuildConfig(guild.id);
  const activeMutes = getActiveCases(guild.id, userId, 'mute');
  const hasRole = Boolean(cfg.muteRoleId && member?.roles?.cache?.has(cfg.muteRoleId));
  if (!activeMutes.length && !hasRole) return null;

  let roleRemoved = false;
  if (member && cfg.muteRoleId && hasRole) {
    await withAuthorizedRoleMutation(member, {
      action: 'remove',
      roles: cfg.muteRoleId,
      reason: `Unmute${reason ? ` | ${reason}` : ''}`,
      actorId: moderatorId,
    })
      .then(() => { roleRemoved = true; })
      .catch((err: unknown) => {
        console.error(`[mute] Failed to remove the Muted role from ${userId}:`, err instanceof Error ? err.message : String(err));
        throw err;
      });
  }

  const revokeReason = reason?.trim() || 'Unmuted by staff';
  const revokedCases: CaseRecord[] = [];
  for (const c of activeMutes) {
    cancelCaseTimer(c.id);
    const updated = revokeCase(c.id, { moderatorId, reason: revokeReason });
    if (updated) {
      revokedCases.push(updated);
      await updateCaseLogMessage(guild, updated, { clientId });
    }
  }
  return { revokedCases, roleRemoved };
}

export function isMemberTimedOut(member: GuildMember | null | undefined): boolean {
  if (!member) return false;
  if (typeof member.isCommunicationDisabled === 'function') {
    return member.isCommunicationDisabled();
  }
  return Boolean(
    member.communicationDisabledUntilTimestamp && member.communicationDisabledUntilTimestamp > Date.now(),
  );
}

// Applies a native Discord timeout backed by a unified moderation case and DM/log flow.
export async function applyTimeout(
  guild: Guild,
  member: GuildMember,
  { moderatorId, reason = null, durationMs, clientId = null, dm = true }: TimeoutActionOptions,
) {
  if (!Number.isFinite(durationMs) || durationMs <= 0 || durationMs > MAX_TIMEOUT_MS) {
    throw new Error('Discord timeouts must be between 1 second and 28 days.');
  }
  if (member.permissions?.has?.(PermissionsBitField.Flags.Administrator)) {
    throw new Error('Cannot timeout an administrator.');
  }

  const caseRow = createCase({
    guildId: guild.id,
    userId: member.id,
    moderatorId,
    type: 'timeout',
    reason,
    durationMs,
  });
  try {
    await member.timeout(
      durationMs,
      `Timeout - Case #${caseRow.case_number}${reason ? ` | ${reason}` : ''}`.slice(0, 512),
    );
  } catch (err) {
    setCaseStatus(caseRow.id, 'removed');
    hideCase(caseRow.id);
    throw err;
  }

  scheduleCase(caseRow.id);
  await logCase(guild, caseRow, { clientId });
  if (dm) await sendPunishmentDm(member, { guild, caseRow, clientId });
  return { caseRow };
}

// Clears an active native Discord timeout and marks active timeout cases Revoked in place.
export async function removeTimeout(
  guild: Guild,
  { userId, member = null, moderatorId, reason = null, clientId = null }: UnmuteActionOptions,
): Promise<{ revokedCases: CaseRecord[]; timeoutCleared: boolean } | null> {
  const activeTimeouts = getActiveCases(guild.id, userId, 'timeout');
  const hasTimeout = isMemberTimedOut(member);
  if (!activeTimeouts.length && !hasTimeout) return null;

  let timeoutCleared = false;
  if (member && hasTimeout) {
    await member
      .timeout(null, `Timeout removed${reason ? ` | ${reason}` : ''}`.slice(0, 512))
      .then(() => { timeoutCleared = true; })
      .catch((err: unknown) => {
        console.error(`[timeout] Failed to clear native timeout for ${userId}:`, err instanceof Error ? err.message : String(err));
        throw err;
      });
  }

  const revokeReason = reason?.trim() || 'Timeout removed by staff';
  const revokedCases: CaseRecord[] = [];
  for (const c of activeTimeouts) {
    cancelCaseTimer(c.id);
    const updated = revokeCase(c.id, { moderatorId, reason: revokeReason });
    if (updated) {
      revokedCases.push(updated);
      await updateCaseLogMessage(guild, updated, { clientId });
    }
  }
  return { revokedCases, timeoutCleared };
}
