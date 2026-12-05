import type { ChatInputCommandInteraction } from 'discord.js';
import { SlashCommandBuilder, escapeMarkdown } from 'discord.js';
import { getInviteStats } from '../services/inviteHistory.js';
import { buildV2Payload, quoteLine, ts, withVisibility } from '../utils/embeds.js';
import { visibilityFlags } from '../utils/visibility.js';

export const data = new SlashCommandBuilder()
  .setName('invites')
  .setDescription('View how many members you or another user invited')
  .addUserOption(option => option
    .setName('user')
    .setDescription('User to inspect (defaults to yourself)'));

export async function execute(interaction: ChatInputCommandInteraction<'cached'>) {
  const extraFlags = visibilityFlags(interaction);
  await interaction.deferReply({ flags: extraFlags });
  const user = interaction.options.getUser('user') ?? interaction.user;
  const stats = getInviteStats(interaction.guildId, user.id);

  let activeLinks = null;
  try {
    const invites = await interaction.guild.invites.fetch();
    const mine = [...invites.values()].filter(invite => invite.inviter?.id === user.id);
    activeLinks = {
      count: mine.length,
      uses: mine.reduce((sum, invite) => sum + (Number(invite.uses) || 0), 0)
    };
  } catch (error) {
    console.warn('[invites] Could not fetch current invite links:', (error instanceof Error ? error.message : String(error)));
  }

  const displayName = escapeMarkdown(user.globalName ?? user.username);
  const summaryLines = [
    '**Invite Summary**',
    quoteLine('Members Invited', `**${stats.total}**  ·  **Still in Server:** **${stats.present}**  ·  **Left:** **${stats.left}**`),
    activeLinks
      ? quoteLine('Existing Invite Links', `${activeLinks.count} active link(s)  ·  ${activeLinks.uses} historical use(s)`)
      : null,
    quoteLine(
      'Tracking Period',
      stats.since
        ? `Since <t:${Math.floor(stats.since / 1000)}:F>\n> -# Link uses recorded before tracking began are not treated as verified member invites.`
        : 'Tracking has not started yet.',
    ),
  ].filter(Boolean) as string[];

  const payload = buildV2Payload({
    color: 0x8070D9,
    eyebrow: 'OPUS CLIENT  ·  INVITE TRACKING',
    title: displayName,
    subtitle: `<@${user.id}>\n-# Verified invite attribution based on new member joins observed by Opus System.`,
    thumbnailUrl: user.displayAvatarURL({ size: 256 }),
    blocks: [summaryLines.join('\n')],
    footer: `Opus System  ·  One unique member per inviter  ·  Unattributed joins excluded  ·  ${ts(Date.now(), 'f')}`,
  });

  await interaction.editReply(withVisibility(payload, extraFlags) as Parameters<typeof interaction.editReply>[0]);
}
