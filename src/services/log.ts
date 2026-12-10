import { getGuildConfig, isConfiguredGuildId } from '../config.js';
import { setCaseLogMessage } from '../db.js';
import { buildCaseEmbed } from '../utils/embeds.js';
import { archiveLogMessage } from './logIntegrityStore.js';
import type { Guild, EmbedBuilder, MessageCreateOptions, Message } from 'discord.js';
import type { CaseRecord } from '../db.js';

export type LogOptions = {
  content?: string | null;
  files?: MessageCreateOptions['files'];
  allowedMentions?: MessageCreateOptions['allowedMentions'];
};

export async function sendChannelLog(
  guild: Guild,
  channelId: string,
  embed: EmbedBuilder,
  { content = null, files = [], allowedMentions = { parse: [] } }: LogOptions = {}
): Promise<Message | null> {
  try {
    if (!channelId || !guild || !isConfiguredGuildId(guild.id)) return null;
    const channel = guild.channels.cache.get(channelId) ??
      await guild.channels.fetch(channelId).catch(() => null);
    if (!channel || !channel.isTextBased() || !('send' in channel) || typeof channel.send !== 'function') {
      console.warn('[log] Log channel is missing or not text-based:', channelId);
      return null;
    }
    const sent = await channel.send({
      content: content ?? undefined,
      embeds: [embed],
      files,
      allowedMentions
    });
    const cfg = getGuildConfig(guild.id);
    if ([cfg.auditLogChannelId, cfg.modLogChannelId,
      cfg.logChannels?.automodChannelId, cfg.logChannels?.punishmentChannelId, cfg.tickets?.logChannelId].filter(Boolean).includes(channelId)) {
      await archiveLogMessage(sent).catch(error =>
        console.error('[log-integrity] Cannot archive outgoing log:', error instanceof Error ? error.message : String(error)));
    }
    return sent;
  } catch (error) {
    console.error('[log] Failed to write to channel', channelId, error instanceof Error ? error.message : String(error));
    return null;
  }
}

export async function sendModLog(guild: Guild, embed: EmbedBuilder, options: LogOptions = {}) {
  return sendChannelLog(guild, getGuildConfig(guild.id).modLogChannelId, embed, options);
}

export async function sendAutoModLog(guild: Guild, embed: EmbedBuilder, options: LogOptions = {}) {
  return sendChannelLog(guild, getGuildConfig(guild.id).logChannels?.automodChannelId, embed, options);
}

export async function sendBlacklistLog(guild: Guild, embed: EmbedBuilder, options: LogOptions = {}) {
  return sendChannelLog(guild, getGuildConfig(guild.id).modLogChannelId, embed, options);
}

export async function sendPunishmentLog(guild: Guild, embed: EmbedBuilder, options: LogOptions = {}) {
  return sendChannelLog(guild, getGuildConfig(guild.id).logChannels?.punishmentChannelId ?? '', embed, options);
}

export async function sendMessageActivityLog(guild: Guild, embed: EmbedBuilder, options: LogOptions = {}) {
  return sendChannelLog(guild, getGuildConfig(guild.id).modLogChannelId, embed, options);
}

export async function logCase(
  guild: Guild,
  caseRow: CaseRecord,
  { clientId = null }: { clientId?: string | null } = {}
) {
  const embed = buildCaseEmbed(caseRow, { clientId });
  const cfg = getGuildConfig(guild.id);
  let sent: Message | null = null;
  if (caseRow.type === 'blacklisted') {
    sent = await sendBlacklistLog(guild, embed);
  } else if (cfg.logChannels?.punishmentChannelId && ['warn', 'mute', 'timeout', 'kick', 'ban'].includes(caseRow.type)) {
    sent = await sendPunishmentLog(guild, embed);
  } else if ((caseRow.moderator_id === clientId && clientId) || caseRow.moderator_id === 'system') {
    sent = await sendAutoModLog(guild, embed);
  } else {
    sent = await sendModLog(guild, embed);
  }
  if (sent?.id && sent?.channelId) {
    setCaseLogMessage(caseRow.id, sent.channelId, sent.id);
  }
  return sent;
}

export async function updateCaseLogMessage(
  guild: Guild,
  caseRow: CaseRecord | null | undefined,
  { clientId = null }: { clientId?: string | null } = {}
): Promise<Message | null> {
  if (!caseRow?.log_channel_id || !caseRow?.log_message_id || !guild || !isConfiguredGuildId(guild.id)) return null;
  try {
    const channel = guild.channels.cache.get(caseRow.log_channel_id) ??
      await guild.channels.fetch(caseRow.log_channel_id).catch(() => null);
    if (!channel || !channel.isTextBased() || !('messages' in channel)) return null;
    const message = await channel.messages.fetch(caseRow.log_message_id).catch(() => null);
    if (!message || typeof message.edit !== 'function') return null;
    const edited = await message.edit({ embeds: [buildCaseEmbed(caseRow, { clientId })] });
    const cfg = getGuildConfig(guild.id);
    if ([cfg.auditLogChannelId, cfg.modLogChannelId,
      cfg.logChannels?.automodChannelId, cfg.logChannels?.punishmentChannelId, cfg.tickets?.logChannelId].filter(Boolean).includes(caseRow.log_channel_id)) {
      await archiveLogMessage(edited).catch(error =>
        console.error('[log-integrity] Cannot archive updated log:', error instanceof Error ? error.message : String(error)));
    }
    return edited;
  } catch (error) {
    console.warn('[log] Failed to update case log message:', caseRow.case_number, error instanceof Error ? error.message : String(error));
    return null;
  }
}
