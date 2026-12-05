import type { ChatInputCommandInteraction } from 'discord.js';
import { visibilityFlags } from '../utils/visibility.js';
import { PermissionsBitField, SlashCommandBuilder } from 'discord.js';
import { purgeMessages, describePurge, buildPurgeLogEmbed, isPurgeBlockedChannel } from '../services/purge.js';
import { sendModLog } from '../services/log.js';
import { errorPayload, successPayload, withVisibility } from '../utils/embeds.js';
import { ensureModerator } from '../utils/permissions.js';
import { isProtectedLogChannel } from '../services/logIntegrity.js';

export const data = new SlashCommandBuilder()
  .setName('purge')
  .setDescription('Bulk-remove recent messages in this channel (newest first, optionally one user only)')
  .addIntegerOption((o) =>
    o
      .setName('amount')
      .setDescription('How many messages to remove (1-1000, newest first)')
      .setMinValue(1)
      .setMaxValue(1000)
      .setRequired(true),
  )
  .addUserOption((o) => o.setName('user').setDescription('Only remove messages from this user'));

export async function execute(interaction: ChatInputCommandInteraction<'cached'>) {
  const extraFlags = visibilityFlags(interaction);
  await interaction.deferReply({ flags: extraFlags });

  if (!(await ensureModerator(interaction, PermissionsBitField.Flags.ManageMessages, 'Manage Messages'))) return;

  const channel = await interaction.client.channels.fetch(interaction.channelId).catch(() => null);
  if (!channel || !channel.isTextBased() || !('bulkDelete' in channel) || !('messages' in channel) || !('guild' in channel)) {
    return interaction.editReply(withVisibility(errorPayload('Purge works in text channels only.'), extraFlags));
  }
  if (!interaction.guild.members.me?.permissionsIn(channel).has(PermissionsBitField.Flags.ManageMessages)) {
    return interaction.editReply(withVisibility(
      errorPayload('The bot is missing the **Manage Messages** permission in this channel.'),
      extraFlags,
    ));
  }
  if (isPurgeBlockedChannel(channel.id) ||
      (isProtectedLogChannel(channel.id) && interaction.user.id !== interaction.guild.ownerId)) {
    return interaction.editReply(withVisibility(
      errorPayload('Protected logs can only be deleted by the server owner. The evidence trap is also protected.'),
      extraFlags,
    ));
  }

  const amount = interaction.options.getInteger('amount', true);
  const user = interaction.options.getUser('user');

  const result = await purgeMessages(channel as Parameters<typeof purgeMessages>[0], { amount, targetUserId: user?.id ?? null,
    ownerActorId: interaction.user.id === interaction.guild.ownerId ? interaction.user.id : null }).catch((err) => {
    console.error('[purge] Failed:', err.message);
    return null;
  });
  if (!result) {
    return interaction.editReply(withVisibility(errorPayload('Could not purge - try again in a moment.'), extraFlags));
  }

  await sendModLog(
    interaction.guild,
    buildPurgeLogEmbed({
      channelId: channel.id,
      moderatorId: interaction.user.id,
      targetUserId: user?.id ?? null,
      deleted: result.deleted,
    }),
  );
  await interaction.editReply(withVisibility(
    successPayload(describePurge(result, { targetUserId: user?.id ?? null }), 'Purge'),
    extraFlags,
  ) as Parameters<typeof interaction.editReply>[0]);
}
