import type { ChatInputCommandInteraction, Client } from 'discord.js';
import { visibilityFlags } from '../utils/visibility.js';
import { PermissionsBitField, SlashCommandBuilder } from 'discord.js';
import { createCase, getActiveCases } from '../db.js';
import { logCase } from '../services/log.js';
import { buildCasePayload, errorPayload, withVisibility } from '../utils/embeds.js';
import { canModerateMember, ensureModerator } from '../utils/permissions.js';

export const data = new SlashCommandBuilder()
  .setName('blacklist')
  .setDescription('Record a user in the Opus blacklist')
  .addUserOption(o => o.setName('user').setDescription('User to blacklist').setRequired(true))
  .addStringOption(o => o.setName('reason').setDescription('Reason for blacklisting').setRequired(true).setMaxLength(500));

export async function execute(interaction: ChatInputCommandInteraction<'cached'>, client: Client) {
  const extraFlags = visibilityFlags(interaction);
  await interaction.deferReply({ flags: extraFlags });
  if (!(await ensureModerator(interaction, PermissionsBitField.Flags.ManageGuild, 'Manage Server', { modRoleAllowed: false }))) return;
  const user = interaction.options.getUser('user', true);
  const member = await interaction.guild.members.fetch(user.id).catch(() => null);
  if (member && !(await canModerateMember(interaction, member))) return;
  if (getActiveCases(interaction.guildId, user.id, 'blacklisted').length) {
    await interaction.editReply(withVisibility(errorPayload('This user already has an active blacklist case.'), extraFlags));
    return;
  }
  const caseRow = createCase({
    guildId: interaction.guildId,
    userId: user.id,
    moderatorId: interaction.user.id,
    type: 'blacklisted',
    reason: interaction.options.getString('reason', true)
  });
  await logCase(interaction.guild, caseRow, { clientId: client.user?.id ?? '' });
  await interaction.editReply(withVisibility(
    buildCasePayload(caseRow, {
      clientId: client.user?.id ?? '',
      summaryLine: `Blacklist record created for <@${user.id}>.\n-# No automatic enforcement is enabled yet.`,
    }),
    extraFlags,
  ) as Parameters<typeof interaction.editReply>[0]);
}
