// Do-not-type honeypot: keeps a Components V2 "Do Not Type Here" panel with live counter
// buttons in the configured channel (caught/muted/kicked/banned counters, no emoji).
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ContainerBuilder,
  MessageFlags,
  SectionBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  TextDisplayBuilder,
  ThumbnailBuilder,
} from 'discord.js';
import { getGuildConfig } from '../config.js';
import type { Guild, Client, Message, GuildChannel } from 'discord.js';
import { COLORS } from '../constants.js';
import { bumpTrapStat, getInstallMessage, getTrapStats, setInstallMessage } from '../db.js';

export const TRAP_MESSAGE_KEY = 'trap';

// Counter buttons (order matters). "caught" is always shown; action counters appear once used.
const STAT_BUTTONS: Array<[string, string]> = [
  ['caught', 'Caught'],
  ['muted', 'Muted'],
  ['kicked', 'Kicked'],
  ['banned', 'Banned'],
];

export function buildTrapPayload(
  guild: Guild,
  stats: Record<string, number>,
): { components: ContainerBuilder[]; flags: MessageFlags.IsComponentsV2; allowedMentions: { parse: [] } } {
  const cfg = getGuildConfig(guild.id);
  const action = String(cfg.doNotType?.action ?? 'kick_mute').toLowerCase();
  const enforcementText = action === 'kick_mute'
    ? '**Permanent Mute + Kick**'
    : action === 'kick'
      ? '**Kick**'
      : action === 'mute'
        ? '**Permanent Mute**'
        : action === 'ban'
          ? '**Ban**'
          : '**Staff Review Alert**';
  const purgeMinutes = Number(cfg.doNotType?.purgeMinutes ?? 30);

  const iconUrl = guild.iconURL?.({ size: 256 }) ?? null;
  const headerText = [
    '-# OPUS CLIENT  ·  AUTOMATED HONEYPOT',
    '## Do Not Type Here',
    'This restricted channel is an active security honeypot designed to catch compromised accounts, selfbots, and spambots.',
  ].join('\n');

  const detailsText = [
    '**AUTOMATED ENFORCEMENT**',
    `> • Any message posted here triggers an immediate ${enforcementText}.`,
    ...(purgeMinutes > 0 && (action === 'kick_mute' || action === 'kick')
      ? [`> • Recent messages sent by the account across **${guild.name}** (${purgeMinutes}m window) are purged automatically.`]
      : []),
    '> • Applies to **all members and staff accounts** without exception.',
  ].join('\n');

  const footerText =
    '-# If your account was compromised and triggered this trap, secure your Discord account first, rejoin, and create an appeal ticket in Support.';

  const metrics = STAT_BUTTONS.filter(([key]) => key === 'caught' || (stats[key] ?? 0) > 0);
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    metrics.map(([key, label]) =>
      new ButtonBuilder()
        .setCustomId(`trap_stat_${key}`)
        .setLabel(`${label}: ${stats[key] ?? 0}`)
        .setStyle(ButtonStyle.Secondary),
    ),
  );

  const container = new ContainerBuilder().setAccentColor(COLORS.error);
  if (iconUrl) {
    container.addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(headerText))
        .setThumbnailAccessory(new ThumbnailBuilder().setURL(iconUrl)),
    );
  } else {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent(headerText));
  }

  container
    .addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small))
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(detailsText))
    .addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small))
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(footerText));

  if (metrics.length) {
    container.addActionRowComponents(row);
  }

  return {
    components: [container],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] },
  };
}

// Edits the stored Components V2 trap panel, or replaces legacy/missing panels cleanly.
export async function refreshTrapMessage(client: Client, targetGuildId?: string | null) {
  const guildId = targetGuildId ?? getGuildConfig().guildId;
  const cfg = getGuildConfig(guildId);
  const channelId = cfg.doNotType?.channelId;
  if (!channelId) return null;

  const guild = client.guilds.cache.get(guildId);
  if (!guild) return null;

  const channel = await guild.channels.fetch(channelId).catch(() => null);
  if (!channel || !channel.isTextBased() || !('messages' in channel) || !('send' in channel)) {
    console.warn(`[trap] do-not-type channel ${channelId} not found or not text-based.`);
    return null;
  }

  const payload = buildTrapPayload(guild, getTrapStats(guild.id));
  const stored = getInstallMessage(guild.id, TRAP_MESSAGE_KEY);

  if (stored?.message_id && stored.channel_id === channel.id) {
    const message = await channel.messages.fetch(stored.message_id).catch(() => null);
    if (message && message.author.id === client.user?.id) {
      if (message.flags?.has?.(MessageFlags.IsComponentsV2)) {
        await message.edit(payload).catch(() => {});
        return message;
      }
      const upgraded = await channel.send(payload);
      setInstallMessage(guild.id, TRAP_MESSAGE_KEY, channel.id, upgraded.id);
      await message.delete().catch(() => {});
      return upgraded;
    }
  }

  const sent = await channel.send(payload);
  setInstallMessage(guild.id, TRAP_MESSAGE_KEY, channel.id, sent.id);
  return sent;
}

// Called every time someone triggers the trap: updates counters then refreshes the panel.
export async function onTrapCaught(
  message: Pick<Message<true>, 'guild'>,
  actionsTaken: string | string[] | null,
  client: Client,
): Promise<void> {
  const guildId = message.guild.id;
  bumpTrapStat(guildId, 'caught');
  const list = Array.isArray(actionsTaken) ? actionsTaken : actionsTaken ? [actionsTaken] : [];
  for (const key of list) {
    if (key && key !== 'alert') bumpTrapStat(guildId, key);
  }
  await refreshTrapMessage(client, guildId).catch((err) => console.error('[trap] Refresh failed:', (err instanceof Error ? err.message : String(err))));
}

// The do-not-type channel stays open to everyone (including unverified members & staff)
// while blocking file uploads, embeds, reactions, threads, and mass pings.
export function trapEveryoneOptions(channel: GuildChannel) {
  if (channel.isVoiceBased()) return { ViewChannel: true, Connect: true, SendMessages: true };
  return {
    ViewChannel: true,
    SendMessages: true,
    ReadMessageHistory: true,
    AttachFiles: false,
    EmbedLinks: false,
    AddReactions: false,
    MentionEveryone: false,
    CreatePublicThreads: false,
    CreatePrivateThreads: false,
  };
}

export async function applyTrapOpenOverwrite(channel: GuildChannel, reason: string = 'Keep the do-not-type channel open to everyone') {
  if (!('permissionOverwrites' in channel)) return;
  const guild = channel.guild;
  await channel.permissionOverwrites.edit(guild.roles.everyone, trapEveryoneOptions(channel), { reason });

  // The bot itself keeps posting/refreshing the Components V2 trap panel.
  const botRoleId = getGuildConfig(guild.id).botRoleId;
  const botRole =
    (botRoleId ? guild.roles.cache.get(botRoleId) : null) ?? guild.members.me?.roles.highest ?? null;
  if (botRole && botRole.id !== guild.id) {
    await channel.permissionOverwrites.edit(
      botRole,
      { ViewChannel: true, SendMessages: true, EmbedLinks: true, ReadMessageHistory: true },
      { reason },
    );
  }
}
